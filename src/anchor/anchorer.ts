import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ErgoBox, FEE_CONTRACT, Network } from "@fleet-sdk/core";
import { hex } from "@fleet-sdk/crypto";
import { ErgoHDKey, generateMnemonic } from "@fleet-sdk/wallet";
import { GENESIS_ROOT_HEX, type EpochLog } from "../epochs.js";
import {
  compileAnchorContract,
  epochRegister,
  parseEpochRegister,
  parseRootRegister,
  rootRegister,
  type AnchorContract
} from "./contract.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ergoLib: any = createRequire(import.meta.url)("ergo-lib-wasm-nodejs");

/**
 * Publishes every closed epoch root to the RngEpochAnchor box on Ergo, one transaction per
 * epoch, in order. Transactions chain through the mempool, so a backlog of epochs can go out
 * before the first one confirms; a dropped transaction (and everything after it) is rebuilt.
 *
 * State (RNG_STATE_DIR; mainnet files carry a `.mainnet` suffix, so each network keeps its own
 * key and anchor chain and switching RNG_ANCHOR_NETWORK never mixes them):
 *   anchor-wallet.json  operator mnemonic (SECRET — 0600; never served)
 *   anchor-chain.json   anchor NFT, contract, genesis and one entry per anchored epoch (public)
 */
export type AnchorNetwork = "testnet" | "mainnet";

export function anchorFiles(stateDir: string, network: AnchorNetwork): { wallet: string; chain: string } {
  const suffix = network === "mainnet" ? ".mainnet" : "";
  return { wallet: join(stateDir, `anchor-wallet${suffix}.json`), chain: join(stateDir, `anchor-chain${suffix}.json`) };
}

/** The operator key for `network`, creating its mnemonic (0600) on first use. */
export function openAnchorKey(stateDir: string, network: AnchorNetwork): { key: ErgoHDKey; created: boolean } {
  const walletPath = anchorFiles(stateDir, network).wallet;
  const created = !existsSync(walletPath);
  if (created) {
    writeFileSync(walletPath, JSON.stringify({ mnemonic: generateMnemonic() }), { mode: 0o600 });
    chmodSync(walletPath, 0o600);
  }
  const { mnemonic } = JSON.parse(readFileSync(walletPath, "utf8")) as { mnemonic: string };
  const key = ErgoHDKey.fromMnemonicSync(mnemonic).deriveChild(0);
  if (!key.privateKey) throw new Error("anchor key has no private key");
  return { key, created };
}

export function addressOf(key: ErgoHDKey, network: AnchorNetwork): string {
  return key.address.encode(network === "mainnet" ? Network.Mainnet : Network.Testnet);
}
export interface AnchorBox {
  boxId: string;
  transactionId: string;
  index: number;
  ergoTree: string;
  creationHeight: number;
  value: string;
  assets: Array<{ tokenId: string; amount: string }>;
  additionalRegisters: Record<string, string>;
}

export interface AnchorEntry {
  epoch: number;
  rootHex: string;
  txId: string;
  box: AnchorBox;
  submittedAt: string;
  confirmedHeight: number | null;
  /** Consecutive checks where the tx was in neither the chain nor the mempool. */
  misses?: number;
  /** Wallet boxes this tx spent and its change box, so a restart can chain on unconfirmed txs. */
  walletInputs?: string[];
  change?: AnchorBox | null;
}

interface ChainState {
  network: AnchorNetwork;
  ergoTreeHex: string;
  nftTokenId: string | null;
  /** Genesis is entry epoch 0 (root = GENESIS_ROOT_HEX). */
  entries: AnchorEntry[];
}

export interface AnchorConfig {
  nodeUrl: string;
  network: AnchorNetwork;
  stateDir: string;
  /** Human link for a tx (`{txId}` is replaced). */
  txLinkTemplate?: string;
  minerFeeNanoErg?: bigint;
  boxValueNanoErg?: bigint;
  /** Max epochs submitted per tick (each chains on the previous one's output). */
  maxPerTick?: number;
}

export interface AnchorStatus {
  enabled: true;
  network: string;
  nodeUrl: string;
  operatorAddress: string;
  operatorPkHex: string;
  nftTokenId: string | null;
  contract: AnchorContract;
  genesisRootHex: string;
  genesisTxId: string | null;
  lastSubmittedEpoch: number | null;
  lastConfirmedEpoch: number | null;
  balanceNanoErg: string | null;
  lastError: string | null;
  txLinkTemplate: string | null;
}

const DROP_AFTER_MISSES = 5;
/** Most anchor transactions adoptChainTip walks back through in one tick. */
const MAX_ADOPT_STEPS = 200;

/** Node registers come as "0e20…" or { serializedValue: "0e20…" } depending on the endpoint. */
function register(box: any, id: string): string | undefined {
  const r = box?.additionalRegisters?.[id];
  return typeof r === "string" ? r : r?.serializedValue;
}

function boxJson(b: AnchorBox): string {
  return JSON.stringify(b);
}

function normalize(raw: any): AnchorBox {
  return {
    boxId: raw.boxId,
    transactionId: raw.transactionId,
    index: raw.index,
    ergoTree: raw.ergoTree,
    creationHeight: raw.creationHeight,
    value: String(raw.value),
    assets: (raw.assets ?? []).map((a: { tokenId: string; amount: string | number }) => ({ tokenId: a.tokenId, amount: String(a.amount) })),
    additionalRegisters: raw.additionalRegisters ?? {}
  };
}

interface OutputSpec {
  ergoTree: string;
  value: bigint;
  assets?: Array<{ tokenId: string; amount: bigint }>;
  registers?: Record<string, string>;
}

export class EpochAnchorer {
  private readonly key: ErgoHDKey;
  private readonly secretHex: string;
  readonly operatorAddress: string;
  readonly operatorPkHex: string;
  private readonly operatorTree: string;
  readonly contract: AnchorContract;
  private state: ChainState;
  private readonly spent = new Set<string>();
  private readonly created = new Map<string, AnchorBox>();
  private lastError: string | null = null;
  private balance: bigint | null = null;
  private running = false;
  private readonly fee: bigint;
  private readonly boxValue: bigint;

  constructor(private readonly config: AnchorConfig, private readonly epochs: EpochLog) {
    this.fee = config.minerFeeNanoErg ?? 1_100_000n;
    this.boxValue = config.boxValueNanoErg ?? 1_000_000n;
    this.key = openAnchorKey(config.stateDir, config.network).key;
    this.secretHex = hex.encode(this.key.privateKey!);
    this.operatorPkHex = hex.encode(this.key.publicKey);
    this.operatorTree = this.key.address.ergoTree;
    this.operatorAddress = addressOf(this.key, config.network);
    this.contract = compileAnchorContract(this.operatorPkHex);
    this.state = this.loadState();
    this.rebuildOverlay();
  }

  /** Wallet overlay from unconfirmed entries (a restart must not respend their inputs). */
  private rebuildOverlay(): void {
    this.spent.clear();
    this.created.clear();
    for (const e of this.state.entries) {
      if (e.confirmedHeight !== null) continue;
      for (const id of e.walletInputs ?? []) this.spent.add(id);
      if (e.change) this.created.set(e.change.boxId, e.change);
    }
    for (const b of [...this.created.keys()]) if (this.spent.has(b)) this.created.delete(b);
  }

  private statePath(): string {
    return anchorFiles(this.config.stateDir, this.config.network).chain;
  }

  private loadState(): ChainState {
    if (existsSync(this.statePath())) {
      const saved = JSON.parse(readFileSync(this.statePath(), "utf8")) as ChainState;
      if (saved.network === this.config.network && saved.ergoTreeHex === this.contract.ergoTreeHex) return saved;
      throw new Error("anchor-chain.json is for another network or key — refusing to start a second anchor chain");
    }
    return { network: this.config.network, ergoTreeHex: this.contract.ergoTreeHex, nftTokenId: null, entries: [] };
  }

  private saveState(): void {
    const tmp = `${this.statePath()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 1));
    renameSync(tmp, this.statePath());
  }

  status(): AnchorStatus {
    const entries = this.state.entries;
    const confirmed = entries.filter((e) => e.confirmedHeight !== null);
    return {
      enabled: true,
      network: this.config.network,
      nodeUrl: this.config.nodeUrl,
      operatorAddress: this.operatorAddress,
      operatorPkHex: this.operatorPkHex,
      nftTokenId: this.state.nftTokenId,
      contract: this.contract,
      genesisRootHex: GENESIS_ROOT_HEX,
      genesisTxId: entries[0]?.txId ?? null,
      lastSubmittedEpoch: entries.length ? entries[entries.length - 1].epoch : null,
      lastConfirmedEpoch: confirmed.length ? confirmed[confirmed.length - 1].epoch : null,
      balanceNanoErg: this.balance === null ? null : this.balance.toString(),
      lastError: this.lastError,
      txLinkTemplate: this.config.txLinkTemplate ?? null
    };
  }

  entry(epoch: number): AnchorEntry | null {
    return this.state.entries.find((e) => e.epoch === epoch) ?? null;
  }

  // ── node ────────────────────────────────────────────────────────────────

  private async get(path: string): Promise<{ status: number; body: any }> {
    const res = await fetch(`${this.config.nodeUrl}${path}`, { signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  private async post(path: string, body: string): Promise<{ status: number; text: string }> {
    const res = await fetch(`${this.config.nodeUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(15_000)
    });
    return { status: res.status, text: await res.text() };
  }

  /** Newest first (the node returns them oldest first). */
  private async headers(): Promise<any[]> {
    const { status, body } = await this.get("/blocks/lastHeaders/10");
    if (status !== 200 || !Array.isArray(body)) throw new Error(`lastHeaders → ${status}`);
    return body.sort((a, b) => b.height - a.height);
  }

  private async walletBoxes(): Promise<AnchorBox[]> {
    const res = await this.post("/blockchain/box/unspent/byErgoTree?offset=0&limit=100", JSON.stringify(this.operatorTree));
    if (res.status !== 200) throw new Error(`byErgoTree → ${res.status}: ${res.text.slice(0, 200)}`);
    const parsed = JSON.parse(res.text);
    const items: AnchorBox[] = (Array.isArray(parsed) ? parsed : parsed.items ?? []).map(normalize);
    const all = new Map(items.map((b) => [b.boxId, b]));
    for (const b of this.created.values()) all.set(b.boxId, b);
    const boxes = [...all.values()].filter((b) => !this.spent.has(b.boxId) && b.assets.length === 0);
    this.balance = boxes.reduce((n, b) => n + BigInt(b.value), 0n);
    return boxes;
  }

  private async txState(txId: string): Promise<{ height: number } | "mempool" | "missing"> {
    const onChain = await this.get(`/blockchain/transaction/byId/${txId}`);
    if (onChain.status === 200 && onChain.body?.inclusionHeight) return { height: onChain.body.inclusionHeight };
    const inPool = await fetch(`${this.config.nodeUrl}/transactions/unconfirmed/byTransactionId/${txId}`, {
      signal: AbortSignal.timeout(15_000)
    });
    return inPool.ok ? "mempool" : "missing";
  }

  // ── transactions ────────────────────────────────────────────────────────

  private buildUnsigned(height: number, inputs: AnchorBox[], outputs: OutputSpec[]) {
    const totalIn = inputs.reduce((n, b) => n + BigInt(b.value), 0n);
    const all: OutputSpec[] = [...outputs, { ergoTree: FEE_CONTRACT, value: this.fee }];
    const change = totalIn - all.reduce((n, o) => n + o.value, 0n);
    if (change < 0n) throw new Error(`anchor wallet short by ${-change} nanoERG (fund ${this.operatorAddress})`);
    if (change > 0n) all.push({ ergoTree: this.operatorTree, value: change });
    return {
      inputs: inputs.map((b) => ({ boxId: b.boxId, extension: {} })),
      dataInputs: [],
      outputs: all.map((o) => ({
        ergoTree: o.ergoTree,
        value: o.value.toString(),
        creationHeight: height,
        assets: (o.assets ?? []).map((a) => ({ tokenId: a.tokenId, amount: a.amount.toString() })),
        additionalRegisters: o.registers ?? {}
      }))
    };
  }

  private async submit(
    inputs: AnchorBox[],
    outputs: OutputSpec[]
  ): Promise<{ txId: string; outputs: AnchorBox[]; walletInputs: string[]; change: AnchorBox | null }> {
    const headers = await this.headers();
    const unsignedJson = this.buildUnsigned(headers[0].height, inputs, outputs);
    const unsigned = ergoLib.UnsignedTransaction.from_json(JSON.stringify(unsignedJson));
    const txId: string = unsigned.id().to_str();
    const ctx = new ergoLib.ErgoStateContext(
      ergoLib.PreHeader.from_block_header(ergoLib.BlockHeader.from_json(JSON.stringify(headers[0]))),
      ergoLib.BlockHeaders.from_json(headers),
      ergoLib.Parameters.default_parameters()
    );
    const secrets = new ergoLib.SecretKeys();
    secrets.add(ergoLib.SecretKey.dlog_from_bytes(Buffer.from(this.secretHex, "hex")));
    const signed = ergoLib.Wallet.from_secrets(secrets).sign_transaction(
      ctx,
      unsigned,
      ergoLib.ErgoBoxes.from_boxes_json(inputs.map(boxJson)),
      ergoLib.ErgoBoxes.empty()
    );
    const sent = await this.post("/transactions", signed.to_json());
    if (sent.status !== 200) throw new Error(`node ${sent.status}: ${sent.text.slice(0, 300)}`);
    const created = unsignedJson.outputs.map((o, i) =>
      normalize(
        new ErgoBox(
          {
            ergoTree: o.ergoTree,
            value: BigInt(o.value),
            creationHeight: o.creationHeight,
            assets: o.assets.map((a) => ({ tokenId: a.tokenId, amount: BigInt(a.amount) })),
            additionalRegisters: o.additionalRegisters
          },
          txId,
          i
        ).toPlainObject("EIP-12")
      )
    );
    for (const b of inputs) {
      this.spent.add(b.boxId);
      this.created.delete(b.boxId);
    }
    const change = created.find((b) => b.ergoTree === this.operatorTree) ?? null;
    if (change) this.created.set(change.boxId, change);
    const walletInputs = inputs.filter((b) => b.ergoTree === this.operatorTree).map((b) => b.boxId);
    return { txId, outputs: created, walletInputs, change };
  }

  private pickFunds(boxes: AnchorBox[], need: bigint): AnchorBox[] {
    const picked: AnchorBox[] = [];
    let total = 0n;
    for (const b of [...boxes].sort((x, y) => (BigInt(y.value) > BigInt(x.value) ? 1 : -1))) {
      if (total >= need) break;
      picked.push(b);
      total += BigInt(b.value);
    }
    if (total < need) throw new Error(`anchor wallet has ${total} of ${need} nanoERG (fund ${this.operatorAddress})`);
    return picked;
  }

  private async mintGenesis(): Promise<void> {
    const funds = this.pickFunds(await this.walletBoxes(), this.boxValue + this.fee);
    const nftTokenId = funds[0].boxId;
    const { txId, outputs, walletInputs, change } = await this.submit(funds, [
      {
        ergoTree: this.contract.ergoTreeHex,
        value: this.boxValue,
        assets: [{ tokenId: nftTokenId, amount: 1n }],
        registers: { R4: rootRegister(GENESIS_ROOT_HEX), R5: epochRegister(0), R6: rootRegister(GENESIS_ROOT_HEX) }
      }
    ]);
    this.state.nftTokenId = nftTokenId;
    this.state.entries = [
      {
        epoch: 0,
        rootHex: GENESIS_ROOT_HEX,
        txId,
        box: outputs[0],
        submittedAt: new Date().toISOString(),
        confirmedHeight: null,
        walletInputs,
        change
      }
    ];
    this.saveState();
  }

  private async anchorEpoch(epoch: number, rootHex: string, tip: AnchorEntry): Promise<AnchorEntry> {
    const funds = this.pickFunds(await this.walletBoxes(), this.fee);
    const { txId, outputs, walletInputs, change } = await this.submit(
      [tip.box, ...funds],
      [
        {
          ergoTree: this.contract.ergoTreeHex,
          value: BigInt(tip.box.value),
          assets: [{ tokenId: this.state.nftTokenId!, amount: 1n }],
          registers: { R4: rootRegister(rootHex), R5: epochRegister(epoch), R6: rootRegister(tip.rootHex) }
        }
      ]
    );
    const entry: AnchorEntry = {
      epoch,
      rootHex,
      txId,
      box: outputs[0],
      submittedAt: new Date().toISOString(),
      confirmedHeight: null,
      walletInputs,
      change
    };
    this.state.entries.push(entry);
    this.saveState();
    return entry;
  }

  /** Confirm pending entries; drop a vanished one and everything chained after it. */
  private async reconcile(): Promise<void> {
    const entries = this.state.entries;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.confirmedHeight !== null) continue;
      const s = await this.txState(entry.txId);
      if (s === "mempool") {
        entry.misses = 0;
        break;
      }
      if (s === "missing") {
        entry.misses = (entry.misses ?? 0) + 1;
        if (entry.misses >= DROP_AFTER_MISSES) {
          this.state.entries = entries.slice(0, i);
          if (i === 0) this.state.nftTokenId = null;
          this.rebuildOverlay();
          this.lastError = `epoch ${entry.epoch} anchor tx ${entry.txId} dropped; rebuilding from epoch ${entry.epoch}`;
        }
        break;
      }
      entry.confirmedHeight = s.height;
      entry.misses = 0;
      delete entry.walletInputs;
      delete entry.change;
    }
    this.saveState();
    this.rebuildOverlay();
  }

  /**
   * The anchor box on chain is ahead of our state file (a tx we dropped as "missing" actually
   * confirmed, or the state file was restored from an older copy). Every later spend then fails
   * with "Every input of the transaction should be in UTXO", for ever. Walk back from the live
   * box to a box we know, check each step against our own epoch roots, and adopt those entries.
   * A root that differs from ours is never adopted: that would fork the public record.
   */
  private async adoptChainTip(): Promise<void> {
    const nft = this.state.nftTokenId;
    const entries = this.state.entries;
    if (!nft || entries.length === 0) return;
    const { status, body } = await this.get(`/blockchain/box/unspent/byTokenId/${nft}?offset=0&limit=5`);
    if (status !== 200) return;
    const items: any[] = Array.isArray(body) ? body : body?.items ?? [];
    const live = items.find((b) => b?.ergoTree === this.contract.ergoTreeHex);
    if (!live || entries.some((e) => e.box.boxId === live.boxId)) return;

    const found: AnchorEntry[] = [];
    let box: any = live;
    for (let step = 0; step < MAX_ADOPT_STEPS; step += 1) {
      const epoch = parseEpochRegister(register(box, "R5"));
      const rootHex = parseRootRegister(register(box, "R4"));
      if (epoch === null || rootHex === null) throw new Error(`anchor box ${box.boxId} has unreadable registers`);
      const ours = this.epochs.get(epoch);
      if (!ours || ours.rootHex !== rootHex) {
        throw new Error(`anchor box for epoch ${epoch} on chain does not match our root; not adopting it`);
      }
      const tx = await this.get(`/blockchain/transaction/byId/${box.transactionId}`);
      if (tx.status !== 200 || !tx.body?.inclusionHeight) return; // not indexed yet: try next tick
      found.unshift({
        epoch,
        rootHex,
        txId: box.transactionId,
        box: normalize(box),
        submittedAt: new Date().toISOString(),
        confirmedHeight: tx.body.inclusionHeight
      });
      const prevId: string | undefined = tx.body.inputs?.[0]?.boxId;
      const known = entries.findIndex((e) => e.box.boxId === prevId);
      if (known >= 0) {
        if (entries[known].epoch + 1 !== found[0].epoch) {
          throw new Error(`anchor chain on node skips from epoch ${entries[known].epoch} to ${found[0].epoch}`);
        }
        const dropped = entries.length - known - 1;
        this.state.entries = [...entries.slice(0, known + 1), ...found];
        this.saveState();
        this.rebuildOverlay();
        console.log(
          `[ergo-games-rng] anchor: adopted epochs ${found[0].epoch}-${found[found.length - 1].epoch} already on chain` +
            (dropped ? ` (dropped ${dropped} stale pending)` : "")
        );
        return;
      }
      const prev = await this.get(`/blockchain/box/byId/${prevId}`);
      if (prev.status !== 200 || !prev.body) return;
      box = prev.body;
    }
    throw new Error(`anchor box on chain is more than ${MAX_ADOPT_STEPS} steps ahead of our state`);
  }

  /** One pass: reconcile, mint genesis if needed, submit the next closed epochs. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.reconcile();
      await this.adoptChainTip();
      if (this.state.entries.length === 0) await this.mintGenesis();
      const max = this.config.maxPerTick ?? 5;
      for (let n = 0; n < max; n += 1) {
        const tip = this.state.entries[this.state.entries.length - 1];
        const next = this.epochs.get(tip.epoch + 1);
        if (!next) break;
        await this.anchorEpoch(next.epoch, next.rootHex, tip);
      }
      await this.walletBoxes();
      this.lastError = null;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    } finally {
      this.running = false;
    }
  }
}
