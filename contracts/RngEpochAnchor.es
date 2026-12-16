{
  // RngEpochAnchor — one box per ergo-rng service; each spend publishes the next epoch root.
  //
  // TOKENS
  //   tokens(0): anchor NFT (amount 1), minted into this contract by the genesis transaction.
  // REGISTERS
  //   R4 Coll[Byte] 32 — epoch root (sha256, see ergo-rng src/epochs.ts)
  //   R5 Long          — epoch number (genesis box: 0)
  //   R6 Coll[Byte] 32 — previous epoch root (genesis box: the genesis root in both R4 and R6)
  //
  // Every spend must recreate this box with the same NFT, epoch + 1 and R6 equal to the root it
  // replaces, so the anchored roots form one linear chain: an epoch can never be anchored twice,
  // skipped, rewritten or forked, and the chain can never be closed (the NFT cannot leave).
  // Only the operator key can advance it.
  val out = OUTPUTS(0)
  val advances =
    out.propositionBytes == SELF.propositionBytes &&
    out.value >= SELF.value &&
    out.tokens.size == 1 &&
    out.tokens(0)._1 == SELF.tokens(0)._1 &&
    out.tokens(0)._2 == 1L &&
    out.R5[Long].get == SELF.R5[Long].get + 1L &&
    out.R6[Coll[Byte]].get == SELF.R4[Coll[Byte]].get &&
    out.R4[Coll[Byte]].get.size == 32
  proveDlog(decodePoint(fromBase16("$OPERATOR_PK"))) && sigmaProp(advances)
}
