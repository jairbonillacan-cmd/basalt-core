# =============================================================================
# Red Privada Aislada en AWS mx-central-1 (Querétaro, 3 AZs)
# - CERO subredes públicas para RDS (`map_public_ip_on_launch = false`)
# - CERO Internet Gateway acoplado a la tabla de rutas de datos
# - CERO reglas `0.0.0.0/0` ni `::/0` en Security Groups
# - VPC Flow Logs cifrados con KMS y retención 90 días
# - VPC Endpoints privados para Secrets Manager, KMS y CloudWatch Logs
# =============================================================================

resource "aws_vpc" "mx_data" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = "${var.project_name}-${var.environment}-vpc-mx"
  }
}

# Subredes privadas completamente aisladas para PostgreSQL 17 Multi-AZ + Read Replica (3 AZs en Querétaro)
resource "aws_subnet" "rds_private" {
  count                   = length(var.availability_zones)
  vpc_id                  = aws_vpc.mx_data.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, 10 + count.index)
  map_public_ip_on_launch = false

  tags = {
    Name = "${var.project_name}-${var.environment}-rds-private-${var.availability_zones[count.index]}"
    Tier = "database-isolated"
  }
}

# Subredes privadas para conectores privados Cloudflare Hyperdrive Tunnel / Bastion SSM / VPC Endpoints
resource "aws_subnet" "connector_private" {
  count                   = length(var.availability_zones)
  vpc_id                  = aws_vpc.mx_data.id
  availability_zone       = var.availability_zones[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, 20 + count.index)
  map_public_ip_on_launch = false

  tags = {
    Name = "${var.project_name}-${var.environment}-connector-private-${var.availability_zones[count.index]}"
    Tier = "private-connector"
  }
}

# Tabla de rutas aislada para RDS: únicamente tráfico intra-VPC (sin IGW ni NAT)
resource "aws_route_table" "rds_isolated" {
  vpc_id = aws_vpc.mx_data.id

  tags = {
    Name = "${var.project_name}-${var.environment}-rt-rds-isolated"
  }
}

resource "aws_route_table_association" "rds_private" {
  count          = length(aws_subnet.rds_private)
  subnet_id      = aws_subnet.rds_private[count.index].id
  route_table_id = aws_route_table.rds_isolated.id
}

resource "aws_db_subnet_group" "rds_private" {
  name        = "${var.project_name}-${var.environment}-rds-subnet-group-mx"
  description = "Subredes privadas aisladas en las 3 AZs de mx-central-1 (Queretaro) para PostgreSQL 17 Multi-AZ."
  subnet_ids  = aws_subnet.rds_private[*].id

  tags = {
    Name = "${var.project_name}-${var.environment}-rds-subnet-group-mx"
  }
}

# Security Group dedicado para el conector privado Cloudflare Hyperdrive / cloudflared / SSM bastion
resource "aws_security_group" "hyperdrive_connector" {
  name        = "${var.project_name}-${var.environment}-sg-hyperdrive-connector"
  description = "Conector privado en VPC mx-central-1 que enruta trafico TLS de Cloudflare Hyperdrive hacia RDS."
  vpc_id      = aws_vpc.mx_data.id

  tags = {
    Name = "${var.project_name}-${var.environment}-sg-hyperdrive-connector"
  }
}

resource "aws_vpc_security_group_egress_rule" "connector_to_rds_postgres" {
  security_group_id            = aws_security_group.hyperdrive_connector.id
  description                  = "Egress TCP 5432 TLS exclusivamente hacia el Security Group de RDS PostgreSQL 17"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.rds_postgres.id
}

resource "aws_vpc_security_group_egress_rule" "connector_to_vpc_endpoints" {
  security_group_id            = aws_security_group.hyperdrive_connector.id
  description                  = "Egress HTTPS 443 intra-VPC hacia VPC Endpoints de Secrets Manager, KMS y Logs"
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
  referenced_security_group_id = aws_security_group.vpc_endpoints.id
}

# Security Group estricto para RDS PostgreSQL 17 (TCP 5432 unicamente desde conector privado y CIDRs allowlisted)
resource "aws_security_group" "rds_postgres" {
  name        = "${var.project_name}-${var.environment}-sg-rds-postgres"
  description = "Acceso estricto TCP 5432 a AWS RDS PostgreSQL 17 en mx-central-1 (prohibido acceso publico)."
  vpc_id      = aws_vpc.mx_data.id

  tags = {
    Name = "${var.project_name}-${var.environment}-sg-rds-postgres"
  }
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_hyperdrive_connector" {
  security_group_id            = aws_security_group.rds_postgres.id
  description                  = "PostgreSQL TLS 5432 desde conector privado Cloudflare Hyperdrive dentro de la VPC"
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.hyperdrive_connector.id
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_hyperdrive_cidrs" {
  for_each          = toset(var.cloudflare_hyperdrive_egress_cidrs)
  security_group_id = aws_security_group.rds_postgres.id
  description       = "PostgreSQL TLS 5432 desde CIDR dedicado de Cloudflare Hyperdrive (${each.value})"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = each.value
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_bastion_private" {
  for_each          = toset(var.bastion_private_cidrs)
  security_group_id = aws_security_group.rds_postgres.id
  description       = "PostgreSQL TLS 5432 desde bastion privado / VPN administrativa (${each.value})"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = each.value
}

# Egress estrictamente acotado: trafico interno VPC (replicacion Multi-AZ / replica) y, solo durante cutover, origen PG17
resource "aws_vpc_security_group_egress_rule" "rds_egress_vpc_postgres" {
  security_group_id = aws_security_group.rds_postgres.id
  description       = "Replicacion interna y comunicaciones PostgreSQL dentro de la VPC mx-central-1"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = var.vpc_cidr
}

resource "aws_vpc_security_group_egress_rule" "rds_egress_logical_replication_source" {
  for_each          = toset(var.logical_replication_source_cidrs)
  security_group_id = aws_security_group.rds_postgres.id
  description       = "Egress temporal TCP 5432 hacia origen PostgreSQL Fase 1 durante cutover de replicacion logica"
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  cidr_ipv4         = each.value
}

# Security Group para VPC Interface Endpoints (Secrets Manager, KMS, CloudWatch Logs sin salir a internet)
resource "aws_security_group" "vpc_endpoints" {
  name        = "${var.project_name}-${var.environment}-sg-vpc-endpoints"
  description = "HTTPS 443 intra-VPC hacia AWS Secrets Manager, KMS y CloudWatch Logs en mx-central-1."
  vpc_id      = aws_vpc.mx_data.id

  tags = {
    Name = "${var.project_name}-${var.environment}-sg-vpc-endpoints"
  }
}

resource "aws_vpc_security_group_ingress_rule" "vpc_endpoints_https" {
  security_group_id = aws_security_group.vpc_endpoints.id
  description       = "HTTPS 443 intra-VPC hacia endpoints privados AWS mx-central-1"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = var.vpc_cidr
}

resource "aws_vpc_endpoint" "secretsmanager" {
  vpc_id              = aws_vpc.mx_data.id
  service_name        = "com.amazonaws.${var.aws_region}.secretsmanager"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.connector_private[*].id
  security_group_ids  = [aws_security_group.vpc_endpoints.id]
  private_dns_enabled = true

  tags = {
    Name = "${var.project_name}-${var.environment}-vpce-secretsmanager"
  }
}

resource "aws_vpc_endpoint" "kms" {
  vpc_id              = aws_vpc.mx_data.id
  service_name        = "com.amazonaws.${var.aws_region}.kms"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.connector_private[*].id
  security_group_ids  = [aws_security_group.vpc_endpoints.id]
  private_dns_enabled = true

  tags = {
    Name = "${var.project_name}-${var.environment}-vpce-kms"
  }
}

resource "aws_vpc_endpoint" "logs" {
  vpc_id              = aws_vpc.mx_data.id
  service_name        = "com.amazonaws.${var.aws_region}.logs"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.connector_private[*].id
  security_group_ids  = [aws_security_group.vpc_endpoints.id]
  private_dns_enabled = true

  tags = {
    Name = "${var.project_name}-${var.environment}-vpce-logs"
  }
}

# =============================================================================
# VPC Flow Logs (Auditoria de red LFPDPPP / SOC2 — cifrados con KMS CMK MX)
# =============================================================================

resource "aws_cloudwatch_log_group" "vpc_flow_logs" {
  name              = "/aws/vpc/${var.project_name}-${var.environment}-mx-flow-logs"
  retention_in_days = 90
  kms_key_id        = aws_kms_key.rds.arn

  tags = {
    Name = "${var.project_name}-${var.environment}-vpc-flow-logs"
  }
}

resource "aws_iam_role" "vpc_flow_logs" {
  name = "${var.project_name}-${var.environment}-vpc-flow-logs-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "vpc-flow-logs.amazonaws.com"
        }
        Action = "sts:AssumeRole"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "vpc_flow_logs" {
  name = "${var.project_name}-${var.environment}-vpc-flow-logs-policy"
  role = aws_iam_role.vpc_flow_logs.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogGroups",
          "logs:DescribeLogStreams"
        ]
        Resource = "${aws_cloudwatch_log_group.vpc_flow_logs.arn}:*"
      }
    ]
  })
}

resource "aws_flow_log" "vpc_mx" {
  vpc_id                   = aws_vpc.mx_data.id
  traffic_type             = "ALL"
  log_destination_type     = "cloud-watch-logs"
  log_destination          = aws_cloudwatch_log_group.vpc_flow_logs.arn
  iam_role_arn             = aws_iam_role.vpc_flow_logs.arn
  max_aggregation_interval = 60

  tags = {
    Name = "${var.project_name}-${var.environment}-vpc-flow-log"
  }
}
