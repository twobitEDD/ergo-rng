import { describe, expect, it } from "vitest";
import { mkdtempSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RngService, parseRngMode, type VerifyResult } from "../src/rngService.js";

function allChecksPass(v: VerifyResult | null): boolean {
  if (!v) return false;
  const c = v.checks;
  return c.seedRecomputationMatches && c.valuesRecomputationMatches && c.chainLinkValid !== false && c.chainAnchorValid !== false && c.roundIdFromChain !== false;
}

// 2026-11-11: mode "dev" was renamed "chain" (service ergo-games-rng). Old env values and old
// stored records must keep working, and nothing that verification hashes may change.
describe("ergo-games-rng rename (dev → chain)", () => {
  it("parses RNG_MODE: chain by default, dev as an alias, oracle kept", () => {
    expect(parseRngMode(undefined)).toBe("chain");
    expect(parseRngMode("dev")).toBe("chain");
    expect(parseRngMode(" DEV ")).toBe("chain");
    expect(parseRngMode("chain")).toBe("chain");
    expect(parseRngMode("oracle")).toBe("oracle");
  });

  it("a service configured with the old name reports chain, and new draws say chain", async () => {
    const service = new RngService({ mode: "dev", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000 });
    expect(service.mode).toBe("chain");
    const draw = await service.draw({ purpose: "dice", clientSeed: "x" });
    expect(draw.mode).toBe("chain");
    expect(draw.proof?.entropyDomainTag.startsWith("co2t-rng:v1:dice:")).toBe(true);
    expect(draw.roundId.startsWith("co2t-rng-")).toBe(true);
    expect(allChecksPass(service.verify(draw.requestId))).toBe(true);
  });

  it("old records stored as mode dev are served as chain and still verify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rng-rename-"));
    const first = new RngService({ mode: "dev", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000, stateDir: dir });
    const draw = await first.draw({ purpose: "dice", clientSeed: "old" });
    // Rewrite the stored record as a pre-rename one (mode "dev").
    const file = join(dir, "requests.jsonl");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const old = JSON.parse(lines[lines.length - 1]);
    old.mode = "dev";
    appendFileSync(file, `${JSON.stringify(old)}\n`);

    const restarted = new RngService({ mode: "chain", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000, stateDir: dir });
    expect(restarted.getRequest(draw.requestId)?.mode).toBe("chain");
    expect(allChecksPass(restarted.verify(draw.requestId))).toBe(true);
  });
});
