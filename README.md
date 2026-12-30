# Cloud-Native Multi-Tenant Booking Platform

A TypeScript/Node.js portfolio project demonstrating cloud-oriented SaaS engineering: tenant isolation, transactional bookings, retry safety, Redis, containers, automated tests and production-oriented observability.

## Current implementation

- **REST APIs:** authenticated resource creation/listing and booking creation/listing.
- **PostgreSQL:** tenant-scoped relational data, composite foreign keys, exclusion constraints that reject overlapping bookings across API replicas, and transaction-safe idempotency.
- **Redis:** per-tenant rate limits with atomic counter/expiry.
- **Reliability:** input validation, UTC normalization, structured request logs, request IDs, readiness/liveness endpoints and Prometheus-format counters.
- **Delivery:** Docker image, Docker Compose for local development, GitHub Actions CI with PostgreSQL and Redis test services, and Kubernetes deployment/migration manifests.
- **Infrastructure as code:** [AWS Terraform draft](infra/terraform/README.md) for VPC, ECR, EKS, PostgreSQL and Redis. No cloud resources have been provisioned.

See [architecture and trade-offs](docs/architecture.md) and [initial verification results](docs/verification.md). This is a portfolio implementation rather than a production deployment.

## Run locally with Docker

Copy `.env.example` to `.env`, replace the sample password and both tenant keys with random URL-safe values (keys must be at least 24 characters), then:

```sh
docker compose up --build
curl -fsS http://localhost:3000/health/ready
```

Compose starts PostgreSQL and Redis, executes the SQL migration, then runs the API. Only the loopback API port is published.

For a local Node.js 24+ development environment with PostgreSQL and Redis already running, set `DATABASE_URL`, `REDIS_URL` and `TENANT_API_KEYS` (JSON array of tenantId/key objects). Run:

```sh
npm ci
npm run build
npm run migrate
npm start
```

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

HTTP tests use a deterministic in-memory adapter and real HTTP requests. To run database and Redis integration tests, set `TEST_DATABASE_URL` to a disposable, migrated PostgreSQL database and `TEST_REDIS_URL` to a test Redis instance. CI configures both automatically. Never point tests at production.

## Kubernetes

The templates in `deploy/k8s/` assume PostgreSQL and Redis already exist and are reachable. Build and load `booking-api:local` into a local Kubernetes cluster or replace the image reference with the registry image. Create a Kubernetes Secret named `booking-config` containing DATABASE_URL, REDIS_URL and TENANT_API_KEYS (use a secure process, not committed values). Apply the migration Job and wait for success before applying `api.yaml`. The service is ClusterIP; use a local port-forward for development.

## Next milestones

- Validate the Terraform plan in an authorized AWS environment and verify the Kubernetes deployment (without provisioning paid resources automatically).
- OIDC/RBAC and PostgreSQL row-level security.
- Cancellation, cursor pagination, load tests, OpenTelemetry traces and alert/runbook documentation.
- A web dashboard for availability, resource management and bookings.

No cloud resources have been provisioned. The system uses synthetic demonstration data and does not contain employer/customer code or data.
