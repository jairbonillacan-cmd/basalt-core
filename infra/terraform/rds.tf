# =============================================================================
# AWS RDS PostgreSQL 17 Multi-AZ + Read Replica en mx-central-1 (Querétaro)
# - Cifrado KMS CMK dedicada regional con rotación anual obligatoria
# - SSL/TLS obligatorio (`rds.force_ssl = 1` + TLS 1.3 + `rds-ca-rsa2048-g1`)
# - Replicación lógica activa (`rds.logical_replication = 1` -> `wal_level = logical`)
# - Contraseña maestra 100% gestionada por AWS Secrets Manager (cero secretos en state)
# - PITR 35 días (`RPO <= 5 min`), deletion_protection = true, publicly_accessible = false
# =============================================================================

resource "aws_kms_key" "rds" {
  description             = "KMS CMK regional mx-central-1 para cifrado en reposo de RDS PostgreSQL 17, Performance Insights, Secrets Manager y logs (LFPDPPP)."
  deletion_window_in_days = 30
  enable_key_rotation     = true
  rotation_period_in_days = 365
  multi_region            = false

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowAccountRootAdministration"
        Effect = "Allow"
        Principal = {
          AWS = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action   = "kms:*"
        Resource = "*"
      },
      {
        Sid    = "AllowCloudWatchLogsMxCentral1"
        Effect = "Allow"
        Principal = {
          Service = "logs.${var.aws_region}.amazonaws.com"
        }
        Action = [
          "kms:Encrypt*",
          "kms:Decrypt*",
          "kms:ReEncrypt*",
          "kms:GenerateDataKey*",
          "kms:Describe*"
        ]
        Resource = "*"
        Condition = {
          ArnLike = {
            "kms:EncryptionContext:aws:logs:arn" = "arn:${data.aws_partition.current.partition}:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:*"
          }
        }
      },
      {
        Sid    = "AllowRdsAndSecretsManagerViaService"
        Effect = "Allow"
        Principal = {
          AWS = "*"
        }
        Action = [
          "kms:Encrypt",
          "kms:Decrypt",
          "kms:ReEncrypt*",
          "kms:GenerateDataKey*",
          "kms:CreateGrant",
          "kms:DescribeKey"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "kms:CallerAccount" = data.aws_caller_identity.current.account_id
            "kms:ViaService" = [
              "rds.${var.aws_region}.amazonaws.com",
              "secretsmanager.${var.aws_region}.amazonaws.com",
              "sns.${var.aws_region}.amazonaws.com"
            ]
          }
        }
      },
      {
        Sid    = "AllowCloudWatchAndRdsPublishToEncryptedSns"
        Effect = "Allow"
        Principal = {
          Service = [
            "cloudwatch.amazonaws.com",
            "rds.amazonaws.com",
            "events.rds.amazonaws.com"
          ]
        }
        Action = [
          "kms:Decrypt",
          "kms:GenerateDataKey*"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
        }
      }
    ]
  })

  tags = {
    Name = "${var.project_name}-${var.environment}-kms-rds-mx"
  }
}

resource "aws_kms_alias" "rds" {
  name          = "alias/${var.project_name}-${var.environment}-rds-mx"
  target_key_id = aws_kms_key.rds.key_id
}

# Parameter Group endurecido para PostgreSQL 17
resource "aws_db_parameter_group" "postgres17" {
  name_prefix = "${var.project_name}-${var.environment}-pg17-"
  family      = "postgres17"
  description = "Parametros endurecidos PostgreSQL 17 para eventos.now en mx-central-1 (TLS estricto, logical replication, pgaudit, timeouts)."

  # TLS obligatorio en transito (rechaza conexiones sin SSL)
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  parameter {
    name         = "ssl_min_protocol_version"
    value        = "TLSv1.3"
    apply_method = "immediate"
  }

  # En AWS RDS PostgreSQL 17, rds.logical_replication = 1 impone automaticamente wal_level = "logical"
  # (habilita cutover zero-downtime via CREATE PUBLICATION / CREATE SUBSCRIPTION PG17).
  parameter {
    name         = "rds.logical_replication"
    value        = "1"
    apply_method = "pending-reboot"
  }

  # Tope de retencion WAL por slot (10 GiB) para impedir llenado de disco si un slot de cutover se detiene
  parameter {
    name         = "max_slot_wal_keep_size"
    value        = "10240"
    apply_method = "immediate"
  }

  # Auditoria DDL/roles y estadisticas de queries (pgaudit + pg_stat_statements)
  parameter {
    name         = "shared_preload_libraries"
    value        = "pgaudit,pg_stat_statements"
    apply_method = "pending-reboot"
  }

  parameter {
    name         = "pgaudit.log"
    value        = "ddl,role"
    apply_method = "immediate"
  }

  parameter {
    name         = "pgaudit.log_catalog"
    value        = "0"
    apply_method = "immediate"
  }

  parameter {
    name         = "log_connections"
    value        = "1"
    apply_method = "immediate"
  }

  parameter {
    name         = "log_disconnections"
    value        = "1"
    apply_method = "immediate"
  }

  parameter {
    name         = "log_min_duration_statement"
    value        = "500"
    apply_method = "immediate"
  }

  # Proteccion contra consultas colgadas y transacciones ociosas sobre pool Hyperdrive
  parameter {
    name         = "statement_timeout"
    value        = "15000"
    apply_method = "immediate"
  }

  parameter {
    name         = "idle_in_transaction_session_timeout"
    value        = "30000"
    apply_method = "immediate"
  }

  lifecycle {
    create_before_destroy = true
  }

  tags = {
    Name = "${var.project_name}-${var.environment}-pg17-params"
  }
}

# IAM Role para Enhanced Monitoring de RDS (metricas OS cada 60s)
resource "aws_iam_role" "rds_enhanced_monitoring" {
  name = "${var.project_name}-${var.environment}-rds-monitoring-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "monitoring.rds.amazonaws.com"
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

resource "aws_iam_role_policy_attachment" "rds_enhanced_monitoring" {
  role       = aws_iam_role.rds_enhanced_monitoring.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"
}

# =============================================================================
# Instancia Primaria Multi-AZ (HYPERDRIVE_WRITE — ACID / RLS / Pagos / Ledger)
# =============================================================================

resource "aws_db_instance" "eventos_pg_primary" {
  identifier = "${var.project_name}-${var.environment}-pg17-primary"

  engine                      = "postgres"
  engine_version              = var.db_engine_version
  instance_class              = var.db_instance_class
  db_name                     = var.db_name
  username                    = var.db_master_username
  manage_master_user_password = true
  master_user_secret_kms_key_id = aws_kms_key.rds.arn

  multi_az               = true
  publicly_accessible    = false
  db_subnet_group_name   = aws_db_subnet_group.rds_private.name
  vpc_security_group_ids = [aws_security_group.rds_postgres.id]
  parameter_group_name   = aws_db_parameter_group.postgres17.name
  port                   = 5432
  network_type           = "IPV4"

  storage_type          = "gp3"
  allocated_storage     = var.db_allocated_storage_gb
  max_allocated_storage = var.db_max_allocated_storage_gb
  # AWS RDS PostgreSQL gp3 solo permite iops y storage_throughput explícitos cuando allocated_storage >= 400 GiB
  iops                  = var.db_allocated_storage_gb >= 400 ? 12000 : null
  storage_throughput    = var.db_allocated_storage_gb >= 400 ? 500 : null
  storage_encrypted     = true
  kms_key_id            = aws_kms_key.rds.arn
  ca_cert_identifier    = "rds-ca-rsa2048-g1"

  # PITR continuo garantizado (WAL archivado cada <= 5 min en S3 mx-central-1, retencion 35 dias)
  backup_retention_period   = var.db_backup_retention_period
  backup_window             = var.db_backup_window
  maintenance_window        = var.db_maintenance_window
  copy_tags_to_snapshot     = true
  delete_automated_backups  = false
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${var.project_name}-${var.environment}-pg17-primary-final"

  auto_minor_version_upgrade  = true
  allow_major_version_upgrade = false
  apply_immediately           = false

  performance_insights_enabled          = true
  performance_insights_kms_key_id       = aws_kms_key.rds.arn
  performance_insights_retention_period = 7
  enabled_cloudwatch_logs_exports       = ["postgresql", "upgrade"]
  iam_database_authentication_enabled   = true
  monitoring_interval                   = 60
  monitoring_role_arn                   = aws_iam_role.rds_enhanced_monitoring.arn

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Name = "${var.project_name}-${var.environment}-pg17-primary"
    Role = "primary-write"
  }
}

# =============================================================================
# Read Replica dedicada en mx-central-1 (HYPERDRIVE_READ — Catálogo / SEO)
# =============================================================================

resource "aws_db_instance" "eventos_pg_read_replica" {
  identifier          = "${var.project_name}-${var.environment}-pg17-replica"
  replicate_source_db = aws_db_instance.eventos_pg_primary.identifier
  instance_class      = var.db_read_replica_instance_class

  multi_az               = true
  publicly_accessible    = false
  vpc_security_group_ids = [aws_security_group.rds_postgres.id]
  parameter_group_name   = aws_db_parameter_group.postgres17.name
  port                   = 5432
  network_type           = "IPV4"

  storage_type       = "gp3"
  storage_encrypted  = true
  kms_key_id         = aws_kms_key.rds.arn
  ca_cert_identifier = "rds-ca-rsa2048-g1"

  backup_retention_period   = 7
  backup_window             = var.db_backup_window
  maintenance_window        = var.db_maintenance_window
  copy_tags_to_snapshot     = true
  delete_automated_backups  = false
  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${var.project_name}-${var.environment}-pg17-replica-final"

  auto_minor_version_upgrade  = true
  allow_major_version_upgrade = false
  apply_immediately           = false

  performance_insights_enabled          = true
  performance_insights_kms_key_id       = aws_kms_key.rds.arn
  performance_insights_retention_period = 7
  enabled_cloudwatch_logs_exports       = ["postgresql", "upgrade"]
  iam_database_authentication_enabled   = true
  monitoring_interval                   = 60
  monitoring_role_arn                   = aws_iam_role.rds_enhanced_monitoring.arn

  tags = {
    Name = "${var.project_name}-${var.environment}-pg17-replica"
    Role = "read-replica"
  }
}
