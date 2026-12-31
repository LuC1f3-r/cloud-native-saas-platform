import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';

export const bookingConfirmed = z.object({
  id: z.uuid(), type: z.literal('booking.confirmed.v1'),
  tenantId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/), bookingId: z.uuid(),
  occurredAt: z.iso.datetime()
}).strict();
export type BookingConfirmed = z.infer<typeof bookingConfirmed>;
export type Delivery = { receipt: string; body: string };
export interface BookingQueue {
  send(event: BookingConfirmed): Promise<void>;
  receive(): Promise<Delivery | null>;
  acknowledge(receipt: string): Promise<void>;
}

type OutboxRow = { id: string; tenant_id: string; booking_id: string; occurred_at: Date; attempts: number; lease_token: string };
export class BookingOutbox {
  constructor(private readonly pool: Pool) {}
  async claim() {
    const result = await this.pool.query<OutboxRow>(`
      WITH candidate AS (
        SELECT id FROM booking_outbox
        WHERE published_at IS NULL AND available_at <= now()
          AND (lease_until IS NULL OR lease_until <= now())
        ORDER BY available_at, occurred_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE booking_outbox o SET lease_token=$1, lease_until=now()+interval '30 seconds', attempts=o.attempts+1
      FROM candidate WHERE o.id=candidate.id RETURNING o.*`, [randomUUID()]);
    const row = result.rows[0];
    if (!row) return null;
    const event: BookingConfirmed = {
      id: row.id, type: 'booking.confirmed.v1', tenantId: row.tenant_id,
      bookingId: row.booking_id, occurredAt: row.occurred_at.toISOString()
    };
    return { event, token: row.lease_token, attempts: row.attempts };
  }
  async markPublished(eventId: string, token: string) {
    const result = await this.pool.query(`
      UPDATE booking_outbox SET published_at=now(), lease_token=NULL, lease_until=NULL
      WHERE id=$1 AND lease_token=$2 AND published_at IS NULL`, [eventId, token]);
    return result.rowCount === 1;
  }
  async retry(eventId: string, token: string, attempts: number) {
    const seconds = Math.min(60, 2 ** Math.min(attempts, 6));
    await this.pool.query(`
      UPDATE booking_outbox SET available_at=now()+$3*interval '1 second', lease_token=NULL, lease_until=NULL
      WHERE id=$1 AND lease_token=$2 AND published_at IS NULL`, [eventId, token, seconds]);
  }
}

export async function publishOne(outbox: BookingOutbox, queue: BookingQueue): Promise<boolean> {
  const claimed = await outbox.claim();
  if (!claimed) return false;
  try {
    await queue.send(claimed.event);
  } catch (error) {
    await outbox.retry(claimed.event.id, claimed.token, claimed.attempts);
    throw error;
  }
  // A crash between send and mark may send the same event again. The consumer
  // deduplicates by event ID, not the transport's per-delivery receipt.
  await outbox.markPublished(claimed.event.id, claimed.token);
  return true;
}

export class LocalBookingQueue implements BookingQueue {
  constructor(private readonly pool: Pool, private readonly maxDeliveries = 5, private readonly visibilitySeconds = 30) {}
  async send(event: BookingConfirmed) {
    await this.pool.query('INSERT INTO local_booking_queue(id,event_id,body) VALUES ($1,$2,$3)', [randomUUID(), event.id, JSON.stringify(event)]);
  }
  async receive(): Promise<Delivery | null> {
    // Unacknowledged messages reach the dead-letter state after their final visibility timeout.
    await this.pool.query(`
      UPDATE local_booking_queue SET dead_lettered_at=now(), receipt=NULL
      WHERE dead_lettered_at IS NULL AND attempts >= $1 AND visible_at <= now()`, [this.maxDeliveries]);
    const result = await this.pool.query<{ receipt: string; body: unknown }>(`
      WITH candidate AS (
        SELECT id FROM local_booking_queue
        WHERE dead_lettered_at IS NULL AND visible_at <= now() AND attempts < $1
        ORDER BY visible_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE local_booking_queue q SET receipt=$2, attempts=q.attempts+1, visible_at=now()+$3*interval '1 second'
      FROM candidate WHERE q.id=candidate.id RETURNING q.receipt,q.body`, [this.maxDeliveries, randomUUID(), this.visibilitySeconds]);
    const row = result.rows[0];
    return row ? { receipt: row.receipt, body: JSON.stringify(row.body) } : null;
  }
  async acknowledge(receipt: string) {
    await this.pool.query('DELETE FROM local_booking_queue WHERE receipt=$1 AND dead_lettered_at IS NULL', [receipt]);
  }
}

export async function applyBookingConfirmed(pool: Pool, raw: string) {
  const event = bookingConfirmed.parse(JSON.parse(raw));
  // A single atomic insert performs the synthetic effect and records the stable
  // event ID. Verify the payload against the source to reject forged/mismatched events.
  const result = await pool.query<{ matched: boolean }>(`
    WITH matched AS (
      SELECT id,tenant_id,booking_id FROM booking_outbox
      WHERE id=$1 AND tenant_id=$2 AND booking_id=$3 AND occurred_at=$4
    ), applied AS (
      INSERT INTO booking_confirmation_effects(event_id,tenant_id,booking_id)
      SELECT id,tenant_id,booking_id FROM matched
      ON CONFLICT (event_id) DO NOTHING
    )
    SELECT EXISTS(SELECT 1 FROM matched) AS matched`, [event.id, event.tenantId, event.bookingId, event.occurredAt]);
  if (!result.rows[0]?.matched) throw new Error('Event does not match booking outbox');
}
export async function consumeOne(pool: Pool, queue: BookingQueue): Promise<boolean> {
  const delivery = await queue.receive();
  if (!delivery) return false;
  await applyBookingConfirmed(pool, delivery.body);
  // Acknowledge only after the effect commits. Unacknowledged messages redeliver.
  await queue.acknowledge(delivery.receipt);
  return true;
}
