import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * A fixed-window counter per key (an IP address). In memory: enough for one container, and it
 * resets on deploy. The per-account lockout in AuthService is the real guard for passwords;
 * this keeps one client from hammering the sign-in and persona endpoints.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  hit(key: string, now = Date.now()) {
    const entry = this.hits.get(key);
    if (!entry || entry.until <= now) {
      this.hits.set(key, { count: 1, until: now + this.windowMs });
      if (this.hits.size > 10_000) this.sweep(now);
      return;
    }
    entry.count++;
    if (entry.count > this.limit) {
      const seconds = Math.ceil((entry.until - now) / 1000);
      throw new HttpException(`too many attempts; try again in ${seconds} s`, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.until <= now) this.hits.delete(k);
  }
}
