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
