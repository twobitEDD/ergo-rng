import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { HashChain } from "./hashChain.js";

/**
 * Durable dev-mode state (RNG_STATE_DIR), so a restart continues the same chain
 * instead of publishing a new anchor and re-revealing from the top.
 *
 *   chain.json      terminal secret + length (SECRET — mode 0600; never served)
 *   cursor.json     next index to reveal; written BEFORE an element is used, so a
 *                   crash can skip an element but never reveal one twice
 *   anchors.jsonl   every anchor this service has published (public, append-only)
 *   requests.jsonl  every finalized draw record (public, append-only)
 */
export interface AnchorEntry {
  anchorHex: string;
  length: number;
  createdAt: string;
}

interface ChainFile {
  terminalSecretHex: string;
  length: number;
  anchorHex: string;
  createdAt: string;
}

export class ChainStore {
  constructor(private readonly dir: string, private readonly chainLength = 100_000) {
    mkdirSync(dir, { recursive: true });
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private writeAtomic(name: string, body: string, mode?: number): void {
    const tmp = this.path(`${name}.tmp`);
    writeFileSync(tmp, body, mode ? { mode } : undefined);
    renameSync(tmp, this.path(name));
  }

  /** Resume the persisted chain, or start (and record) a new one. */
  loadOrCreate(): HashChain {
    const chainPath = this.path("chain.json");
    if (existsSync(chainPath)) {
      const saved = JSON.parse(readFileSync(chainPath, "utf8")) as ChainFile;
      const cursor = this.readCursor(saved.anchorHex);
      const chain = new HashChain(saved.length, saved.terminalSecretHex, cursor ?? undefined);
      if (chain.anchorHex !== saved.anchorHex) {
        throw new Error("persisted chain does not reproduce its anchor — refusing to start");
      }
      if (chain.remaining > 0) return chain;
    }
    return this.rotate();
  }

  /** Start a new chain (first boot, or the previous one is exhausted). */
  rotate(): HashChain {
    const terminalSecretHex = randomBytes(32).toString("hex");
    const chain = new HashChain(this.chainLength, terminalSecretHex);
    const createdAt = new Date().toISOString();
    const file: ChainFile = { terminalSecretHex, length: this.chainLength, anchorHex: chain.anchorHex, createdAt };
    this.writeAtomic("chain.json", JSON.stringify(file), 0o600);
    this.saveCursor(chain);
    const entry: AnchorEntry = { anchorHex: chain.anchorHex, length: this.chainLength, createdAt };
    appendFileSync(this.path("anchors.jsonl"), `${JSON.stringify(entry)}\n`);
    return chain;
  }

  saveCursor(chain: HashChain): void {
    this.writeAtomic("cursor.json", JSON.stringify({ anchorHex: chain.anchorHex, cursor: chain.cursorIndex }));
  }

  private readCursor(anchorHex: string): number | null {
    const p = this.path("cursor.json");
    if (!existsSync(p)) return null;
    const saved = JSON.parse(readFileSync(p, "utf8")) as { anchorHex: string; cursor: number };
    return saved.anchorHex === anchorHex ? saved.cursor : null;
  }

  anchors(): AnchorEntry[] {
    return this.readLines<AnchorEntry>("anchors.jsonl");
  }

  appendRecord(record: object): void {
    appendFileSync(this.path("requests.jsonl"), `${JSON.stringify(record)}\n`);
  }

  /** Last persisted copy of a record (records are appended as they finalize). */
  findRecord<T extends { requestId: string }>(requestId: string): T | null {
    let found: T | null = null;
    for (const row of this.readLines<T>("requests.jsonl")) {
      if (row.requestId === requestId) found = row;
    }
    return found;
  }

  records<T>(): T[] {
    return this.readLines<T>("requests.jsonl");
  }

  private readLines<T>(name: string): T[] {
    const p = this.path(name);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as T);
  }
}
