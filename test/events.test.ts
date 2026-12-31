import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgresStore } from '../src/postgres-store.js';
import { BookingOutbox, LocalBookingQueue, publishOne, consumeOne, applyBookingConfirmed } from '../src/booking-events.js';

test('transactional outbox survives publisher and consumer crashes; poison deliveries reach DLQ', { skip: !process.env.TEST_DATABASE_URL, timeout: 30000 }, async () => {
  const connectionString = process.env.TEST_DATABASE_URL!;
  const schema = 'events_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString });
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema + ',public' });
  await admin.query('CREATE SCHEMA ' + schema);
  try {
    for (const name of ['001_init', '002_booking_events']) await pool.query(await readFile('migrations/'+name+'.sql','utf8'));
    const store = new PostgresStore(pool);
    const outbox = new BookingOutbox(pool);
    const queue = new LocalBookingQueue(pool, 2);
    const room = await store.createResource('tenant-events', 'Test room');
    const input = { resourceId: room.id, startsAt: '2027-01-01T10:00:00Z', endsAt: '2027-01-01T11:00:00Z' };
    const pair = await Promise.all([store.createBooking('tenant-events','same',input),store.createBooking('tenant-events','same',input)]);
    assert.equal(pair[0].booking.id,pair[1].booking.id);
    await assert.rejects(store.createBooking('tenant-events','overlap',input));
    assert.equal((await pool.query('SELECT id FROM booking_outbox')).rowCount,1);

    // Force event insertion failure to prove the booking transaction rolls back.
    await pool.query("ALTER TABLE booking_outbox ADD CONSTRAINT reject_new CHECK (false) NOT VALID");
    await assert.rejects(store.createBooking('tenant-events','rollback',{...input,startsAt:input.endsAt,endsAt:'2027-01-01T12:00:00Z'}));
    assert.equal((await store.listBookings('tenant-events')).length,1);
    await pool.query('ALTER TABLE booking_outbox DROP CONSTRAINT reject_new');

    // Send succeeds, but publisher disappears before marking the outbox sent.
    const claim = await outbox.claim();
    assert(claim);
    assert.equal(await outbox.claim(),null);
    await queue.send(claim.event);
    await pool.query("UPDATE booking_outbox SET lease_until=now()-interval '1 second'");
    await assert.rejects(publishOne(outbox,{...queue,send:async()=>{throw new Error('transient send failure')},receive:()=>queue.receive(),acknowledge:r=>queue.acknowledge(r)}));
    assert.equal(await outbox.claim(),null,'retry must respect backoff');
    await pool.query("UPDATE booking_outbox SET available_at=now()-interval '1 second'");
    assert(await publishOne(outbox,queue));
    assert.equal(await outbox.markPublished(claim.event.id,claim.token),false,'stale publisher cannot mark new lease');
    assert.equal((await pool.query('SELECT id FROM local_booking_queue')).rowCount,2);
    assert.equal((await pool.query('SELECT id FROM booking_outbox WHERE published_at IS NOT NULL')).rowCount,1);

    // Consumer commits the effect but crashes before ACK; it and duplicate
    // publisher delivery can then be consumed in any order.
    const delivery = await queue.receive();
    assert(delivery);
    await applyBookingConfirmed(pool,delivery.body);
    await pool.query("UPDATE local_booking_queue SET visible_at=now()-interval '1 second'");
    assert(await consumeOne(pool,queue));
    assert(await consumeOne(pool,queue));
    assert.equal(await consumeOne(pool,queue),false);
    assert.equal((await pool.query('SELECT event_id FROM booking_confirmation_effects')).rowCount,1);
    assert.equal((await pool.query('SELECT id FROM local_booking_queue')).rowCount,0);

    // Mismatched event cannot produce an effect, and repeat failures are retained.
    await queue.send({...claim.event,tenantId:'different-tenant'});
    await assert.rejects(consumeOne(pool,queue));
    await pool.query("UPDATE local_booking_queue SET visible_at=now()-interval '1 second'");
    await assert.rejects(consumeOne(pool,queue));
    await pool.query("UPDATE local_booking_queue SET visible_at=now()-interval '1 second'");
    assert.equal(await consumeOne(pool,queue),false);
    assert.equal((await pool.query('SELECT id FROM local_booking_queue WHERE dead_lettered_at IS NOT NULL AND attempts=2')).rowCount,1);
    assert.equal((await pool.query('SELECT event_id FROM booking_confirmation_effects')).rowCount,1);

    // Launch the same independent processes used by Compose and verify a new booking.
    const another = await store.createBooking('tenant-events','process-test',{...input,startsAt:input.endsAt,endsAt:'2027-01-01T12:00:00Z'});
    const url = new URL(connectionString);
    url.searchParams.set('options','-c search_path='+schema+',public');
    const children = ['publisher','worker'].map(mode => spawn(process.execPath,['dist/src/event-process.js',mode], {
      env:{...process.env,DATABASE_URL:url.toString(),QUEUE_URL:''},stdio:'ignore'
    }));
    const exits = children.map(child=>once(child,'exit'));
    try {
      let complete = false;
      for (let attempt=0;attempt<40;attempt++) {
        assert(children.every(child=>child.exitCode===null),'event process exited early');
        const effect = await pool.query('SELECT event_id FROM booking_confirmation_effects WHERE booking_id=$1',[another.booking.id]);
        const pending = await pool.query('SELECT id FROM local_booking_queue WHERE dead_lettered_at IS NULL');
        const published = await pool.query('SELECT id FROM booking_outbox WHERE booking_id=$1 AND published_at IS NOT NULL',[another.booking.id]);
        if (effect.rowCount===1 && pending.rowCount===0 && published.rowCount===1) { complete=true; break; }
        await delay(200);
      }
      assert(complete,'independent processes did not publish and consume the event');
    } finally {
      children.forEach(child=>{if(child.exitCode===null) child.kill('SIGTERM')});
      await Promise.race([Promise.all(exits),delay(5000,undefined,{ref:false}).then(()=>children.forEach(child=>{if(child.exitCode===null) child.kill('SIGKILL')}))]);
      await Promise.all(exits);
    }
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA '+schema+' CASCADE');
    await admin.end();
  }
});
