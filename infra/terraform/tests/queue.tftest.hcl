# All resources/data are mocked. This plan makes no AWS API calls.
mock_provider "aws" {
  override_during = plan
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1a", "us-east-1b"] }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  override_resource {
    target = aws_sqs_queue.booking_events
    values = {
      arn = "arn:aws:sqs:us-east-1:123456789012:booking-demo-booking-events"
      url = "https://sqs.us-east-1.amazonaws.com/123456789012/booking-demo-booking-events"
    }
  }
  override_resource {
    target = aws_sqs_queue.booking_dlq
    values = {
      arn = "arn:aws:sqs:us-east-1:123456789012:booking-demo-booking-dlq"
      url = "https://sqs.us-east-1.amazonaws.com/123456789012/booking-demo-booking-dlq"
    }
  }
  # Make each computed role ARN available during the plan, so the
  # association assertion can detect any publisher/worker role swap.
  override_resource {
    target          = aws_iam_role.event_workload["publisher"]
    override_during = plan
    values = {
      arn = "arn:aws:iam::123456789012:role/booking-demo-publisher"
    }
  }
  override_resource {
    target          = aws_iam_role.event_workload["worker"]
    override_during = plan
    values = {
      arn = "arn:aws:iam::123456789012:role/booking-demo-worker"
    }
  }
  override_resource {
    target = aws_eks_cluster.booking
    values = {
      arn = "arn:aws:eks:us-east-1:123456789012:cluster/booking-demo"
    }
  }
}

variables {
  aws_region       = "us-east-1"
  admin_cidr       = "192.0.2.10/32"
  redis_auth_token = "00000000000000000000000000000000" # synthetic mock only
}

run "queue_delivery_and_isolation" {
  command = plan

  assert {
    condition = (
      aws_sqs_queue.booking_events.visibility_timeout_seconds == 30 &&
      aws_sqs_queue.booking_events.receive_wait_time_seconds == 10 &&
      aws_sqs_queue.booking_events.message_retention_seconds == 345600 &&
      aws_sqs_queue.booking_dlq.message_retention_seconds == 1209600 &&
      aws_sqs_queue.booking_events.sqs_managed_sse_enabled &&
      aws_sqs_queue.booking_dlq.sqs_managed_sse_enabled
    )
    error_message = "Queue timing, retention or encryption differs from the worker contract."
  }
  assert {
    condition = (
      jsondecode(aws_sqs_queue.booking_events.redrive_policy).maxReceiveCount == 5 &&
      jsondecode(aws_sqs_queue.booking_events.redrive_policy).deadLetterTargetArn == aws_sqs_queue.booking_dlq.arn &&
      jsondecode(aws_sqs_queue_redrive_allow_policy.booking_dlq.redrive_allow_policy).redrivePermission == "byQueue" &&
      toset(jsondecode(aws_sqs_queue_redrive_allow_policy.booking_dlq.redrive_allow_policy).sourceQueueArns) == toset([aws_sqs_queue.booking_events.arn])
    )
    error_message = "Redrive must target a dedicated DLQ that accepts only the booking queue."
  }
  assert {
    condition = alltrue([
      for p in aws_sqs_queue_policy.tls_only :
      jsondecode(p.policy).Statement[0].Effect == "Deny" &&
      jsondecode(p.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false"
    ])
    error_message = "Both queues must deny non-TLS requests."
  }
  assert {
    condition = (
      toset(jsondecode(aws_iam_role_policy.event_queue["publisher"].policy).Statement[0].Action) == toset(["sqs:SendMessage"]) &&
      toset(jsondecode(aws_iam_role_policy.event_queue["worker"].policy).Statement[0].Action) == toset(["sqs:ReceiveMessage", "sqs:DeleteMessage"]) &&
      alltrue([for p in aws_iam_role_policy.event_queue : jsondecode(p.policy).Statement[0].Resource == aws_sqs_queue.booking_events.arn])
    )
    error_message = "Publisher and worker may only perform their own operations on the source queue."
  }
  assert {
    condition = (
      aws_eks_addon.pod_identity.addon_name == "eks-pod-identity-agent" &&
      aws_eks_pod_identity_association.events["publisher"].service_account == "booking-publisher" &&
      aws_eks_pod_identity_association.events["worker"].service_account == "booking-worker" &&
      alltrue([
        for k, a in aws_eks_pod_identity_association.events :
        a.namespace == "slotline" &&
        a.role_arn == aws_iam_role.event_workload[k].arn &&
        jsondecode(aws_iam_role.event_workload[k].assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/kubernetes-service-account"] == a.service_account &&
        jsondecode(aws_iam_role.event_workload[k].assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/kubernetes-namespace"] == a.namespace &&
        jsondecode(aws_iam_role.event_workload[k].assume_role_policy).Statement[0].Condition.StringEquals["aws:RequestTag/eks-cluster-arn"] == aws_eks_cluster.booking.arn
      ])
    )
    error_message = "Pod Identity trust must match each workload's cluster, namespace and service account."
  }
}
