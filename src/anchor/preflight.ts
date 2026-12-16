/**
 * Readiness check for anchoring on another network — never builds or sends a transaction.
 *
 *   RNG_STATE_DIR=/data node dist/src/anchor/preflight.js --network mainnet \
 *     --node http://213.239.193.208:9053 [--node https://node.sigmaspace.io]
 *
 * Opens (or creates, 0600) that network's operator wallet in the state dir and prints its address,
 * checks each node is on the right network, synced and extra-indexed, reads the wallet balance,
 * and prices the genesis mint plus the backlog of closed epochs the anchorer would publish first.
 * Exit 0 = ready to switch RNG_ANCHOR_NETWORK; 1 = not yet (the reason is printed).
 */
import { existsSync } from "node:fs";
import { hex } from "@fleet-sdk/crypto";
import { EpochLog } from "../epochs.js";
import { addressOf, anchorFiles, openAnchorKey, type AnchorNetwork } from "./anchorer.js";
import { compileAnchorContract } from "./contract.js";

const FEE = 1_100_000n;
const BOX_VALUE = 1_000_000n;
const RUNWAY_DAYS = 90;

const argv = process.argv.slice(2);
const flag = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []));
const network = (flag("network")[0] ?? "mainnet") as AnchorNetwork;
const nodes = flag("node").map((u) => u.replace(/\/+$/, ""));
const stateDir = process.env.RNG_STATE_DIR?.trim();
if (!stateDir || nodes.length === 0 || (network !== "mainnet" && network !== "testnet")) {
  console.error("usage: RNG_STATE_DIR=<dir> preflight.js --network mainnet|testnet --node <url> [--node <url>]");
  process.exit(2);
}

const erg = (n: bigint) => `${(Number(n) / 1e9).toFixed(4)} ERG`;
const problems: string[] = [];
function line(ok: boolean, label: string, detail = ""): void {
  if (!ok) problems.push(label);
  console.log(`${ok ? "ok  " : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

async function getJson(url: string, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

const { key, created } = openAnchorKey(stateDir, network);
const address = addressOf(key, network);
const pkHex = hex.encode(key.publicKey);
const contract = compileAnchorContract(pkHex);
const files = anchorFiles(stateDir, network);
console.log(`network   ${network}`);
console.log(`operator  ${address}${created ? "  (new wallet created)" : ""}`);
console.log(`pk        ${pkHex}`);
console.log(`contract  ${contract.ergoTreeHex.length / 2}-byte ErgoTree\n`);

line(!existsSync(files.chain), "no anchor chain started on this network yet", existsSync(files.chain) ? files.chain : "");

let balance: bigint | null = null;
for (const node of nodes) {
  try {
    const info = await getJson(`${node}/info`);
    const lag = Number(info.headersHeight) - Number(info.fullHeight);
    line(info.network === network, `${node}: network is ${network}`, `reports ${info.network}`);
    line(lag <= 2, `${node}: synced`, `height ${info.fullHeight}, ${lag} behind headers`);
    const indexed = await getJson(`${node}/blockchain/indexedHeight`).catch(() => null);
    line(Boolean(indexed) && Number(indexed.fullHeight) - Number(indexed.indexedHeight) <= 2, `${node}: extra index on`,
      indexed ? `indexed ${indexed.indexedHeight}` : "no /blockchain index");
    const boxes = await getJson(`${node}/blockchain/box/unspent/byErgoTree?offset=0&limit=100`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(key.address.ergoTree)
    });
    const items: Array<{ value: string | number; assets?: unknown[] }> = Array.isArray(boxes) ? boxes : boxes.items ?? [];
    const sum = items.filter((b) => !b.assets?.length).reduce((n, b) => n + BigInt(b.value), 0n);
    if (balance === null || sum > balance) balance = sum;
  } catch (error) {
    line(false, `${node}: reachable`, error instanceof Error ? error.message : String(error));
  }
}

const epochs = new EpochLog(stateDir).list(Number.MAX_SAFE_INTEGER);
const dayAgo = Date.now() - 86_400_000;
const lastDay = epochs.filter((e) => Date.parse(e.closedAt) >= dayAgo).length;
const needNow = BOX_VALUE + FEE * BigInt(1 + epochs.length);
const runway = FEE * BigInt(Math.max(lastDay, 1) * RUNWAY_DAYS);
console.log(`\nbacklog   ${epochs.length} closed epochs → genesis + ${epochs.length} anchor txs = ${erg(needNow)}`);
console.log(`rate      ${lastDay} epochs in the last 24h → ${erg(FEE * BigInt(lastDay))}/day (cap 144/day = ${erg(FEE * 144n)})`);
console.log(`suggest   fund ${erg(needNow + runway)} (backlog + ${RUNWAY_DAYS} days at the current rate)\n`);
line(balance !== null && balance >= needNow, "wallet covers genesis + backlog", balance === null ? "balance unknown" : `holds ${erg(balance)}`);

console.log(problems.length ? `\nNOT READY: ${problems.join("; ")}` : `\nREADY — set RNG_ANCHOR_NETWORK=${network} and RNG_ANCHOR_NODE_URL=${nodes[0]} to switch`);
process.exit(problems.length ? 1 : 0);
