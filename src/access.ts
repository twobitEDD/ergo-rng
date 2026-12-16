import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";

/**
 * Access control for outside users of ergo-games-rng (owner, 2026-11-11: "a permission system
 * for now that is disabled but get it ready").
 *
 * RNG_ACCESS=off (default): every draw is allowed, exactly as before. ERGO.games is unaffected.
 * RNG_ACCESS=keys: POST /v1/rng/draw needs an API key (`Authorization: Bearer <key>` or
 *   `x-rng-key: <key>`), except from RNG_TRUSTED_IPS (the hub BFF / platform-api on the Docker
 *   network). Verification routes (verify, chain, anchors, epochs, inclusion, beacon, health)
 *   stay public in every mode: anyone must be able to check a draw.
 *
 * Keys live in RNG_API_KEYS_FILE (JSON array of ApiKeyEntry). Only a sha256 of each key is
 * stored; make one with `node scripts/rng-key.mjs new <name>`.
 *
 * A keyed draw's purpose is namespaced as `ext.<keyId>.<purpose>`, so outside callers can never
 * produce a draw under an ERGO.games purpose (daily boards, weekly prizes, card decks), and two
 * callers' draws can't collide. The namespace is part of the hashed domain tag, so a proof shows
 * which key asked for it.
 */
export type AccessMode = "off" | "keys";

export interface ApiKeyEntry {
  /** Short public id, [a-z0-9-]{2,24}; appears in the purpose namespace and in logs. */
  id: string;
  /** Who it belongs to (free text, never sent to callers). */
  name: string;
  /** sha256 hex of the secret key. */
  keyHash: string;
  /** Purposes this key may use (exact, or a prefix ending in "*"). Empty or missing = any. */
  purposes?: string[];
  /** Draws per minute (default 60). */
  maxPerMinute?: number;
  /** Allow block: "next" draws (they hold a pending draw open for a block; default false). */
  allowNextBlock?: boolean;
  enabled?: boolean;
}

export interface AccessConfig {
  mode: AccessMode;
  keys: ApiKeyEntry[];
  trustedIps: string[];
}

export type AccessDecision =
  | { allowed: true; keyId?: string; purpose: string }
  | { allowed: false; status: 401 | 403 | 429; error: string };

const KEY_ID = /^[a-z0-9-]{2,24}$/;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function loadAccessConfig(env: NodeJS.ProcessEnv = process.env): AccessConfig {
  const mode: AccessMode = (env.RNG_ACCESS ?? "off").trim().toLowerCase() === "keys" ? "keys" : "off";
  const trustedIps = (env.RNG_TRUSTED_IPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let keys: ApiKeyEntry[] = [];
  const file = env.RNG_API_KEYS_FILE?.trim();
  if (file) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error("RNG_API_KEYS_FILE must hold a JSON array");
    keys = parsed as ApiKeyEntry[];
  }
  for (const k of keys) {
    if (!KEY_ID.test(k.id)) throw new Error(`api key id "${k.id}" must match ${KEY_ID}`);
    if (!/^[0-9a-f]{64}$/.test(k.keyHash)) throw new Error(`api key ${k.id}: keyHash must be sha256 hex`);
  }
  if (mode === "keys" && keys.length === 0 && trustedIps.length === 0) {
    throw new Error("RNG_ACCESS=keys needs RNG_API_KEYS_FILE and/or RNG_TRUSTED_IPS, or every draw is refused");
  }
  return { mode, keys, trustedIps };
}

function presentedKey(request: IncomingMessage): string | undefined {
  const auth = request.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const header = request.headers["x-rng-key"];
  return typeof header === "string" ? header.trim() : undefined;
}

function remoteIp(request: IncomingMessage): string {
  return (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
}

function purposeAllowed(entry: ApiKeyEntry, purpose: string): boolean {
  if (!entry.purposes || entry.purposes.length === 0) return true;
  return entry.purposes.some((p) => (p.endsWith("*") ? purpose.startsWith(p.slice(0, -1)) : p === purpose));
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

export class AccessControl {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(readonly config: AccessConfig, private readonly now: () => number = Date.now) {}

  /** Decide a draw request. `purpose` is the caller's purpose (default "generic"). */
  checkDraw(request: IncomingMessage, purpose: string, block: string | undefined): AccessDecision {
    if (this.config.mode === "off") return { allowed: true, purpose };
    if (this.config.trustedIps.includes(remoteIp(request))) return { allowed: true, purpose };

    const key = presentedKey(request);
    if (!key) return { allowed: false, status: 401, error: "API key required (Authorization: Bearer <key>)" };
    const hash = sha256Hex(key);
    const entry = this.config.keys.find((k) => sameHash(k.keyHash, hash));
    if (!entry || entry.enabled === false) return { allowed: false, status: 401, error: "unknown or disabled API key" };
    if (!purposeAllowed(entry, purpose)) return { allowed: false, status: 403, error: `purpose "${purpose}" not allowed for this key` };
    if (block === "next" && !entry.allowNextBlock) return { allowed: false, status: 403, error: 'block: "next" not allowed for this key' };

    const limit = Math.max(1, entry.maxPerMinute ?? 60);
    const t = this.now();
    const w = this.windows.get(entry.id);
    if (!w || t - w.start >= 60_000) this.windows.set(entry.id, { start: t, count: 1 });
    else if (w.count >= limit) return { allowed: false, status: 429, error: `rate limit: ${limit} draws per minute` };
    else w.count += 1;

    return { allowed: true, keyId: entry.id, purpose: `ext.${entry.id}.${purpose}` };
  }

  /** Public summary for GET /v1/rng/access (no names, no hashes). */
  status(): { mode: AccessMode; keys: number; publicRoutes: string[] } {
    return {
      mode: this.config.mode,
      keys: this.config.keys.filter((k) => k.enabled !== false).length,
      publicRoutes: ["/health", "/v1/rng/verify/:id", "/v1/rng/requests/:id", "/v1/rng/chain", "/v1/rng/anchors", "/v1/rng/epochs", "/v1/rng/beacon"]
    };
  }
}
