# ergo-games-rng

The provably-fair random number service behind [ERGO.games](https://ergo.games). Every dice roll,
shuffle, deal and pack opening on ERGO.games comes from here, and every draw ships with a proof that
anyone can recompute.

This README is written for Ergo developers who want to review the scheme. In one paragraph: each
draw mixes a **hash-chain reveal**, an **operator secret** and an **Ergo block header id** into one
seed, with the player's own client seed committed into the domain tag. Draws are logged as leaves in
an append-only log; once a day the leaves close into an **epoch root**, and that root is written to a
single-NFT **`RngEpochAnchor` box on Ergo mainnet** whose script only lets the chain of roots grow
by one epoch at a time. Each draw gets a **Merkle inclusion proof** to its epoch root, which players
see on [ergo.games/fair](https://ergo.games/fair).

Licensed [MIT](LICENSE). Security reports: [SECURITY.md](SECURITY.md).

- [How one draw is made](#how-one-draw-is-made)
- [The Ergo block beacon](#the-ergo-block-beacon)
- [Epochs and Merkle proofs](#epochs-and-merkle-proofs)
- [The RngEpochAnchor contract (mainnet)](#the-rngepochanchor-contract-mainnet)
- [Verify it yourself](#verify-it-yourself)
- [Commit before reveal](#commit-before-reveal)
- [Using it from an Ergo dApp: RngConsumer](#using-it-from-an-ergo-dapp-rngconsumer)
- [Trust model and known limits](#trust-model-and-known-limits)
- [API](#api) · [Run it](#run-it) · [Env vars](#env-vars) · [Names that must never change](#names-that-must-never-change)

## How one draw is made

```text
caller ──POST /v1/rng/draw {purpose, clientSeed, count, min, max}──▶ ergo-games-rng
                                                                        │
     contributions (sorted by operatorId):                              │
       dev-chain-operator  next hash-chain element (walking back from a published anchor)
       dev-local-operator  sha256(operatorSecret : opId : roundId)
       ergo-block          an Ergo block header id (see the beacon section)
                                                                        ▼
   entropyDomainTag = "co2t-rng:v1:" purpose ":" sha256(clientSeed)     (or "no-client-seed")
   roundId          = "co2t-rng-" anchor[0:12] "-" chainIndex
   seed             = sha256(entropyDomainTag ‖ roundId ‖ concat(operatorId ‖ entropyHex))
                                                                        ▼
   values = rejection-sampled ints: read 6-byte big-endian windows of sha256(seedHex ":" counter),
            counter = 0,1,2,…; reject ≥ 2^48 − (2^48 mod range); value = min + x mod range
```

- **Hash chain.** At start the service builds a 100,000-element chain `eₙ = sha256(eₙ₊₁)` from a
  secret terminal value and publishes the top as the **anchor** (`GET /v1/rng/chain`,
  `GET /v1/rng/anchors`). Draws reveal elements one index at a time, walking back from the anchor,
  so every element was committed before any draw used it. Verifiers check
  `sha256(element) == prev` and that hashing forward `chainLength − index` times reaches the anchor.
- **Round id from the chain.** The round id follows from the chain position, so there is no free
  id to re-roll.
- **Client seed.** The player's seed is hashed into the domain tag, so a player can show their seed
  was used, and the seed changes the result.
- **Values.** Rejection sampling keeps every value in `[min, max]` exactly uniform.

The finalization formula is the same as our `ergo-vrf-oracle` coordinator's entropy mix (scheme
`ergo-vrf-oracle/entropy-mix-v1`), so a draw finalized by independent operators (oracle mode, see
limits) verifies with the same code. The live mode is called `chain`.

## The Ergo block beacon

The hash chain and the operator secret are both known to whoever runs the service. On their own
they would let the operator compute upcoming draws. So every draw also mixes in an Ergo block header
id (`operatorId: "ergo-block"`), recorded in `proof.block` (`rule`, `height`, `headerId`,
`timestamp`). Nobody knows a block id before it is mined.

- `block: "latest"` (default): the newest block the service has seen (polled every 10 s). No wait.
  This stops anyone, the operator included, from computing draws ahead of the block, but the
  operator sees each result the moment it is made, like any instant draw.
- `block: "next"`: the block at `afterHeight + 1`, where `afterHeight` is the tip when the request
  arrived. The draw waits for that block (about 2 minutes). The height is fixed up front and the
  pending draw is written to disk, so a retry or restart with the same `purpose` + `clientSeed`
  returns the same draw instead of rerolling. Used for daily and weekly board seeds, with a
  `notBefore` time so nobody can claim a future period's draw early.

`GET /v1/rng/verify/:id` reports `blockMixed` and `blockRuleValid`. Look the block up on any
explorer to confirm it exists at `proof.block.height`.

## Epochs and Merkle proofs

Every draw, and every chain element that was burned without a draw (for example by a crash), is a
leaf in an append-only log. Every `RNG_EPOCH_SECONDS` (default 86,400: daily) the leaves since the
last epoch close into epoch *n*:

```text
leaf (draw) = sha256("ergo-rng:draw:v1|" requestId "|" purpose "|" sha256(clientSeed) "|" seedHex "|" anchorHex "|" index)
leaf (skip) = sha256("ergo-rng:skip:v1|" anchorHex "|" index "|" elementHex)
node        = sha256(0x01 ‖ left ‖ right)            odd last node is carried up unchanged
root(n)     = sha256("ergo-rng:epoch:v1|" n "|" root(n-1) "|" leavesRoot "|" leafCount "|" closedAt)
root(0)     = sha256("ergo-rng:genesis:v1")
```

Chain elements are revealed one index at a time, so inside one chain the leaves must cover
**consecutive indices**. A draw the service made and kept quiet would leave a gap anyone can see.
Epochs with no leaves are not closed. (Early epochs were hourly; daily since December 2026.)

## The RngEpochAnchor contract (mainnet)

[`contracts/RngEpochAnchor.es`](contracts/RngEpochAnchor.es), compiled by
[`src/anchor/contract.ts`](src/anchor/contract.ts) with the operator public key substituted:

```scala
{
  // tokens(0): anchor NFT · R4: epoch root (32 bytes) · R5: epoch number · R6: previous root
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
```

The genesis transaction mints the NFT straight into this script. Every spend must recreate the box
with the same NFT, `epoch + 1`, and R6 equal to the root it replaces. So the anchored roots are one
linear chain: an epoch can never be anchored twice, skipped, rewritten or forked, and the NFT can
never leave the script. Only the operator key can advance it. The anchorer chains transactions
through the mempool, rebuilds dropped ones, and adopts anchor transactions it finds already on
chain ([`src/anchor/anchorer.ts`](src/anchor/anchorer.ts)). Cost: one miner fee (0.0011 ERG) per
epoch, so about 0.0011 ERG a day.

The live anchor (from `GET https://ergo.games/api/rng/anchor`, which also returns the contract
source and ErgoTree):

| | |
|---|---|
| Network | Ergo mainnet |
| Anchor NFT | `603c6f40b50918aa831157a2f47059cc689df2e59f815d823dbd4ffa2038eab5` |
| Genesis tx | [`d82d832d…28449613`](https://explorer.ergoplatform.com/en/transactions/d82d832d053df00befcd37afdce04640af3d1d85987fc7275b760e3628449613) |
| Genesis root | `493d79fbf8283ab6e2aa9e19428395d458b8f2a0bc3ceebb9bbfa385c10b1296` = `sha256("ergo-rng:genesis:v1")` |
| Operator key | `03a5e2baa948ed57b1680612f42fd044da72a6a7b3bf77c33721c6f41bbc4e5d0b` |
| Operator address | `9his1zoGFbC8bNa7aRqaAhq5FMs1gTN7dKpZgdXpBp33RHkyJhM` |

Every epoch, with its anchor transaction, is listed at `GET https://ergo.games/api/rng/epochs`.

## Verify it yourself

Three levels, each independent of what the service says about itself.

**1. One draw.** Recompute the seed, the values and the chain link from the proof:

```ts
import { RngClient, verifyDraw } from "./sdk/src/index.js";
const rng = new RngClient({ baseUrl: "https://ergo.games/api/rng" });
const draw = await rng.draw({ purpose: "dice", clientSeed: "my-seed", count: 2, min: 1, max: 6 });
const result = verifyDraw(draw, { trustedAnchors: await rng.anchors() });
console.log(result.ok, result.checks, result.manualChecks);
```

Or run the example: `npx tsx examples/dice-node/dice.ts my-seed`. By hand:

1. `sha256(entropyDomainTag ‖ roundId ‖ concat(operatorId ‖ entropyHex, sorted by operatorId))`
   equals `seedHex`.
2. Expanding `seedHex` as above reproduces `values`.
3. `sha256(bytes(chain.elementHex)) == chain.prevHex`, and hashing forward reaches `anchorHex`,
   which is listed at `/v1/rng/anchors`.
4. `entropyDomainTag` ends with `sha256(yourClientSeed)`.
5. The `ergo-block` contribution is a real header id at `proof.block.height` on any explorer.

**2. The draw is in an anchored epoch.** `GET /v1/rng/requests/:id/inclusion` returns the draw's
epoch, leaf index and Merkle path. Hash the leaf, walk the path to `leavesRoot`, compute `root(n)`,
and compare it with R4 of the anchor box for epoch *n*. [ergo.games/fair](https://ergo.games/fair)
does this for players.

**3. Every epoch against the chain.** Zero-dependency script (Node 20+), best run against your own
node (with extra indexing):

```bash
node scripts/verify-epochs.mjs --rng https://ergo.games/api/rng --node http://<your-node>:9053 \
  [--from n] [--to n] [--request <requestId>]
```

For each epoch it recomputes every leaf, the Merkle root and the epoch root, checks the link to the
previous root, checks chain indices are consecutive (no hidden draw), and finds the box holding the
anchor NFT with R5 = epoch: its R4 must be the root and R6 the previous root, inside the published
contract.

## Commit before reveal

The scheme is commit-reveal on both sides:

- **The service commits first.** The hash-chain anchor is published before any of its elements is
  used, so the operator can't pick entropy after seeing a client seed.
- **The player commits too.** The client seed (for paid items, a nonce from the player's own tap)
  is hashed into the domain tag, so the operator can't know the seed before the request.
- **The block decides last.** With `block: "next"`, neither side knows the outcome until a block
  mined after the request.

For paid random items, the ERGO.games game server (not in this repo) also shows the player a sealed
promise before their tap and refuses to fall back to unproven randomness when this service is down.

## Using it from an Ergo dApp: RngConsumer

[`contracts/RngConsumer.es`](contracts/RngConsumer.es) is a template for taking randomness from a
**future** anchored epoch, so nobody (the dApp, the settler, or the RNG operator) can choose the
outcome after seeing it:

- Create a box with R4 = a target epoch later than the one currently anchored, R5 = payout script,
  R6 = refund deadline height, R7 = owner.
- Once the target epoch is anchored, **anyone** can settle it, with the anchor box as data input 0
  (authentic because it holds the NFT). The seed `blake2b256(root(target) ++ SELF.id)` lands in
  `OUTPUTS(0).R4`.
- After the deadline the owner can take the box back unsettled.

Compile it with `compileConsumerContract(anchorNftId)` from
[`src/anchor/consumer.ts`](src/anchor/consumer.ts). It is tested on a Fleet mock chain
([`test/consumerContract.test.ts`](test/consumerContract.test.ts)) but has **not** run on a live
network yet. Review and a testnet run are very welcome.

## Trust model and known limits

What the design guarantees, and what it doesn't yet:

1. **One operator.** In `chain` mode the hash chain and the local operator run in one process. The
   block beacon stops precomputation, and the anchor stops after-the-fact rewriting, but this is
   not operator independence. `oracle` mode (separate operator services through the
   `ergo-vrf-oracle` coordinator) is built and tested here but not live.
2. **Timing.** The operator decides when each draw runs, so it could hold or reorder draws within a
   block window. With `block: "latest"`, the operator sees a result as soon as it is made. Use
   `block: "next"` (or RngConsumer) when that matters.
3. **Withheld draws are visible, not impossible.** A draw that was made and dropped shows up as a
   skip leaf or an index gap in the epoch log. The anchor makes that record permanent.
4. **The anchor is only as live as the operator.** The contract stops forks and rewrites, but the
   operator key is what advances it, so a stalled operator stalls anchoring.
5. **Block source.** The beacon reads blocks from one configured node. A verifier should always look
   the block up on an independent node or explorer.
6. **RngConsumer** has only been exercised on a mock chain.

## API

| Route | |
|---|---|
| `POST /v1/rng/draw` | `{purpose, clientSeed, count (≤256), min, max, block?, notBefore?}`, all optional. 200 finalized, 202 pending (oracle / `next`), 502 oracle error |
| `GET /v1/rng/verify/:id` | recomputes seed, values, chain link, anchor, round id and block rule |
| `GET /v1/rng/requests/:id` | the stored draw record |
| `GET /v1/rng/requests/:id/inclusion` | epoch, leaf index, Merkle path (`status: open` until the epoch closes) |
| `GET /v1/rng/chain` · `/anchors` | current hash-chain anchor and remaining reveals · every anchor ever published |
| `GET /v1/rng/epochs?limit=` · `/epochs/:n` | epoch headers with anchor tx · one epoch with every leaf |
| `GET /v1/rng/anchor` | network, operator key and address, NFT, contract source + ErgoTree, last anchored epoch |
| `GET /v1/rng/beacon` · `/access` · `/health` | beacon status · access mode · liveness |

Full contract: [`api/openapi.yaml`](api/openapi.yaml). The ERGO.games deployment exposes the public
read and draw routes at `https://ergo.games/api/rng/*`.

Outside projects can use the service too: [`sdk/`](sdk) is a dependency-free client and verifier,
and an optional API-key mode (`RNG_ACCESS=keys`, keys made with `node scripts/rng-key.mjs new <id>
"<name>"`, only hashes stored) namespaces outside draws as `ext.<keyId>.<purpose>` so they can never
draw under an ERGO.games purpose.

## Run it

```bash
npm install
npm test          # vitest: hash chain, draws, beacon, epochs, anchor + consumer contracts, SDK
npm run dev       # build + start on :4400 (chain mode, in memory)
```

With `RNG_STATE_DIR` set, the chain, cursor, anchors, draws, leaves and epochs persist there, so a
restart continues the same chain. Two files in it are secrets (mode 0600, never served):
`chain.json` (the chain's terminal value) and `anchor-wallet.json` (the anchor operator mnemonic;
fund its address from `GET /v1/rng/anchor`). `RNG_STATE_DIR=<dir> npm run anchor:preflight -- --network mainnet
--node <url>` (after `npm run build`) checks a node and wallet are ready without sending anything. A `Dockerfile` is included
(healthcheck `/health`).

## Env vars

| Var | Default | Notes |
|---|---|---|
| `RNG_MODE` | `chain` | `chain` (`dev` is the old name) or `oracle` |
| `PORT` / `HOST` | `4400` / `0.0.0.0` | |
| `RNG_DEV_OPERATOR_SECRET` | random per boot | stable local-operator entropy across restarts |
| `RNG_STATE_DIR` | — | persist chain, draws, epochs and anchor state |
| `RNG_EPOCH_SECONDS` | `86400` | epoch length |
| `RNG_ANCHOR_NODE_URL` | — | Ergo node (extra index on) for anchoring; unset = no anchoring |
| `RNG_ANCHOR_NETWORK` | `testnet` | `testnet` or `mainnet` |
| `RNG_ANCHOR_TX_LINK` | explorer / node URL | link template, `{txId}` replaced |
| `RNG_ANCHOR_TICK_SECONDS` | `60` | anchorer reconcile interval |
| `RNG_BEACON_NODE_URL` | `RNG_ANCHOR_NODE_URL` | node for the block beacon; `RNG_BEACON_DISABLE=1` turns it off |
| `RNG_BEACON_POLL_MS` | `10000` | |
| `RNG_ACCESS` / `RNG_API_KEYS_FILE` / `RNG_TRUSTED_IPS` | `off` | optional API keys for outside callers |
| `VRF_ORACLE_URL` / `VRF_ORACLE_MAX_SUBMISSIONS` / `VRF_ORACLE_TIMEOUT_MS` | — / `2` / `25000` | oracle mode |

## Names that must never change

These strings are hashed into every seed or checked by verify. Renaming one breaks every past
proof, so a change means a new scheme version (v2) with v1 verifiable forever:

- domain tag prefix `co2t-rng:v1:` and round id prefix `co2t-rng-` (`co2t` is this project's
  original codename),
- operator ids `dev-chain-operator`, `dev-local-operator`, `ergo-block`,
- leaf, epoch and genesis prefixes `ergo-rng:draw:v1|`, `ergo-rng:skip:v1|`, `ergo-rng:epoch:v1|`,
  `ergo-rng:genesis:v1`.
