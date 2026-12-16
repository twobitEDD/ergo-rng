import { readFileSync } from "node:fs";
import { compile } from "@fleet-sdk/compiler";
import { blake2b256, hex } from "@fleet-sdk/crypto";

// Like contract.ts: works from src/ (tests) and dist/src/ (built).
const URLS = [new URL("../../../contracts/RngConsumer.es", import.meta.url), new URL("../../contracts/RngConsumer.es", import.meta.url)];

function template(): string {
  for (const u of URLS) {
    try {
      return readFileSync(u, "utf8");
    } catch {
      /* try the next path */
    }
  }
  throw new Error("contracts/RngConsumer.es not found");
}

/** Compile the consumer contract for one ergo-games-rng anchor (its NFT id, 32-byte hex). */
export function compileConsumerContract(anchorNftHex: string): { source: string; ergoTreeHex: string } {
  if (!/^[0-9a-f]{64}$/i.test(anchorNftHex)) throw new Error("anchor NFT id must be 32-byte hex");
  const source = template().replaceAll("$ANCHOR_NFT", anchorNftHex.toLowerCase());
  return { source, ergoTreeHex: compile(source).toHex() };
}

/** The seed a settled consumer box must carry: blake2b256(epochRoot ‖ consumerBoxId). */
export function consumerSeedHex(epochRootHex: string, consumerBoxIdHex: string): string {
  return hex.encode(blake2b256(hex.decode(epochRootHex + consumerBoxIdHex)));
}
