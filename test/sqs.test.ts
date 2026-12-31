import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SqsBookingQueue } from '../src/sqs-queue.js';
import type { BookingConfirmed } from '../src/booking-events.js';

test('SQS SDK transport sends the stable event and acknowledges by receipt handle', async () => {
  const event: BookingConfirmed = { id:randomUUID(),type:'booking.confirmed.v1',tenantId:'tenant-sdk',bookingId:randomUUID(),occurredAt:new Date().toISOString() };
  const body = JSON.stringify(event);
  const md5 = createHash('md5').update(body).digest('hex');
  const requests: Array<{ target: string; data: Record<string,unknown> }> = [];
  // Local protocol stub: exercises the actual SDK serializer without AWS credentials, queues or charges.
  const server = createServer(async (req,res)=>{
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const target = String(req.headers['x-amz-target']);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({target,data});
    res.setHeader('Content-Type','application/x-amz-json-1.0');
    if(target.endsWith('.SendMessage')) res.end(JSON.stringify({MessageId:'transport-message',MD5OfMessageBody:md5}));
    else if(target.endsWith('.ReceiveMessage')) res.end(JSON.stringify({Messages:[{MessageId:'transport-message',ReceiptHandle:'receipt-1',Body:body,MD5OfBody:md5}]}));
    else if(target.endsWith('.DeleteMessage')) res.end('{}');
    else { res.statusCode=400;res.end('{}'); }
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert(address && typeof address==='object');
  const endpoint='http://127.0.0.1:'+address.port;
  const queueUrl=endpoint+'/123456789012/test-queue';
  const client=new SQSClient({endpoint,region:'us-east-1',credentials:{accessKeyId:'test',secretAccessKey:'test'},maxAttempts:1});
  try {
    const queue=new SqsBookingQueue(client,queueUrl);
    await queue.send(event);
    const delivery=await queue.receive();
    assert.deepEqual(delivery,{receipt:'receipt-1',body});
    await queue.acknowledge(delivery!.receipt);
    assert.deepEqual(requests.map(r=>r.target.split('.').at(-1)),['SendMessage','ReceiveMessage','DeleteMessage']);
    assert.deepEqual(JSON.parse(String(requests[0]!.data.MessageBody)),event);
    assert.equal(requests[1]!.data.VisibilityTimeout,30);
    assert.equal(requests[2]!.data.ReceiptHandle,'receipt-1');
    assert(requests.every(r=>r.data.QueueUrl===queueUrl));
  } finally {
    client.destroy();
    await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
  }
});
