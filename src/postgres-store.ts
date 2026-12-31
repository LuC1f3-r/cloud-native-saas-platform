import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { bookingFingerprint, DomainError, type BookingStore, type Booking, type Resource, type BookingInput, type BookingResult } from './domain.js';

type BookingRow = { id: string; tenant_id: string; resource_id: string; starts_at: Date; ends_at: Date; created_at: Date; request_fingerprint: string };
type ResourceRow = { id: string; tenant_id: string; name: string };
const booking = (r: BookingRow): Booking => ({ id: r.id, tenantId: r.tenant_id, resourceId: r.resource_id, startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString(), createdAt: r.created_at.toISOString() });
const resource = (r: ResourceRow): Resource => ({ id: r.id, tenantId: r.tenant_id, name: r.name });

export class PostgresStore implements BookingStore {
  constructor(private readonly pool: Pool) {}
  async createResource(tenantId: string, name: string) {
    const result = await this.pool.query<ResourceRow>('INSERT INTO resources (tenant_id, id, name) VALUES ($1,$2,$3) RETURNING *', [tenantId, randomUUID(), name]);
    return resource(result.rows[0]!);
  }
  async listResources(tenantId: string) {
    const result = await this.pool.query<ResourceRow>('SELECT * FROM resources WHERE tenant_id=$1 ORDER BY name,id LIMIT 100', [tenantId]);
    return result.rows.map(resource);
  }
  async createBooking(tenantId: string, key: string, input: BookingInput): Promise<BookingResult> {
    const client = await this.pool.connect();
    const fingerprint = bookingFingerprint(input);
    let rollbackFailure: Error | undefined;
    try {
      await client.query('BEGIN');
      // Serialize retries for the same tenant and idempotency key, even if they
      // refer to different resources. The unique constraint is a second guard.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([tenantId, key])]);
      const previous = await client.query<BookingRow>('SELECT * FROM bookings WHERE tenant_id=$1 AND idempotency_key=$2', [tenantId, key]);
      if (previous.rows[0]) {
        if (previous.rows[0].request_fingerprint !== fingerprint) throw new DomainError(409, 'IDEMPOTENCY_MISMATCH', 'Key was used for a different request');
        await client.query('COMMIT');
        return { booking: booking(previous.rows[0]), replayed: true };
      }
      const target = await client.query('SELECT id FROM resources WHERE tenant_id=$1 AND id=$2', [tenantId, input.resourceId]);
      if (!target.rowCount) throw new DomainError(404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      // A GiST exclusion constraint rejects overlapping intervals across
      // concurrent requests, including requests served by separate replicas.
      const result = await client.query<BookingRow>(
        'INSERT INTO bookings (id,tenant_id,resource_id,starts_at,ends_at,idempotency_key,request_fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [randomUUID(), tenantId, input.resourceId, input.startsAt, input.endsAt, key, fingerprint]);
      const created = result.rows[0]!;
      // Persist the event in the same transaction, never on an idempotent replay.
      await client.query('INSERT INTO booking_outbox (id,tenant_id,booking_id,occurred_at) VALUES ($1,$2,$3,$4)',
        [randomUUID(), tenantId, created.id, created.created_at]);
      await client.query('COMMIT');
      return { booking: booking(created), replayed: false };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { rollbackFailure = rollbackError as Error; }
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23P01')
        throw new DomainError(409, 'BOOKING_CONFLICT', 'Requested interval is unavailable');
      throw error;
    } finally {
      client.release(rollbackFailure);
    }
  }
  async listBookings(tenantId: string) {
    const result = await this.pool.query<BookingRow>('SELECT * FROM bookings WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 100', [tenantId]);
    return result.rows.map(booking);
  }
  async ping() { await this.pool.query('SELECT 1'); }
}
