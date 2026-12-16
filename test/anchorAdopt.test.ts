import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hex } from "@fleet-sdk/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anchorFiles, EpochAnchorer, openAnchorKey } from "../src/anchor/anchorer.js";
import { compileAnchorContract, epochRegister, rootRegister } from "../src/anchor/contract.js";

const NFT = "aa".repeat(32);
const root = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

function box(id: string, txId: string, tree: string, epoch: number, rootHex: string) {
  return {
    boxId: id,
    transactionId: txId,
    index: 0,
    ergoTree: tree,
    creationHeight: 100,
    value: "1000000",
    assets: [{ tokenId: NFT, amount: "1" }],
    additionalRegisters: { R4: rootRegister(rootHex), R5: epochRegister(epoch), R6: rootRegister(root(Math.max(0, epoch - 1))) }
  };
}

/** State file: epochs 0..57 confirmed, the tip box is "b57". The node's live box is ahead of it. */
function setup(liveRoots: Record<number, string>) {
  const dir = mkdtempSync(join(tmpdir(), "anchor-adopt-"));
  const { key } = openAnchorKey(dir, "testnet");
  const tree = compileAnchorContract(hex.encode(key.publicKey)).ergoTreeHex;
  const entries = Array.from({ length: 58 }, (_, n) => ({
    epoch: n,
    rootHex: root(n),
    txId: `t${n}`,
    box: box(`b${n}`, `t${n}`, tree, n, root(n)),
    submittedAt: "2026-11-02T00:00:00Z",
    confirmedHeight: 1000 + n
  }));
  writeFileSync(anchorFiles(dir, "testnet").chain, JSON.stringify({ network: "testnet", ergoTreeHex: tree, nftTokenId: NFT, entries }));
  const onChain = Object.entries(liveRoots).map(([e, r]) => box(`b${e}`, `t${e}`, tree, Number(e), r));
  const live = onChain[onChain.length - 1];
  vi.stubGlobal("fetch", async (url: string) => {
    const path = url.replace("http://node", "");
    let body: unknown = null;
    if (path.startsWith(`/blockchain/box/unspent/byTokenId/${NFT}`)) body = { items: [live] };
    const tx = path.match(/^\/blockchain\/transaction\/byId\/t(\d+)$/);
    if (tx) body = { inclusionHeight: 2000 + Number(tx[1]), inputs: [{ boxId: `b${Number(tx[1]) - 1}` }] };
    const b = path.match(/^\/blockchain\/box\/byId\/b(\d+)$/);
    if (b) body = onChain.find((x) => x.boxId === `b${b[1]}`) ?? null;
    return new Response(body ? JSON.stringify(body) : "{}", { status: body ? 200 : 404 });
  });
  const epochs = { get: (n: number) => ({ epoch: n, rootHex: root(n) }) };
  const a = new EpochAnchorer({ nodeUrl: "http://node", network: "testnet", stateDir: dir }, epochs as never);
  const saved = () => JSON.parse(readFileSync(anchorFiles(dir, "testnet").chain, "utf8"));
  return { a: a as unknown as { adoptChainTip(): Promise<void> }, saved };
}

afterEach(() => vi.unstubAllGlobals());

describe("adopting anchor txs that confirmed after we lost track of them", () => {
  it("walks back from the live box and adopts matching epochs as confirmed", async () => {
    const { a, saved } = setup({ 58: root(58), 59: root(59) });
    await a.adoptChainTip();
    const entries = saved().entries;
    expect(entries.map((e: { epoch: number }) => e.epoch).slice(-3)).toEqual([57, 58, 59]);
    expect(entries.at(-1).box.boxId).toBe("b59");
    expect(entries.at(-1).confirmedHeight).toBe(2059);
  });

  it("refuses a box whose root differs from ours", async () => {
    const { a, saved } = setup({ 58: root(99) });
    await expect(a.adoptChainTip()).rejects.toThrow(/does not match our root/);
    expect(saved().entries.length).toBe(58);
  });

  it("does nothing when the live box is our tip", async () => {
    const { a, saved } = setup({ 57: root(57) });
    await a.adoptChainTip();
    expect(saved().entries.length).toBe(58);
  });
});
