import { describe, expect, it } from "vitest";
import { RngService } from "../src/rngService.js";
import { verifyDraw, type DrawRecord } from "../sdk/src/index.js";

// The SDK re-implements verification from the published scheme, independent of the server
// code. These tests tie the two together: a real draw verifies; any tampering fails.
describe("SDK verifyDraw (independent verifier)", () => {
  const service = new RngService({ mode: "chain", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000 });

  it("a real draw verifies, against the service's anchor", async () => {
    const draw = (await service.draw({ purpose: "dice", clientSeed: "player-1", count: 5, min: 1, max: 6 })) as unknown as DrawRecord;
    const anchors = service.anchors().map((a) => a.anchorHex);
    const r = verifyDraw(draw, { trustedAnchors: anchors });
    expect(r.ok).toBe(true);
    expect(r.checks).toMatchObject({ domainTagMatches: true, seedMatches: true, valuesMatch: true, chainLinkValid: true, chainAnchorValid: true, anchorTrusted: true });
  });

  it("tampering fails: values, client seed, contributions, or an untrusted anchor", async () => {
    const draw = (await service.draw({ purpose: "dice", clientSeed: "p", count: 3 })) as unknown as DrawRecord;
    expect(verifyDraw({ ...draw, values: [6, 6, 6] }).checks.valuesMatch).toBe(false);
    expect(verifyDraw({ ...draw, clientSeed: "other" }).checks.domainTagMatches).toBe(false);
    const contributions = draw.proof!.contributions.map((c, i) => (i === 0 ? { ...c, entropyHex: "00".repeat(32) } : c));
    expect(verifyDraw({ ...draw, proof: { ...draw.proof!, contributions } }).ok).toBe(false);
    expect(verifyDraw(draw, { trustedAnchors: ["ab".repeat(32)] }).ok).toBe(false);
  });
});
