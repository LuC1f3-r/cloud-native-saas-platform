import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { SQSClient } from '@aws-sdk/client-sqs';
import { BookingOutbox, LocalBookingQueue, publishOne, consumeOne } from './booking-events.js';
import { SqsBookingQueue } from './sqs-queue.js';

const mode = process.argv[2];
if (mode !== 'publisher' && mode !== 'worker') throw new Error('Expected publisher or worker');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
pool.on('error', () => console.error(JSON.stringify({ level: 'error', event: 'event_pool_error', mode })));
const sqs = process.env.QUEUE_URL ? new SQSClient({ maxAttempts: 2 }) : null;
const queue = sqs ? new SqsBookingQueue(sqs, process.env.QUEUE_URL!) : new LocalBookingQueue(pool);
const outbox = new BookingOutbox(pool);
let stopping = false;
function stop() { stopping = true; }
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
console.log(JSON.stringify({ event: 'event_process_started', mode, transport: sqs ? 'sqs' : 'local' }));
try {
  while (!stopping) {
    try {
      const didWork = mode === 'publisher' ? await publishOne(outbox, queue) : await consumeOne(pool, queue);
      if (!didWork && !stopping) await delay(500);
    } catch {
      // Avoid logging message bodies, receipt handles or tenant credentials.
      console.error(JSON.stringify({ level: 'warn', event: 'event_processing_failed', mode }));
      if (!stopping) await delay(1000);
    }
  }
} finally {
  sqs?.destroy();
  await pool.end();
}
