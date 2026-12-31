import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  for (const migration of ['001_init', '002_booking_events']) {
    await pool.query(await readFile('migrations/' + migration + '.sql', 'utf8'));
    console.log(migration + ' applied');
  }
} finally { await pool.end(); }
