# Slotline Helm chart

The chart packages three independently scaled Deployments from the same versioned image: the HTTP API, outbox publisher and booking event worker. The Service is internal. A Helm pre-install/pre-upgrade Job runs the SQL migrations and must succeed before the release proceeds.

## Verify without a cluster

From the repository root, with Helm 3.19 and Python with PyYAML installed:

```sh
helm lint deploy/helm/slotline
helm template slotline deploy/helm/slotline --namespace slotline
python test/helm_chart_test.py
```

The tests render real templates, inspect selectors, probes, workload identities, separate secret references, migration hook ordering and ALB settings, and ensure invalid queue and ingress settings fail. This is manifest validation, not a Kubernetes rollout.

## Prerequisites for a deployment

- An authorized Kubernetes cluster with a compatible PostgreSQL and Redis deployment, plus a reachable version-tagged image built from this repository.
- A namespace named `slotline` for SQS deployments, with one Slotline Helm release per namespace. The publisher and worker service account names are fixed by the Terraform Pod Identity associations. They must not be shared between unrelated releases.
- Create the namespace and the following Secrets through an approved secret-management workflow **before** install or upgrade. Do not commit rendered credentials or pass values on the command line.

| Existing Secret (default name) | Key(s) | Consumer |
| --- | --- | --- |
| booking-api-db | DATABASE_URL | API |
| booking-api-config | REDIS_URL, TENANT_API_KEYS | API only |
| booking-publisher-db | DATABASE_URL | Publisher |
| booking-worker-db | DATABASE_URL | Worker |
| booking-migrate-db | DATABASE_URL | Migration Job |

Use separate database roles with only the privileges their functions require. The migration role needs DDL rights (including the ability to enable `btree_gist`, or have an administrator enable it beforehand). Establish application table grants separately; the migrations do not create database users or grants. Configure database and Redis TLS as required. Values reference existing Secrets and contain no credential data. Updating a Secret does not automatically restart running pods.

The migration hook reruns the current additive, idempotent SQL scripts. A failed migration prevents the new release's workloads from starting, but Helm rollback does **not** roll back database changes. Review schema compatibility with existing pods before upgrades. Failed hook Jobs remain for inspection until the next invocation.

## Local Kubernetes

Once the prerequisites exist, build/load the image `booking-api:local` for a local cluster and use the local PostgreSQL queue:

```sh
helm upgrade --install slotline deploy/helm/slotline --namespace slotline --wait --timeout 10m
kubectl -n slotline port-forward svc/slotline-api 3000:80
```

The API has startup, readiness and liveness probes. The processes exit on fatal startup errors; the two polling workers have a 60-second shutdown window and intentionally do not use fictitious HTTP health probes. Monitor their logs and queue/outbox progress. Dedicated worker health and metrics remain follow-up work.

## EKS and AWS SQS

After a separately authorized AWS infrastructure deployment, create the prerequisites above. Use the Terraform `booking_queue_url` output and region in a private values file (these are configuration, not credentials):

```yaml
image:
  repository: YOUR_ECR_REPOSITORY
  tag: YOUR_IMMUTABLE_IMAGE_TAG
queue:
  transport: sqs
  url: https://sqs.REGION.amazonaws.com/ACCOUNT/QUEUE
  region: REGION
```

Render first with `helm template slotline deploy/helm/slotline -n slotline -f YOUR_VALUES.yaml`. Review namespace, image and queue against the chosen AWS account before applying. SQS mode enforces the namespace matching Terraform, URL and region; no static AWS keys are injected. EKS Pod Identity must be installed and healthy, and the cluster's projected identity token and node metadata restrictions must be verified. The API and migrator have no SQS role.

Optional ALB configuration, disabled by default:

```yaml
ingress:
  enabled: true
  scheme: internal
  host: booking.example.com
  certificateArn: YOUR_ACM_CERTIFICATE_ARN
```

This requires an installed and authorized AWS Load Balancer Controller, appropriate subnets, a valid ACM certificate, security groups and DNS configuration. It uses IP targets, redirects HTTP to HTTPS and checks API readiness. TLS terminates at the ALB; review target network security and backend TLS requirements before enabling. Do not switch to internet-facing without reviewing authentication, network access and budget. The chart does not install the controller, create DNS, issue certificates or deploy AWS infrastructure.

See [AWS infrastructure](../../infra/terraform/README.md) for queue and identity design. Neither an EKS rollout nor live ALB/SQS traffic has been validated.
