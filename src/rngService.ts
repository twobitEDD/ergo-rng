import { createHash, randomUUID } from "node:crypto";
import { OracleCoordinator, mixFinalSeedHex, EntropyContribution } from "./oracle.js";
import { HashChain, ChainReveal, verifyChainAnchor, verifyChainLink } from "./hashChain.js";
import { ChainStore, AnchorEntry } from "./chainStore.js";
import { deriveValues } from "./draw.js";
import { EpochLog, type DrawLeaf, type EpochLeaf } from "./epochs.js";
import { BLOCK_OPERATOR_ID, type BlockBeacon, type BlockRef } from "./beacon.js";

/**
 * "chain": hash-chain commit-reveal + local operator + Ergo block beacon (the live mode).
 * "oracle": independent ergo-vrf-oracle operators. Until 2026-11-11 "chain" was called "dev";
 * "dev" is still accepted (RNG_MODE=dev, old stored records) and read as "chain".
 */
export type RngMode = "chain" | "oracle";

/** RNG_MODE / config value → mode. "dev" is the old name of "chain". */
export function parseRngMode(raw: string | undefined): RngMode {
  return (raw ?? "chain").trim().toLowerCase() === "oracle" ? "oracle" : "chain";
}

/** Old records were stored with mode "dev"; serve them as "chain". Nothing hashes `mode`. */
function withCurrentMode(record: RngRequestRecord): RngRequestRecord {
  return (record.mode as string) === "dev" ? { ...record, mode: "chain" } : record;
}

export interface DrawInput {
  purpose?: string;
  clientSeed?: string;
  count?: number;
  min?: number;
  max?: number;
  /**
   * Which Ergo block to mix in: "latest" (default, no wait) or "next" — the block after the
   * newest one when requested (~2 min wait). "next" needs a clientSeed and returns the same
   * draw for the same purpose + clientSeed, so a retry can't reroll it.
   */
  block?: "latest" | "next";
  /**
   * "next" only: ISO time the draw may not be requested before (e.g. the period start). An
   * earlier request is refused, and an existing draw requested before it is not reused, so
   * nobody can claim a future period's draw early and learn its block in advance.
   */
  notBefore?: string;
}

export type BlockRule = "latest" | "next";

export interface DrawBlock extends BlockRef {
  rule: BlockRule;
  /** "next" only: newest height when requested; the block must be at afterHeight + 1. */
  afterHeight?: number;
}

export interface DrawProof {
  scheme: "ergo-vrf-oracle/entropy-mix-v1";
  roundId: string;
  entropyDomainTag: string;
  contributions: Array<{ operatorId: string; entropyHex: string }>;
  chain?: ChainReveal;
  /** Ergo block mixed in as the "ergo-block" contribution (absent: the node was unreachable). */
  block?: DrawBlock;
  howToVerify: string;
}

export interface RngRequestRecord {
  requestId: string;
  mode: RngMode;
  status: "finalized" | "pending" | "error";
  purpose: string;
  clientSeed: string | undefined;
  count: number;
  min: number;
  max: number;
  values: number[] | undefined;
  seedHex: string | undefined;
  proof: DrawProof | undefined;
  roundId: string;
  requestedAt: string;
  updatedAt: string;
  error?: string;
  /** "next" draws: the block height they wait to pass (set while pending). */
  blockRule?: BlockRule;
  afterHeight?: number;
}

export interface VerifyResult {
  requestId: string;
  status: RngRequestRecord["status"];
  checks: {
    seedRecomputationMatches: boolean;
    valuesRecomputationMatches: boolean;
    chainLinkValid: boolean | null;
    /** Element hashes forward to its published anchor (null: not dev mode). */
    chainAnchorValid: boolean | null;
    /** The "ergo-block" contribution equals proof.block.headerId (null: no block mixed in). */
    blockMixed: boolean | null;
    /** "next" draws: the block sits at afterHeight + 1 (null: "latest" or no block). */
    blockRuleValid: boolean | null;
    /** Round id follows from the chain position (null: draw predates block mixing). */
    roundIdFromChain: boolean | null;
  };
  proof: DrawProof | undefined;
  seedHex: string | undefined;
  values: number[] | undefined;
  howToVerify: string;
}

const HOW_TO_VERIFY =
  "finalSeed = sha256(entropyDomainTag || roundId || concat(operatorId || entropyHex, sorted by operatorId)). " +
  "Values: expand seed via sha256(seedHex + ':' + counter), read 6-byte big-endian windows, " +
  "rejection-sample into [min, max]. Dev mode additionally: sha256(chain.elementHex bytes) must equal " +
  "chain.prevHex, and hashing chain.elementHex (chain.chainLength - chain.index) times must reach " +
  "chain.anchorHex — an anchor listed at GET /v1/rng/anchors. When proof.block is present, the " +
  "\"ergo-block\" contribution is that Ergo block's header id: look it up at proof.block.height on any " +
  "Ergo explorer. Nobody, the operator included, can know a block id before it is mined, so nobody " +
  "could work the draw out before that block. For rule \"next\" the block must be at afterHeight + 1.";

const MAX_STORED_REQUESTS = 1000;

function sanitizeSeed(seed: string | undefined): string | undefined {
  if (seed === undefined) return undefined;
  const trimmed = seed.trim().slice(0, 128);
  return trimmed.length > 0 ? trimmed : undefined;
}

function domainTag(purpose: string, clientSeed: string | undefined): string {
  const clientPart = clientSeed
    ? createHash("sha256").update(clientSeed).digest("hex")
    : "no-client-seed";
  // DO NOT CHANGE: "co2t-rng:v1:" is hashed into every seed (entropyDomainTag). Renaming it breaks
  // every past proof and stored daily/weekly seed. A new name means a new scheme version (v2),
  // with v1 kept verifiable forever. (Fair Play, 2026-11-11)
  return `co2t-rng:v1:${purpose}:${clientPart}`;
}

// Same derivation as ergo-vrf-oracle operatorClient.deriveEntropyHex.
function deriveOperatorEntropyHex(secret: string, operatorId: string, roundId: string): string {
  return createHash("sha256")
    .update(secret)
    .update(":")
    .update(operatorId)
    .update(":")
    .update(roundId)
    .digest("hex");
}

interface OracleRoundView {
  roundId: string;
  submissions: Array<{ operatorId: string; entropyHex: string; status: "valid" | "invalid" }>;
  validOperatorIds: string[];
  finalSeedHex?: string;
}

export interface RngServiceConfig {
  /** "chain" or "oracle"; the old name "dev" is accepted and read as "chain". */
  mode: RngMode | "dev";
  devOperatorSecret: string;
  oracleUrl?: string;
  oracleMaxSubmissions: number;
  oracleTimeoutMs: number;
  /** Persist the dev chain, cursor, anchors and draw records here (survives restarts). */
  stateDir?: string;
  /** Ergo block beacon mixed into dev draws (absent: chain + local operator only). */
  beacon?: BlockBeacon;
  /** How long a "next" draw waits for its block before erroring. */
  nextBlockWaitMs?: number;
  /** Hash-chain length for a new chain (default 100k). Tests use a tiny one to exercise rotation. */
  chainLength?: number;
}

export class RngService {
  private readonly requests = new Map<string, RngRequestRecord>();
  private readonly coordinator = new OracleCoordinator();
  private chain: HashChain | undefined;
  /** "next" draws by purpose + clientSeed → requestId, so retries return the same draw. */
  private readonly nextDraws = new Map<string, string>();
  private readonly nextInflight = new Map<string, Promise<RngRequestRecord>>();
  private readonly store_: ChainStore | undefined;
  /** Epoch log (persisted mode only). */
  readonly epochs: EpochLog | undefined;

  constructor(private config: RngServiceConfig) {
    // Accept the old "dev" name from callers that predate the rename.
    if (config.mode === "dev") this.config = { ...config, mode: "chain" };
    this.store_ = config.stateDir ? new ChainStore(config.stateDir, config.chainLength) : undefined;
    if (this.config.mode === "chain") {
      this.chain = this.store_ ? this.store_.loadOrCreate() : new HashChain();
      if (this.store_ && config.stateDir) {
        this.epochs = new EpochLog(config.stateDir);
        this.backfillLeaves();
        this.recordBurnedElements();
        this.indexNextDraws();
      }
      // DO NOT CHANGE these operator ids: they are hashed into every seed (sorted opId ‖ entropy).
      this.coordinator.ensureOperator({
        id: "dev-chain-operator",
        rewardAddress: "dev",
        stakeAmount: 0n
      });
      this.coordinator.ensureOperator({
        id: "dev-local-operator",
        rewardAddress: "dev",
        stakeAmount: 0n
      });
      this.coordinator.ensureOperator({ id: BLOCK_OPERATOR_ID, rewardAddress: "ergo", stakeAmount: 0n });
    } else if (!config.oracleUrl) {
      throw new Error("RNG_MODE=oracle requires VRF_ORACLE_URL");
    }
  }

  get mode(): RngMode {
    return this.config.mode === "oracle" ? "oracle" : "chain";
  }

  chainInfo(): { anchorHex: string; remaining: number; length: number; persisted: boolean } | null {
    if (!this.chain) return null;
    return {
      anchorHex: this.chain.anchorHex,
      remaining: this.chain.remaining,
      length: this.chain.length,
      persisted: Boolean(this.store_)
    };
  }

  /** Every anchor published by this service (persisted mode), oldest first. */
  anchors(): AnchorEntry[] {
    if (this.store_) return this.store_.anchors();
    return this.chain ? [{ anchorHex: this.chain.anchorHex, length: this.chain.length, createdAt: "" }] : [];
  }

  private lookup(requestId: string): RngRequestRecord | null {
    const record = this.requests.get(requestId) ?? this.store_?.findRecord<RngRequestRecord>(requestId) ?? null;
    return record ? withCurrentMode(record) : null;
  }

  async draw(input: DrawInput): Promise<RngRequestRecord> {
    const purpose = (input.purpose ?? "generic").trim().slice(0, 64) || "generic";
    const clientSeed = sanitizeSeed(input.clientSeed);
    const count = input.count ?? 1;
    const min = input.min ?? 1;
    const max = input.max ?? 6;
    // Validate bounds early so bad requests fail before touching the oracle.
    deriveValues("0".repeat(64), count, min, max);
    const rule: BlockRule = input.block === "next" ? "next" : "latest";
    if (rule === "next") {
      if (this.config.mode !== "chain" || !this.config.beacon) throw new Error("block: next needs the Ergo block beacon");
      if (!clientSeed) throw new Error("block: next needs a clientSeed");
      const notBefore = input.notBefore === undefined ? null : Date.parse(input.notBefore);
      if (notBefore !== null && !Number.isFinite(notBefore)) throw new Error("notBefore must be an ISO time");
      if (notBefore !== null && Date.now() < notBefore) throw new Error("too early: notBefore has not passed");
      // Read the node first: from the dedupe check to registering the draw stays synchronous.
      if (!this.config.beacon.current()) await this.config.beacon.poll();
      const key = nextKey(purpose, clientSeed);
      const known = this.nextDraws.get(key);
      const knownRecord = known ? this.lookup(known) : null;
      if (knownRecord && notBefore !== null && Date.parse(knownRecord.requestedAt) < notBefore) {
        throw new Error("a draw for this clientSeed was requested before notBefore; refusing to reuse it");
      }
      if (knownRecord && knownRecord.status === "finalized") return { ...knownRecord };
      const inflight = this.nextInflight.get(key);
      if (inflight) return { ...(await inflight) };
      if (knownRecord && knownRecord.status === "pending" && knownRecord.afterHeight !== undefined) {
        const live = this.requests.get(knownRecord.requestId) ?? knownRecord;
        this.store(live);
        return { ...(await this.awaitNextBlock(live, key)) };
      }
      if (!this.config.beacon.current()) throw new Error("Ergo node unreachable; block: next draws can't start");
    }

    const requestId = randomUUID();
    // DO NOT CHANGE the "co2t-rng-" roundId prefix: roundIds are hashed into seeds and checked by
    // verify (roundIdFromChain). Same rule as the "co2t-rng:v1:" domain tag.
    const roundId = `co2t-rng-${requestId.slice(0, 12)}`;
    const now = new Date().toISOString();
    const record: RngRequestRecord = {
      requestId,
      mode: this.mode,
      status: "pending",
      purpose,
      clientSeed,
      count,
      min,
      max,
      values: undefined,
      seedHex: undefined,
      proof: undefined,
      roundId,
      requestedAt: now,
      updatedAt: now
    };
    this.store(record);

    if (rule === "next") {
      const newest = this.config.beacon!.current()!;
      record.blockRule = "next";
      record.afterHeight = newest.height;
      // On record before the block exists; a restart resumes it rather than drawing again.
      this.store_?.appendRecord(record);
      const key = nextKey(purpose, clientSeed!);
      this.nextDraws.set(key, requestId);
      return { ...(await this.awaitNextBlock(record, key)) };
    }

    if (this.config.mode === "chain") {
      const block = this.config.beacon?.current();
      this.finalizeDevDraw(record, block ? { ...block, rule: "latest" } : undefined);
    } else {
      await this.runOracleDraw(record);
    }
    return { ...record };
  }

  private awaitNextBlock(record: RngRequestRecord, key: string): Promise<RngRequestRecord> {
    const height = (record.afterHeight ?? 0) + 1;
    const run = this.config
      .beacon!.blockAt(height, this.config.nextBlockWaitMs ?? 15 * 60_000)
      .then((block) => {
        this.finalizeDevDraw(record, { ...block, rule: "next", afterHeight: record.afterHeight });
        return record;
      })
      .catch((error: unknown) => {
        // Stays pending on disk: the next retry (or restart) waits for the same block again.
        record.error = error instanceof Error ? error.message : "waiting for the Ergo block failed";
        record.updatedAt = new Date().toISOString();
        return record;
      })
      .finally(() => this.nextInflight.delete(key));
    this.nextInflight.set(key, run);
    return run;
  }

  /** Boot: index "next" draws and resume the ones still waiting for their block. */
  private indexNextDraws(): void {
    if (!this.store_) return;
    const latest = new Map<string, RngRequestRecord>();
    for (const r of this.store_.records<RngRequestRecord>()) {
      if (r.blockRule === "next" || r.proof?.block?.rule === "next") latest.set(r.requestId, r);
    }
    for (const r of latest.values()) {
      if (!r.clientSeed) continue;
      const key = nextKey(r.purpose, r.clientSeed);
      if (this.nextDraws.has(key)) continue;
      this.nextDraws.set(key, r.requestId);
      if (r.status === "pending" && r.afterHeight !== undefined) {
        this.store(r);
        void this.awaitNextBlock(r, key);
      }
    }
  }

  getRequest(requestId: string): RngRequestRecord | null {
    const record = this.lookup(requestId);
    return record ? { ...record } : null;
  }

  listRequests(limit = 25): RngRequestRecord[] {
    return [...this.requests.values()]
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))
      .slice(0, limit)
      .map((record) => ({ ...withCurrentMode(record) }));
  }

  verify(requestId: string): VerifyResult | null {
    const record = this.lookup(requestId);
    if (!record) return null;
    if (record.status !== "finalized" || !record.proof || !record.seedHex || !record.values) {
      return {
        requestId,
        status: record.status,
        checks: {
          seedRecomputationMatches: false,
          valuesRecomputationMatches: false,
          chainLinkValid: null,
          chainAnchorValid: null,
          blockMixed: null,
          blockRuleValid: null,
          roundIdFromChain: null
        },
        proof: record.proof,
        seedHex: record.seedHex,
        values: record.values,
        howToVerify: HOW_TO_VERIFY
      };
    }
    const recomputedSeed = mixFinalSeedHex(
      record.proof.entropyDomainTag,
      record.proof.roundId,
      record.proof.contributions
    );
    const seedOk = recomputedSeed === record.seedHex;
    const recomputedValues = deriveValues(record.seedHex, record.count, record.min, record.max);
    const valuesOk = JSON.stringify(recomputedValues) === JSON.stringify(record.values);
    const chain = record.proof.chain;
    const chainOk = chain ? verifyChainLink(chain.elementHex, chain.prevHex) : null;
    const anchorOk =
      chain && chain.chainLength
        ? verifyChainAnchor(chain) && this.anchors().some((a) => a.anchorHex === chain.anchorHex)
        : null;
    const block = record.proof.block;
    const blockOk = block
      ? record.proof.contributions.some(
          (c) => c.operatorId === BLOCK_OPERATOR_ID && c.entropyHex === block.headerId
        )
      : null;
    const ruleOk =
      block && block.rule === "next" ? block.afterHeight !== undefined && block.height === block.afterHeight + 1 : null;
    return {
      requestId,
      status: record.status,
      checks: {
        seedRecomputationMatches: seedOk,
        valuesRecomputationMatches: valuesOk,
        chainLinkValid: chainOk,
        chainAnchorValid: anchorOk,
        blockMixed: blockOk,
        blockRuleValid: ruleOk,
        roundIdFromChain: block && chain ? record.proof.roundId === chainRoundId(chain.anchorHex, chain.index) : null
      },
      proof: record.proof,
      seedHex: record.seedHex,
      values: record.values,
      howToVerify: HOW_TO_VERIFY
    };
  }

  private finalizeDevDraw(record: RngRequestRecord, block?: DrawBlock): void {
    if (!this.chain) {
      throw new Error("chain mode: hash chain not initialized");
    }
    const tag = domainTag(record.purpose, record.clientSeed);
    if (this.chain.remaining === 0) {
      // Rotate instead of failing; the new anchor is appended to anchors.jsonl.
      this.chain = this.store_ ? this.store_.rotate() : new HashChain();
    }
    const reveal = this.chain.next();
    // Persist the advanced cursor before the element is used anywhere.
    this.store_?.saveCursor(this.chain);
    // The round id follows from the chain position, so there is no free id to re-roll
    // until the local operator's entropy gives a wanted seed.
    record.roundId = chainRoundId(reveal.anchorHex, reveal.index);
    this.coordinator.startRound({
      roundId: record.roundId,
      entropyDomainTag: tag,
      maxSubmissions: block ? 3 : 2
    });
    this.coordinator.submitEntropy(record.roundId, "dev-chain-operator", reveal.elementHex);
    this.coordinator.submitEntropy(
      record.roundId,
      "dev-local-operator",
      deriveOperatorEntropyHex(this.config.devOperatorSecret, "dev-local-operator", record.roundId)
    );
    if (block) this.coordinator.submitEntropy(record.roundId, BLOCK_OPERATOR_ID, block.headerId);
    const finalized = this.coordinator.finalizeRound(record.roundId);
    this.applyFinalized(record, tag, finalized.contributions, finalized.finalSeedHex, reveal, block);
  }

  private async runOracleDraw(record: RngRequestRecord): Promise<void> {
    const tag = domainTag(record.purpose, record.clientSeed);
    try {
      await this.oraclePost("/api/rounds/start", {
        roundId: record.roundId,
        rewardPool: "1",
        entropyDomainTag: tag,
        maxSubmissions: this.config.oracleMaxSubmissions
      });
      const deadline = Date.now() + this.config.oracleTimeoutMs;
      while (Date.now() < deadline) {
        const round = await this.oracleGetRound(record.roundId);
        if (round?.finalSeedHex) {
          this.applyFinalized(
            record,
            tag,
            round.submissions.filter((s) => s.status === "valid"),
            round.finalSeedHex,
            undefined
          );
          return;
        }
        if (round && round.validOperatorIds.length >= this.config.oracleMaxSubmissions) {
          const finalized = await this.oraclePost<OracleRoundView>("/api/rounds/finalize", {});
          this.applyFinalized(
            record,
            tag,
            finalized.submissions?.filter((s) => s.status === "valid") ?? [],
            finalized.finalSeedHex!,
            undefined
          );
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      record.status = "pending";
      record.error = "timed out waiting for operator submissions; re-check via GET /v1/rng/requests/:id";
      record.updatedAt = new Date().toISOString();
    } catch (error) {
      record.status = "error";
      record.error = error instanceof Error ? error.message : "oracle draw failed";
      record.updatedAt = new Date().toISOString();
    }
  }

  private applyFinalized(
    record: RngRequestRecord,
    tag: string,
    contributions: Array<Pick<EntropyContribution, "operatorId" | "entropyHex">>,
    finalSeedHex: string,
    chainReveal: ChainReveal | undefined,
    block?: DrawBlock
  ): void {
    record.seedHex = finalSeedHex;
    record.values = deriveValues(finalSeedHex, record.count, record.min, record.max);
    record.proof = {
      scheme: "ergo-vrf-oracle/entropy-mix-v1",
      roundId: record.roundId,
      entropyDomainTag: tag,
      contributions: contributions.map((item) => ({
        operatorId: item.operatorId,
        entropyHex: item.entropyHex
      })),
      chain: chainReveal,
      ...(block ? { block } : {}),
      howToVerify: HOW_TO_VERIFY
    };
    record.status = "finalized";
    delete record.error;
    record.updatedAt = new Date().toISOString();
    this.store_?.appendRecord(record);
    const leaf = drawLeaf(record);
    if (leaf) this.epochs?.append(leaf);
  }

  /** First boot with epochs: every draw already in requests.jsonl becomes a leaf, in order. */
  private backfillLeaves(): void {
    if (!this.epochs || !this.store_ || this.epochs.lastChainLeaf() || this.epochs.pendingCount > 0) return;
    for (const record of this.store_.records<RngRequestRecord>()) {
      const leaf = drawLeaf(record);
      if (leaf) this.epochs.append(leaf);
    }
  }

  /**
   * The cursor is saved before an element is used, so a crash can burn elements no draw used.
   * Publish them as skip leaves so the chain indices in the epoch log stay consecutive.
   */
  private recordBurnedElements(): void {
    if (!this.epochs || !this.chain) return;
    const last = this.epochs.lastChainLeaf();
    const top = last && last.anchorHex === this.chain.anchorHex ? last.index - 1 : this.chain.length - 1;
    for (let index = top; index > this.chain.cursorIndex; index -= 1) {
      this.epochs.append({
        kind: "skip",
        anchorHex: this.chain.anchorHex,
        index,
        elementHex: this.chain.elementAt(index),
        at: new Date().toISOString()
      });
    }
  }

  private store(record: RngRequestRecord): void {
    record = withCurrentMode(record);
    this.requests.set(record.requestId, record);
    if (this.requests.size > MAX_STORED_REQUESTS) {
      const oldest = this.requests.keys().next().value;
      if (oldest) {
        this.requests.delete(oldest);
      }
    }
  }

  private async oracleGetRound(roundId: string): Promise<OracleRoundView | null> {
    const state = await this.oracleGet<{ rounds: OracleRoundView[] }>("/api/state");
    return state.rounds.find((round) => round.roundId === roundId) ?? null;
  }

  private async oracleGet<T>(path: string): Promise<T> {
    const response = await fetch(`${this.config.oracleUrl}${path}`, {
      headers: { "content-type": "application/json" }
    });
    const body = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new Error(this.oracleErrorMessage(response.status, body));
    }
    return body as T;
  }

  private async oraclePost<T = unknown>(path: string, payload: unknown): Promise<T> {
    const response = await fetch(`${this.config.oracleUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    const body = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new Error(this.oracleErrorMessage(response.status, body));
    }
    return body as T;
  }

  private oracleErrorMessage(status: number, body: unknown): string {
    if (body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string") {
      return (body as { error: string }).error;
    }
    return `oracle request failed: ${status}`;
  }
}

/** Round id for the draw that reveals chain element `index` under `anchorHex`. */
export function chainRoundId(anchorHex: string, index: number): string {
  // DO NOT CHANGE: hashed into seeds and checked by verify (see the domain-tag note above).
  return `co2t-rng-${anchorHex.slice(0, 12).toLowerCase()}-${index}`;
}

function nextKey(purpose: string, clientSeed: string): string {
  return `${purpose}\n${clientSeed}`;
}

function drawLeaf(record: RngRequestRecord): EpochLeaf | null {
  if (record.status !== "finalized" || !record.seedHex) return null;
  const chain = record.proof?.chain;
  const leaf: DrawLeaf = {
    kind: "draw",
    requestId: record.requestId,
    purpose: record.purpose,
    clientSeed: record.clientSeed ?? null,
    seedHex: record.seedHex,
    anchorHex: chain?.anchorHex ?? null,
    index: chain?.index ?? null,
    at: record.updatedAt
  };
  return leaf;
}
