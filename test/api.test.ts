import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from '../src/app.js';
import { MemoryStore } from '../src/memory-store.js';

const a = 'tenant-a-test-only-key-0000000001';
const b = 'tenant-b-test-only-key-0000000002';
let server: Server;
let base: string;
const store = new MemoryStore();
before(async () => {
  server = createApp({ store, credentials: [{ key: a, tenantId: 'a' },{ key: b, tenantId:'b' }], log: () => {} }).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  base = 'http://127.0.0.1:' + addr.port;
});
after(async () => { await new Promise<void>((resolve,reject) => server.close(err => err ? reject(err) : resolve())); });

async function request(path: string, key?: string, body?: unknown, idempotencyKey?: string) {
  return fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(key ? {'x-api-key': key} : {}), ...(body === undefined ? {} : {'content-type':'application/json'}), ...(idempotencyKey ? {'idempotency-key':idempotencyKey} : {}) }, ...(body === undefined ? {} : {body:JSON.stringify(body)}) });
}
async function resource(key: string) {
  const res = await request('/v1/resources', key, { name: 'Room' });
  assert.equal(res.status, 201);
  return (await res.json()).id as string;
}
test('health and missing credentials', async () => {
  assert.equal((await request('/health/live')).status, 200);
  assert.equal((await request('/health/ready')).status, 200);
  assert.equal((await request('/v1/resources')).status, 401);
});
test('tenant isolation, idempotency, conflicts and adjacent intervals', async () => {
  const id = await resource(a);
  const input = { resourceId: id, startsAt: '2027-01-01T10:00:00Z', endsAt: '2027-01-01T11:00:00Z' };
  assert.equal((await request('/v1/bookings', b, input, 'tenant-b-attempt')).status, 404);
  const first = await request('/v1/bookings', a, input, 'book-1');
  assert.equal(first.status, 201);
  const booking = await first.json();
  const replay = await request('/v1/bookings', a, {...input, startsAt:'2027-01-01T14:00:00+04:00'}, 'book-1');
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.equal((await replay.json()).id, booking.id);
  const mismatch = await request('/v1/bookings', a, {...input, endsAt:'2027-01-01T12:00:00Z'}, 'book-1');
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).error, 'IDEMPOTENCY_MISMATCH');
  const overlap = await request('/v1/bookings', a, input, 'book-2');
  assert.equal(overlap.status, 409);
  assert.equal((await overlap.json()).error, 'BOOKING_CONFLICT');
  assert.equal((await request('/v1/bookings', a, {...input, startsAt:input.endsAt, endsAt:'2027-01-01T12:00:00Z'}, 'book-3')).status,201);
  assert.deepEqual(await (await request('/v1/bookings', b)).json(),[]);
  assert.equal((await (await request('/v1/bookings', a)).json()).length,2);
});
test('rejects malformed intervals and client-supplied tenant identities', async () => {
  const id = await resource(a);
  assert.equal((await request('/v1/bookings', a,{resourceId:id,startsAt:'2027-01-01T12:00:00Z',endsAt:'2027-01-01T11:00:00Z'},'bad')).status,400);
  assert.equal((await request('/v1/resources', a,{name:'Spoof',tenantId:'b'})).status,400);
  assert.equal((await request('/v1/bookings', a,{resourceId:id,startsAt:'2027-01-01T10:00:00Z',endsAt:'2027-01-01T11:00:00Z'})).status,400);
});
test('emits metrics without tenant or credential labels', async () => {
  const metrics = await (await request('/metrics')).text();
  assert.match(metrics,/booking_http_requests_total/);
  assert(!metrics.includes(a));
});
test('serves the same-origin booking dashboard', async () => {
  const html = await request('/');
  assert.equal(html.status,200);
  assert.match(await html.text(),/Slotline/);
  assert.match(html.headers.get('content-security-policy') ?? '',/frame-ancestors 'none'/);
  const js = await request('/dashboard.js');
  assert.equal(js.status,200);
  assert.match(await js.text(),/Idempotency-Key/);
});
