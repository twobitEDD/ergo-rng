import type { DrawRecord } from "./verify.js";

export interface DrawRequest {
  /** What the draw is for; keyed draws are namespaced by the server as ext.<keyId>.<purpose>. */
  purpose?: string;
  /** Your seed: committed into the proof, so you can show it was used. Strongly recommended. */
  clientSeed?: string;
  count?: number;
  min?: number;
  max?: number;
}

export interface RngClientOptions {
  /** e.g. "https://ergo.games/api/rng" (public proxy) or "http://localhost:4400" (direct). */
  baseUrl: string;
  /** Needed only when the server runs RNG_ACCESS=keys. */
  apiKey?: string;
  fetch?: typeof fetch;
}

/** Thin HTTP client. Public proxy paths drop the /v1/rng prefix; direct servers keep it. */
export class RngClient {
  private readonly base: string;
  private readonly f: typeof fetch;
  constructor(private readonly opts: RngClientOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.f = opts.fetch ?? fetch;
  }

  private url(path: string): string {
    return /\/api\/rng$/.test(this.base) ? `${this.base}${path}` : `${this.base}/v1/rng${path}`;
  }

  private async json<T>(res: Response): Promise<T> {
    const body = (await res.json()) as T & { error?: string };
    if (!res.ok && res.status !== 202) throw new Error(`ergo-games-rng ${res.status}: ${body.error ?? res.statusText}`);
    return body;
  }

  async draw(req: DrawRequest = {}): Promise<DrawRecord> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`;
    return this.json(await this.f(this.url("/draw"), { method: "POST", headers, body: JSON.stringify(req) }));
  }

  async getDraw(requestId: string): Promise<DrawRecord> {
    return this.json(await this.f(this.url(`/requests/${requestId}`)));
  }

  /** Anchors the service has published (trust roots for verifyDraw's trustedAnchors). */
  async anchors(): Promise<string[]> {
    const body = await this.json<{ anchors: Array<{ anchorHex: string }> }>(await this.f(this.url("/anchors")));
    return body.anchors.map((a) => a.anchorHex);
  }
}
