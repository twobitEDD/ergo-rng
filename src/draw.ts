import { createHash } from "node:crypto";

/**
 * Deterministic uniform integer derivation from a 32-byte seed.
 *
 * Expands the seed into a byte stream via sha256(seedHex || ":" || counter) and
 * uses rejection sampling on 6-byte windows so values in [min, max] are unbiased.
 * Fully recomputable by any verifier from (seedHex, count, min, max).
 */
export function deriveValues(
  seedHex: string,
  count: number,
  min: number,
  max: number
): number[] {
  if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) {
    throw new Error("seedHex must be a 32-byte hex string");
  }
  if (!Number.isInteger(count) || count < 1 || count > 256) {
    throw new Error("count must be an integer between 1 and 256");
  }
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
    throw new Error("min/max must be integers with min <= max");
  }
  const range = max - min + 1;
  const values: number[] = [];
  let counter = 0;
  let buffer = Buffer.alloc(0);
  let offset = 0;

  const refill = (): void => {
    buffer = createHash("sha256").update(`${seedHex.toLowerCase()}:${counter}`).digest();
    counter += 1;
    offset = 0;
  };

  // 6 bytes -> 48-bit integers, safely within Number precision.
  const WINDOW = 6;
  const SPACE = 2 ** 48;
  const limit = SPACE - (SPACE % range);

  while (values.length < count) {
    if (offset + WINDOW > buffer.length) {
      refill();
    }
    const candidate = buffer.readUIntBE(offset, WINDOW);
    offset += WINDOW;
    if (candidate < limit) {
      values.push(min + (candidate % range));
    }
  }
  return values;
}
