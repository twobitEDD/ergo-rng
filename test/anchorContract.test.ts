import { describe, expect, it } from "vitest";
import { FEE_CONTRACT } from "@fleet-sdk/core";
import { type KeyedMockChainParty, MockChain, mockUTxO } from "@fleet-sdk/mock-chain";
import { hex, randomBytes } from "@fleet-sdk/crypto";
import type { Box, EIP12UnsignedTransaction } from "@fleet-sdk/common";
import {
  compileAnchorContract,
  epochRegister,
  parseEpochRegister,
  parseRootRegister,
  rootRegister
} from "../src/anchor/contract.js";
import { GENESIS_ROOT_HEX } from "../src/epochs.js";

const FEE = 1_100_000n;
const rand = () => hex.encode(randomBytes(32));

interface Out {
  ergoTree: string;
  value: bigint;
  assets?: { tokenId: string; amount: bigint }[];
  registers?: Record<string, string>;
}

function tx(chain: MockChain, inputs: Box<bigint>[], outputs: Out[], change: string): EIP12UnsignedTransaction {
  const totalIn = inputs.reduce((n, b) => n + b.value, 0n);
  const all = [...outputs, { ergoTree: FEE_CONTRACT, value: FEE }];
  const left = totalIn - all.reduce((n, o) => n + o.value, 0n);
  if (left > 0n) all.push({ ergoTree: change, value: left });
  return {
    inputs: inputs.map((b) => ({
      boxId: b.boxId,
      transactionId: b.transactionId,
      index: b.index,
      ergoTree: b.ergoTree,
      creationHeight: b.creationHeight,
      value: b.value.toString(),
      assets: b.assets.map((a) => ({ tokenId: a.tokenId, amount: a.amount.toString() })),
      additionalRegisters: b.additionalRegisters,
      extension: {}
    })),
    dataInputs: [],
    outputs: all.map((o) => ({
      ergoTree: o.ergoTree,
      value: o.value.toString(),
      creationHeight: chain.height,
      assets: ((o as Out).assets ?? []).map((a) => ({ tokenId: a.tokenId, amount: a.amount.toString() })),
      additionalRegisters: (o as Out).registers ?? {}
    }))
  } as unknown as EIP12UnsignedTransaction;
}

describe("RngEpochAnchor contract", () => {
  const chain = new MockChain({ height: 1_000 });
  const operator: KeyedMockChainParty = chain.newParty("operator");
  const other: KeyedMockChainParty = chain.newParty("other");
  const contract = compileAnchorContract(hex.encode(operator.key.publicKey));
  const nft = rand();
  const rootA = rand();

  const anchorBox = (epoch: number, root: string, prev: string) =>
    mockUTxO({
      ergoTree: contract.ergoTreeHex,
      value: 1_000_000n,
      assets: [{ tokenId: nft, amount: 1n }],
      additionalRegisters: { R4: rootRegister(root), R5: epochRegister(epoch), R6: rootRegister(prev) },
      creationHeight: 900
    });
  const fund = (party: KeyedMockChainParty) =>
    mockUTxO({ ergoTree: party.ergoTree, value: 100_000_000n, assets: [], additionalRegisters: {}, creationHeight: 900 });

  const next = (o: Partial<{ epoch: number; root: string; prev: string; value: bigint; token: string; tree: string }>): Out => ({
    ergoTree: o.tree ?? contract.ergoTreeHex,
    value: o.value ?? 1_000_000n,
    assets: [{ tokenId: o.token ?? nft, amount: 1n }],
    registers: { R4: rootRegister(o.root ?? rand()), R5: epochRegister(o.epoch ?? 4), R6: rootRegister(o.prev ?? rootA) }
  });

  const attempt = (out: Out, signer = operator) =>
    chain.execute(tx(chain, [anchorBox(3, rootA, rand()), fund(signer)], [out], signer.ergoTree), {
      signers: [signer],
      throw: false
    });

  it("advances to epoch + 1 linked to the previous root", () => {
    expect(attempt(next({}))).toBe(true);
  });

  it("refuses to skip, repeat or rewind an epoch", () => {
    expect(attempt(next({ epoch: 5 }))).toBe(false);
    expect(attempt(next({ epoch: 3 }))).toBe(false);
  });

  it("refuses a root not linked to the one it replaces", () => {
    expect(attempt(next({ prev: rand() }))).toBe(false);
  });

  it("refuses to move the NFT, lower the value or leave the contract", () => {
    expect(attempt(next({ token: rand() }))).toBe(false);
    expect(attempt(next({ value: 999_999n }))).toBe(false);
    expect(attempt(next({ tree: operator.ergoTree }))).toBe(false);
  });

  it("only the operator can advance it", () => {
    expect(attempt(next({}), other)).toBe(false);
  });

  it("round-trips register encodings", () => {
    expect(parseRootRegister(rootRegister(GENESIS_ROOT_HEX))).toBe(GENESIS_ROOT_HEX);
    for (const n of [0, 1, 63, 64, 65, 300, 123_456_789]) expect(parseEpochRegister(epochRegister(n))).toBe(n);
  });
});
