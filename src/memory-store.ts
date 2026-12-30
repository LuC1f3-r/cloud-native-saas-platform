import { randomUUID } from 'node:crypto';
import { bookingFingerprint, DomainError, type BookingStore, type Booking, type Resource, type BookingInput } from './domain.js';

/** Test adapter. The production entry point always uses PostgreSQL. */
export class MemoryStore implements BookingStore {
  private resources: Resource[] = [];
  private bookings: Booking[] = [];
  private requests = new Map<string, { fingerprint: string; booking: Booking }>();

  async createResource(tenantId: string, name: string) {
    const resource = { id: randomUUID(), tenantId, name };
    this.resources.push(resource);
    return resource;
  }
  async listResources(tenantId: string) {
    return this.resources.filter(r => r.tenantId === tenantId);
  }
  async createBooking(tenantId: string, key: string, input: BookingInput) {
    const scopedKey = JSON.stringify([tenantId, key]);
    const fingerprint = bookingFingerprint(input);
    const previous = this.requests.get(scopedKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new DomainError(409, 'IDEMPOTENCY_MISMATCH', 'Key was used for a different request');
      return { booking: previous.booking, replayed: true };
    }
    if (!this.resources.some(r => r.tenantId === tenantId && r.id === input.resourceId))
      throw new DomainError(404, 'RESOURCE_NOT_FOUND', 'Resource not found');
    if (this.bookings.some(b => b.tenantId === tenantId && b.resourceId === input.resourceId && b.startsAt < input.endsAt && b.endsAt > input.startsAt))
      throw new DomainError(409, 'BOOKING_CONFLICT', 'Requested interval is unavailable');
    const booking = { ...input, id: randomUUID(), tenantId, createdAt: new Date().toISOString() };
    this.bookings.push(booking);
    this.requests.set(scopedKey, { booking, fingerprint });
    return { booking, replayed: false };
  }
  async listBookings(tenantId: string) { return this.bookings.filter(b => b.tenantId === tenantId); }
  async ping() {}
}
