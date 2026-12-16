import { describe, expect, it } from "vitest";
import { OracleCoordinator, mixFinalSeedHex } from "../src/oracle.js";
import { HashChain, verifyChainAnchor, verifyChainLink } from "../src/hashChain.js";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveValues } from "../src/draw.js";
import { RngService } from "../src/rngService.js";

describe("OracleCoordinator", () => {
  it("mixes entropy deterministically regardless of submission order", () => {
    const a = mixFinalSeedHex("tag", "round-1", [
      { operatorId: "op-b", entropyHex: "b".repeat(64) },
      { operatorId: "op-a", entropyHex: "a".repeat(64) }
    ]);
    const b = mixFinalSeedHex("tag", "round-1", [
      { operatorId: "op-a", entropyHex: "a".repeat(64) },
      { operatorId: "op-b", entropyHex: "b".repeat(64) }
    ]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("runs a full round lifecycle", () => {
    const coordinator = new OracleCoordinator();
    coordinator.ensureOperator({ id: "op-a", rewardAddress: "9fa", stakeAmount: 0n });
    coordinator.ensureOperator({ id: "op-b", rewardAddress: "9fb", stakeAmount: 0n });
    coordinator.startRound({ roundId: "r1", entropyDomainTag: "tag", maxSubmissions: 2 });
    coordinator.submitEntropy("r1", "op-a", "a".repeat(64));
    coordinator.submitEntropy("r1", "op-b", "b".repeat(64));
    const finalized = coordinator.finalizeRound("r1");
    expect(finalized.finalSeedHex).toBe(
      mixFinalSeedHex("tag", "r1", finalized.contributions)
    );
    expect(finalized.validOperatorIds).toEqual(["op-a", "op-b"]);
  });

  it("rejects duplicate submissions and invalid entropy", () => {
    const coordinator = new OracleCoordinator();
    coordinator.ensureOperator({ id: "op-a", rewardAddress: "9fa", stakeAmount: 0n });
    coordinator.startRound({ roundId: "r1", entropyDomainTag: "tag", maxSubmissions: 2 });
    coordinator.submitEntropy("r1", "op-a", "a".repeat(64));
    expect(() => coordinator.submitEntropy("r1", "op-a", "a".repeat(64))).toThrow(
      /already submitted/
    );
    expect(() => coordinator.submitEntropy("r1", "op-a", "zz")).toThrow();
  });
});

describe("HashChain", () => {
  it("reveals elements that link back to the anchor", () => {
    const chain = new HashChain(10);
    const first = chain.next();
    expect(first.prevHex).toBe(chain.anchorHex);
    expect(verifyChainLink(first.elementHex, first.prevHex)).toBe(true);
    const second = chain.next();
    expect(second.prevHex).toBe(first.elementHex);
    expect(verifyChainLink(second.elementHex, second.prevHex)).toBe(true);
  });
});

describe("deriveValues", () => {
  it("is deterministic and within bounds", () => {
    const seed = "ab".repeat(32);
    const first = deriveValues(seed, 10, 1, 6);
    const second = deriveValues(seed, 10, 1, 6);
    expect(first).toEqual(second);
    for (const value of first) {
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(6);
    }
  });

  it("rejects invalid parameters", () => {
    const seed = "ab".repeat(32);
    expect(() => deriveValues("nope", 1, 1, 6)).toThrow();
    expect(() => deriveValues(seed, 0, 1, 6)).toThrow();
    expect(() => deriveValues(seed, 1, 7, 6)).toThrow();
  });
});

describe("RngService (dev mode)", () => {
  const service = new RngService({
    mode: "dev",
    devOperatorSecret: "test-secret",
    oracleMaxSubmissions: 2,
    oracleTimeoutMs: 1000
  });

  it("finalizes a draw with verifiable proof", async () => {
    const record = await service.draw({ purpose: "dice", clientSeed: "player-1", count: 2, min: 1, max: 6 });
    expect(record.status).toBe("finalized");
    expect(record.values).toHaveLength(2);
    expect(record.proof?.contributions).toHaveLength(2);
    expect(record.proof?.chain).toBeDefined();

    const verification = service.verify(record.requestId);
    expect(verification?.checks.seedRecomputationMatches).toBe(true);
    expect(verification?.checks.valuesRecomputationMatches).toBe(true);
    expect(verification?.checks.chainLinkValid).toBe(true);
  });

  it("chains consecutive draws (reveal n+1 hashes to reveal n)", async () => {
    const first = await service.draw({ purpose: "chain-test" });
    const second = await service.draw({ purpose: "chain-test" });
    expect(second.proof?.chain?.prevHex).toBe(first.proof?.chain?.elementHex);
  });

  it("different client seeds produce different outcomes", async () => {
    const a = await service.draw({ purpose: "dice", clientSeed: "seed-a", count: 8, min: 1, max: 1000 });
    const b = await service.draw({ purpose: "dice", clientSeed: "seed-b", count: 8, min: 1, max: 1000 });
    expect(a.seedHex).not.toBe(b.seedHex);
  });
});

describe("RngService persisted state (RNG_STATE_DIR)", () => {
  const mk = (dir: string) =>
    new RngService({ mode: "dev", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000, stateDir: dir });

  it("continues the same chain across restarts and never re-reveals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rng-state-"));
    const a = mk(dir);
    const anchor = a.chainInfo()!.anchorHex;
    const d1 = await a.draw({ purpose: "t" });
    const b = mk(dir);
    expect(b.chainInfo()!.anchorHex).toBe(anchor);
    const d2 = await b.draw({ purpose: "t" });
    expect(d2.proof!.chain!.index).toBe(d1.proof!.chain!.index - 1);
    expect(verifyChainLink(d2.proof!.chain!.elementHex, d1.proof!.chain!.elementHex)).toBe(true);
    expect(b.anchors().map((x) => x.anchorHex)).toEqual([anchor]);
  });

  it("verifies records after a restart, including the anchor walk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rng-state-"));
    const d = await mk(dir).draw({ purpose: "t", clientSeed: "c" });
    const v = mk(dir).verify(d.requestId)!;
    expect(v.checks).toEqual({
      seedRecomputationMatches: true,
      valuesRecomputationMatches: true,
      chainLinkValid: true,
      chainAnchorValid: true,
      blockMixed: null,
      blockRuleValid: null,
      roundIdFromChain: null
    });
    expect(verifyChainAnchor(d.proof!.chain!)).toBe(true);
  });

  it("keeps the chain secret out of public files", () => {
    const dir = mkdtempSync(join(tmpdir(), "rng-state-"));
    mk(dir);
    const secret = JSON.parse(readFileSync(join(dir, "chain.json"), "utf8")).terminalSecretHex;
    expect(readFileSync(join(dir, "anchors.jsonl"), "utf8")).not.toContain(secret);
    expect(statSync(join(dir, "chain.json")).mode & 0o077).toBe(0);
  });
});
