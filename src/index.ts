import { randomBytes } from "node:crypto";
import { RngService, parseRngMode } from "./rngService.js";
import { createRngServer } from "./server.js";
import { EpochAnchorer } from "./anchor/anchorer.js";
import { BlockBeacon, ergoNodeSource } from "./beacon.js";
import { AccessControl, loadAccessConfig } from "./access.js";

const PORT = Number(process.env.PORT ?? 4400);
const HOST = process.env.HOST ?? "0.0.0.0";

// RNG_MODE=chain (default) or oracle; "dev" is the old name of "chain" and still works.
const mode = parseRngMode(process.env.RNG_MODE);

// Ergo block beacon: each draw mixes in the newest block id, so nobody can work out
// upcoming draws in advance. Defaults to the anchoring node; RNG_BEACON_DISABLE=1 turns it off.
const beaconNodeUrl = (process.env.RNG_BEACON_NODE_URL ?? process.env.RNG_ANCHOR_NODE_URL)
  ?.trim()
  .replace(/\/+$/, "");
const beacon =
  beaconNodeUrl && process.env.RNG_BEACON_DISABLE !== "1" && mode === "chain"
    ? new BlockBeacon(ergoNodeSource(beaconNodeUrl), {
        pollMs: Math.max(2_000, Number(process.env.RNG_BEACON_POLL_MS ?? 10_000) || 10_000)
      })
    : undefined;
beacon?.start();

const service = new RngService({
  mode,
  devOperatorSecret: process.env.RNG_DEV_OPERATOR_SECRET ?? randomBytes(32).toString("hex"),
  oracleUrl: process.env.VRF_ORACLE_URL?.trim().replace(/\/+$/, "") || undefined,
  oracleMaxSubmissions: Math.max(1, Number(process.env.VRF_ORACLE_MAX_SUBMISSIONS ?? 2) || 2),
  oracleTimeoutMs: Math.max(1000, Number(process.env.VRF_ORACLE_TIMEOUT_MS ?? 25_000) || 25_000),
  stateDir: process.env.RNG_STATE_DIR?.trim() || undefined,
  beacon
});

// Epochs: close the draws since the last epoch every RNG_EPOCH_SECONDS (none → no epoch).
const epochSeconds = Math.max(30, Number(process.env.RNG_EPOCH_SECONDS ?? 86400) || 86400);
const stateDir = process.env.RNG_STATE_DIR?.trim();
const anchorNodeUrl = process.env.RNG_ANCHOR_NODE_URL?.trim().replace(/\/+$/, "");
let anchorer: EpochAnchorer | undefined;
if (service.epochs && stateDir && anchorNodeUrl) {
  const network = process.env.RNG_ANCHOR_NETWORK?.trim() === "mainnet" ? "mainnet" : "testnet";
  anchorer = new EpochAnchorer(
    {
      nodeUrl: anchorNodeUrl,
      network,
      stateDir,
      txLinkTemplate:
        process.env.RNG_ANCHOR_TX_LINK?.trim() ||
        (network === "mainnet"
          ? "https://explorer.ergoplatform.com/en/transactions/{txId}"
          : `${anchorNodeUrl}/blockchain/transaction/byId/{txId}`)
    },
    service.epochs
  );
  console.log(`[ergo-games-rng] anchoring epochs on ${anchorer.status().network} as ${anchorer.operatorAddress}`);
}
if (service.epochs) {
  const epochs = service.epochs;
  setInterval(() => {
    const closed = epochs.close();
    if (closed) console.log(`[ergo-games-rng] epoch ${closed.epoch} closed: ${closed.leafCount} leaves, root ${closed.rootHex}`);
  }, epochSeconds * 1000).unref();
}
if (anchorer) {
  const a = anchorer;
  const tick = () =>
    void a.tick().then(() => {
      const err = a.status().lastError;
      if (err) console.warn(`[ergo-games-rng] anchor: ${err}`);
    });
  setTimeout(tick, 5_000).unref();
  setInterval(tick, Math.max(30, Number(process.env.RNG_ANCHOR_TICK_SECONDS ?? 60) || 60) * 1000).unref();
}

// Outside-user access (RNG_ACCESS=off by default: nothing changes for ERGO.games).
const access = new AccessControl(loadAccessConfig());

const server = createRngServer(
  service,
  anchorer,
  beacon,
  access,
);
server.listen(PORT, HOST, () => {
  console.log(`[ergo-games-rng] mode=${mode} listening on http://${HOST}:${PORT}`);
  if (mode === "chain") {
    console.log(`[ergo-games-rng] chain anchor: ${service.chainInfo()?.anchorHex}`);
    console.log(`[ergo-games-rng] block beacon: ${beacon ? "on" : "off"}`);
  }
  console.log(`[ergo-games-rng] access: ${access.config.mode}${access.config.mode === "keys" ? ` (${access.config.keys.length} keys)` : ""}`);
});
