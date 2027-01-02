# Architecture

## Implemented request flow

```mermaid
flowchart LR
  C[Client] --> A[Booking API replicas]
  A --> K[API key to tenant mapping]
  K --> R[(Redis rate limit)]
  K --> P[(PostgreSQL + transactional outbox)]
  P --> PUB[Publisher]
  PUB --> Q[Durable local queue or SQS adapter]
  Q --> W[Independent worker]
  W --> P
  A --> M[Health, logs, metrics]
```

- Tenant identity is resolved from a credential on the server. A tenant ID in a request body is invalid. Every repository query is scoped to that identity; the composite foreign key prevents cross-tenant resource relationships.
- The SQL database is the source of truth for bookings. A GiST interval exclusion constraint enforces non-overlap across service replicas. Intervals are half-open, so adjacent slots are legal.
- Retry a booking POST with the same idempotency key and normalized payload. A transaction-level advisory lock serializes concurrent retries; a unique tenant/key constraint backs it up. The original booking ID and timestamps are returned on replay. Reusing the key for another payload returns 409.
- Redis stores transient per-tenant quota counters, not authoritative bookings. The Lua operation increments and initializes expiry atomically. If Redis becomes unavailable the application logs and counts a quota bypass; database constraints remain authoritative. Production teams may choose fail-closed or upstream quota enforcement instead.
- Logs include request ID, route template, method, HTTP status, and elapsed time. No credential, booking body, or tenant identity is logged. Metrics intentionally avoid high-cardinality tags.

## Target cloud architecture

The target architecture follows a load-balanced Kubernetes workload with dedicated tenant authentication, booking request handling and asynchronous processing. It is distinct from the locally verified implementation above.

```mermaid
flowchart TB
  C[Client / REST API] --> ALB["AWS Application Load Balancer"]
  ALB --> IN["Kubernetes ingress"]
  subgraph EKS["AWS EKS / Helm"]
    IN --> API["Booking API replicas"]
    API --> AUTH["Auth / tenancy"]
    API --> OUT["Outbox publisher"]
    W["Queue worker"]
    OBS["Health checks / metrics / traces / logs"]
    AUTH -.-> OBS
    API -.-> OBS
    OUT -.-> OBS
    W -.-> OBS
  end
  API --> DB[("PostgreSQL")]
  AUTH --> DB
  API --> R[("Redis")]
  OUT --> DB
  OUT --> SQS["AWS SQS"]
  SQS --> W
  SQS -. "Retries exhausted" .-> DLQ["Dead-letter queue"]
  W --> DB
  subgraph DELIVERY["Delivery and infrastructure"]
    CI["GitHub Actions"] --> IMAGE["Docker / ECR"]
    IMAGE --> EKS
    TF["Terraform"] --> EKS
    TF --> ALB
    TF --> DB
    TF --> R
    TF --> SQS
    TF --> DLQ
  end
```

### Implementation status

| Component | State |
| --- | --- |
| Booking API and tenant isolation | Implemented and locally tested. API-key-based tenant identification; OIDC and RBAC planned. |
| PostgreSQL and Redis | Implemented and integration-tested. |
| Docker, GitHub Actions, Kubernetes | Docker image and application CI passed for the event-processing baseline; independently scaled Helm workloads now defined. Kubernetes rollout pending. |
| Terraform AWS infrastructure | VPC, ECR, EKS, PostgreSQL, Redis and queue infrastructure defined. CI validation and the mocked queue configuration/identity plan test passed. Live plan/deployment pending. |
| Load balancer and Helm | Helm chart defines API, migration hook, separate publisher and worker, Service and optional internal AWS ALB ingress. Rendered manifests tested; controller and live rollout pending. |
| SQS and DLQ | Transactional outbox, publisher, local durable queue and dead-letter retention implemented. Standard SQS SDK transport tested against local protocol stub. Terraform defines SSE-SQS, TLS-only transport, 30-second visibility, five-receive redrive and a dedicated 14-day DLQ. Live verification pending. |
| Queue worker | Independent single-message polling process, receipt-based acknowledgement after idempotent synthetic DB effect, retry by visibility timeout. Scale horizontally; local crash recovery tested. |
| Tracing | Planned: OpenTelemetry context propagation for API, PostgreSQL, Redis and queue processing. Structured logs, health and counters already implemented. |

### Asynchronous processing design

Keep booking availability decisions synchronous and atomic in PostgreSQL. On booking confirmation, write a domain event to an outbox record in the same database transaction as the booking. An independently scaled publisher forwards pending events to SQS. Workers process follow-up effects such as booking notifications; they do not decide booking availability.

The implemented publisher claims one outbox row with a token and 30-second lease, uses capped backoff on send failure, and conditionally marks it published. A crash after a successful send can create duplicate deliveries. The separately running worker validates the versioned event against the outbox and inserts a synthetic effect keyed by event ID before acknowledging. PostgreSQL-backed local delivery uses a visibility lease and dead-letter retention; standard SQS uses broker redrive, defined by the infrastructure template. Local tests cover rollback, duplicate publication, stale publisher lease, backoff, consumer commit before acknowledgement, poison messages and the two real processes. Only the database effect is deduplicated; external effects require an independent idempotency strategy. The SQS SDK transport is verified only with a local HTTP protocol stub, not AWS.

### Delivery path

Keep the API and queue worker as independently scaled deployments with shared versioned domain contracts. The Helm chart packages them with existing Secrets, API probes, resource requests, pre-install/pre-upgrade migration and optional ingress. The Terraform template defines separate publisher and worker EKS Pod Identity associations; use the matching service accounts for narrowly scoped queue access and attach TLS at the load balancer. Terraform should manage the supporting AWS network, compute, data, queue and monitoring resources. GitHub Actions should test and build images; any cloud deployment needs a separately authorized environment and reviewed plan.

## Production boundaries

This is an independently built demonstration, not an employer's implementation. API keys are a minimal demo mechanism; replace static credentials with verified OAuth/OIDC, role-based authorization and rotation before customer deployment. Add TLS, secret management, audited tenancy boundaries, migration ownership, retention/deletion, backup/restore, workload autoscaling, telemetry export, load testing, and incident runbooks. A shared DB uses application-enforced tenancy and composite keys today; add DB row-level security with transaction-local tenant context as defense in depth.

The target cloud architecture is private PostgreSQL and Redis, two or more API pods on managed Kubernetes, an image registry, workload identity, secrets supplied by the deployment platform, restricted ingress and an observability stack. This milestone ships local container definitions and Helm manifests for API/publisher/worker, migration ordering and optional ingress; real cluster verification remains pending. It has not provisioned an AWS environment. A Terraform AWS infrastructure draft is included; validate its plan and deployment in an authorized environment before provisioning.

## Data and scale tradeoffs

The database does not rely on an eventually consistent cache to decide availability. Exclusion constraints can contend under high concurrency for one resource; investigate lock waits and p95 latency before sharding. Store UTC instants and convert time zones at the presentation edge. List APIs currently cap results at 100; cursor pagination and cancellation are planned, not implemented.
