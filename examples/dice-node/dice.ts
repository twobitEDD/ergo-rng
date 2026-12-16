/**
 * ergo-games-rng example: roll dice with your own seed, then verify the roll yourself.
 *
 *   npx tsx examples/dice-node/dice.ts [clientSeed]
 *
 * Env: RNG_URL (default https://ergo.games/api/rng, the public endpoint), RNG_API_KEY (only
 * when the server runs RNG_ACCESS=keys).
 */
import { RngClient, verifyDraw } from "../../sdk/src/index.js";

const client = new RngClient({
  baseUrl: process.env.RNG_URL ?? "https://ergo.games/api/rng",
  apiKey: process.env.RNG_API_KEY
});

const clientSeed = process.argv[2] ?? `example-${Date.now()}`;
const draw = await client.draw({ purpose: "dice", clientSeed, count: 2, min: 1, max: 6 });
console.log(`rolled ${draw.values?.join(" + ")} (request ${draw.requestId}, mode ${draw.mode})`);

// Verify without trusting the server: recompute the seed and values from the proof, check the
// hash-chain reveal, and check its anchor is one the service published.
const result = verifyDraw(draw, { trustedAnchors: await client.anchors() });
console.log(result.ok ? "verified ✓" : "NOT verified ✗", result.checks);
for (const step of result.manualChecks) console.log(`  also check by hand: ${step}`);
process.exit(result.ok ? 0 : 1);
