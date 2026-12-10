# =============================================================================
# Monitoreo, Alarmas CloudWatch y Eventos PITR/Failover en mx-central-1
# - CPUUtilization > 80%
# - FreeStorageSpace < 15%
# - ReplicaLag > 5000ms (5s)
# - DatabaseConnections
# - TransactionLogsDiskUsage (seguridad WAL durante replicación lógica)
# - RDS Event Subscription para backup / PITR / restoration / failover
# =============================================================================

locals {
  create_sns_topic = var.alarm_sns_topic_arn == ""
  alerts_topic_arn = local.create_sns_topic ? aws_sns_topic.rds_alerts[0].arn : var.alarm_sns_topic_arn

  # 15% del almacenamiento inicial asignado en bytes
  free_storage_threshold_bytes = floor(var.db_allocated_storage_gb * 1073741824 * 0.15)
}

resource "aws_sns_topic" "rds_alerts" {
  count             = local.create_sns_topic ? 1 : 0
  name              = "${var.project_name}-${var.environment}-rds-alerts-mx"
  kms_master_key_id = aws_kms_key.rds.arn

  tags = {
    Name = "${var.project_name}-${var.environment}-rds-alerts-mx"
  }
}

resource "aws_sns_topic_policy" "rds_alerts" {
  count  = local.create_sns_topic ? 1 : 0
  arn    = aws_sns_topic.rds_alerts[0].arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "AllowCloudWatchAndRdsPublishScoped"
        Effect = "Allow"
        Principal = {
          Service = [
            "cloudwatch.amazonaws.com",
            "rds.amazonaws.com",
            "events.rds.amazonaws.com"
          ]
        }
        Action   = "sns:Publish"
        Resource = aws_sns_topic.rds_alerts[0].arn
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          }
        }
      }
    ]
  })
}

resource "aws_sns_topic_subscription" "rds_alerts_email" {
  for_each  = local.create_sns_topic ? toset(var.alarm_notification_emails) : toset([])
  topic_arn = aws_sns_topic.rds_alerts[0].arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_cloudwatch_metric_alarm" "rds_primary_cpu_high" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-primary-cpu-gt-80"
  alarm_description   = "CPUUtilization > 80% en RDS Primary Multi-AZ mx-central-1."
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_primary.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_replica_cpu_high" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-replica-cpu-gt-80"
  alarm_description   = "CPUUtilization > 80% en RDS Read Replica mx-central-1."
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_read_replica.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_primary_free_storage_low" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-primary-free-storage-lt-15pct"
  alarm_description   = "FreeStorageSpace < 15% en RDS Primary Multi-AZ mx-central-1."
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 2
  threshold           = local.free_storage_threshold_bytes
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_primary.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_replica_free_storage_low" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-replica-free-storage-lt-15pct"
  alarm_description   = "FreeStorageSpace < 15% en RDS Read Replica mx-central-1."
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 2
  threshold           = local.free_storage_threshold_bytes
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_read_replica.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_replica_lag_high" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-replica-lag-gt-5000ms"
  alarm_description   = "ReplicaLag > 5 segundos (5000ms) en RDS Read Replica mx-central-1 para HYPERDRIVE_READ."
  namespace           = "AWS/RDS"
  metric_name         = "ReplicaLag"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_read_replica.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_primary_connections_high" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-primary-connections-high"
  alarm_description   = "DatabaseConnections excede el umbral operativo seguro en RDS Primary mx-central-1."
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnections"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.rds_connections_alarm_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_primary.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_replica_connections_high" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-replica-connections-high"
  alarm_description   = "DatabaseConnections excede el umbral operativo seguro en RDS Read Replica mx-central-1."
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnections"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = var.rds_connections_alarm_threshold
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_read_replica.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "rds_primary_wal_disk_usage_high" {
  alarm_name          = "${var.project_name}-${var.environment}-rds-primary-wal-gt-10gib"
  alarm_description   = "TransactionLogsDiskUsage > 10 GiB (vigilancia de slots de replicacion logica y archivado WAL PITR)."
  namespace           = "AWS/RDS"
  metric_name         = "TransactionLogsDiskUsage"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10737418240
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.eventos_pg_primary.identifier
  }

  alarm_actions = [local.alerts_topic_arn]
  ok_actions    = [local.alerts_topic_arn]
}

# Suscripcion de eventos RDS para backups automaticos PITR, restauraciones y failovers Multi-AZ
resource "aws_db_event_subscription" "rds_pitr_and_failover" {
  name        = "${var.project_name}-${var.environment}-rds-pitr-events-mx"
  sns_topic   = local.alerts_topic_arn
  source_type = "db-instance"

  source_ids = [
    aws_db_instance.eventos_pg_primary.identifier,
    aws_db_instance.eventos_pg_read_replica.identifier,
  ]

  event_categories = [
    "availability",
    "backup",
    "configuration change",
    "deletion",
    "failover",
    "failure",
    "low storage",
    "maintenance",
    "recovery",
    "restoration",
  ]
}
