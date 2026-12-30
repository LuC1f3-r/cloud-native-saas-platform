import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PostgresStore } from '../src/postgres-store.js';
import { DomainError } from '../src/domain.js';

test('PostgreSQL serializes cross-replica overlaps and idempotent retries', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 });
  const store = new PostgresStore(pool);
  const tenant = 'test-' + randomUUID();
  try {
    const room = await store.createResource(tenant, 'Boardroom');
    const input = { resourceId: room.id, startsAt: '2027-01-01T10:00:00.000Z', endsAt: '2027-01-01T11:00:00.000Z' };
    const retries = await Promise.all([store.createBooking(tenant,'same-key',input),store.createBooking(tenant,'same-key',input)]);
    assert.equal(retries[0].booking.id, retries[1].booking.id);
    assert.equal(retries.filter(b => b.replayed).length,1);
    await assert.rejects(store.createBooking(tenant,'same-key',{...input,endsAt:'2027-01-01T12:00:00.000Z'}),(err:unknown)=>err instanceof DomainError && err.code === 'IDEMPOTENCY_MISMATCH');
    const adjacent = {...input,startsAt:input.endsAt,endsAt:'2027-01-01T12:00:00.000Z'};
    const conflict = await Promise.allSettled([store.createBooking(tenant,'parallel-1',adjacent),store.createBooking(tenant,'parallel-2',adjacent)]);
    assert.equal(conflict.filter(r => r.status === 'fulfilled').length,1);
    assert(conflict.some(r => r.status === 'rejected' && r.reason instanceof DomainError && r.reason.code === 'BOOKING_CONFLICT'));
    await assert.rejects(store.createBooking('other-'+tenant,'other',input),(err:unknown)=>err instanceof DomainError && err.status === 404);
    assert.deepEqual(await store.listBookings('other-'+tenant),[]);
  } finally {
    await pool.query('DELETE FROM bookings WHERE tenant_id=$1',[tenant]);
    await pool.query('DELETE FROM resources WHERE tenant_id=$1',[tenant]);
    await pool.end();
  }
});
