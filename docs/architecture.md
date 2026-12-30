# Architecture

## Request flow

```mermaid
flowchart LR
  C[Client] --> A[Booking API replicas]
  A --> K[API key to tenant mapping]
  K --> R[(Redis rate limit)]
  K --> P[(PostgreSQL)]
  A --> M[Health, logs, metrics]
```

- Tenant identity is resolved from a credential on the server. A tenant ID in a request body is invalid. Every repository query is scoped to that identity; the composite foreign key prevents cross-tenant resource relationships.
- The SQL database is the source of truth for bookings. A GiST interval exclusion constraint enforces non-overlap across service replicas. Intervals are half-open, so adjacent slots are legal.
- Retry a booking POST with the same idempotency key and normalized payload. A transaction-level advisory lock serializes concurrent retries; a unique tenant/key constraint backs it up. The original booking ID and timestamps are returned on replay. Reusing the key for another payload returns 409.
- Redis stores transient per-tenant quota counters, not authoritative bookings. The Lua operation increments and initializes expiry atomically. If Redis becomes unavailable the application logs and counts a quota bypass; database constraints remain authoritative. Production teams may choose fail-closed or upstream quota enforcement instead.
- Logs include request ID, route template, method, HTTP status, and elapsed time. No credential, booking body, or tenant identity is logged. Metrics intentionally avoid high-cardinality tags.

## Production boundaries

This is an independently built demonstration, not an employer's implementation. API keys are a minimal demo mechanism; replace static credentials with verified OAuth/OIDC, role-based authorization and rotation before customer deployment. Add TLS, secret management, audited tenancy boundaries, migration ownership, retention/deletion, backup/restore, workload autoscaling, telemetry export, load testing, and incident runbooks. A shared DB uses application-enforced tenancy and composite keys today; add DB row-level security with transaction-local tenant context as defense in depth.

The target cloud architecture is private PostgreSQL and Redis, two or more API pods on managed Kubernetes, an image registry, workload identity, secrets supplied by the deployment platform, restricted ingress and an observability stack. This milestone ships local containers and Kubernetes workload manifests; it has not provisioned an AWS environment. A Terraform AWS infrastructure draft is included; validate its plan and deployment in an authorized environment before provisioning.

## Data and scale tradeoffs

The database does not rely on an eventually consistent cache to decide availability. Exclusion constraints can contend under high concurrency for one resource; investigate lock waits and p95 latency before sharding. Store UTC instants and convert time zones at the presentation edge. List APIs currently cap results at 100; cursor pagination and cancellation are planned, not implemented.
