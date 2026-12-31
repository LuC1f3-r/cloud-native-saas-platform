BEGIN;
CREATE TABLE IF NOT EXISTS booking_outbox (
    id uuid PRIMARY KEY,
    tenant_id text NOT NULL,
    booking_id uuid NOT NULL,
    occurred_at timestamptz NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_until timestamptz,
    published_at timestamptz,
    UNIQUE (tenant_id, booking_id),
    FOREIGN KEY (tenant_id, booking_id) REFERENCES bookings(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS booking_outbox_pending_idx
    ON booking_outbox (available_at, occurred_at) WHERE published_at IS NULL;

-- Durable local broker for development. Each send creates a new delivery.
-- Production uses SQS rather than this table.
CREATE TABLE IF NOT EXISTS local_booking_queue (
    id uuid PRIMARY KEY,
    event_id uuid NOT NULL REFERENCES booking_outbox(id) ON DELETE CASCADE,
    body jsonb NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    visible_at timestamptz NOT NULL DEFAULT now(),
    receipt uuid,
    dead_lettered_at timestamptz
);
CREATE INDEX IF NOT EXISTS local_booking_queue_visible_idx
    ON local_booking_queue(visible_at, id) WHERE dead_lettered_at IS NULL;

-- The synthetic confirmation effect is also the consumer's processing ledger.
CREATE TABLE IF NOT EXISTS booking_confirmation_effects (
    event_id uuid PRIMARY KEY REFERENCES booking_outbox(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    booking_id uuid NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, booking_id),
    FOREIGN KEY (tenant_id, booking_id) REFERENCES bookings(tenant_id, id) ON DELETE CASCADE
);
COMMIT;
