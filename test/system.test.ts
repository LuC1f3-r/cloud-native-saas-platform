import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createClient } from 'redis';

test('real server, PostgreSQL and Redis complete a tenant booking flow', { skip: !process.env.TEST_DATABASE_URL || !process.env.TEST_REDIS_URL, timeout: 30000 }, async () => {
  const tenantA = 'system-' + randomUUID();
  const tenantB = 'system-' + randomUUID();
  const keyA = randomUUID();
  const keyB = randomUUID();
  const portProbe = createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const address = portProbe.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve,reject) => portProbe.close(err => err ? reject(err) : resolve()));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['dist/src/server.js'], {
    env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL!, REDIS_URL: process.env.TEST_REDIS_URL!, TENANT_API_KEYS:JSON.stringify([{tenantId:tenantA,key:keyA},{tenantId:tenantB,key:keyB}]), PORT:String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let servicesOutput = '';
  child.stdout.on('data', chunk => { servicesOutput += String(chunk); });
  child.stderr.on('data', chunk => { servicesOutput += String(chunk); });
  const exit = once(child, 'exit');
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      if (child.exitCode !== null) break;
      try { ready = (await fetch(base+'/health/ready',{signal:AbortSignal.timeout(1000)})).ok; } catch {}
      if (ready) break;
      await delay(200);
    }
    assert(ready, 'server did not become ready: ' + servicesOutput);
    const post = (path:string,key:string,data:unknown,idempotency?:string) => fetch(base+path, {
      method:'POST', headers:{'Content-Type':'application/json','X-API-Key':key,...(idempotency?{'Idempotency-Key':idempotency}:{})}, body:JSON.stringify(data),
    });
    const get = (path:string,key:string) => fetch(base+path,{headers:{'X-API-Key':key}});
    const dashboard = await fetch(base);
    assert.equal(dashboard.status,200);
    assert.match(await dashboard.text(),/Slotline/);
    const created = await post('/v1/resources',keyA,{name:'System test room'});
    assert.equal(created.status,201);
    const resource = await created.json();
    const input = {resourceId:resource.id,startsAt:'2027-01-02T09:00:00Z',endsAt:'2027-01-02T10:00:00Z'};
    const results = await Promise.all([post('/v1/bookings',keyA,input,'retry'),post('/v1/bookings',keyA,input,'retry')]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
    const rows = await Promise.all(results.map(r=>r.json()));
    assert.equal(rows[0].id,rows[1].id);
    assert.equal((await post('/v1/bookings',keyA,input,'conflict')).status,409);
    assert.equal((await post('/v1/bookings',keyB,input,'other-tenant')).status,404);
    assert.deepEqual(await (await get('/v1/bookings',keyB)).json(),[]);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([exit,delay(11000, undefined, { ref: false }).then(()=>{ if(child.exitCode===null) child.kill('SIGKILL'); })]);
    const pool = new Pool({connectionString:process.env.TEST_DATABASE_URL!});
    try {
      await pool.query('DELETE FROM bookings WHERE tenant_id=ANY($1::text[])',[[tenantA,tenantB]]);
      await pool.query('DELETE FROM resources WHERE tenant_id=ANY($1::text[])',[[tenantA,tenantB]]);
    } finally { await pool.end(); }
    const redis=createClient({url:process.env.TEST_REDIS_URL!});
    redis.on('error',()=>{});
    await redis.connect();
    try { await redis.del(['booking:ratelimit:'+tenantA,'booking:ratelimit:'+tenantB]); }
    finally { await redis.quit(); }
  }
});
