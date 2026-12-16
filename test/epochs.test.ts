import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EpochLog,
  GENESIS_ROOT_HEX,
  chainGap,
  epochRootHex,
  leafHash,
  merklePath,
  merkleRoot,
  rootFromPath,
  sha256Hex
} from "../src/epochs.js";
import { RngService } from "../src/rngService.js";

const dir = () => mkdtempSync(join(tmpdir(), "rng-epochs-"));
const svc = (stateDir: string) =>
  new RngService({ mode: "dev", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000, stateDir });

describe("merkle", () => {
  it("every leaf's path reproduces the root for sizes 1..17", () => {
    for (let n = 1; n <= 17; n += 1) {
      const leaves = Array.from({ length: n }, (_, i) => sha256Hex(`leaf${i}`));
      const root = merkleRoot(leaves);
      for (let i = 0; i < n; i += 1) expect(rootFromPath(leaves[i], merklePath(leaves, i))).toBe(root);
    }
  });
});

describe("epoch log", () => {
  it("closes draws into chained epochs with inclusion proofs, and survives a restart", async () => {
    const d = dir();
    const service = svc(d);
    const a = await service.draw({ purpose: "test", clientSeed: "x" });
    const b = await service.draw({ purpose: "test" });
    expect(service.epochs!.inclusion(a.requestId)).toBe("open");
    const e1 = service.epochs!.close()!;
    expect(e1.epoch).toBe(1);
    expect(e1.prevRootHex).toBe(GENESIS_ROOT_HEX);
    expect(e1.leafCount).toBe(2);
    expect(service.epochs!.close()).toBeNull();

    const c = await service.draw({ purpose: "test" });
    const e2 = service.epochs!.close()!;
    expect(e2.prevRootHex).toBe(e1.rootHex);
    expect(chainGap([...e1.leaves, ...e2.leaves])).toBeNull();

    const reloaded = new EpochLog(d);
    for (const id of [a.requestId, b.requestId, c.requestId]) {
      const proof = reloaded.inclusion(id);
      if (proof === "open" || proof === null) throw new Error("expected closed");
      const epoch = reloaded.get(proof.epoch)!;
      expect(rootFromPath(proof.leafHex, proof.path)).toBe(epoch.leavesRootHex);
      const { rootHex, leaves: _l, ...draft } = epoch;
      expect(epochRootHex(draft)).toBe(rootHex);
      expect(leafHash(epoch.leaves[proof.leafIndex])).toBe(proof.leafHex);
    }
  });

  it("a hidden draw leaves a gap", async () => {
    const service = svc(dir());
    await service.draw({});
    await service.draw({});
    const leaves = service.epochs!.close()!.leaves;
    expect(chainGap([leaves[0]])).toBeNull();
    const hidden = [leaves[0], { ...leaves[1], index: (leaves[1] as { index: number }).index - 1 }];
    expect(chainGap(hidden as typeof leaves)).toMatch(/follows/);
  });

  it("backfills draws made before epochs existed and publishes burned elements as skips", async () => {
    const d = dir();
    const first = svc(d);
    await first.draw({});
    await first.draw({});
    // Pre-epoch state: no leaf log yet.
    writeFileSync(join(d, "leaves.jsonl"), "");
    // A crash after the cursor advanced but before the record was written burns one element.
    const cursor = JSON.parse(readFileSync(join(d, "cursor.json"), "utf8"));
    writeFileSync(join(d, "cursor.json"), JSON.stringify({ ...cursor, cursor: cursor.cursor - 1 }));

    const second = svc(d);
    await second.draw({});
    const leaves = second.epochs!.close()!.leaves;
    expect(leaves.map((l) => l.kind)).toEqual(["draw", "draw", "skip", "draw"]);
    expect(chainGap(leaves)).toBeNull();
    const skip = leaves[2] as { elementHex: string; index: number };
    const before = leaves[1] as { index: number };
    expect(skip.index).toBe(before.index - 1);
    // The burned element links into the chain like any reveal.
    const after = (await second.getRequest((leaves[3] as { requestId: string }).requestId))!.proof!.chain!;
    expect(sha256Hex(Buffer.from(after.elementHex, "hex"))).toBe(skip.elementHex);
  });
});
