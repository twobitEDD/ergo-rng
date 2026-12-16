import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlockBeacon, type BeaconSource, type BlockRef } from "../src/beacon.js";
import { RngService } from "../src/rngService.js";

/** A fake node: `mine()` adds a block; `skip` mines without the beacon polling in between. */
function fakeChain(startHeight = 100) {
  const blocks = new Map<number, BlockRef>();
  let tip = startHeight;
  const make = (height: number): BlockRef => ({
    height,
    headerId: height.toString(16).padStart(64, "a"),
    timestamp: 1_800_000_000_000 + height * 120_000
  });
  blocks.set(tip, make(tip));
  const source: BeaconSource = {
    async latest() {
      return blocks.get(tip)!;
    },
    async atHeight(height) {
      const b = blocks.get(height);
      if (!b) throw new Error(`no block at ${height}`);
      return b;
    }
  };
  return {
    source,
    mine() {
      tip += 1;
      blocks.set(tip, make(tip));
      return blocks.get(tip)!;
    },
    block: (h: number) => blocks.get(h)!
  };
}

async function beaconOn(chain: ReturnType<typeof fakeChain>) {
  const beacon = new BlockBeacon(chain.source, { pollMs: 60_000 });
  await beacon.poll();
  return beacon;
}

const devService = (beacon?: BlockBeacon, stateDir?: string) =>
  new RngService({
    mode: "dev",
    devOperatorSecret: "s".repeat(64),
    oracleMaxSubmissions: 2,
    oracleTimeoutMs: 1000,
    beacon,
    stateDir,
    nextBlockWaitMs: 5_000
  });

describe("Ergo block beacon", () => {
  it("mixes the newest block into every draw and verifies it", async () => {
    const chain = fakeChain();
    const service = devService(await beaconOn(chain));
    const record = await service.draw({ purpose: "dice", clientSeed: "p1" });
    expect(record.proof?.block).toMatchObject({ rule: "latest", height: 100, headerId: chain.block(100).headerId });
    expect(record.proof?.contributions.map((c) => c.operatorId)).toEqual([
      "dev-chain-operator",
      "dev-local-operator",
      "ergo-block"
    ]);
    const check = service.verify(record.requestId)!;
    expect(check.checks).toMatchObject({
      seedRecomputationMatches: true,
      blockMixed: true,
      blockRuleValid: null,
      roundIdFromChain: true
    });
    expect(record.roundId).toBe(`co2t-rng-${record.proof!.chain!.anchorHex.slice(0, 12)}-${record.proof!.chain!.index}`);
  });

  it("the block changes the seed: same chain element + secret, different block → different seed", async () => {
    const a = fakeChain(100);
    const b = fakeChain(200);
    const stateA = mkdtempSync(join(tmpdir(), "rng-beacon-"));
    const s1 = devService(await beaconOn(a), stateA);
    const r1 = await s1.draw({ purpose: "dice", clientSeed: "p1" });
    const withB = r1.proof!.contributions.map((c) =>
      c.operatorId === "ergo-block" ? { ...c, entropyHex: b.block(200).headerId } : c
    );
    const { mixFinalSeedHex } = await import("../src/oracle.js");
    expect(mixFinalSeedHex(r1.proof!.entropyDomainTag, r1.roundId, withB)).not.toBe(r1.seedHex);
  });

  it("draws without a block (and says so) when the node hasn't answered", async () => {
    const service = devService(new BlockBeacon(fakeChain().source));
    const record = await service.draw({ purpose: "dice" });
    expect(record.proof?.block).toBeUndefined();
    expect(service.verify(record.requestId)!.checks).toMatchObject({ seedRecomputationMatches: true, blockMixed: null });
  });

  it("next: waits for the block after the request, and a retry returns the same draw", async () => {
    const chain = fakeChain();
    const beacon = await beaconOn(chain);
    const service = devService(beacon);
    const first = service.draw({ purpose: "period-seed", clientSeed: "daily:2026-10-30", block: "next" });
    const twin = service.draw({ purpose: "period-seed", clientSeed: "daily:2026-10-30", block: "next" });
    await new Promise((r) => setTimeout(r, 10));
    chain.mine();
    await beacon.poll();
    const [a, b] = await Promise.all([first, twin]);
    expect(a.status).toBe("finalized");
    expect(b.requestId).toBe(a.requestId);
    expect(a.proof?.block).toMatchObject({ rule: "next", afterHeight: 100, height: 101 });
    expect(service.verify(a.requestId)!.checks).toMatchObject({
      seedRecomputationMatches: true,
      blockMixed: true,
      blockRuleValid: true
    });
    const later = await service.draw({ purpose: "period-seed", clientSeed: "daily:2026-10-30", block: "next" });
    expect(later.requestId).toBe(a.requestId);
    expect(later.seedHex).toBe(a.seedHex);
  });

  it("next: uses the block at exactly afterHeight + 1 even when two were mined between polls", async () => {
    const chain = fakeChain();
    const beacon = await beaconOn(chain);
    const service = devService(beacon);
    const pending = service.draw({ purpose: "period-seed", clientSeed: "weekly:2026-W45", block: "next" });
    await new Promise((r) => setTimeout(r, 10));
    chain.mine();
    chain.mine();
    await beacon.poll();
    const done = await pending;
    expect(done.proof?.block?.height).toBe(101);
    expect(done.proof?.block?.headerId).toBe(chain.block(101).headerId);
  });

  it("next: a restart resumes the waiting draw instead of drawing again", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "rng-beacon-"));
    const chain = fakeChain();
    const before = devService(await beaconOn(chain), stateDir);
    void before.draw({ purpose: "period-seed", clientSeed: "daily:2026-10-31", block: "next" });
    await new Promise((r) => setTimeout(r, 10));
    const waiting = before.listRequests(5)[0]!;
    expect(waiting.status).toBe("pending");

    chain.mine();
    const after = devService(await beaconOn(chain), stateDir);
    const resumed = await after.draw({ purpose: "period-seed", clientSeed: "daily:2026-10-31", block: "next" });
    expect(resumed.requestId).toBe(waiting.requestId);
    expect(resumed.status).toBe("finalized");
    expect(resumed.proof?.block).toMatchObject({ rule: "next", afterHeight: 100, height: 101 });
  });

  it("next: needs a clientSeed and a beacon", async () => {
    await expect(devService(await beaconOn(fakeChain())).draw({ purpose: "x", block: "next" })).rejects.toThrow(
      /clientSeed/
    );
    await expect(devService().draw({ purpose: "x", clientSeed: "c", block: "next" })).rejects.toThrow(/beacon/);
  });

  it("next: notBefore refuses early requests and won't reuse a draw claimed early", async () => {
    const chain = fakeChain();
    const beacon = await beaconOn(chain);
    const service = devService(beacon);
    const future = new Date(Date.now() + 60_000).toISOString();
    await expect(
      service.draw({ purpose: "period-seed", clientSeed: "daily:2026-11-01", block: "next", notBefore: future })
    ).rejects.toThrow(/too early/);

    // Someone claims the seed early (no notBefore); the real request later must not reuse it.
    const early = service.draw({ purpose: "period-seed", clientSeed: "daily:2026-11-02", block: "next" });
    await new Promise((r) => setTimeout(r, 10));
    chain.mine();
    await beacon.poll();
    await early;
    const later = new Date(Date.now() + 5).toISOString();
    await new Promise((r) => setTimeout(r, 10));
    await expect(
      service.draw({ purpose: "period-seed", clientSeed: "daily:2026-11-02", block: "next", notBefore: later })
    ).rejects.toThrow(/before notBefore/);
  });
});
