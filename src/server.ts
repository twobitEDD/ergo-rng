import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { RngService, DrawInput } from "./rngService.js";
import type { EpochAnchorer } from "./anchor/anchorer.js";
import type { BlockBeacon } from "./beacon.js";
import { GENESIS_ROOT_HEX, headerOf, leafHash } from "./epochs.js";
import { AccessControl } from "./access.js";

const SERVICE_NAME = "ergo-games-rng";
const STARTED_AT = Date.now();

function sendJson(response: ServerResponse<IncomingMessage>, status: number, payload: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("access-control-allow-origin", "*");
  response.end(JSON.stringify(payload));
}

async function parseJsonBody<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf-8");
  return (raw ? JSON.parse(raw) : {}) as T;
}

export function createRngServer(
  service: RngService,
  anchorer?: EpochAnchorer,
  beacon?: BlockBeacon,
  access: AccessControl = new AccessControl({ mode: "off", keys: [], trustedIps: [] }),
) {
  const anchorOf = (epoch: number) => {
    const entry = anchorer?.entry(epoch);
    if (!entry) return null;
    const link = anchorer?.status().txLinkTemplate;
    return {
      txId: entry.txId,
      boxId: entry.box.boxId,
      confirmedHeight: entry.confirmedHeight,
      submittedAt: entry.submittedAt,
      txUrl: link ? link.replace("{txId}", entry.txId) : null
    };
  };

  return createServer(async (request, response) => {
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (method === "OPTIONS") {
        response.statusCode = 204;
        response.setHeader("access-control-allow-origin", "*");
        response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
        response.setHeader("access-control-allow-headers", "content-type, authorization, x-rng-key");
        response.end();
        return;
      }

      if (method === "GET" && (path === "/health" || path === "/healthz")) {
        sendJson(response, 200, {
          ok: true,
          service: SERVICE_NAME,
          mode: service.mode,
          uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000)
        });
        return;
      }

      if (method === "GET" && path === "/v1/rng/chain") {
        const info = service.chainInfo();
        if (!info) {
          sendJson(response, 404, { error: "hash chain only available in chain mode" });
          return;
        }
        sendJson(response, 200, { ...info, mode: service.mode });
        return;
      }

      if (method === "GET" && path === "/v1/rng/access") {
        sendJson(response, 200, access.status());
        return;
      }

      if (method === "GET" && path === "/v1/rng/beacon") {
        sendJson(response, 200, beacon ? { enabled: true, ...beacon.status() } : { enabled: false });
        return;
      }

      if (method === "GET" && path === "/v1/rng/anchors") {
        sendJson(response, 200, { anchors: service.anchors(), mode: service.mode });
        return;
      }

      if (method === "GET" && path === "/v1/rng/anchor") {
        sendJson(response, 200, anchorer ? anchorer.status() : { enabled: false, genesisRootHex: GENESIS_ROOT_HEX });
        return;
      }

      if (method === "GET" && path === "/v1/rng/epochs") {
        if (!service.epochs) {
          sendJson(response, 404, { error: "epochs need a persisted hash chain (RNG_STATE_DIR)" });
          return;
        }
        const limit = Number(url.searchParams.get("limit") ?? 25);
        const epochs = service.epochs.list(Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 200) : 25);
        sendJson(response, 200, {
          genesisRootHex: GENESIS_ROOT_HEX,
          openLeaves: service.epochs.pendingCount,
          epochs: epochs.map((h) => ({ ...h, anchor: anchorOf(h.epoch) })),
          anchor: anchorer ? anchorer.status() : { enabled: false }
        });
        return;
      }

      const epochMatch = path.match(/^\/v1\/rng\/epochs\/(\d{1,9})$/);
      if (method === "GET" && epochMatch) {
        const epoch = service.epochs?.get(Number(epochMatch[1]));
        if (!epoch) {
          sendJson(response, 404, { error: "epoch not found" });
          return;
        }
        sendJson(response, 200, {
          ...headerOf(epoch),
          leaves: epoch.leaves.map((leaf) => ({ ...leaf, leafHex: leafHash(leaf) })),
          anchor: anchorOf(epoch.epoch)
        });
        return;
      }

      const inclusionMatch = path.match(/^\/v1\/rng\/requests\/([0-9a-fA-F-]{36})\/inclusion$/);
      if (method === "GET" && inclusionMatch) {
        const proof = service.epochs?.inclusion(inclusionMatch[1]) ?? null;
        if (!proof) {
          sendJson(response, 404, { error: "draw not in the epoch log" });
          return;
        }
        if (proof === "open") {
          sendJson(response, 200, { status: "open", note: "the draw's epoch has not closed yet" });
          return;
        }
        sendJson(response, 200, { status: "closed", ...proof, anchor: anchorOf(proof.epoch) });
        return;
      }

      if (method === "POST" && path === "/v1/rng/draw") {
        const body = await parseJsonBody<DrawInput>(request);
        const decision = access.checkDraw(request, body.purpose?.trim() || "generic", body.block);
        if (!decision.allowed) {
          sendJson(response, decision.status, { error: decision.error });
          return;
        }
        const record = await service.draw({ ...body, purpose: decision.purpose });
        const status = record.status === "finalized" ? 200 : record.status === "pending" ? 202 : 502;
        sendJson(response, status, record);
        return;
      }


      if (method === "GET" && path === "/v1/rng/requests") {
        const limit = Number(url.searchParams.get("limit") ?? 25);
        sendJson(response, 200, {
          requests: service.listRequests(Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 100) : 25)
        });
        return;
      }

      const requestMatch = path.match(/^\/v1\/rng\/requests\/([0-9a-fA-F-]{36})$/);
      if (method === "GET" && requestMatch) {
        const record = service.getRequest(requestMatch[1]);
        if (!record) {
          sendJson(response, 404, { error: "request not found" });
          return;
        }
        sendJson(response, 200, record);
        return;
      }

      const verifyMatch = path.match(/^\/v1\/rng\/verify\/([0-9a-fA-F-]{36})$/);
      if (method === "GET" && verifyMatch) {
        const result = service.verify(verifyMatch[1]);
        if (!result) {
          sendJson(response, 404, { error: "request not found" });
          return;
        }
        sendJson(response, 200, result);
        return;
      }

      sendJson(response, 404, { error: "not found" });
    } catch (error) {
      sendJson(response, 400, {
        error: error instanceof Error ? error.message : "unknown error"
      });
    }
  });
}
