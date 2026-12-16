import { createHash } from "node:crypto";

/**
 * Independent verification of an ergo-games-rng draw. Recomputes everything from the proof;
 * trusts nothing the server says about itself. Scheme "ergo-vrf-oracle/entropy-mix-v1":
 *
 *   finalSeed = sha256(entropyDomainTag ‖ roundId ‖ concat(operatorId ‖ entropyHex) sorted by operatorId)
 *   values    = rejection-sampled 48-bit windows of sha256(seedHex + ":" + counter), into [min, max]
 *   chain     = sha256(element) == prev, and hashing element (chainLength − index) times == anchor
 *   domainTag = "co2t-rng:v1:" + purpose + ":" + (sha256(clientSeed) | "no-client-seed")
 */
export interface DrawProof {
  scheme: string;
  roundId: string;
  entropyDomainTag: string;
  contributions: Array<{ operatorId: string; entropyHex: string }>;
  chain?: { index: number; elementHex: string; prevHex: string; anchorHex: string; chainLength: number };
  block?: { rule: "latest" | "next"; height: number; headerId: string; timestamp?: number; afterHeight?: number };
}

export interface DrawRecord {
  requestId: string;
  mode: string;
  status: string;
  purpose: string;
  clientSeed?: string;
  count: number;
  min: number;
  max: number;
  values?: number[];
  seedHex?: string;
  roundId: string;
  proof?: DrawProof;
}

export interface LocalVerifyResult {
  ok: boolean;
  checks: {
    domainTagMatches: boolean;
    seedMatches: boolean;
    valuesMatch: boolean;
    /** null when the draw has no hash-chain reveal (oracle mode). */
    chainLinkValid: boolean | null;
    chainAnchorValid: boolean | null;
    /** The anchor is one you trust (from GET /v1/rng/anchors or an on-chain epoch); null if you passed none. */
    anchorTrusted: boolean | null;
    /** The "ergo-block" contribution equals proof.block.headerId; null when no block was mixed in. */
    blockMixed: boolean | null;
  };
  /** Things a person still has to check by hand (e.g. look the block up on an explorer). */
  manualChecks: string[];
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function domainTag(purpose: string, clientSeed: string | undefined): string {
  const seed = clientSeed?.trim().slice(0, 128);
  return `co2t-rng:v1:${purpose}:${seed ? sha256Hex(seed) : "no-client-seed"}`;
}

export function mixFinalSeedHex(tag: string, roundId: string, contributions: DrawProof["contributions"]): string {
  const h = createHash("sha256");
  h.update(tag);
  h.update(roundId);
  for (const c of [...contributions].sort((a, b) => a.operatorId.localeCompare(b.operatorId))) {
    h.update(c.operatorId);
    h.update(c.entropyHex.toLowerCase());
  }
  return h.digest("hex");
}

export function deriveValues(seedHex: string, count: number, min: number, max: number): number[] {
  const range = max - min + 1;
  const SPACE = 2 ** 48;
  const limit = SPACE - (SPACE % range);
  const values: number[] = [];
  let counter = 0;
  let buf = Buffer.alloc(0);
  let off = 0;
  while (values.length < count) {
    if (off + 6 > buf.length) {
      buf = sha256(`${seedHex.toLowerCase()}:${counter}`);
      counter += 1;
      off = 0;
    }
    const candidate = buf.readUIntBE(off, 6);
    off += 6;
    if (candidate < limit) values.push(min + (candidate % range));
  }
  return values;
}

export function verifyDraw(draw: DrawRecord, opts: { trustedAnchors?: string[] } = {}): LocalVerifyResult {
  const p = draw.proof;
  const manualChecks: string[] = [];
  if (!p || !draw.seedHex || !draw.values) {
    return {
      ok: false,
      checks: { domainTagMatches: false, seedMatches: false, valuesMatch: false, chainLinkValid: null, chainAnchorValid: null, anchorTrusted: null, blockMixed: null },
      manualChecks: ["draw is not finalized"]
    };
  }
  const domainTagMatches = p.entropyDomainTag === domainTag(draw.purpose, draw.clientSeed);
  const seedMatches = mixFinalSeedHex(p.entropyDomainTag, p.roundId, p.contributions) === draw.seedHex.toLowerCase();
  const recomputed = deriveValues(draw.seedHex, draw.count, draw.min, draw.max);
  const valuesMatch = recomputed.length === draw.values.length && recomputed.every((v, i) => v === draw.values![i]);

  let chainLinkValid: boolean | null = null;
  let chainAnchorValid: boolean | null = null;
  let anchorTrusted: boolean | null = null;
  if (p.chain) {
    const c = p.chain;
    chainLinkValid = sha256Hex(Buffer.from(c.elementHex, "hex")) === c.prevHex.toLowerCase();
    let h = c.elementHex.toLowerCase();
    for (let i = c.index; i < c.chainLength; i += 1) h = sha256Hex(Buffer.from(h, "hex"));
    chainAnchorValid = h === c.anchorHex.toLowerCase();
    const chainEntropy = p.contributions.find((x) => x.operatorId === "dev-chain-operator");
    if (chainEntropy && chainEntropy.entropyHex.toLowerCase() !== c.elementHex.toLowerCase()) chainLinkValid = false;
    if (opts.trustedAnchors) anchorTrusted = opts.trustedAnchors.map((a) => a.toLowerCase()).includes(c.anchorHex.toLowerCase());
    else manualChecks.push(`confirm anchor ${c.anchorHex} is listed at GET /v1/rng/anchors (or anchored on chain)`);
  }
  let blockMixed: boolean | null = null;
  if (p.block) {
    const b = p.contributions.find((x) => x.operatorId === "ergo-block");
    blockMixed = Boolean(b && b.entropyHex.toLowerCase() === p.block.headerId.toLowerCase());
    manualChecks.push(`look up Ergo block ${p.block.headerId} on an explorer: it must exist at height ${p.block.height}`);
  }
  const ok =
    domainTagMatches && seedMatches && valuesMatch && chainLinkValid !== false && chainAnchorValid !== false && anchorTrusted !== false && blockMixed !== false;
  return { ok, checks: { domainTagMatches, seedMatches, valuesMatch, chainLinkValid, chainAnchorValid, anchorTrusted, blockMixed }, manualChecks };
}
