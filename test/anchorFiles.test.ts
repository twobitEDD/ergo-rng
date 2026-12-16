import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addressOf, anchorFiles, openAnchorKey } from "../src/anchor/anchorer.js";

describe("anchor state per network", () => {
  it("keeps a separate 0600 wallet for mainnet and reuses it", () => {
    const dir = mkdtempSync(join(tmpdir(), "anchor-files-"));
    const test = openAnchorKey(dir, "testnet");
    const main = openAnchorKey(dir, "mainnet");
    expect(test.created && main.created).toBe(true);
    expect(anchorFiles(dir, "testnet").wallet).toBe(join(dir, "anchor-wallet.json"));
    expect(anchorFiles(dir, "mainnet").chain).toBe(join(dir, "anchor-chain.mainnet.json"));
    expect(statSync(anchorFiles(dir, "mainnet").wallet).mode & 0o777).toBe(0o600);
    expect(addressOf(main.key, "mainnet")).not.toBe(addressOf(test.key, "mainnet"));
    expect(addressOf(main.key, "mainnet")).toMatch(/^9/);
    const again = openAnchorKey(dir, "mainnet");
    expect(again.created).toBe(false);
    expect(addressOf(again.key, "mainnet")).toBe(addressOf(main.key, "mainnet"));
  });
});
