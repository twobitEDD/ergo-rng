import { createHash, randomBytes } from "node:crypto";

/**
 * Hash-chain commit-reveal for dev mode.
 *
 * At boot we generate a random terminal secret and hash it CHAIN_LENGTH times.
 * The final hash is the public anchor, published at GET /v1/rng/chain.
 * Draw n reveals chain element (anchorIndex - n); verifiers check that
 * sha256(revealed element) equals the previously revealed element (or the anchor
 * for the first draw). Because every element commits to the next via preimage
 * resistance, the service cannot grind entropy for a draw after the anchor is
 * published.
 */
export interface ChainReveal {
  index: number;
  elementHex: string;
  prevHex: string;
  anchorHex: string;
  /** Hashing the element (chainLength - index) times reproduces anchorHex. */
  chainLength: number;
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export class HashChain {
  private readonly elements: string[];
  private cursor: number;

  constructor(length = 100_000, terminalSecretHex?: string, cursor?: number) {
    const terminal = terminalSecretHex ?? randomBytes(32).toString("hex");
    const elements: string[] = [terminal];
    for (let i = 1; i <= length; i += 1) {
      elements.push(sha256Hex(Buffer.from(elements[i - 1], "hex")));
    }
    // elements[length] is the anchor; reveals walk backwards from length-1.
    this.elements = elements;
    this.cursor = cursor ?? length - 1;
  }

  get length(): number {
    return this.elements.length - 1;
  }

  /** Next index to reveal (-1 when exhausted). */
  get cursorIndex(): number {
    return this.cursor;
  }

  get anchorHex(): string {
    return this.elements[this.elements.length - 1];
  }

  get remaining(): number {
    return this.cursor + 1;
  }

  /** Element at `index` — only for indices already revealed or burned (index > cursor). */
  elementAt(index: number): string {
    if (index <= this.cursor || index >= this.length) throw new Error(`element ${index} is not revealed`);
    return this.elements[index];
  }

  next(): ChainReveal {
    if (this.cursor < 0) {
      throw new Error("hash chain exhausted; restart service to rotate the chain");
    }
    const index = this.cursor;
    const elementHex = this.elements[index];
    const prevHex = this.elements[index + 1];
    this.cursor -= 1;
    return { index, elementHex, prevHex, anchorHex: this.anchorHex, chainLength: this.length };
  }
}

/** True when hashing `elementHex` (chainLength - index) times reaches `anchorHex`. */
export function verifyChainAnchor(reveal: Pick<ChainReveal, "index" | "elementHex" | "anchorHex" | "chainLength">): boolean {
  let h = reveal.elementHex.toLowerCase();
  for (let i = reveal.index; i < reveal.chainLength; i += 1) {
    h = sha256Hex(Buffer.from(h, "hex"));
  }
  return h === reveal.anchorHex.toLowerCase();
}

export function verifyChainLink(elementHex: string, prevHex: string): boolean {
  return sha256Hex(Buffer.from(elementHex, "hex")) === prevHex.toLowerCase();
}
