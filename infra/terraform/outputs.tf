# =============================================================================
# Outputs — Residencia de Datos MX (mx-central-1 Querétaro)
# Todos los identificadores sensibles, endpoints y ARNs de secretos llevan sensitive = true.
# =============================================================================

output "aws_region" {
  description = "Región AWS activa de residencia de datos (siempre mx-central-1)."
  value       = var.aws_region
}

output "availability_zones" {
  description = "Zonas de disponibilidad de Querétaro usadas por las subredes privadas RDS."
  value       = var.availability_zones
}

output "placement_hint" {
  description = "Placement Hint oficial para Wrangler (api-core y workflows-worker)."
  value       = "aws:${var.aws_region}"
}

output "backup_retention_period_days" {
  description = "Días de retención PITR activos en el primario Multi-AZ (RPO <= 5 min)."
  value       = aws_db_instance.eventos_pg_primary.backup_retention_period
}

output "vpc_id" {
  description = "ID de la VPC dedicada de datos en mx-central-1."
  value       = aws_vpc.mx_data.id
  sensitive   = true
}

output "rds_private_subnet_ids" {
  description = "IDs de las subredes privadas aisladas donde reside PostgreSQL 17."
  value       = aws_subnet.rds_private[*].id
  sensitive   = true
}

output "rds_security_group_id" {
  description = "ID del Security Group estricto TCP 5432 de RDS."
  value       = aws_security_group.rds_postgres.id
  sensitive   = true
}

output "kms_key_arn" {
  description = "ARN de la llave KMS CMK regional mx-central-1."
  value       = aws_kms_key.rds.arn
  sensitive   = true
}

output "rds_primary_address" {
  description = "Hostname privado del primario RDS PostgreSQL 17 Multi-AZ (HYPERDRIVE_WRITE)."
  value       = aws_db_instance.eventos_pg_primary.address
  sensitive   = true
}

output "rds_primary_endpoint" {
  description = "Endpoint host:port del primario RDS PostgreSQL 17 Multi-AZ."
  value       = aws_db_instance.eventos_pg_primary.endpoint
  sensitive   = true
}

output "rds_read_replica_address" {
  description = "Hostname privado de la Read Replica RDS PostgreSQL 17 (HYPERDRIVE_READ)."
  value       = aws_db_instance.eventos_pg_read_replica.address
  sensitive   = true
}

output "rds_read_replica_endpoint" {
  description = "Endpoint host:port de la Read Replica RDS PostgreSQL 17."
  value       = aws_db_instance.eventos_pg_read_replica.endpoint
  sensitive   = true
}

output "rds_master_user_secret_arn" {
  description = "ARN en AWS Secrets Manager de la credencial maestra gestionada por RDS."
  value       = aws_db_instance.eventos_pg_primary.master_user_secret[0].secret_arn
  sensitive   = true
}

output "hyperdrive_write_config_id" {
  description = "ID de configuración Cloudflare Hyperdrive WRITE (caching disabled) para api-core y workflows-worker."
  value       = cloudflare_hyperdrive_config.hyperdrive_write.id
  sensitive   = true
}

output "hyperdrive_read_config_id" {
  description = "ID de configuración Cloudflare Hyperdrive READ (max_age=30, swr=15) para api-core."
  value       = cloudflare_hyperdrive_config.hyperdrive_read.id
  sensitive   = true
}

output "sns_alerts_topic_arn" {
  description = "ARN del SNS Topic cifrado con KMS para alertas CloudWatch y eventos PITR/failover."
  value       = local.alerts_topic_arn
  sensitive   = true
}
