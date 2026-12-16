import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

/**
 * Epoch log: every draw (and every chain element a crash burned) is a leaf, in the
 * order it was revealed. An epoch closes the leaves since the previous epoch into a
 * Merkle root and chains it to the previous epoch's root:
 *
 *   leaf (draw)  = sha256("ergo-rng:draw:v1|" requestId "|" purpose "|" sha256(clientSeed) "|" seedHex "|" anchorHex "|" index)
 *   leaf (skip)  = sha256("ergo-rng:skip:v1|" anchorHex "|" index "|" elementHex)
 *   node         = sha256(0x01 ‖ left ‖ right)        (an odd last node is carried up unchanged)
 *   epoch root   = sha256("ergo-rng:epoch:v1|" epoch "|" prevRootHex "|" leavesRootHex "|" leafCount "|" closedAt)
 *
 * Epoch 1's prevRootHex is GENESIS_ROOT_HEX. Roots are anchored on Ergo (see anchor/),
 * so once an epoch is anchored no draw in it can be dropped, reordered or added.
 * Because chain elements are revealed one index at a time (downwards), the leaves of a
 * chain must cover consecutive indices: a draw the operator ran and hid leaves a gap.
 */
export const GENESIS_ROOT_HEX = sha256Hex("ergo-rng:genesis:v1");

export interface DrawLeaf {
  kind: "draw";
  requestId: string;
  purpose: string;
  clientSeed: string | null;
  seedHex: string;
  anchorHex: string | null;
  index: number | null;
  at: string;
}

export interface SkipLeaf {
  kind: "skip";
  anchorHex: string;
  index: number;
  elementHex: string;
  at: string;
}

export type EpochLeaf = DrawLeaf | SkipLeaf;

export interface EpochHeader {
  epoch: number;
  prevRootHex: string;
  leavesRootHex: string;
  leafCount: number;
  closedAt: string;
  rootHex: string;
}

export interface EpochRecord extends EpochHeader {
  leaves: EpochLeaf[];
}

export type ProofStep = { side: "L" | "R"; hashHex: string };

export interface InclusionProof {
  epoch: number;
  leafIndex: number;
  leafHex: string;
  path: ProofStep[];
  header: EpochHeader;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function leafHash(leaf: EpochLeaf): string {
  if (leaf.kind === "skip") {
    return sha256Hex(`ergo-rng:skip:v1|${leaf.anchorHex}|${leaf.index}|${leaf.elementHex}`);
  }
  const clientSeedHash = leaf.clientSeed === null ? "" : sha256Hex(leaf.clientSeed);
  return sha256Hex(
    `ergo-rng:draw:v1|${leaf.requestId}|${leaf.purpose}|${clientSeedHash}|${leaf.seedHex}|${leaf.anchorHex ?? ""}|${leaf.index ?? ""}`
  );
}

function nodeHash(leftHex: string, rightHex: string): string {
  return sha256Hex(Buffer.from(`01${leftHex}${rightHex}`, "hex"));
}

export function merkleRoot(leafHexes: string[]): string {
  if (leafHexes.length === 0) throw new Error("an epoch needs at least one leaf");
  let level = leafHexes;
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i]);
    }
    level = next;
  }
  return level[0];
}

export function merklePath(leafHexes: string[], leafIndex: number): ProofStep[] {
  const path: ProofStep[] = [];
  let level = leafHexes;
  let index = leafIndex;
  while (level.length > 1) {
    const sibling = index % 2 === 0 ? index + 1 : index - 1;
    if (sibling < level.length) {
      path.push({ side: index % 2 === 0 ? "R" : "L", hashHex: level[sibling] });
    }
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? nodeHash(level[i], level[i + 1]) : level[i]);
    }
    level = next;
    index = Math.floor(index / 2);
  }
  return path;
}

export function rootFromPath(leafHex: string, path: ProofStep[]): string {
  return path.reduce((h, step) => (step.side === "R" ? nodeHash(h, step.hashHex) : nodeHash(step.hashHex, h)), leafHex);
}

export function epochRootHex(h: Omit<EpochHeader, "rootHex">): string {
  return sha256Hex(`ergo-rng:epoch:v1|${h.epoch}|${h.prevRootHex}|${h.leavesRootHex}|${h.leafCount}|${h.closedAt}`);
}

/**
 * Chain leaves must reveal consecutive indices (each chain walks down from length-1).
 * Returns the first problem, or null. `before` is the last chain leaf of earlier epochs.
 */
export function chainGap(leaves: EpochLeaf[], before?: { anchorHex: string; index: number }): string | null {
  let last = before;
  for (const leaf of leaves) {
    if (leaf.anchorHex === null || leaf.index === null) continue;
    if (last && last.anchorHex === leaf.anchorHex && leaf.index !== last.index - 1) {
      return `chain ${leaf.anchorHex.slice(0, 12)}…: index ${leaf.index} follows ${last.index}`;
    }
    last = { anchorHex: leaf.anchorHex, index: leaf.index };
  }
  return null;
}

/**
 * Persists leaves (`leaves.jsonl`) as they happen and closed epochs (`epochs.jsonl`).
 * Leaves after the last closed epoch are the open epoch.
 */
export class EpochLog {
  private epochs: EpochRecord[] = [];
  private open: EpochLeaf[] = [];
  private readonly byRequest = new Map<string, number>();

  constructor(private readonly dir: string) {
    this.epochs = this.readLines<EpochRecord>("epochs.jsonl");
    const closedLeaves = this.epochs.reduce((n, e) => n + e.leafCount, 0);
    this.open = this.readLines<EpochLeaf>("leaves.jsonl").slice(closedLeaves);
    for (const epoch of this.epochs) {
      for (const leaf of epoch.leaves) if (leaf.kind === "draw") this.byRequest.set(leaf.requestId, epoch.epoch);
    }
  }

  private readLines<T>(name: string): T[] {
    const p = join(this.dir, name);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as T);
  }

  append(leaf: EpochLeaf): void {
    appendFileSync(join(this.dir, "leaves.jsonl"), `${JSON.stringify(leaf)}\n`);
    this.open.push(leaf);
  }

  /** Last chain leaf ever recorded (closed or open), to detect burned elements on boot. */
  lastChainLeaf(): { anchorHex: string; index: number } | null {
    const all = [...this.epochs.flatMap((e) => e.leaves), ...this.open];
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const leaf = all[i];
      if (leaf.anchorHex !== null && leaf.index !== null) return { anchorHex: leaf.anchorHex, index: leaf.index };
    }
    return null;
  }

  get pendingCount(): number {
    return this.open.length;
  }

  /** Close the open leaves into the next epoch; null when there is nothing to close. */
  close(now = new Date()): EpochRecord | null {
    if (this.open.length === 0) return null;
    const leaves = this.open;
    const prev = this.epochs[this.epochs.length - 1];
    const draft = {
      epoch: (prev?.epoch ?? 0) + 1,
      prevRootHex: prev?.rootHex ?? GENESIS_ROOT_HEX,
      leavesRootHex: merkleRoot(leaves.map(leafHash)),
      leafCount: leaves.length,
      closedAt: now.toISOString()
    };
    const record: EpochRecord = { ...draft, rootHex: epochRootHex(draft), leaves };
    appendFileSync(join(this.dir, "epochs.jsonl"), `${JSON.stringify(record)}\n`);
    this.epochs.push(record);
    this.open = [];
    for (const leaf of leaves) if (leaf.kind === "draw") this.byRequest.set(leaf.requestId, record.epoch);
    return record;
  }

  list(limit = 25): EpochHeader[] {
    return this.epochs.slice(-limit).reverse().map(headerOf);
  }

  get(epoch: number): EpochRecord | null {
    return this.epochs[epoch - 1] ?? null;
  }

  latest(): EpochRecord | null {
    return this.epochs[this.epochs.length - 1] ?? null;
  }

  /** Where a draw sits: its closed epoch + Merkle path, or "open" if not closed yet. */
  inclusion(requestId: string): InclusionProof | "open" | null {
    const epochNo = this.byRequest.get(requestId);
    if (epochNo === undefined) {
      return this.open.some((l) => l.kind === "draw" && l.requestId === requestId) ? "open" : null;
    }
    const epoch = this.epochs[epochNo - 1];
    const hashes = epoch.leaves.map(leafHash);
    const leafIndex = epoch.leaves.findIndex((l) => l.kind === "draw" && l.requestId === requestId);
    return { epoch: epochNo, leafIndex, leafHex: hashes[leafIndex], path: merklePath(hashes, leafIndex), header: headerOf(epoch) };
  }
}

export function headerOf(e: EpochRecord): EpochHeader {
  const { leaves: _leaves, ...header } = e;
  return header;
}
