/**
 * Ergo block beacon: the newest block header id becomes one more entropy contribution.
 *
 * The hash chain and the local operator secret are both known to whoever runs this
 * service, so without an outside input the operator could compute any upcoming draw.
 * A block id doesn't exist until miners find it, so mixing it in means nobody — the
 * operator included — can work out a draw before that block.
 *
 * Two rules:
 *  - "latest": the newest block seen when the draw is made (no wait; the default).
 *  - "next": the block at (newest height when requested) + 1, so a block mined after the
 *    request is on record (waits ~2 min). The height is fixed up front, so the operator
 *    can't wait for a block it likes. Used for seeds that may wait (daily/weekly boards).
 */
export interface BlockRef {
  height: number;
  headerId: string;
  /** Block timestamp (ms since epoch), as set by its miner. */
  timestamp: number;
}

export interface BeaconSource {
  latest(): Promise<BlockRef>;
  /** Main-chain block at `height`. */
  atHeight(height: number): Promise<BlockRef>;
}

function parseHeader(h: { id?: unknown; height?: unknown; timestamp?: unknown } | undefined): BlockRef {
  if (
    !h ||
    typeof h.id !== "string" ||
    !/^[0-9a-f]{64}$/i.test(h.id) ||
    typeof h.height !== "number" ||
    typeof h.timestamp !== "number"
  ) {
    throw new Error("malformed block header");
  }
  return { height: h.height, headerId: h.id.toLowerCase(), timestamp: h.timestamp };
}

/** Reads headers from an Ergo node's REST API. */
export function ergoNodeSource(nodeUrl: string, timeoutMs = 10_000): BeaconSource {
  const get = async (path: string): Promise<any> => {
    const res = await fetch(`${nodeUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${path} → ${res.status}`);
    return res.json();
  };
  return {
    async latest() {
      const body = await get("/blocks/lastHeaders/1");
      return parseHeader(Array.isArray(body) ? body[body.length - 1] : undefined);
    },
    async atHeight(height) {
      const ids = await get(`/blocks/at/${height}`);
      const id = Array.isArray(ids) ? ids[0] : undefined;
      if (typeof id !== "string" || !/^[0-9a-f]{64}$/i.test(id)) throw new Error(`no block at ${height}`);
      const block = parseHeader(await get(`/blocks/${id}/header`));
      if (block.height !== height) throw new Error(`block ${id} is not at ${height}`);
      return block;
    }
  };
}

export interface BlockBeaconOptions {
  /** How often to poll the node. */
  pollMs?: number;
  /** A cached block older than this (by when we last saw the node) is not used. */
  maxStaleMs?: number;
}

export class BlockBeacon {
  private block: BlockRef | null = null;
  private seenAt = 0;
  private waiters: Array<{ afterHeight: number; resolve: (b: BlockRef) => void }> = [];
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | null = null;
  lastError: string | null = null;
  private readonly pollMs: number;
  private readonly maxStaleMs: number;

  constructor(
    private readonly source: BeaconSource,
    options: BlockBeaconOptions = {},
    private readonly now: () => number = Date.now
  ) {
    this.pollMs = options.pollMs ?? 10_000;
    this.maxStaleMs = options.maxStaleMs ?? 90_000;
  }

  start(): void {
    if (this.timer) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One node read; resolves waiters whose block has arrived. */
  poll(): Promise<void> {
    if (this.polling) return this.polling;
    this.polling = (async () => {
      try {
        const block = await this.source.latest();
        if (!this.block || block.height >= this.block.height) this.block = block;
        this.seenAt = this.now();
        this.lastError = null;
        const ready = this.waiters.filter((w) => this.block!.height > w.afterHeight);
        this.waiters = this.waiters.filter((w) => this.block!.height <= w.afterHeight);
        for (const w of ready) w.resolve(this.block);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : "beacon read failed";
      } finally {
        this.polling = null;
      }
    })();
    return this.polling;
  }

  /** Newest block, or null when the node hasn't answered recently. */
  current(): BlockRef | null {
    if (!this.block || this.now() - this.seenAt > this.maxStaleMs) return null;
    return this.block;
  }

  /**
   * Resolves with the main-chain block at `height` once the node has it; rejects after
   * `timeoutMs`. Polls faster than usual while someone waits.
   */
  async blockAt(height: number, timeoutMs: number): Promise<BlockRef> {
    const fresh = this.current();
    if (!fresh || fresh.height < height) {
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          afterHeight: height - 1,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new Error(`timed out waiting for Ergo block ${height}`));
        }, timeoutMs);
        timer.unref();
        this.waiters.push(waiter);
      });
    }
    const latest = this.current();
    if (latest && latest.height === height) return latest;
    return this.source.atHeight(height);
  }

  status(): { block: BlockRef | null; fresh: boolean; seenAt: string | null; lastError: string | null } {
    return {
      block: this.block,
      fresh: this.current() !== null,
      seenAt: this.seenAt ? new Date(this.seenAt).toISOString() : null,
      lastError: this.lastError
    };
  }
}

/** Operator id for the block contribution in the entropy mix. */
export const BLOCK_OPERATOR_ID = "ergo-block";
