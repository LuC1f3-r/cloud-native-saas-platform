# Cloud-Native Multi-Tenant Booking Platform

A TypeScript/Node.js portfolio project demonstrating cloud-oriented SaaS engineering: tenant isolation, transactional bookings, retry safety, Redis, containers, automated tests and production-oriented observability.

## Why this project exists

Booking systems have to preserve availability when multiple tenants and requests race for the same resource. A cloud-native application must keep that invariant even when separate instances handle retries, services restart, and infrastructure scales. Slotline is a compact, independently built example of those problems: each tenant manages its own resources, reserves time, and receives a stable booking response if the client retries.

The codebase brings the concerns of a cloud software engineer into one project:

| Engineering concern | Implementation |
| --- | --- |
| Backend APIs and SaaS | TypeScript, Express, credential-derived tenant identity, strict input validation |
| SQL | PostgreSQL constraints, transaction-safe idempotency, tenant-scoped queries |
| NoSQL | Redis transient rate-limit counters |
| Reliability | Concurrent overlap protection, transactional outbox, retry-safe consumers, health probes, graceful shutdown |
| Observability | Request IDs, structured logs, low-cardinality counters |
| Delivery | Docker, Compose, CI, Helm/Kubernetes, Terraform AWS infrastructure |
| Testing | HTTP contract, PostgreSQL/Redis integration, queue crash recovery and SQS SDK contract tests |

This is a portfolio project with synthetic data. The point is the engineering decisions and demonstrable behavior, not a claim of operating a live commercial service.

## Current implementation

- **Booking dashboard:** connect with a tenant credential, create resources, reserve non-overlapping slots and view bookings in your local timezone.
- **REST APIs:** authenticated resource creation/listing and booking creation/listing.
- **PostgreSQL:** tenant-scoped relational data, composite foreign keys, exclusion constraints that reject overlapping bookings across API replicas, and transaction-safe idempotency.
- **Redis:** per-tenant rate limits with atomic counter/expiry.
- **Asynchronous bookings:** transactional outbox with stable event IDs, independently running publisher and worker, a durable local queue with visibility leases and dead-letter retention, and an optional standard AWS SQS transport. The worker records a synthetic booking confirmation, not a real email or payment.
- **Reliability:** input validation, UTC normalization, structured request logs, request IDs, readiness/liveness endpoints and Prometheus-format counters.
- **Delivery:** Docker image, Docker Compose for local development, GitHub Actions CI with PostgreSQL and Redis test services, and Helm packaging for API, publisher, worker and migration, alongside legacy Kubernetes manifests.
- **Infrastructure as code:** [AWS Terraform draft](infra/terraform/README.md) for VPC, ECR, EKS, PostgreSQL, Redis, SQS/DLQ and workload-scoped IAM. No cloud resources have been provisioned.

See [current and target architecture, component status and trade-offs](docs/architecture.md) and [initial verification results](docs/verification.md). This is a portfolio implementation rather than a production deployment.

## Run locally with Docker

Copy `.env.example` to `.env`, replace the sample password and both tenant keys with random URL-safe values (keys must be at least 24 characters), then:

```sh
docker compose up --build
curl -fsS http://localhost:3000/health/ready
```

Compose starts PostgreSQL and Redis, executes the SQL migrations, then runs the API, event publisher and worker. Only the loopback API port is published.

Open **http://localhost:3000** in a browser. Paste one of the configured tenant API keys, create a resource and reserve a time. Disconnect and connect with the second key to demonstrate isolation. The dashboard keeps the key in memory only and retries unchanged booking requests with the same idempotency key.

For a local Node.js 24+ development environment with PostgreSQL and Redis already running, set `DATABASE_URL`, `REDIS_URL` and `TENANT_API_KEYS` (JSON array of tenantId/key objects). Run:

```sh
npm ci
npm run build
npm run migrate
npm start
```

In two additional terminals with the same `DATABASE_URL`, run `npm run publisher` and `npm run worker`. Both default to a durable PostgreSQL-backed local transport.

## Demo workflow

Export the tenant's own demo credential as `API_KEY`:

```sh
curl -X POST http://localhost:3000/v1/resources \
  -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Meeting room A"}'
```

Copy the returned ID to `RESOURCE_ID`.

```sh
curl -X POST http://localhost:3000/v1/bookings \
  -H "X-API-Key: $API_KEY" -H "Idempotency-Key: demo-booking-1" \
  -H "Content-Type: application/json" \
  -d "{\"resourceId\":\"$RESOURCE_ID\",\"startsAt\":\"2027-01-02T09:00:00Z\",\"endsAt\":\"2027-01-02T10:00:00Z\"}"
```

Repeat exactly to get the existing booking (200 vs initial 201). An overlapping interval with a new key returns 409. Another tenant cannot reserve that resource or list its bookings.

| Endpoint | Purpose |
| --- | --- |
| GET /v1/resources | Tenant resource list |
| POST /v1/resources | Create a resource |
| GET /v1/bookings | Tenant booking list |
| POST /v1/bookings | Book a non-overlapping interval |
| GET /health/live | Process liveness |
| GET /health/ready | Dependency readiness |
| GET /metrics | Internal Prometheus-format counters |

## Tests

```sh
npm ci
npm test
```

HTTP tests use a deterministic in-memory adapter and real HTTP requests. To run database and Redis integration tests, set `TEST_DATABASE_URL` to a disposable, migrated PostgreSQL database and `TEST_REDIS_URL` to a test Redis instance. CI configures both automatically. With both variables set, the system test starts the real application process and exercises a complete booking flow. See [verification](docs/verification.md) for the latest real-service results. The queue tests simulate a send/mark crash, consumer commit/ack crash and poison delivery; a separate local HTTP protocol stub exercises the real AWS SDK without contacting AWS. Never point tests at production.

## Event processing

Each new booking inserts one `booking.confirmed.v1` event in the same PostgreSQL transaction. Replay returns the original booking without writing another event. A publisher claims pending rows using `FOR UPDATE SKIP LOCKED`, leases each row for 30 seconds, sends it, then records publication. A send failure schedules capped exponential backoff (2–60 seconds); a crash after sending can cause duplicate delivery. Unpublished events are retained for retry rather than dropped.

The independent worker validates the event against the outbox, inserts an idempotent synthetic confirmation effect using the stable event ID and acknowledges only after the database statement commits. The local queue uses a 30-second visibility lease and retains messages in a dead-letter state after five failed/unacknowledged deliveries. This demonstrates at-least-once transport with a deduplicated database effect, **not exactly-once external delivery**. A real email/payment integration needs its own idempotency or compensation design.

Inspect the synthetic demo in the local database:

```sql
SELECT id, booking_id, attempts, published_at FROM booking_outbox;
SELECT event_id, booking_id, processed_at FROM booking_confirmation_effects;
SELECT id, event_id, attempts, dead_lettered_at FROM local_booking_queue
WHERE dead_lettered_at IS NOT NULL;
```

To use AWS, configure both publisher and worker with the same standard queue URL via `QUEUE_URL`, AWS region and workload credentials. The publisher needs SendMessage; the worker needs ReceiveMessage and DeleteMessage. The Terraform template defines the encrypted source queue and DLQ, five-receive redrive and separate EKS Pod Identity roles. See the [queue configuration and deployment contract](infra/terraform/README.md#booking-event-queues). SQS long polling is 10 seconds and the receive visibility timeout is 30 seconds. Do not use static AWS keys in source. AWS infrastructure and live messaging are not yet verified. Inspect and correct poison-message causes before redrive; never replay blindly. Keep published outbox records for at least the maximum delivery/redrive window; hard-deleting a booking cascades demo records and is not a supported booking operation.

## Kubernetes

The [Slotline Helm chart](deploy/helm/README.md) packages the API, independent publisher and worker, an internal Service and a pre-install/pre-upgrade migration Job. It supports the local PostgreSQL queue or SQS with the Terraform-matched EKS Pod Identity service accounts, and optional TLS-terminating ALB ingress (disabled by default). Supply separate existing Secrets before installation; no credentials are generated or committed by the chart. Helm lint and manifest tests are configured in CI. No cluster deployment or real AWS calls have been performed. The raw templates in `deploy/k8s/` remain an API-only development alternative; do not apply both deployment methods.

## Next milestones

- Add queue-depth/DLQ monitoring and an authorized AWS integration test; SQS/DLQ and scoped IAM are defined in Terraform.
- Verify the Helm chart on an authorized Kubernetes cluster and the AWS Load Balancer Controller with actual TLS, DNS, and Pod Identity; review the Terraform plan before provisioning paid resources.
- Strengthen tenant authentication with OIDC/RBAC and PostgreSQL row-level security.
- Add OpenTelemetry traces, queue metrics, alerting/runbooks and load tests.
- Add cursor pagination, calendar availability, booking cancellation and dashboard improvements.

No cloud resources have been provisioned. The system uses synthetic demonstration data and does not contain employer/customer code or data.
