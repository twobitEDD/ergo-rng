import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainGap } from "../src/epochs.js";
import { RngService } from "../src/rngService.js";

// Chain rollover: a chain holds 100k draws (the live chain will run out one day). When it runs out the
// service rotates to a new chain. Prove that path with a 3-element chain: old draws still verify, the
// new anchor is published, the epoch log stays gap-free, and a restart continues the new chain.
const svc = (stateDir: string) =>
  new RngService({
    mode: "chain",
    devOperatorSecret: "s",
    oracleMaxSubmissions: 2,
    oracleTimeoutMs: 1000,
    stateDir,
    chainLength: 3
  });

describe("hash chain rollover", () => {
  it("rotates when exhausted, keeps every draw verifiable, and resumes after a restart", async () => {
    const d = mkdtempSync(join(tmpdir(), "rng-rotate-"));
    const first = svc(d);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await first.draw({ purpose: "test", clientSeed: `r${i}` })).requestId);

    const anchors = readFileSync(join(d, "anchors.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(anchors).toHaveLength(2);
    expect(anchors[0].anchorHex).not.toBe(anchors[1].anchorHex);

    // Restart mid second chain: no new anchor, the cursor carries on.
    const second = svc(d);
    for (let i = 5; i < 7; i += 1) ids.push((await second.draw({ purpose: "test", clientSeed: `r${i}` })).requestId);
    const after = readFileSync(join(d, "anchors.jsonl"), "utf8").trim().split("\n");
    expect(after.length).toBe(3); // draw 7 rotated into a third chain

    for (const id of ids) {
      const v = second.verify(id)!;
      expect(v.checks.seedRecomputationMatches).toBe(true);
      expect(v.checks.chainLinkValid).toBe(true);
      expect(v.checks.chainAnchorValid).toBe(true);
      expect(v.checks.roundIdFromChain).toBe(null); // no block beacon here
    }

    const epoch = second.epochs!.close()!;
    expect(epoch.leafCount).toBe(7);
    expect(chainGap(epoch.leaves)).toBeNull();
    const kinds = epoch.leaves.map((l) => l.kind);
    expect(kinds.every((k) => k === "draw")).toBe(true);
  });
});
