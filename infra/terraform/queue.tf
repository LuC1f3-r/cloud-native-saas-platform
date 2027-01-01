# Standard SQS has at-least-once delivery. Domain IDs, not transport IDs,
# provide idempotency in the worker.
resource "aws_sqs_queue" "booking_dlq" {
  name                      = "${var.cluster_name}-booking-dlq"
  message_retention_seconds = 1209600 # 14 days, longer than the source queue
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "booking_events" {
  name                       = "${var.cluster_name}-booking-events"
  visibility_timeout_seconds = 30
  receive_wait_time_seconds  = 10
  message_retention_seconds  = 345600 # 4 days
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.booking_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "booking_dlq" {
  queue_url = aws_sqs_queue.booking_dlq.id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.booking_events.arn]
  })
}

# TLS is required even for principals with permissions to the queues.
resource "aws_sqs_queue_policy" "tls_only" {
  for_each  = { events = aws_sqs_queue.booking_events, dlq = aws_sqs_queue.booking_dlq }
  queue_url = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "sqs:*"
      Resource  = each.value.arn
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

locals {
  event_namespace = "slotline"
  event_roles = {
    publisher = { service_account = "booking-publisher", actions = ["sqs:SendMessage"] }
    worker    = { service_account = "booking-worker", actions = ["sqs:ReceiveMessage", "sqs:DeleteMessage"] }
  }
}

# EKS injects rotating credentials through Pod Identity. The node role is
# not granted any SQS permissions; each workload can access only its queue.
resource "aws_eks_addon" "pod_identity" {
  cluster_name = aws_eks_cluster.booking.name
  addon_name   = "eks-pod-identity-agent"
  depends_on   = [aws_eks_node_group.booking]
}

resource "aws_iam_role" "event_workload" {
  for_each = local.event_roles
  name     = "${var.cluster_name}-${each.key}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
      Condition = {
        StringEquals = {
          "aws:RequestTag/eks-cluster-arn"            = aws_eks_cluster.booking.arn
          "aws:RequestTag/kubernetes-namespace"       = local.event_namespace
          "aws:RequestTag/kubernetes-service-account" = each.value.service_account
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "event_queue" {
  for_each = local.event_roles
  name     = "booking-events"
  role     = aws_iam_role.event_workload[each.key].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = each.value.actions
      Resource = aws_sqs_queue.booking_events.arn
    }]
  })
}

resource "aws_eks_pod_identity_association" "events" {
  for_each        = local.event_roles
  cluster_name    = aws_eks_cluster.booking.name
  namespace       = local.event_namespace
  service_account = each.value.service_account
  role_arn        = aws_iam_role.event_workload[each.key].arn
  depends_on      = [aws_eks_addon.pod_identity, aws_iam_role_policy.event_queue]
}
