variable "aws_region" {
  type        = string
  description = "AWS region; select based on residency and service availability."
}
variable "cluster_name" {
  type    = string
  default = "booking-demo"
}
variable "admin_cidr" {
  type        = string
  description = "Your trusted public IPv4 CIDR for the EKS API, typically a /32."
  validation {
    condition     = can(cidrnetmask(var.admin_cidr)) && var.admin_cidr != "0.0.0.0/0"
    error_message = "Set a valid restricted IPv4 CIDR, not 0.0.0.0/0."
  }
}
variable "redis_auth_token" {
  type        = string
  sensitive   = true
  description = "Strong alphanumeric Redis AUTH token; pass securely, never commit."
  validation {
    condition     = length(var.redis_auth_token) >= 32 && length(var.redis_auth_token) <= 128 && can(regex("^[A-Za-z0-9]+$", var.redis_auth_token))
    error_message = "Use a random 32-128 character alphanumeric token."
  }
}
variable "node_instance_type" {
  type    = string
  default = "t3.medium"
}
variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}
variable "redis_node_type" {
  type    = string
  default = "cache.t4g.micro"
}
