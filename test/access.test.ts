import { describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { RngService } from "../src/rngService.js";
import { createRngServer } from "../src/server.js";
import { AccessControl, sha256Hex, type AccessConfig } from "../src/access.js";

const KEY = "egr_acme_test-secret";
const keysConfig: AccessConfig = {
  mode: "keys",
  trustedIps: [],
  keys: [
    { id: "acme", name: "Acme test", keyHash: sha256Hex(KEY), purposes: ["dice", "cards*"], maxPerMinute: 3 },
    { id: "off", name: "Disabled", keyHash: sha256Hex("egr_off_x"), enabled: false }
  ]
};

async function serve(access?: AccessControl) {
  const service = new RngService({ mode: "chain", devOperatorSecret: "s", oracleMaxSubmissions: 2, oracleTimeoutMs: 1000 });
  const server = createRngServer(service, undefined, undefined, access);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const draw = (body: object, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/rng/draw`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { base, draw, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("access control (RNG_ACCESS)", () => {
  it("off (default): draws work with no key and purposes are untouched", async () => {
    const s = await serve();
    const res = await s.draw({ purpose: "daily-board", clientSeed: "a" });
    expect(res.status).toBe(200);
    expect((await res.json()).purpose).toBe("daily-board");
    expect(await (await fetch(`${s.base}/v1/rng/access`)).json()).toMatchObject({ mode: "off" });
    await s.close();
  });

  it("keys: no key → 401, bad or disabled key → 401", async () => {
    const s = await serve(new AccessControl(keysConfig));
    expect((await s.draw({ purpose: "dice" })).status).toBe(401);
    expect((await s.draw({ purpose: "dice" }, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await s.draw({ purpose: "dice" }, { "x-rng-key": "egr_off_x" })).status).toBe(401);
    await s.close();
  });

  it("keys: a good key draws under ext.<id>.<purpose>, and the proof shows it", async () => {
    const s = await serve(new AccessControl(keysConfig));
    const res = await s.draw({ purpose: "dice", clientSeed: "c" }, { authorization: `Bearer ${KEY}` });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.purpose).toBe("ext.acme.dice");
    expect(body.proof.entropyDomainTag.startsWith("co2t-rng:v1:ext.acme.dice:")).toBe(true);
    // Verification stays public: no key needed.
    expect((await fetch(`${s.base}/v1/rng/verify/${body.requestId}`)).status).toBe(200);
    await s.close();
  });

  it("keys: purpose list, block next and the per-minute limit are enforced", async () => {
    let t = 0;
    const s = await serve(new AccessControl(keysConfig, () => t));
    const auth = { authorization: `Bearer ${KEY}` };
    expect((await s.draw({ purpose: "daily-board" }, auth)).status).toBe(403);
    expect((await s.draw({ purpose: "dice", clientSeed: "x", block: "next" }, auth)).status).toBe(403);
    expect((await s.draw({ purpose: "cards-poker" }, auth)).status).toBe(200);
    expect((await s.draw({ purpose: "dice" }, auth)).status).toBe(200);
    expect((await s.draw({ purpose: "dice" }, auth)).status).toBe(200);
    expect((await s.draw({ purpose: "dice" }, auth)).status).toBe(429);
    t += 60_000;
    expect((await s.draw({ purpose: "dice" }, auth)).status).toBe(200);
    await s.close();
  });

  it("keys: trusted IPs (the hub on the Docker network) draw as before, unprefixed", async () => {
    const s = await serve(new AccessControl({ ...keysConfig, trustedIps: ["127.0.0.1"] }));
    const res = await s.draw({ purpose: "daily-board", clientSeed: "a" });
    expect(res.status).toBe(200);
    expect((await res.json()).purpose).toBe("daily-board");
    await s.close();
  });
});
