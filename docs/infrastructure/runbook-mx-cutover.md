# Runbook Operativo Zero-Downtime — Cutover a Residencia de Datos MX (`aws:mx-central-1` Querétaro)

**Slice:** `F3-004` (`🔴 Tier Rojo`) · **Versión:** `1.0.0` · **ADRs Vinculantes:** [ADR-001](../adr/ADR-001-core-stack-cloudflare-native.md) · [ADR-003](../adr/ADR-003-database-and-hyperdrive-strategy.md) · [ADR-010](../adr/ADR-010-security-observability-and-anti-bot.md)  
**Compliance:** LFPDPPP (Residencia territorial 100% México) · **Objetivo:** Migración PostgreSQL 17 a **AWS RDS Multi-AZ `mx-central-1` (Querétaro)** + **Dual Hyperdrive** + **Placement Hint `aws:mx-central-1`**, con `RPO <= 5 min`, `SQL RTT < 10 ms` desde PoP QRO/CDMX y rollback determinista en `< 2 min`.

---

## 1. Arquitectura Objetivo y Presupuesto de Latencia MX

| Componente | Ubicación / Modo | Configuración Clave | Restricción Inmutable |
| :--- | :--- | :--- | :--- |
| **AWS RDS Primary** | `mx-central-1` (Querétaro, Multi-AZ 3 AZs) | PostgreSQL `17.4`, `gp3` KMS CMK, `publicly_accessible = false`, `rds.force_ssl = 1`, `rds.logical_replication = 1`, `backup_retention_period = 35` | CERO `0.0.0.0/0`, `deletion_protection = true`, `manage_master_user_password = true` |
| **AWS RDS Read Replica** | `mx-central-1` (Multi-AZ) | Réplica dedicada en subredes privadas aisladas, KMS CMK, `publicly_accessible = false` | Alarma CloudWatch `ReplicaLag > 5000ms` (5s) |
| **`HYPERDRIVE_WRITE`** | Cloudflare Hyperdrive → RDS Primary | `caching.disabled = true`, `origin_connection_limit = 60`, TLS estricto | Obligatorio para checkout, webhooks, auth, Studio y RLS writes |
| **`HYPERDRIVE_READ`** | Cloudflare Hyperdrive → RDS Read Replica | `caching.disabled = false`, `max_age = 30`, `stale_while_revalidate = 15` | `postgres.js` con `prepare: true`; **CERO `NOW()`/`CURRENT_TIMESTAMP`** (usar `roundToMinuteIso()`) |
| **`apps/api-core`** | Cloudflare Workers (`smart` + `aws:mx-central-1`) | `"placement": { "mode": "smart", "hint": "aws:mx-central-1" }` | Observabilidad logs + traces activos; secretos vía Secrets Store |
| **`apps/workflows-worker`** | Cloudflare Workers (`smart` + `aws:mx-central-1`) | `"placement": { "mode": "smart", "hint": "aws:mx-central-1" }` | Workflows idempotentes + Queue Consumers + Crons |
| **`apps/web-storefront` & `apps/realtime-engine`** | **Edge Libre MX** (QRO/MEX/GDL/MTY) | **SIN `placement` fijo ni bindings `hyperdrive`** | CERO conexión directa a Postgres dentro de Durable Objects |

### Presupuesto Físico de Latencia SQL (`< 10 ms` desde PoP QRO / CDMX)
- **PoP Querétaro (`QRO`) → AWS `mx-central-1` (Querétaro, metro ~15 km):** red `~1.2 ms` RTT + pool persistente Hyperdrive (`0 ms` handshake TCP/TLS por request, `prepare: true`) + ejecución PG17 indexada (`~1.0–1.8 ms`) = **`~2.2–3.0 ms` (`< 10 ms`)**.
- **PoP Ciudad de México (`MEX`) → AWS `mx-central-1` (Querétaro, fibra ~210 km):** red `~4.8 ms` RTT + pool persistente Hyperdrive (`0 ms` handshake) + ejecución PG17 indexada (`~1.0–1.8 ms`) = **`~5.8–6.6 ms` (`< 10 ms`)**.
- **Mejora frente a Fase 1 (`us-east-1`, ~3,100 km fibra, `~58–68 ms` RTT):** reducción `> 85%` en cada viaje SQL transaccional.

---

## 2. Fase 1 — Pre-Flight & Provisión IaC (`T-72h` a `T-2h`)

### 2.1 Verificación Mecánica Local Pre-Deploy
Antes de tocar cualquier entorno, ejecutar el harness de validación de `F3-004` y la suite RLS:
```bash
node infra/terraform/verify-mx-residency.mjs
pnpm check:wrangler
pnpm check:secrets
pnpm --filter @eventos/db test:rls
```

### 2.2 Provisión de Infraestructura en `mx-central-1` (`infra/terraform/`)
1. Verificar identidad AWS OIDC de despliegue y exportar variables sensibles en memoria desde AWS Secrets Manager (jamás escribir contraseñas en archivos `.tfvars` commiteados):
   ```bash
   cd infra/terraform
   terraform init -reconfigure
   terraform validate
   terraform plan -out=mx-cutover.tfplan
   terraform apply mx-cutover.tfplan
   rm -f mx-cutover.tfplan
   ```
2. Validar parámetros endurecidos directamente en el primario RDS recién creado (vía bastion SSM privado dentro de la VPC `mx-central-1`, nunca desde IP pública):
   ```sql
   SELECT version();                              -- Esperado: PostgreSQL 17.4 ...
   SHOW ssl;                                      -- Esperado: on
   SHOW rds.force_ssl;                            -- Esperado: on
   SHOW wal_level;                                -- Esperado: logical (impuesto por rds.logical_replication = 1)
   SHOW pgaudit.log;                              -- Esperado: ddl,role
   SHOW statement_timeout;                        -- Esperado: 15s (15000ms)
   SHOW idle_in_transaction_session_timeout;      -- Esperado: 30s (30000ms)
   SELECT inet_server_addr();                     -- Esperado: IP privada en 10.52.10.0/22
   ```
3. Crear roles SQL dedicados de mínimo privilegio (`eventos_app_write` y `eventos_app_read`, ambos con `NOBYPASSRLS`) y aplicar migraciones oficiales Drizzle (`packages/db/migrations/0000_initial_schema.sql` + `0001_rls_and_roles.sql`):
   ```sql
   SELECT COUNT(*) AS total_tables,
          COUNT(*) FILTER (WHERE rowsecurity) AS rls_enabled_tables
   FROM pg_tables
   WHERE schemaname = 'public';
   -- Esperado: total_tables = 29, rls_enabled_tables = 29

   SELECT rolname, rolsuper, rolbypassrls
   FROM pg_roles
   WHERE rolname = 'app_runtime_role';
   -- Esperado: app_runtime_role | f | f
   ```
4. **Schema Freeze (`T-24h`):** Bloquear merges de migraciones DDL en `packages/db/migrations/` hasta completar Fase 6.

---

## 3. Fase 2 — Replicación Lógica PostgreSQL 17 (`T-24h` a `T-15m`)

1. Autorizar temporalmente únicamente el CIDR `/32` del servidor origen Fase 1 mediante `var.logical_replication_source_cidrs` en `infra/terraform` (`terraform apply`) — **prohibido `0.0.0.0/0`**.
2. Confirmar que las 29 tablas en `public` poseen clave primaria `UUIDv7` (garantiza `REPLICA IDENTITY DEFAULT` válida para `UPDATE`/`DELETE` en replicación lógica):
   ```sql
   SELECT t.tablename
   FROM pg_tables t
   LEFT JOIN pg_index i ON i.indrelid = format('%I.%I', t.schemaname, t.tablename)::regclass AND i.indisprimary
   WHERE t.schemaname = 'public' AND i.indrelid IS NULL;
   -- Esperado: 0 filas
   ```
3. **En el PostgreSQL origen (Fase 1):** crear la publicación lógica con usuario dedicado de replicación (`REPLICATION` + `SELECT`):
   ```sql
   CREATE PUBLICATION eventos_mx_cutover_pub FOR ALL TABLES;
   SELECT pubname, puballtables FROM pg_publication WHERE pubname = 'eventos_mx_cutover_pub';
   ```
4. **En AWS RDS destino (`mx-central-1`):** crear la suscripción lógica con TLS estricto (`sslmode=verify-full`) y streaming paralelo PG17 (inyectando contraseña vía entorno seguro, nunca en logs):
   ```sql
   CREATE SUBSCRIPTION eventos_mx_cutover_sub
     CONNECTION 'host=<PHASE1_PG_HOST> port=5432 dbname=eventos_now user=eventos_repl_reader sslmode=verify-full'
     PUBLICATION eventos_mx_cutover_pub
     WITH (
       copy_data = true,
       create_slot = true,
       enabled = true,
       streaming = parallel,
       binary = false
     );
   ```
5. Monitorear la copia inicial de las 29 tablas hasta que todas pasen a estado `'r'` (*ready*):
   ```sql
   SELECT srrelid::regclass AS table_name, srsubstate, srsublsn
   FROM pg_subscription_rel
   ORDER BY srsubstate, table_name;
   -- Esperado: 29/29 filas en srsubstate = 'r'
   ```
6. Vigilar la alarma CloudWatch `TransactionLogsDiskUsage` (`< 10 GiB`, respaldada por `max_slot_wal_keep_size = 10240 MB`) para prevenir acumulación WAL.

---

## 4. Fase 3 — Verificación de Lag Cero y Paridad de Datos (`T-15m` a `T-2m`)

1. **En origen Fase 1:** verificar lag de replicación en bytes (`pg_stat_replication`):
   ```sql
   SELECT application_name,
          state,
          sync_state,
          pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn)   AS send_lag_bytes,
          pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes
   FROM pg_stat_replication
   WHERE application_name = 'eventos_mx_cutover_sub';
   -- Criterio para abrir ventana de drain: state = 'streaming' y replay_lag_bytes < 102400 (< 100 KB)
   ```
2. **Paridad contable y de inventario** (ejecutar en origen y destino y comparar resultados):
   ```sql
   SELECT
     (SELECT COUNT(*) FROM public.users)                                       AS users_cnt,
     (SELECT COUNT(*) FROM public.organizations)                               AS orgs_cnt,
     (SELECT COUNT(*) FROM public.events)                                      AS events_cnt,
     (SELECT COUNT(*) FROM public.orders)                                      AS orders_cnt,
     (SELECT COALESCE(SUM(buyer_total_cents), 0) FROM public.orders)           AS sum_buyer_total_c,
     (SELECT COALESCE(SUM(organizer_net_cents), 0) FROM public.orders)         AS sum_org_net_c,
     (SELECT COUNT(*) FROM public.tickets)                                     AS tickets_cnt,
     (SELECT COALESCE(SUM(cached_balance_cents), 0) FROM public.cashless_wallets) AS sum_cashless_c;
   ```
3. **Read Replica `mx-central-1`:** confirmar en CloudWatch que `ReplicaLag < 1.0s` (umbral de alarma `5000ms`) y que `HYPERDRIVE_READ` responde `SELECT 1` sin errores TLS.

---

## 5. Fase 4 — Drain de Escrituras y Cierre de Replicación (`T-0`, `<= 30s`)

> **Impacto en usuarios:** El Storefront (`eventos.now`) continúa sirviendo HTML SSR y catálogo cacheado en Edge MX con `0%` caída. Únicamente se pausan mutaciones durante `<= 30 segundos` para garantizar `0` pérdida de escrituras.

1. Activar bandera `MAINTENANCE_WRITE_FREEZE = "true"` en `api-core` (responde `503 Retry-After: 15` a mutaciones nuevas) y pausar temporalmente los consumers de Queues en `workflows-worker`.
2. Verificar en origen que no queden transacciones de escritura abiertas (`<= 5s`):
   ```sql
   SELECT pid, usename, state, query_start, left(query, 80)
   FROM pg_stat_activity
   WHERE datname = 'eventos_now'
     AND state <> 'idle'
     AND pid <> pg_backend_pid()
     AND application_name <> 'eventos_mx_cutover_sub';
   ```
3. Confirmar **lag exactamente `0 bytes`**:
   ```sql
   SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes
   FROM pg_stat_replication
   WHERE application_name = 'eventos_mx_cutover_sub';
   -- Obligatorio: replay_lag_bytes = 0
   ```
4. Verificar secuencias (las 29 tablas core utilizan `UUIDv7` sin secuencias `SERIAL`, eliminando saltos de ID; confirmar `0` secuencias desfasadas):
   ```sql
   SELECT schemaname, sequencename, last_value FROM pg_sequences WHERE schemaname = 'public';
   ```
5. Promover RDS `mx-central-1` como única fuente de verdad deteniendo y eliminando la suscripción entrante:
   ```sql
   ALTER SUBSCRIPTION eventos_mx_cutover_sub DISABLE;
   DROP SUBSCRIPTION eventos_mx_cutover_sub;
   ```
6. En origen Fase 1, establecer la base de datos en solo-lectura (`ALTER DATABASE eventos_now SET default_transaction_read_only = on;`) durante 24h para evitar cualquier *split-brain* accidental.

---

## 6. Fase 5 — Switchover Dual Hyperdrive y Despliegue Wrangler `aws:mx-central-1`

1. Actualizar los IDs de `HYPERDRIVE_WRITE` y `HYPERDRIVE_READ` en el despliegue de producción a partir de `terraform output -raw hyperdrive_write_config_id` y `terraform output -raw hyperdrive_read_config_id`.
2. Desplegar los dos Workers con Placement Hint `aws:mx-central-1` mediante **Cloudflare Workers Versions & Gradual Deployments** (orden determinista: `workflows-worker` → `api-core`):
   ```bash
   pnpm --filter @eventos/workflows-worker exec wrangler versions upload --env production
   pnpm --filter @eventos/api-core exec wrangler versions upload --env production
   # Promoción gradual: 10% (2 min observando Traces) -> 50% (2 min) -> 100%
   pnpm --filter @eventos/workflows-worker exec wrangler versions deploy --env production
   pnpm --filter @eventos/api-core exec wrangler versions deploy --env production
   ```
3. Confirmar que `apps/web-storefront/wrangler.jsonc` y `apps/realtime-engine/wrangler.jsonc` **NO** tienen `placement` fijo ni bindings `hyperdrive` (permanecen en Edge libre MX).
4. Desactivar `MAINTENANCE_WRITE_FREEZE` y reanudar Queue Consumers en `workflows-worker`.
5. **Limpieza perimetral inmediata (`T+10m`):** aplicar `logical_replication_source_cidrs = []` vía `terraform apply` para cerrar el egress temporal hacia Fase 1 y eliminar el slot/publicación en origen una vez vencida la ventana de observación de 24h.

---

## 7. Fase 6 — Validación Post-Cutover (Humo, RLS y RTT `< 10 ms`)

Ejecutar inmediatamente después del 100% de switchover:

1. **Verificación de motor, TLS y residencia física `mx-central-1`:**
   ```sql
   SELECT version(), inet_server_addr(), current_setting('ssl') AS ssl_active;
   ```
2. **Prueba viva de aislamiento RLS cross-tenant (`orgA` vs `orgB` -> `0` filas):**
   ```sql
   BEGIN;
   SET LOCAL ROLE app_runtime_role;
   SELECT set_config('app.current_user_id', '<OWNER_A_UUID>', true);
   SELECT set_config('app.current_org_id', '<ORG_A_UUID>', true);
   SELECT COUNT(*) AS org_b_rows_leaked FROM public.orders WHERE organization_id = '<ORG_B_UUID>';
   -- Obligatorio: org_b_rows_leaked = 0
   ROLLBACK;
   ```
3. **Verificación de latencia SQL `< 10 ms` desde PoP QRO y CDMX (`MEX`):**
   - Inspeccionar Cloudflare Workers Traces filtrando por `cf.colo IN ('QRO', 'MEX')` en `eventos-api-core`:
     - `HYPERDRIVE_READ` (catálogo público con `prepare: true` y `roundToMinuteIso()`): p95 `< 8 ms` (`cache HIT` `< 1 ms`, `cache MISS` sobre Read Replica `mx-central-1` `< 7.5 ms`).
     - `HYPERDRIVE_WRITE` (transacción `SELECT 1` + lookup indexado bajo `withRlsContext`): p95 `< 10 ms`.
4. **Smoke funcional end-to-end:**
   - `GET https://api.eventos.now/health` → `200 OK`
   - `POST https://api.eventos.now/api/v1/fees/simulate` → exactitud al centavo (`BIGINT`)
   - Flujo completo de hold gratuito, emisión QR `Ed25519`, verificación en app Staff y verificación de `0` errores 5xx en Workers Logs durante 30 minutos continuos.

---

## 8. Fase 7 — Plan de Rollback Determinista (`< 2 min`) y Drill PITR (`RPO <= 5m`)

### 8.1 Criterios de Disparo de Rollback Automático
Ejecutar rollback inmediatamente si en los primeros 30 minutos se cumple cualquiera de estas condiciones:
- Tasa de error HTTP `5xx` en `api-core` `> 1%` sostenida por `2 min`.
- Latencia p95 SQL sobre `HYPERDRIVE_WRITE` `> 25 ms` o `ReplicaLag > 5000 ms` sin recuperación en `3 min`.
- Fallo de verificación TLS (`rds-ca-rsa2048-g1`), error de RLS o discrepancia contable detectada por reconciliación.

### 8.2 Procedimiento de Rollback (`RTO < 2 min`)
1. **Reversión instantánea de Workers (`< 5 s`):**
   ```bash
   pnpm --filter @eventos/api-core exec wrangler rollback --env production --message "Rollback F3-004 a Fase 1"
   pnpm --filter @eventos/workflows-worker exec wrangler rollback --env production --message "Rollback F3-004 a Fase 1"
   ```
2. **Reactivación del origen Fase 1 (`< 15 s`):**
   ```sql
   ALTER DATABASE eventos_now SET default_transaction_read_only = off;
   ```
3. **Reconciliación de deltas (`< 90 s`):** exportar cualquier orden/webhook/ledger escrito en `mx-central-1` durante la ventana (`WHERE created_at >= '<CUTOVER_TS>'`) y re-aplicar mediante los endpoints/tablas idempotentes (`UNIQUE(provider, external_event_id)` en `webhook_events`, `UNIQUE(wallet_id, idempotency_key)` en `cashless_ledger_entries`).
4. **Preservación forense:** jamás destruir RDS `mx-central-1` (`deletion_protection = true`); conservar logs de CloudWatch, Performance Insights y VPC Flow Logs para RCA.

### 8.3 Procedimiento de Drill PITR Trimestral (`RPO <= 5 min`)
AWS RDS PostgreSQL 17 archiva WAL continuamente a S3 en `mx-central-1` cada `<= 5 minutos` con retención de `35 días` (`backup_retention_period = 35`).

1. Verificar que la ventana restaurable cumple `RPO <= 5 min`:
   ```bash
   aws rds describe-db-instances \
     --region mx-central-1 \
     --db-instance-identifier eventos-now-production-pg17-primary \
     --query "DBInstances[0].{Status:DBInstanceStatus,MultiAZ:MultiAZ,RetentionDays:BackupRetentionPeriod,LatestRestorableTime:LatestRestorableTime}"
   ```
2. Ejecutar restauración puntual en instancia efímera aislada dentro de la misma VPC privada `mx-central-1`:
   ```bash
   aws rds restore-db-instance-to-point-in-time \
     --region mx-central-1 \
     --source-db-instance-identifier eventos-now-production-pg17-primary \
     --target-db-instance-identifier "eventos-now-pitr-drill-$(date -u +%Y%m%d%H%M)" \
     --use-latest-restorable-time \
     --db-instance-class db.m7g.large \
     --db-subnet-group-name eventos-now-production-rds-subnet-group-mx \
     --vpc-security-group-ids "<RDS_SECURITY_GROUP_ID>" \
     --no-publicly-accessible \
     --copy-tags-to-snapshot \
     --deletion-protection=false
   ```
3. Sobre la instancia restaurada, validar:
   - Integridad de checksums contables y conteo en las 29 tablas.
   - `29/29` tablas con `rowsecurity = true` y aislamiento `orgA` vs `orgB` = `0` filas bajo `app_runtime_role`.
   - Rechazo de sobreventa `CHECK (sold_count + held_count <= capacity)` con SQLSTATE `23514`.
   - Registrar `RPO` observado (`<= 300s`) y `RTO` en la bitácora trimestral LFPDPPP, y destruir la instancia efímera del drill con `aws rds delete-db-instance --skip-final-snapshot`.
4. **Verificación automatizada continua (CI / local):** ejecutar `node infra/terraform/verify-mx-residency.mjs` para correr la auditoría estática HCL/Wrangler, el drill binario real de backup/restore PostgreSQL 17 (verificando integridad SHA-256, RLS 29/29, rechazo `23514` y `RPO <= 5m`) y el benchmark SQL RTT `< 10ms` PoP QRO/CDMX.
