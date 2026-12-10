# =============================================================================
# Cloudflare Dual Hyperdrive (Provider cloudflare/cloudflare ~> 5.0)
# Cumple ADR-003 y paquetes/db/src/client.ts:
# - HYPERDRIVE_WRITE -> RDS Primary Multi-AZ mx-central-1 (caching.disabled = true)
# - HYPERDRIVE_READ  -> RDS Read Replica mx-central-1 (max_age = 30, swr = 15)
# - En Workers: postgres.js siempre con `prepare: true` y CERO NOW()/CURRENT_TIMESTAMP
#   en consultas sobre HYPERDRIVE_READ (parametrizar con roundToMinuteIso()).
# =============================================================================

resource "cloudflare_hyperdrive_config" "hyperdrive_write" {
  account_id = var.cloudflare_account_id
  name       = "${var.project_name}-${var.environment}-hyperdrive-write-mx"

  origin = {
    database = aws_db_instance.eventos_pg_primary.db_name
    host     = aws_db_instance.eventos_pg_primary.address
    port     = aws_db_instance.eventos_pg_primary.port
    scheme   = "postgres"
    user     = var.hyperdrive_write_db_user
    password = var.hyperdrive_write_db_password
  }

  # Escrituras transaccionales, checkout, webhooks, auth, Studio y RLS: CERO cache de lectura
  caching = {
    disabled = true
  }

  mtls = var.hyperdrive_mtls_ca_cert_id != null ? {
    ca_certificate_id = var.hyperdrive_mtls_ca_cert_id
  } : null

  origin_connection_limit = 60
}

resource "cloudflare_hyperdrive_config" "hyperdrive_read" {
  account_id = var.cloudflare_account_id
  name       = "${var.project_name}-${var.environment}-hyperdrive-read-mx"

  origin = {
    database = aws_db_instance.eventos_pg_primary.db_name
    host     = aws_db_instance.eventos_pg_read_replica.address
    port     = aws_db_instance.eventos_pg_read_replica.port
    scheme   = "postgres"
    user     = var.hyperdrive_read_db_user
    password = var.hyperdrive_read_db_password
  }

  # Lecturas publicas del catalogo/SEO sobre Read Replica en mx-central-1.
  # Obligatorio: no usar NOW()/CURRENT_TIMESTAMP en queries (invalida el cache de Hyperdrive).
  caching = {
    disabled               = false
    max_age                = 30
    stale_while_revalidate = 15
  }

  mtls = var.hyperdrive_mtls_ca_cert_id != null ? {
    ca_certificate_id = var.hyperdrive_mtls_ca_cert_id
  } : null

  origin_connection_limit = 80
}
