# =============================================================================
# Variables endurecidas — Residencia de Datos MX (LFPDPPP / ADR-003)
# CERO secretos por defecto; validaciones anti-fuga de región y anti-0.0.0.0/0.
# =============================================================================

variable "project_name" {
  description = "Identificador canónico del proyecto para prefijos y etiquetas."
  type        = string
  default     = "eventos-now"

  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.project_name))
    error_message = "project_name debe contener únicamente minúsculas, dígitos y guiones."
  }
}

variable "environment" {
  description = "Entorno de despliegue (staging o production)."
  type        = string
  default     = "production"

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment debe ser 'staging' o 'production'."
  }
}

variable "aws_region" {
  description = "Región AWS restringida estrictamente a Querétaro (mx-central-1) por cumplimiento LFPDPPP y ADR-003."
  type        = string
  default     = "mx-central-1"

  validation {
    condition     = var.aws_region == "mx-central-1"
    error_message = "Violación de residencia de datos MX (LFPDPPP / ADR-003): aws_region DEBE ser estrictamente 'mx-central-1' (Querétaro)."
  }
}

variable "availability_zones" {
  description = "Las 3 zonas de disponibilidad de AWS Querétaro (mx-central-1) para Multi-AZ y réplica aislada."
  type        = list(string)
  default     = ["mx-central-1a", "mx-central-1b", "mx-central-1c"]

  validation {
    condition = (
      length(var.availability_zones) == 3 &&
      length(distinct(var.availability_zones)) == 3 &&
      alltrue([for az in var.availability_zones : startswith(az, "mx-central-1")])
    )
    error_message = "availability_zones debe contener exactamente 3 AZs distintas dentro de mx-central-1."
  }
}

variable "vpc_cidr" {
  description = "Bloque CIDR privado RFC1918 para la VPC dedicada de datos en mx-central-1."
  type        = string
  default     = "10.52.0.0/16"

  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && tonumber(split("/", var.vpc_cidr)[1]) <= 20
    error_message = "vpc_cidr debe ser un bloque IPv4 válido con prefijo /20 o mayor capacidad."
  }
}

variable "cloudflare_hyperdrive_egress_cidrs" {
  description = "CIDRs privados/dedicados autorizados para llegar a PostgreSQL TCP 5432 desde Cloudflare Hyperdrive (Magic WAN / Private Connector / Tunnel). Prohibido 0.0.0.0/0."
  type        = list(string)

  validation {
    condition = (
      length(var.cloudflare_hyperdrive_egress_cidrs) > 0 &&
      alltrue([
        for cidr in var.cloudflare_hyperdrive_egress_cidrs :
        can(cidrhost(cidr, 0)) &&
        cidr != "0.0.0.0/0" &&
        cidr != "::/0" &&
        tonumber(split("/", cidr)[1]) >= 16
      ])
    )
    error_message = "cloudflare_hyperdrive_egress_cidrs debe especificar CIDRs concretos (prefijo >= /16). Prohibido 0.0.0.0/0 o ::/0."
  }
}

variable "bastion_private_cidrs" {
  description = "CIDRs opcionales de red privada (bastion SSM / VPN corporativa / migrador CI privado) para acceso administrativo TCP 5432. Prohibido 0.0.0.0/0."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for cidr in var.bastion_private_cidrs :
      can(cidrhost(cidr, 0)) &&
      cidr != "0.0.0.0/0" &&
      cidr != "::/0" &&
      tonumber(split("/", cidr)[1]) >= 24
    ])
    error_message = "bastion_private_cidrs debe contener únicamente CIDRs privados acotados (>= /24); prohibido 0.0.0.0/0."
  }
}

variable "logical_replication_source_cidrs" {
  description = "CIDRs temporales estrictos (vacío tras cutover) del origen PostgreSQL Fase 1 para replicación lógica TCP 5432 durante la ventana de migración zero-downtime."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for cidr in var.logical_replication_source_cidrs :
      can(cidrhost(cidr, 0)) &&
      cidr != "0.0.0.0/0" &&
      cidr != "::/0" &&
      tonumber(split("/", cidr)[1]) >= 24
    ])
    error_message = "logical_replication_source_cidrs solo acepta CIDRs específicos (>= /24); prohibido 0.0.0.0/0."
  }
}

variable "db_name" {
  description = "Nombre lógico de la base de datos PostgreSQL 17."
  type        = string
  default     = "eventos_now"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{2,62}$", var.db_name))
    error_message = "db_name debe iniciar con letra minúscula y contener solo [a-z0-9_]."
  }
}

variable "db_master_username" {
  description = "Usuario maestro RDS (contraseña gestionada 100% por AWS Secrets Manager vía manage_master_user_password)."
  type        = string
  default     = "eventos_rds_admin"
  sensitive   = true

  validation {
    condition = (
      can(regex("^[a-z][a-z0-9_]{4,30}$", var.db_master_username)) &&
      !contains(["postgres", "admin", "root", "superuser"], lower(var.db_master_username))
    )
    error_message = "db_master_username no puede ser un nombre genérico (postgres/admin/root) y debe cumplir ^[a-z][a-z0-9_]{4,30}$."
  }
}

variable "db_engine_version" {
  description = "Versión de PostgreSQL 17 en Amazon RDS mx-central-1."
  type        = string
  default     = "17.4"

  validation {
    condition     = var.db_engine_version == "17" || startswith(var.db_engine_version, "17.")
    error_message = "db_engine_version debe corresponder a la rama PostgreSQL 17 (ADR-003)."
  }
}

variable "db_instance_class" {
  description = "Clase de instancia Graviton3 para el primario Multi-AZ."
  type        = string
  default     = "db.m7g.large"
}

variable "db_read_replica_instance_class" {
  description = "Clase de instancia Graviton3 para la Read Replica dedicada de HYPERDRIVE_READ."
  type        = string
  default     = "db.m7g.large"
}

variable "db_allocated_storage_gb" {
  description = "Almacenamiento inicial gp3 cifrado (GiB)."
  type        = number
  default     = 200

  validation {
    condition     = var.db_allocated_storage_gb >= 100 && var.db_allocated_storage_gb <= 16384
    error_message = "db_allocated_storage_gb debe estar entre 100 y 16384 GiB."
  }
}

variable "db_max_allocated_storage_gb" {
  description = "Límite de autoscaling de almacenamiento gp3 (GiB)."
  type        = number
  default     = 1000

  validation {
    condition     = var.db_max_allocated_storage_gb >= 200 && var.db_max_allocated_storage_gb <= 65536
    error_message = "db_max_allocated_storage_gb debe ser >= 200 GiB."
  }
}

variable "db_backup_retention_period" {
  description = "Días de retención de backups automáticos y WAL continuo PITR (RPO <= 5 min, 35 días en producción)."
  type        = number
  default     = 35

  validation {
    condition     = var.db_backup_retention_period >= 7 && var.db_backup_retention_period <= 35
    error_message = "db_backup_retention_period debe estar entre 7 y 35 días para garantizar PITR (RPO <= 5m)."
  }
}

variable "db_backup_window" {
  description = "Ventana UTC de snapshots diarios (08:00-08:30 UTC = 02:00-02:30 CDMX)."
  type        = string
  default     = "08:00-08:30"
}

variable "db_maintenance_window" {
  description = "Ventana UTC de mantenimiento RDS (Tue 09:00-10:00 UTC = 03:00-04:00 CDMX)."
  type        = string
  default     = "Tue:09:00-Tue:10:00"
}

variable "cloudflare_account_id" {
  description = "Account ID de Cloudflare (32 caracteres hex). Inyectado en runtime; sin valor por defecto."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.cloudflare_account_id))
    error_message = "cloudflare_account_id debe ser un identificador hexadecimal válido de 32 caracteres."
  }
}

variable "hyperdrive_write_db_user" {
  description = "Usuario SQL de mínimo privilegio para HYPERDRIVE_WRITE (asume SET LOCAL ROLE app_runtime_role). Sin default."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.hyperdrive_write_db_user) >= 4
    error_message = "hyperdrive_write_db_user no puede estar vacío."
  }
}

variable "hyperdrive_write_db_password" {
  description = "Contraseña rotada desde AWS Secrets Manager para HYPERDRIVE_WRITE. Prohibido definir default o commitear."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.hyperdrive_write_db_password) >= 24
    error_message = "hyperdrive_write_db_password debe tener al menos 24 caracteres de alta entropía."
  }
}

variable "hyperdrive_read_db_user" {
  description = "Usuario SQL de solo lectura para HYPERDRIVE_READ sobre la Read Replica. Sin default."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.hyperdrive_read_db_user) >= 4
    error_message = "hyperdrive_read_db_user no puede estar vacío."
  }
}

variable "hyperdrive_read_db_password" {
  description = "Contraseña rotada desde AWS Secrets Manager para HYPERDRIVE_READ. Prohibido definir default o commitear."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.hyperdrive_read_db_password) >= 24
    error_message = "hyperdrive_read_db_password debe tener al menos 24 caracteres de alta entropía."
  }
}

variable "hyperdrive_mtls_ca_cert_id" {
  description = "ID obligatorio del certificado CA RDS (rds-ca-rsa2048-g1) cargado en Cloudflare mTLS para validación TLS estricta (sslmode = verify-full). Sin valor por defecto."
  type        = string
  sensitive   = true

  validation {
    condition     = length(trimspace(var.hyperdrive_mtls_ca_cert_id)) >= 8
    error_message = "hyperdrive_mtls_ca_cert_id es obligatorio y no puede estar vacío (requerido para CA pinning + sslmode = verify-full)."
  }
}

variable "alarm_sns_topic_arn" {
  description = "ARN de un SNS Topic existente en mx-central-1 para alertas RDS. Si se omite, monitoring.tf crea uno cifrado con KMS."
  type        = string
  default     = ""
}

variable "alarm_notification_emails" {
  description = "Lista opcional de correos de guardia SRE para suscribir al SNS Topic cifrado de alertas RDS."
  type        = list(string)
  default     = []
  sensitive   = true
}

variable "rds_connections_alarm_threshold" {
  description = "Umbral de alerta CloudWatch de conexiones activas a PostgreSQL."
  type        = number
  default     = 400

  validation {
    condition     = var.rds_connections_alarm_threshold >= 50 && var.rds_connections_alarm_threshold <= 5000
    error_message = "rds_connections_alarm_threshold debe estar entre 50 y 5000."
  }
}
