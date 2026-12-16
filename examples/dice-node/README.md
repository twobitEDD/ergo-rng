# Dice example

Rolls two dice through ergo-games-rng with your own client seed, then verifies the roll locally
with the SDK. Nothing the server says about itself is trusted.

```bash
npx tsx examples/dice-node/dice.ts my-seed
```

- `RNG_URL`: default `https://ergo.games/api/rng` (public). A local server: `http://localhost:4400`.
- `RNG_API_KEY`: only when the server runs `RNG_ACCESS=keys`.

The draw's `entropyDomainTag` commits to `sha256(your seed)`, so you can show your seed was used.
For extra assurance, look the mixed-in Ergo block up on any explorer (the script prints its id).
