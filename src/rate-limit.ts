import type { RedisClientType } from 'redis';

export type RateLimitResult = { allowed: boolean; retryAfter: number };
export interface RateLimiter { check(tenantId: string): Promise<RateLimitResult> }

export class RedisRateLimiter implements RateLimiter {
  constructor(private client: RedisClientType, private limit = 120, private windowSeconds = 60) {}
  async check(tenantId: string): Promise<RateLimitResult> {
    // INCR and EXPIRE must be atomic: a lost EXPIRE would leave a permanent quota.
    const result = await this.client.eval(
      "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; return {n, redis.call('TTL', KEYS[1])}",
      { keys: ['booking:ratelimit:' + tenantId], arguments: [String(this.windowSeconds)] }
    ) as [number, number];
    return { allowed: result[0] <= this.limit, retryAfter: Math.max(1, result[1]) };
  }
}
