import { createHash } from 'node:crypto';

/**
 * Fixed one-minute window counters, in this process's memory only. A token is counted under its SHA-256, never kept as
 * itself, and every counter is dropped when the window rolls over.
 * ponytail: per process; several instances each allow the full rate. A shared store when this runs as more than one.
 */
export class RateLimiter {
  private counts = new Map<string, number>();
  private windowEnds = 0;

  constructor(
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one request against every key; returns the seconds to wait when any key is over its limit, else 0. */
  take(keys: Array<[key: string, limit: number]>): number {
    const now = this.now();
    if (now >= this.windowEnds) {
      this.counts.clear();
      this.windowEnds = now + this.windowMs;
    }
    let over = false;
    for (const [key, limit] of keys) {
      const count = (this.counts.get(key) ?? 0) + 1;
      this.counts.set(key, count);
      if (count > limit) over = true;
    }
    return over ? Math.ceil((this.windowEnds - now) / 1000) : 0;
  }
}

export const tokenKey = (token: string) => `t:${createHash('sha256').update(token).digest('base64url')}`;
