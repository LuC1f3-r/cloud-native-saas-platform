import express, { type Request, type Response, type NextFunction } from 'express';
import { resolve } from 'node:path';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DomainError, normalizeBooking, type BookingStore } from './domain.js';
import type { RateLimiter } from './rate-limit.js';

export type TenantCredential = { tenantId: string; key: string };
type Options = { store: BookingStore; credentials: TenantCredential[]; limiter?: RateLimiter; readiness?: () => Promise<void>; log?: (record: Record<string, unknown>) => void };
const digest = (value: string) => createHash('sha256').update(value).digest();
const resourceSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();
const bookingSchema = z.object({ resourceId: z.uuid(), startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }) }).strict();
const keySchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9._:-]+$/);

export function createApp({ store, credentials, limiter, readiness, log = record => console.log(JSON.stringify(record)) }: Options) {
  const app = express();
  app.disable('x-powered-by');
  const keys = credentials.map(c => ({ tenantId: c.tenantId, hash: digest(c.key) }));
  const counts = new Map<number, number>();
  let limiterErrors = 0;
  app.use((req, res, next) => {
    const requestId = randomUUID();
    const start = performance.now();
    res.setHeader('X-Request-Id', requestId);
    res.on('finish', () => {
      counts.set(res.statusCode, (counts.get(res.statusCode) ?? 0) + 1);
      log({ requestId, method: req.method, route: req.route?.path ?? 'unmatched', status: res.statusCode, durationMs: Math.round(performance.now() - start) });
    });
    next();
  });
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (req.path.startsWith('/v1/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.static(resolve(process.cwd(), 'web'), { index: 'index.html' }));
  app.use(express.json({ limit: '16kb' }));
  app.get('/health/live', (_req, res) => { res.json({ status: 'ok' }); });
  app.get('/health/ready', async (_req, res) => {
    try { await store.ping(); await readiness?.(); res.json({ status: 'ready' }); }
    catch { res.status(503).json({ status: 'unavailable' }); }
  });
  app.get('/metrics', (_req, res) => {
    res.type('text/plain').send([
      '# TYPE booking_http_requests_total counter',
      ...[...counts].map(([status, count]) => 'booking_http_requests_total{status="' + status + '"} ' + count),
      '# TYPE booking_rate_limiter_errors_total counter',
      'booking_rate_limiter_errors_total ' + limiterErrors,
      ''
    ].join('\n'));
  });
  app.use('/v1', async (req, res, next) => {
    const header = req.get('x-api-key');
    if (!header) return next(new DomainError(401, 'UNAUTHENTICATED', 'Valid API key required'));
    const hash = digest(header);
    const match = keys.find(k => timingSafeEqual(k.hash, hash));
    if (!match) return next(new DomainError(401, 'UNAUTHENTICATED', 'Valid API key required'));
    res.locals.tenantId = match.tenantId;
    if (limiter) {
      try {
        const result = await limiter.check(match.tenantId);
        if (!result.allowed) {
          res.setHeader('Retry-After', String(result.retryAfter));
          return next(new DomainError(429, 'RATE_LIMITED', 'Too many requests'));
        }
      } catch {
        // Availability over quota enforcement during a transient Redis outage.
        // Track failures without logging credentials or request bodies.
        limiterErrors += 1;
        log({ level: 'warn', event: 'rate_limiter_unavailable' });
      }
    }
    next();
  });
  app.post('/v1/resources', async (req, res) => {
    const input = resourceSchema.parse(req.body);
    res.status(201).json(await store.createResource(res.locals.tenantId, input.name));
  });
  app.get('/v1/resources', async (_req, res) => { res.json(await store.listResources(res.locals.tenantId)); });
  app.post('/v1/bookings', async (req, res) => {
    const key = keySchema.parse(req.get('idempotency-key'));
    const input = normalizeBooking(bookingSchema.parse(req.body));
    const result = await store.createBooking(res.locals.tenantId, key, input);
    res.setHeader('Idempotency-Replayed', String(result.replayed));
    res.status(result.replayed ? 200 : 201).json(result.booking);
  });
  app.get('/v1/bookings', async (_req, res) => { res.json(await store.listBookings(res.locals.tenantId)); });
  app.use((_req, _res, next) => next(new DomainError(404, 'NOT_FOUND', 'Not found')));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof DomainError) { res.status(error.status).json({ error: error.code, message: error.message }); return; }
    if (error instanceof z.ZodError) { res.status(400).json({ error: 'INVALID_INPUT', message: 'Invalid request' }); return; }
    if (typeof error === 'object' && error !== null && 'type' in error) {
      if (error.type === 'entity.parse.failed') { res.status(400).json({ error: 'INVALID_JSON', message: 'Invalid JSON body' }); return; }
      if (error.type === 'entity.too.large') { res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'Request too large' }); return; }
    }
    log({ level: 'error', event: 'internal_error' });
    res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Unexpected error' });
  });
  return app;
}
