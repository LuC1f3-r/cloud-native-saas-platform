# AWS infrastructure draft

Terraform defines a demo VPC with two availability zones, private worker/data subnets, one NAT gateway, managed EKS with two nodes, ECR, private encrypted PostgreSQL and TLS/authenticated Redis.

**Costs and safety:** do not apply this casually. EKS, NAT, EC2, RDS and ElastiCache are billed resources, even with little traffic. Review the plan and budget first. No AWS account credentials are included. The template is intentionally a demo (one NAT, single-AZ RDS, no deletion protection); it is not a recommended production baseline. Confirm regional service availability and instance support. The Redis authentication token can be present in Terraform state; use an encrypted remote backend with restricted access in a real environment.

```sh
terraform fmt -check
terraform init
terraform validate
# Planning requires AWS credentials and a trusted admin CIDR. Do not apply automatically.
terraform plan -var aws_region=YOUR_REGION -var admin_cidr=YOUR_TRUSTED_CIDR
```

Set `TF_VAR_redis_auth_token` securely beforehand. Never commit the value or state. Review the plan with an authorized AWS account before provisioning. For deployment, push the Docker image to ECR with a unique tag, then replace the workload manifest image references. Provision a dedicated least-privilege PostgreSQL application role and separate migration role, use verified TLS CA settings, configure the Redis TLS URL, and inject credentials via your cluster's secret-management workflow. The EKS API is reachable only from the specified admin CIDR and from the VPC. Keep the demo Service internal until ingress, TLS and authentication are reviewed.
