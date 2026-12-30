import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { RedisRateLimiter } from '../src/rate-limit.js';
test('Redis quotas are atomic, expire, and isolate tenants', { skip: !process.env.TEST_REDIS_URL }, async () => {
  const client = createClient({ url: process.env.TEST_REDIS_URL! });
  const tenant = randomUUID();
  const other = randomUUID();
  client.on('error', () => {});
  await client.connect();
  try {
    const limit = new RedisRateLimiter(client, 2, 2);
    const decisions = await Promise.all([limit.check(tenant), limit.check(tenant), limit.check(tenant)]);
    assert.equal(decisions.filter(d => d.allowed).length, 2);
    assert.equal((await limit.check(other)).allowed, true);
    const ttl = await client.ttl('booking:ratelimit:' + tenant);
    assert(ttl >= 0 && ttl <= 2);
  } finally {
    await client.del(['booking:ratelimit:'+tenant,'booking:ratelimit:'+other]);
    await client.quit();
  }
});
