output "cluster_name" {
  value = aws_eks_cluster.booking.name
}
output "image_registry" {
  value = aws_ecr_repository.booking.repository_url
}
output "postgres_endpoint" {
  value = aws_db_instance.booking.address
}
output "postgres_admin_secret_arn" {
  value = aws_db_instance.booking.master_user_secret[0].secret_arn
}
output "redis_endpoint" {
  value = aws_elasticache_replication_group.booking.primary_endpoint_address
}

output "booking_queue_url" {
  value       = aws_sqs_queue.booking_events.url
  description = "Set QUEUE_URL to this URL in both event processes."
}
output "booking_dlq_url" {
  value       = aws_sqs_queue.booking_dlq.url
  description = "Operator-managed dead-letter queue; workloads have no access."
}
output "event_namespace" {
  value = local.event_namespace
}
output "event_service_accounts" {
  value = { for name, config in local.event_roles : name => config.service_account }
}
