#!/usr/bin/env node
// Make an API key for ergo-games-rng's RNG_ACCESS=keys mode.
//   node scripts/rng-key.mjs new <id> [name]
// Prints the secret key ONCE (give it to the caller) and the JSON entry to add to
// RNG_API_KEYS_FILE. Only the sha256 of the key is stored on the server.
import { createHash, randomBytes } from "node:crypto";

const [cmd, id, ...nameParts] = process.argv.slice(2);
if (cmd !== "new" || !/^[a-z0-9-]{2,24}$/.test(id ?? "")) {
  console.error("usage: node scripts/rng-key.mjs new <id: a-z0-9-, 2-24 chars> [name]");
  process.exit(1);
}
const key = `egr_${id}_${randomBytes(24).toString("base64url")}`;
const entry = {
  id,
  name: nameParts.join(" ") || id,
  keyHash: createHash("sha256").update(key).digest("hex"),
  purposes: [],
  maxPerMinute: 60,
  allowNextBlock: false,
  enabled: true
};
console.log(`Secret key (shown once, give it to the caller):\n  ${key}\n`);
console.log(`Add to RNG_API_KEYS_FILE:\n${JSON.stringify(entry, null, 2)}`);
