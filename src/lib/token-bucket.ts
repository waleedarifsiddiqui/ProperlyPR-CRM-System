/**
 * An in-memory token bucket per key (unit 6.2, the public API's rate limit).
 * Each key starts with `capacity` tokens; a request takes one; tokens come
 * back continuously at `capacity` per `periodMs`, up to `capacity`. So a key
 * can burst up to `capacity` requests at once and then keeps to the average.
 *
 * Per server process: with several instances each keeps its own buckets
 * (docs/known-limits.md). Pure apart from its own map, so it is easy to reason
 * about; the caller passes the time.
 */
export interface TakeResult {
  ok: boolean;
  /** Whole tokens left after this request. */
  remaining: number;
  /** When refused: seconds until one token is back (at least 1). */
  retryAfterSeconds: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

/** Past this many buckets, full ones (nothing to remember) are dropped. */
const PRUNE_AT = 10_000;

export class TokenBuckets {
  private readonly buckets = new Map<string, Bucket>();
  private readonly perMs: number;

  constructor(
    readonly capacity: number,
    readonly periodMs: number,
  ) {
    this.perMs = capacity / periodMs;
  }

  private level(bucket: Bucket | undefined, now: number): number {
    if (!bucket) return this.capacity;
    return Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.at) * this.perMs);
  }

  take(key: string, now: number): TakeResult {
    if (this.buckets.size > PRUNE_AT) this.prune(now);
    const tokens = this.level(this.buckets.get(key), now);
    if (tokens >= 1) {
      this.buckets.set(key, { tokens: tokens - 1, at: now });
      return { ok: true, remaining: Math.floor(tokens - 1), retryAfterSeconds: 0 };
    }
    this.buckets.set(key, { tokens, at: now });
    return { ok: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / this.perMs / 1000)) };
  }

  /** Whether a request now would be refused, without taking a token. */
  exhausted(key: string, now: number): boolean {
    return this.level(this.buckets.get(key), now) < 1;
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (this.level(bucket, now) >= this.capacity) this.buckets.delete(key);
    }
  }
}
