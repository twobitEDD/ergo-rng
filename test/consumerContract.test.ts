import { describe, expect, it } from "vitest";
import { FEE_CONTRACT } from "@fleet-sdk/core";
import { type KeyedMockChainParty, MockChain, mockUTxO } from "@fleet-sdk/mock-chain";
import { hex, randomBytes } from "@fleet-sdk/crypto";
import { SByte, SColl, SInt, SLong, SSigmaProp, SGroupElement } from "@fleet-sdk/serializer";
import type { Box, EIP12UnsignedTransaction } from "@fleet-sdk/common";
import { compileAnchorContract, epochRegister, rootRegister } from "../src/anchor/contract.js";
import { compileConsumerContract, consumerSeedHex } from "../src/anchor/consumer.js";

const FEE = 1_100_000n;
const rand = () => hex.encode(randomBytes(32));
const toEip12 = (b: Box<bigint>) => ({
  boxId: b.boxId,
  transactionId: b.transactionId,
  index: b.index,
  ergoTree: b.ergoTree,
  creationHeight: b.creationHeight,
  value: b.value.toString(),
  assets: b.assets.map((a) => ({ tokenId: a.tokenId, amount: a.amount.toString() })),
  additionalRegisters: b.additionalRegisters
});

describe("RngConsumer contract (commit to a future epoch, settle from its anchored root)", () => {
  const chain = new MockChain({ height: 2_000 });
  const operator: KeyedMockChainParty = chain.newParty("rng-operator");
  const owner: KeyedMockChainParty = chain.newParty("dapp-owner");
  const settler: KeyedMockChainParty = chain.newParty("anyone");
  const winner: KeyedMockChainParty = chain.newParty("payout");
  const nft = rand();
  const anchor = compileAnchorContract(hex.encode(operator.key.publicKey));
  const consumer = compileConsumerContract(nft);
  const TARGET = 42;
  const rootTarget = rand();

  const anchorBox = (epoch: number, root: string, prev: string, token = nft) =>
    mockUTxO({
      ergoTree: anchor.ergoTreeHex,
      value: 1_000_000n,
      assets: [{ tokenId: token, amount: 1n }],
      additionalRegisters: { R4: rootRegister(root), R5: epochRegister(epoch), R6: rootRegister(prev) },
      creationHeight: 1_900
    });
  const consumerBox = (deadline = 2_500) =>
    mockUTxO({
      ergoTree: consumer.ergoTreeHex,
      value: 10_000_000n,
      assets: [],
      additionalRegisters: {
        R4: SLong(BigInt(TARGET)).toHex(),
        R5: SColl(SByte, hex.decode(winner.ergoTree)).toHex(),
        R6: SInt(deadline).toHex(),
        R7: SSigmaProp(SGroupElement(owner.key.publicKey)).toHex()
      },
      creationHeight: 1_900
    });
  const fund = (p: KeyedMockChainParty) =>
    mockUTxO({ ergoTree: p.ergoTree, value: 100_000_000n, assets: [], additionalRegisters: {}, creationHeight: 1_900 });

  function run(opts: { box: Box<bigint>; data?: Box<bigint>[]; seed?: string; payTo?: string; value?: bigint; signer?: KeyedMockChainParty; height?: number }) {
    const signer = opts.signer ?? settler;
    const fee = fund(signer);
    const outputs: Array<{ ergoTree: string; value: string; creationHeight: number; assets: []; additionalRegisters: Record<string, string> }> = [
      {
        ergoTree: opts.payTo ?? winner.ergoTree,
        value: String(opts.value ?? opts.box.value - 1_000_000n),
        creationHeight: chain.height,
        assets: [],
        additionalRegisters: opts.seed ? { R4: SColl(SByte, hex.decode(opts.seed)).toHex() } : {}
      },
      { ergoTree: FEE_CONTRACT, value: String(FEE), creationHeight: chain.height, assets: [], additionalRegisters: {} }
    ];
    const totalIn = opts.box.value + fee.value;
    const used = outputs.reduce((n, o) => n + BigInt(o.value), 0n);
    outputs.push({ ergoTree: signer.ergoTree, value: String(totalIn - used), creationHeight: chain.height, assets: [], additionalRegisters: {} });
    const tx = {
      inputs: [opts.box, fee].map((b) => ({ ...toEip12(b), extension: {} })),
      dataInputs: (opts.data ?? []).map(toEip12),
      outputs
    } as unknown as EIP12UnsignedTransaction;
    if (opts.height) chain.jumpTo(opts.height);
    return chain.execute(tx, { signers: [signer], throw: false });
  }

  it("anyone settles once the target epoch is anchored; the seed is blake2b256(root ‖ box id)", () => {
    const box = consumerBox();
    expect(run({ box, data: [anchorBox(TARGET, rootTarget, rand())], seed: consumerSeedHex(rootTarget, box.boxId) })).toBe(true);
  });

  it("still settles one epoch later, from the anchor's previous-root register", () => {
    const box = consumerBox();
    expect(run({ box, data: [anchorBox(TARGET + 1, rand(), rootTarget)], seed: consumerSeedHex(rootTarget, box.boxId) })).toBe(true);
  });

  it("refuses a wrong seed, another epoch, a fake anchor NFT, no anchor, or a different payout", () => {
    const box = consumerBox();
    const good = anchorBox(TARGET, rootTarget, rand());
    expect(run({ box, data: [good], seed: rand() })).toBe(false);
    const later = rand();
    expect(run({ box, data: [anchorBox(TARGET + 2, later, rand())], seed: consumerSeedHex(later, box.boxId) })).toBe(false);
    expect(run({ box, data: [anchorBox(TARGET, rootTarget, rand(), rand())], seed: consumerSeedHex(rootTarget, box.boxId) })).toBe(false);
    expect(run({ box, seed: consumerSeedHex(rootTarget, box.boxId) })).toBe(false);
    expect(run({ box, data: [good], seed: consumerSeedHex(rootTarget, box.boxId), payTo: settler.ergoTree })).toBe(false);
  });

  it("the owner can take it back only after the deadline", () => {
    expect(run({ box: consumerBox(2_500), payTo: owner.ergoTree, signer: owner, height: 2_400 })).toBe(false);
    expect(run({ box: consumerBox(2_500), payTo: owner.ergoTree, signer: owner, height: 2_600 })).toBe(true);
    expect(run({ box: consumerBox(2_500), payTo: settler.ergoTree, signer: settler, height: 2_700 })).toBe(false);
  });
});
