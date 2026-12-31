import { SQSClient, SendMessageCommand, ReceiveMessageCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';
import type { BookingConfirmed, BookingQueue, Delivery } from './booking-events.js';

// Standard SQS queue with an externally configured redrive policy. MessageId
// belongs to the transport; the stable domain event ID is inside the body.
export class SqsBookingQueue implements BookingQueue {
  constructor(private readonly client: SQSClient, private readonly queueUrl: string) {}
  async send(event: BookingConfirmed) {
    await this.client.send(new SendMessageCommand({
      QueueUrl: this.queueUrl, MessageBody: JSON.stringify(event)
    }), { abortSignal: AbortSignal.timeout(10000) });
  }
  async receive(): Promise<Delivery | null> {
    const result = await this.client.send(new ReceiveMessageCommand({
      QueueUrl: this.queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 10, VisibilityTimeout: 30
    }), { abortSignal: AbortSignal.timeout(15000) });
    const message = result.Messages?.[0];
    if (!message) return null;
    if (!message.ReceiptHandle || message.Body === undefined) throw new Error('Incomplete SQS delivery');
    return { receipt: message.ReceiptHandle, body: message.Body };
  }
  async acknowledge(receipt: string) {
    await this.client.send(new DeleteMessageCommand({
      QueueUrl: this.queueUrl, ReceiptHandle: receipt
    }), { abortSignal: AbortSignal.timeout(10000) });
  }
}
