export type Resource = { id: string; tenantId: string; name: string };
export type BookingInput = { resourceId: string; startsAt: string; endsAt: string };
export type Booking = BookingInput & { id: string; tenantId: string; createdAt: string };
export type BookingResult = { booking: Booking; replayed: boolean };

export class DomainError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function normalizeBooking(input: BookingInput): BookingInput {
  const start = Date.parse(input.startsAt);
  const end = Date.parse(input.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
    throw new DomainError(400, 'INVALID_INTERVAL', 'startsAt must be before endsAt');
  }
  return { resourceId: input.resourceId, startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() };
}

export function bookingFingerprint(input: BookingInput): string {
  return JSON.stringify([input.resourceId, input.startsAt, input.endsAt]);
}

export interface BookingStore {
  createResource(tenantId: string, name: string): Promise<Resource>;
  listResources(tenantId: string): Promise<Resource[]>;
  createBooking(tenantId: string, key: string, input: BookingInput): Promise<BookingResult>;
  listBookings(tenantId: string): Promise<Booking[]>;
  ping(): Promise<void>;
}
