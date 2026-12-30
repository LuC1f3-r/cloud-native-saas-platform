data "aws_availability_zones" "available" {
  state = "available"
}
data "aws_partition" "current" {}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)
}
resource "aws_vpc" "booking" {
  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true
}
resource "aws_internet_gateway" "booking" {
  vpc_id = aws_vpc.booking.id
}
resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.booking.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(aws_vpc.booking.cidr_block, 8, count.index)
  tags = {
    "kubernetes.io/role/elb" = "1"
    Name                     = "${var.cluster_name}-public-${count.index}"
  }
}
resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.booking.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(aws_vpc.booking.cidr_block, 8, count.index + 10)
  tags = {
    "kubernetes.io/role/internal-elb" = "1"
    Name                              = "${var.cluster_name}-private-${count.index}"
  }
}
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.booking.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.booking.id
  }
}
resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}
# One NAT gateway keeps this dev template smaller; an AZ outage can disrupt egress.
resource "aws_eip" "nat" {
  domain = "vpc"
}
resource "aws_nat_gateway" "booking" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  depends_on    = [aws_internet_gateway.booking]
}
resource "aws_route_table" "private" {
  vpc_id = aws_vpc.booking.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.booking.id
  }
}
resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}
