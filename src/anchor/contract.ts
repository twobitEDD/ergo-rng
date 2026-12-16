import { readFileSync } from "node:fs";
import { compile } from "@fleet-sdk/compiler";
import { SByte, SColl, SLong } from "@fleet-sdk/serializer";
import { hex } from "@fleet-sdk/crypto";

// dist/src/anchor/contract.js and src/anchor/contract.ts both sit three levels under the repo root.
const CONTRACT_URL = new URL("../../../contracts/RngEpochAnchor.es", import.meta.url);
const CONTRACT_URL_SRC = new URL("../../contracts/RngEpochAnchor.es", import.meta.url);

export interface AnchorContract {
  source: string;
  ergoTreeHex: string;
}

function template(): string {
  try {
    return readFileSync(CONTRACT_URL, "utf8");
  } catch {
    return readFileSync(CONTRACT_URL_SRC, "utf8");
  }
}

/** Compile the anchor contract for one operator key (33-byte compressed point, hex). */
export function compileAnchorContract(operatorPkHex: string): AnchorContract {
  if (!/^0[23][0-9a-f]{64}$/i.test(operatorPkHex)) throw new Error("operator key must be a compressed point");
  const source = template().replace("$OPERATOR_PK", operatorPkHex.toLowerCase());
  return { source, ergoTreeHex: compile(source).toHex() };
}

export function rootRegister(rootHex: string): string {
  return SColl(SByte, hex.decode(rootHex)).toHex();
}

export function epochRegister(epoch: number): string {
  return SLong(BigInt(epoch)).toHex();
}

/** R4 / R6 value: "0e20" + 32 bytes. */
export function parseRootRegister(serialized: string | undefined): string | null {
  const m = serialized?.toLowerCase().match(/^0e20([0-9a-f]{64})$/);
  return m ? m[1] : null;
}

/** R5 value: "05" + zigzag VLQ Long. */
export function parseEpochRegister(serialized: string | undefined): number | null {
  if (!serialized || !/^05[0-9a-f]+$/i.test(serialized)) return null;
  const bytes = Buffer.from(serialized.slice(2), "hex");
  let value = 0n;
  let shift = 0n;
  for (const b of bytes) {
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  const decoded = (value >> 1n) ^ -(value & 1n);
  return Number(decoded);
}
