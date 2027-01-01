# AWS infrastructure draft

Terraform defines a demo VPC with two availability zones, private worker/data subnets, one NAT gateway, managed EKS with two nodes, ECR, private encrypted PostgreSQL and TLS/authenticated Redis, encrypted SQS queues and scoped workload identity.

**Costs and safety:** do not apply this casually. EKS, NAT, EC2, RDS and ElastiCache are billed resources, even with little traffic. Review the plan and budget first. No AWS account credentials are included. The template is intentionally a demo (one NAT, single-AZ RDS, no deletion protection); it is not a recommended production baseline. Confirm regional service availability and instance support. The Redis authentication token can be present in Terraform state; use an encrypted remote backend with restricted access in a real environment.

```sh
terraform fmt -check
terraform init
terraform validate
terraform test # Mocked plan only; requires Terraform 1.11+
# Planning requires AWS credentials and a trusted admin CIDR. Do not apply automatically.
terraform plan -var aws_region=YOUR_REGION -var admin_cidr=YOUR_TRUSTED_CIDR
```

Set `TF_VAR_redis_auth_token` securely beforehand. Never commit the value or state. Review the plan with an authorized AWS account before provisioning. For deployment, push the Docker image to ECR with a unique tag, then replace the workload manifest image references. Provision a dedicated least-privilege PostgreSQL application role and separate migration role, use verified TLS CA settings, configure the Redis TLS URL, and inject credentials via your cluster's secret-management workflow. The EKS API is reachable only from the specified admin CIDR and from the VPC. Keep the demo Service internal until ingress, TLS and authentication are reviewed.


## Booking event queues

The infrastructure defines a standard source queue with four-day retention, 30-second visibility and 10-second long polling. After five receives, SQS moves poison messages to a dedicated 14-day dead-letter queue. Both use SQS-managed encryption and deny non-TLS requests; the DLQ accepts redrive from only the booking queue. Workers have no DLQ access. An operator should investigate failures before authorizing replay.

| Process | Namespace | Service account | Source-queue permissions |
| --- | --- | --- | --- |
| Publisher | slotline | booking-publisher | SendMessage |
| Worker | slotline | booking-worker | ReceiveMessage, DeleteMessage |

Terraform defines the EKS Pod Identity Agent and two associations. The IAM trust policy checks the cluster ARN, Kubernetes namespace and service-account session tags. Keep session tags enabled. Pod Identity supplies temporary AWS SDK credentials, not static access keys. Restrict Kubernetes RBAC so untrusted users cannot create pods with these identities; restrict node instance-metadata access and review pod/network restrictions before any production deployment.

After an authorized infrastructure deployment, use `terraform output -raw booking_queue_url` for the event processes' QUEUE_URL and set AWS_REGION to the deployment region. Provision distinct Kubernetes service accounts with the names above in the slotline namespace, configure each pod's serviceAccountName, and inject DATABASE_URL via a secret. Run migrations before starting publishers and workers. Use the image's `node dist/src/event-process.js publisher` and `node dist/src/event-process.js worker` commands. Helm packaging of these workloads is a separate milestone. No AWS infrastructure has been deployed or tested against live credentials.

The mocked Terraform test asserts redrive settings, queue encryption, TLS policy, least-privilege actions and association/trust consistency. It does not prove IAM authorization in a real AWS environment. References: [EKS Pod Identity role trust](https://docs.aws.amazon.com/eks/latest/userguide/pod-id-role.html), [Terraform provider mocks](https://developer.hashicorp.com/terraform/language/tests/mocking).
