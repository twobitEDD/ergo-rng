{
  // RngConsumer — a dApp box that takes its randomness from a FUTURE ergo-games-rng epoch root
  // (commit first, settle later), so nobody — the dApp, the settler, or the RNG operator — can
  // choose the outcome after seeing it. Template: $ANCHOR_NFT = the RngEpochAnchor NFT id.
  //
  // REGISTERS (set when the box is created)
  //   R4 Long          — target epoch: must be later than the epoch anchored at creation time
  //   R5 Coll[Byte]    — payout script (propositionBytes the settled value goes to)
  //   R6 Int           — deadline height: after it, the owner may take the box back unsettled
  //   R7 SigmaProp     — owner (refund key)
  //
  // SETTLE (anyone): data input 0 is the RngEpochAnchor box (authentic because it holds the
  // anchor NFT, which never leaves the anchor contract). Its root for the target epoch is R4 if it
  // is at the target epoch, or R6 (the previous root) if it is one epoch later. OUTPUTS(0) pays the
  // payout script and carries the seed in R4:
  //   seed = blake2b256(root(target epoch) ++ SELF.id)
  // The epoch is fixed in advance, so the settler can't shop between epochs; SELF.id makes every
  // consumer box's seed different. Off chain, the epoch's draws and Merkle root are published at
  // GET /v1/rng/epochs/{epoch}.
  //
  // REFUND (owner): after the deadline, if nobody settled.
  val target = SELF.R4[Long].get
  val payTo = SELF.R5[Coll[Byte]].get
  val deadline = SELF.R6[Int].get
  val owner = SELF.R7[SigmaProp].get

  val settle = if (CONTEXT.dataInputs.size > 0) {
    val anchor = CONTEXT.dataInputs(0)
    val authentic = anchor.tokens.size == 1 && anchor.tokens(0)._1 == fromBase16("$ANCHOR_NFT")
    val epoch = anchor.R5[Long].get
    val root =
      if (epoch == target) anchor.R4[Coll[Byte]].get
      else anchor.R6[Coll[Byte]].get
    val out = OUTPUTS(0)
    authentic &&
    (epoch == target || epoch == target + 1L) &&
    out.propositionBytes == payTo &&
    out.value >= SELF.value - 2000000L &&
    out.R4[Coll[Byte]].get == blake2b256(root ++ SELF.id)
  } else false

  sigmaProp(settle) || (sigmaProp(HEIGHT > deadline) && owner)
}
