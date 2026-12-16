#!/usr/bin/env node
/**
 * Independent check of ergo-rng epochs against the Ergo chain. Zero dependencies (Node 20+).
 *
 *   node scripts/verify-epochs.mjs --rng https://ergo.games/api/rng [--node http://213.239.193.208:9052]
 *                                  [--from 1] [--to <last>] [--request <requestId>]
 *
 * --rng is either the service (…/v1/rng is appended to bare hosts) or the ERGO.games proxy (/api/rng).
 * --node defaults to the node the service names; pass your own to avoid trusting it.
 *
 * For every epoch in range it recomputes each leaf, the Merkle root and the epoch root, checks the
 * link to the previous epoch, checks the chain indices are consecutive (no hidden draw), and finds
 * the box on chain holding the anchor NFT with R5 = epoch: its R4 must be the root and R6 the
 * previous root, inside the published contract. With --request it also walks the draw's Merkle path.
 */
import { createHash } from "node:crypto";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), [])
);
if (!args.rng) {
  console.error("usage: verify-epochs.mjs --rng <url> [--node <url>] [--from n] [--to n] [--request id]");
  process.exit(2);
}
const rngBase = /\/(api\/rng|v1\/rng)\/?$/.test(args.rng) ? args.rng.replace(/\/+$/, "") : `${args.rng.replace(/\/+$/, "")}/v1/rng`;

const sha256 = (input) => createHash("sha256").update(input).digest("hex");
const nodeHash = (l, r) => sha256(Buffer.from(`01${l}${r}`, "hex"));
const GENESIS = sha256("ergo-rng:genesis:v1");

function leafHash(leaf) {
  if (leaf.kind === "skip") return sha256(`ergo-rng:skip:v1|${leaf.anchorHex}|${leaf.index}|${leaf.elementHex}`);
  const cs = leaf.clientSeed === null ? "" : sha256(leaf.clientSeed);
  return sha256(`ergo-rng:draw:v1|${leaf.requestId}|${leaf.purpose}|${cs}|${leaf.seedHex}|${leaf.anchorHex ?? ""}|${leaf.index ?? ""}`);
}

function merkleRoot(level) {
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

const rootReg = (s) => (s?.toLowerCase().match(/^0e20([0-9a-f]{64})$/) ?? [])[1] ?? null;
function epochReg(s) {
  if (!s || !/^05/.test(s)) return null;
  let v = 0n;
  let shift = 0n;
  for (const b of Buffer.from(s.slice(2), "hex")) {
    v |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
  }
  return Number((v >> 1n) ^ -(v & 1n));
}

async function getJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json();
}

let failed = 0;
function check(label, ok, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

const anchor = await getJson(`${rngBase}/anchor`);
if (!anchor.enabled || !anchor.nftTokenId) {
  console.log("anchoring is not enabled on this service");
  process.exit(1);
}
const node = (args.node ?? anchor.nodeUrl).replace(/\/+$/, "");
console.log(`service ${rngBase}\nnode    ${node}\nnetwork ${anchor.network} · NFT ${anchor.nftTokenId}\n`);

// Every box that ever held the anchor NFT, by epoch.
const onChain = new Map();
for (let offset = 0; ; offset += 100) {
  const page = await getJson(`${node}/blockchain/box/byTokenId/${anchor.nftTokenId}?offset=${offset}&limit=100`);
  const items = Array.isArray(page) ? page : page.items ?? [];
  for (const b of items) {
    const epoch = epochReg(b.additionalRegisters?.R5);
    if (onChain.has(epoch)) check(`only one box for epoch ${epoch}`, false, `${onChain.get(epoch).boxId} and ${b.boxId}`);
    onChain.set(epoch, b);
  }
  if (items.length < 100) break;
}

const genesis = onChain.get(0);
check("genesis box holds the genesis root inside the published contract",
  Boolean(genesis) && rootReg(genesis.additionalRegisters.R4) === GENESIS && genesis.ergoTree === anchor.contract.ergoTreeHex);
if (genesis) {
  const tx = await getJson(`${node}/blockchain/transaction/byId/${genesis.transactionId}`);
  check("anchor NFT was minted by the genesis transaction (id = its first input)", tx.inputs?.[0]?.boxId === anchor.nftTokenId);
}

const list = await getJson(`${rngBase}/epochs?limit=1`);
const last = list.epochs?.[0]?.epoch ?? 0;
const from = Number(args.from ?? 1);
const to = Math.min(Number(args.to ?? last), last);
let prevRoot = from === 1 ? GENESIS : (await getJson(`${rngBase}/epochs/${from - 1}`)).rootHex;
let lastChain = null;

for (let n = from; n <= to; n += 1) {
  const e = await getJson(`${rngBase}/epochs/${n}`);
  const leaves = e.leaves.map(leafHash);
  const leavesOk = leaves.every((h, i) => h === e.leaves[i].leafHex) && merkleRoot(leaves) === e.leavesRootHex && leaves.length === e.leafCount;
  const root = sha256(`ergo-rng:epoch:v1|${e.epoch}|${e.prevRootHex}|${e.leavesRootHex}|${e.leafCount}|${e.closedAt}`);
  let gap = null;
  for (const leaf of e.leaves) {
    if (leaf.anchorHex === null || leaf.index === null) continue;
    if (lastChain && lastChain.anchorHex === leaf.anchorHex && leaf.index !== lastChain.index - 1) gap = `index ${leaf.index} after ${lastChain.index}`;
    lastChain = { anchorHex: leaf.anchorHex, index: leaf.index };
  }
  const box = onChain.get(n);
  const boxOk =
    Boolean(box) &&
    box.ergoTree === anchor.contract.ergoTreeHex &&
    rootReg(box.additionalRegisters.R4) === root &&
    rootReg(box.additionalRegisters.R6) === prevRoot;
  const where = box ? (box.inclusionHeight ? `height ${box.inclusionHeight}` : "unconfirmed") : "not on chain yet";
  check(`epoch ${n}: ${e.leafCount} leaves, root recomputes, links to ${n === 1 ? "genesis" : `epoch ${n - 1}`}`,
    leavesOk && root === e.rootHex && e.prevRootHex === prevRoot);
  check(`epoch ${n}: chain indices consecutive (no hidden draw)`, gap === null, gap ?? "");
  check(`epoch ${n}: anchored on chain`, boxOk, box ? `${where}, box ${box.boxId}` : where);
  prevRoot = root;
}

if (args.request) {
  const inc = await getJson(`${rngBase}/requests/${args.request}/inclusion`);
  if (inc.status !== "closed") {
    check(`draw ${args.request} is in a closed epoch`, false, "its epoch has not closed yet");
  } else {
    const e = await getJson(`${rngBase}/epochs/${inc.epoch}`);
    const leaf = e.leaves[inc.leafIndex];
    const walked = inc.path.reduce((h, s) => (s.side === "R" ? nodeHash(h, s.hashHex) : nodeHash(s.hashHex, h)), leafHash(leaf));
    check(`draw is leaf ${inc.leafIndex} of epoch ${inc.epoch} (Merkle path → leaves root)`,
      leaf.requestId === args.request && walked === e.leavesRootHex);
    const box = onChain.get(inc.epoch);
    check(`epoch ${inc.epoch} root is on chain`, Boolean(box) && rootReg(box.additionalRegisters.R4) === e.rootHex);
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
