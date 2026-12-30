resource "aws_security_group" "data" {
  name        = "${var.cluster_name}-data"
  vpc_id      = aws_vpc.booking.id
  description = "Allow only managed EKS nodes/pods to reach data services"
  ingress {
    description     = "PostgreSQL"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_eks_cluster.booking.vpc_config[0].cluster_security_group_id]
  }
  ingress {
    description     = "Redis TLS"
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_eks_cluster.booking.vpc_config[0].cluster_security_group_id]
  }
}
resource "aws_db_subnet_group" "booking" {
  name       = "${var.cluster_name}-postgres"
  subnet_ids = aws_subnet.private[*].id
}
resource "aws_db_instance" "booking" {
  identifier                  = "${var.cluster_name}-postgres"
  engine                      = "postgres"
  instance_class              = var.db_instance_class
  allocated_storage           = 20
  storage_encrypted           = true
  db_name                     = "booking"
  username                    = "booking_admin"
  manage_master_user_password = true
  publicly_accessible         = false
  db_subnet_group_name        = aws_db_subnet_group.booking.name
  vpc_security_group_ids      = [aws_security_group.data.id]
  backup_retention_period     = 7
  multi_az                    = false
  # Demo lifecycle only. Production requires deletion protection and final snapshots.
  deletion_protection = false
  skip_final_snapshot = true
}
resource "aws_elasticache_subnet_group" "booking" {
  name       = "${var.cluster_name}-redis"
  subnet_ids = aws_subnet.private[*].id
}
resource "aws_elasticache_replication_group" "booking" {
  replication_group_id       = "${var.cluster_name}-redis"
  description                = "Booking API transient rate-limit counters"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = var.redis_node_type
  num_cache_clusters         = 2
  automatic_failover_enabled = true
  multi_az_enabled           = true
  subnet_group_name          = aws_elasticache_subnet_group.booking.name
  security_group_ids         = [aws_security_group.data.id]
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  auth_token                 = var.redis_auth_token
  apply_immediately          = false
}
