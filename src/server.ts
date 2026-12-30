import { Pool } from 'pg';
import { createClient } from 'redis';
import { z } from 'zod';
import { createApp } from './app.js';
import { PostgresStore } from './postgres-store.js';
import { RedisRateLimiter } from './rate-limit.js';

const config = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  TENANT_API_KEYS: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000)
}).parse(process.env);
const credentials = z.array(z.object({ tenantId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), key: z.string().min(24) })).min(1).parse(JSON.parse(config.TENANT_API_KEYS));
if (new Set(credentials.map(c => c.key)).size !== credentials.length) throw new Error('API keys must be unique');

const pool = new Pool({ connectionString: config.DATABASE_URL, max: 10, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
pool.on('error', () => console.error(JSON.stringify({ level: 'error', event: 'postgres_pool_error' })));
const redis = createClient({ url: config.REDIS_URL, socket: { connectTimeout: 3000, reconnectStrategy: retries => Math.min(retries * 100, 3000) }, disableOfflineQueue: true });
redis.on('error', () => console.error(JSON.stringify({ level: 'warn', event: 'redis_connection_error' })));
void redis.connect().catch(() => console.error(JSON.stringify({ level: 'warn', event: 'redis_initial_connect_failed' })));
const app = createApp({ store: new PostgresStore(pool), credentials, limiter: new RedisRateLimiter(redis), readiness: async () => { await redis.ping(); } });
const server = app.listen(config.PORT, '0.0.0.0', () => console.log(JSON.stringify({ event: 'server_started', port: config.PORT })));
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  const timer = setTimeout(() => process.exit(1), 10000).unref();
  server.close(async () => {
    await pool.end();
    if (redis.isOpen) redis.destroy();
    clearTimeout(timer);
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
