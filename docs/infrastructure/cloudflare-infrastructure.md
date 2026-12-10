# Blueprint de Infraestructura Cloudflare-Native y FinOps — `eventos.now`

**Versión:** `1.0.0` · **Fecha:** 2026-12-09  
**Estándar:** `wrangler.jsonc` + `compatibility_date: "2026-12-09"` + `nodejs_compat` + `observability` (Logs + Traces obligatorios) + `wrangler types` (sin `interface Env` manual).

---

## 1. Matriz de Entornos y Topología de Dominios

| Entorno | Storefront | Studio | Core API | Realtime WSS | PostgreSQL | Cloudflare Account / Scope |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Local (`dev`)** | `localhost:3000` | `localhost:3001` | `localhost:8787` | `localhost:8788` | Postgres 17 Docker local | Miniflare / `wrangler dev` + Local Explorer |
| **Staging** | `staging.eventos.now` | `studio-staging.eventos.now` | `api-staging.eventos.now` | `rt-staging.eventos.now` | Branch / Instancia Staging (Supabase/Neon) | Env `staging` aislado + Secrets Store `staging` + Stripe/MP Test |
| **Production** | `eventos.now` + dominios custom (`CF for SaaS`) | `studio.eventos.now` | `api.eventos.now` | `rt.eventos.now` | **Fase 1:** Supabase Pro / Neon → **Fase 2/3:** AWS RDS Multi-AZ `mx-central-1` (Querétaro) | Env `production` + Secrets Store `prod` + Stripe/MP Live |

---

## 2. Configuraciones Canónicas `wrangler.jsonc` de los 5 Workers

> **Nota operativa:** Todos los IDs (`<..._ID>`) se gestionan por entorno (`env.staging` / `env.production`) y jamás se guardan credenciales ni API keys en `vars`. Tras modificar cualquier binding se ejecuta `pnpm run cf-typegen` (`wrangler types`).

### 2.1 `apps/web-storefront/wrangler.jsonc` (Edge Libre en PoPs de México)
```jsonc
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "eventos-web-storefront",
  "main": "./src/worker.ts",
  "compatibility_date": "2026-12-09",
  "compatibility_flags": ["nodejs_compat"],
  // Sin placement.region: ejecuta siempre en el PoP más cercano al fan (CDMX / QRO / GDL / MTY)
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.05 }
  },
  "routes": [
    { "pattern": "eventos.now/*", "zone_name": "eventos.now" },
    { "pattern": "www.eventos.now/*", "zone_name": "eventos.now" }
  ],
  // Workers Static Assets generado automáticamente por @cloudflare/vite-plugin ($0 ilimitado)
  "services": [
    { "binding": "API_CORE", "service": "eventos-api-core" },
    { "binding": "REALTIME", "service": "eventos-realtime-engine" }
  ],
  "r2_buckets": [
    { "binding": "MEDIA_BUCKET", "bucket_name": "eventos-media-prod" }
  ],
  "vars": {
    "PUBLIC_APP_URL": "https://eventos.now",
    "PUBLIC_API_URL": "https://api.eventos.now",
    "PUBLIC_RT_URL": "wss://rt.eventos.now",
    "PUBLIC_TURNSTILE_SITEKEY": "<TURNSTILE_SITEKEY_PROD>",
    "PUBLIC_POSTHOG_HOST": "https://us.i.posthog.com"
  }
}
```

### 2.2 `apps/web-studio/wrangler.jsonc` (Promoter Studio Aislado)
```jsonc
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "eventos-web-studio",
  "main": "./src/worker.ts",
  "compatibility_date": "2026-12-09",
  "compatibility_flags": ["nodejs_compat"],
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  },
  "routes": [
    { "pattern": "studio.eventos.now/*", "zone_name": "eventos.now" }
  ],
  "services": [
    { "binding": "API_CORE", "service": "eventos-api-core" },
    { "binding": "WORKFLOWS_SVC", "service": "eventos-workflows-worker" }
  ],
  "vars": {
    "PUBLIC_APP_URL": "https://studio.eventos.now",
    "PUBLIC_STOREFRONT_URL": "https://eventos.now",
    "PUBLIC_API_URL": "https://api.eventos.now"
  }
}
```

### 2.3 `apps/api-core/wrangler.jsonc` (Hono API + Better Auth + Pagos + Dual Hyperdrive)
```jsonc
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "eventos-api-core",
  "main": "./src/index.ts",
  "compatibility_date": "2026-12-09",
  "compatibility_flags": ["nodejs_compat"],
  // Placement explícito junto a PostgreSQL para queries secuenciales sin penalización RTT:
  // Fase 1 (Supabase/Neon US-East): "aws:us-east-1" -> Fase 2/3 (AWS RDS Querétaro): "aws:mx-central-1"
  "placement": {
    "region": "aws:us-east-1"
  },
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  },
  "routes": [
    { "pattern": "api.eventos.now/*", "zone_name": "eventos.now" }
  ],
  "hyperdrive": [
    // Configurado en Cloudflare con caching habilitado (max_age=60, swr=300) solo para lecturas públicas
    { "binding": "HYPERDRIVE_READ", "id": "<HYPERDRIVE_READ_ID>" },
    // Configurado con caching DESHABILITADO para transacciones, auth, webhooks y Studio
    { "binding": "HYPERDRIVE_WRITE", "id": "<HYPERDRIVE_WRITE_ID>" }
  ],
  "services": [
    { "binding": "REALTIME", "service": "eventos-realtime-engine" }
  ],
  "queues": {
    "producers": [
      { "binding": "PAYMENT_WEBHOOKS_Q", "queue": "eventos-payment-webhooks" },
      { "binding": "SEARCH_INDEX_Q", "queue": "eventos-search-index" },
      { "binding": "WAITLIST_NOTIFY_Q", "queue": "eventos-waitlist-notify" }
    ]
  },
  "r2_buckets": [
    { "binding": "MEDIA_BUCKET", "bucket_name": "eventos-media-prod" },
    { "binding": "PRIVATE_DOCS_BUCKET", "bucket_name": "eventos-private-docs-prod" }
  ],
  "send_email": [
    // Cloudflare Email Service nativo para OTP y correos transaccionales (sin API keys)
    { "name": "EMAIL" }
  ],
  "analytics_engine_datasets": [
    { "binding": "EVENTS_METRICS", "dataset": "eventos_now_metrics" }
  ],
  "secrets_store_secrets": [
    // En runtime los bindings de Secrets Store se leen de forma asíncrona vía `await env.STRIPE_SECRET_KEY.get()`
    // En dev local se aprovisionan secretos locales independientes (nunca apuntar a prod)
    { "binding": "STRIPE_SECRET_KEY", "store_id": "<STORE_ID>", "secret_name": "STRIPE_SECRET_KEY" },
    { "binding": "STRIPE_WEBHOOK_SECRET", "store_id": "<STORE_ID>", "secret_name": "STRIPE_WEBHOOK_SECRET" },
    { "binding": "MP_CLIENT_SECRET", "store_id": "<STORE_ID>", "secret_name": "MP_CLIENT_SECRET" },
    { "binding": "MP_WEBHOOK_SECRET", "store_id": "<STORE_ID>", "secret_name": "MP_WEBHOOK_SECRET" },
    { "binding": "ED25519_MASTER_KEK", "store_id": "<STORE_ID>", "secret_name": "ED25519_MASTER_KEK" }
  ],
  "vars": {
    "ENVIRONMENT": "production",
    "BETTER_AUTH_URL": "https://api.eventos.now",
    "TURNSTILE_ALLOWED_HOSTNAMES": "eventos.now,studio.eventos.now",
    "MEILISEARCH_HOST": "https://search.eventos.now",
    "EMAIL_FROM_TRANSACTIONAL": "tickets@eventos.now"
  }
  // Secretos exclusivos de api-core cargados vía `wrangler secret put`:
  // BETTER_AUTH_SECRET, TURNSTILE_SECRET, GOOGLE_CLIENT_SECRET, APPLE_CLIENT_SECRET, MEILISEARCH_API_KEY, RESEND_API_KEY
}
```

### 2.4 `apps/realtime-engine/wrangler.jsonc` (Two-Tier Sharded Durable Objects SQLite)
```jsonc
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "eventos-realtime-engine",
  "main": "./src/index.ts",
  "compatibility_date": "2026-12-09",
  "compatibility_flags": ["nodejs_compat"],
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.05 }
  },
  "routes": [
    { "pattern": "rt.eventos.now/*", "zone_name": "eventos.now" }
  ],
  "durable_objects": {
    "bindings": [
      { "name": "INVENTORY_COORDINATOR", "class_name": "InventoryCoordinatorDO" },
      { "name": "FANOUT_SHARD", "class_name": "FanOutShardDO" },
      { "name": "CASHLESS_EVENT", "class_name": "CashlessEventDO" }
    ]
  },
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": [
        "InventoryCoordinatorDO",
        "FanOutShardDO",
        "CashlessEventDO"
      ]
    }
  ],
  "services": [
    // Hidratación en frío vía RPC a api-core (jamás Hyperdrive directo dentro de un DO)
    { "binding": "API_CORE", "service": "eventos-api-core" }
  ],
  "queues": {
    "producers": [
      { "binding": "CASHLESS_LEDGER_Q", "queue": "eventos-cashless-ledger" },
      { "binding": "WAITLIST_NOTIFY_Q", "queue": "eventos-waitlist-notify" }
    ]
  },
  "vars": {
    "DEFAULT_FANOUT_SHARDS": "8",
    "DROP_FANOUT_SHARDS": "64"
  }
}
```

### 2.5 `apps/workflows-worker/wrangler.jsonc` (Workflows, Queue Consumers, Crons y Containers)
```jsonc
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "eventos-workflows-worker",
  "main": "./src/index.ts",
  "compatibility_date": "2026-12-09",
  "compatibility_flags": ["nodejs_compat"],
  "placement": {
    "region": "aws:us-east-1"
  },
  "observability": {
    "enabled": true,
    "logs": { "enabled": true, "head_sampling_rate": 1 },
    "traces": { "enabled": true, "head_sampling_rate": 0.1 }
  },
  "hyperdrive": [
    { "binding": "HYPERDRIVE_WRITE", "id": "<HYPERDRIVE_WRITE_ID>" }
  ],
  "workflows": [
    {
      "name": "order-fulfillment-workflow",
      "binding": "ORDER_FULFILLMENT_WF",
      "class_name": "OrderFulfillmentWorkflow"
    },
    {
      "name": "refund-revoke-workflow",
      "binding": "REFUND_REVOKE_WF",
      "class_name": "RefundAndRevokeWorkflow"
    },
    {
      "name": "cashless-closeout-workflow",
      "binding": "CASHLESS_CLOSEOUT_WF",
      "class_name": "CashlessCloseoutWorkflow"
    }
  ],
  "queues": {
    "consumers": [
      {
        "queue": "eventos-payment-webhooks",
        "max_batch_size": 25,
        "max_batch_timeout": 1,
        "max_retries": 5,
        "dead_letter_queue": "eventos-payment-webhooks-dlq"
      },
      {
        "queue": "eventos-cashless-ledger",
        "max_batch_size": 50,
        "max_batch_timeout": 2,
        "max_retries": 5,
        "dead_letter_queue": "eventos-cashless-ledger-dlq"
      },
      {
        "queue": "eventos-search-index",
        "max_batch_size": 20,
        "max_batch_timeout": 2,
        "max_retries": 3,
        "dead_letter_queue": "eventos-search-index-dlq"
      },
      {
        "queue": "eventos-waitlist-notify",
        "max_batch_size": 20,
        "max_batch_timeout": 3,
        "max_retries": 3,
        "dead_letter_queue": "eventos-waitlist-notify-dlq"
      }
    ]
  },
  "containers": [
    {
      "class_name": "ExportContainerDO",
      "image": "./containers/export/Dockerfile",
      "instance_type": "standard-1",
      "max_instances": 10
    }
  ],
  "durable_objects": {
    "bindings": [
      { "name": "EXPORT_CONTAINER", "class_name": "ExportContainerDO" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["ExportContainerDO"] }
  ],
  "services": [
    { "binding": "REALTIME", "service": "eventos-realtime-engine" }
  ],
  "r2_buckets": [
    { "binding": "MEDIA_BUCKET", "bucket_name": "eventos-media-prod" },
    { "binding": "PRIVATE_DOCS_BUCKET", "bucket_name": "eventos-private-docs-prod" }
  ],
  "send_email": [
    { "name": "EMAIL" }
  ],
  "triggers": {
    // Reconciliación nocturna 04:00 AM CDMX (10:00 UTC) + limpieza de órdenes SPEI expiradas cada 5 min
    "crons": ["*/5 * * * *", "0 10 * * *"]
  }
}
```

---

## 3. Red, DNS, Seguridad Perimetral y Cloudflare for SaaS

1. **Zona DNS `eventos.now` (Proxied naranja `Full (Strict)` TLS 1.3 + HSTS preload):**
   - `eventos.now`, `www.eventos.now` → Worker `web-storefront`
   - `studio.eventos.now` → Worker `web-studio`
   - `api.eventos.now` → Worker `api-core`
   - `rt.eventos.now` → Worker `realtime-engine`
   - `media.eventos.now` → Custom domain público conectado a R2 `eventos-media-prod` + Cloudflare Images
   - `custom.eventos.now` → Fallback origin de **Cloudflare for SaaS** (los promotores Tier 3 crean `CNAME tickets.suclub.mx -> custom.eventos.now`)
   - Registros SPF, DKIM y DMARC (`p=quarantine` → `p=reject`) en `eventos.now` para **Cloudflare Email Service** (`tickets@eventos.now`) y subdominio dedicado `mail.promos.eventos.now` para campañas de marketing (Resend).
2. **Reglas WAF y Rate Limiting Edge:**
   - `/api/v1/holds` y `/api/v1/seat-locks`: máx. `30` req/min por IP (salvo validación de sesión legítima).
   - `/api/auth/*otp*`: máx. `5` req / `15` min por IP + Turnstile obligatorio.
   - `/api/webhooks/*`: bypass de desafío JS/bot (solo validación criptográfica HMAC en Worker).

---

## 4. Pipeline CI/CD, IaC y Estrategia de Despliegue Gradual

### 4.1 Pipeline GitHub Actions (por PR y Merge a `main`)
1. **Quality & Security Gates (PR):**
   - `pnpm turbo lint typecheck`
   - Verificación `wrangler types` sin drift (`git diff --exit-code` en tipos generados)
   - Auditoría automática de `wrangler.jsonc` (observabilidad logs+traces activos, `nodejs_compat`, cero secretos en `vars`)
   - `gitleaks` escaneo de secretos
   - `pnpm turbo test` (incluyendo pruebas de propiedades financieras `ticketing-domain`, pruebas de aislamiento RLS en Postgres efímero y pruebas de Durable Objects con `@cloudflare/vitest-pool-workers`)
   - `size-limit` gate en `apps/web-storefront` (`JS <= 60 KB gzip`, `CSS <= 25 KB gzip`)
2. **Deploy a `staging` (Merge a `main`):**
   - Ejecuta migraciones Drizzle contra Postgres `staging` (siempre *expand-and-contract* retrocompatibles).
   - Despliega Workers en orden determinista: `realtime-engine` → `workflows-worker` → `api-core` → `web-studio` → `web-storefront`.
   - Corre Playwright E2E smoke test (catálogo, búsqueda, hold gratuito, check-in simulado).
3. **Promoción a `production` (Tag release / aprobación manual):**
   - Usa **Cloudflare Workers Versions & Gradual Deployments** (`10%` tráfico durante `10` min vigilando error rate en Workers Traces → `100%`), permitiendo rollback instantáneo en `<5` segundos ante anomalías.

### 4.2 Infrastructure as Code (Terraform / Pulumi)
- Provisionar declarativamente con **Terraform (`cloudflare/cloudflare` v5 provider)** todos los recursos de cuenta y zona: zonas DNS, WAF rulesets, Hyperdrive configs, R2 buckets, Queues + DLQs, Cloudflare for SaaS fallback, y (en Fase 2/3) Amazon RDS Multi-AZ `mx-central-1` + KMS.

### 4.3 Backups y Recuperación ante Desastres (DR)
- **PostgreSQL:** Point-in-Time Recovery (PITR) continuo (`RPO <= 5 min`) + snapshots diarios retenidos 30 días (copia cross-region cifrada).
- **Durable Objects:** Al ser estado caliente reconstruible, ante pérdida o migración de región cualquier `InventoryCoordinatorDO` se re-hidrata automáticamente desde PostgreSQL.
- **R2 (`eventos-media-prod`):** Versionado de objetos activado para flyers/mapas y política de retención en `eventos-private-docs-prod` (KYC / auditoría fiscal).

---

## 5. Modelo FinOps Detallado (USD / Mes — Precios Verificados Diciembre 2026)

> **Optimizaciones clave aplicadas sobre el análisis anterior:**
> 1. **`Better Auth` self-hosted (`$0/MAU`)** en lugar de Clerk/Auth0 (ahorro de `$4,000–$10,000+/mes` a escala).
> 2. **`Cloudflare Email Service` (`$0.35 / 1,000` tras 3k gratis)** para correo transaccional de boletos/OTP + Resend solo como fallback/marketing (ahorro de `~60%` en email a escala).
> 3. **Dual Hyperdrive + Workers Static Assets (`$0`) + R2 (`$0` egress) + WebSocket Hibernation (`$0` idle)**.

| Capa / Servicio | Arranque (`5,000` tickets/mes · ~50k visitas) | Crecimiento (`100,000` tickets/mes · ~1.5M visitas) | Escala Alta (`500,000` tickets/mes · ~10M visitas · drops 50k) | Notas de Precio (Dic 2026) |
| :--- | :---: | :---: | :---: | :--- |
| **Workers + Static Assets + Hyperdrive** | **`$5`** | **`$8 – $15`** | **`$25 – $55`** | Workers Paid `$5` base (`10M` reqs); Static Assets y Hyperdrive **`$0`** ilimitados. |
| **Sharded Durable Objects + Workflows + Queues + Containers** | **`$0 – $2`** | **`$22 – $60`** | **`$145 – $375`** | Hibernation `$0` en reposo; Workflows `500k` steps incl.; Containers scale-to-zero. |
| **PostgreSQL 17/18** | `$15 – $25` *(Supabase Pro / Neon)* | `$110 – $220` *(RDS `mx-central-1` / dedicado)* | `$380 – $780` *(RDS Multi-AZ `mx-central-1` + Read Replica)* | Migración a Querétaro `mx-central-1` en Fase 2/3 para `<8ms` SQL + LFPDPPP. |
| **Búsqueda (`Meilisearch / Typesense`)** | `$0 – $25` | `$50 – $110` | `$180 – $340` | Edge cache 30s reduce >70% queries al motor. |
| **Cloudflare Edge (Pro/Biz) + R2 + Images + CF for SaaS** | `$2 – $8` | `$45 – $85` | `$340 – $450` | R2 `$0` egress; 100 dominios custom gratis, luego `$0.10/mes`. |
| **Auth (`Better Auth`)** | **`$0`** | **`$0`** | **`$0`** | `$0/MAU` (vs `$5,800+` en SaaS por MAU a 300k usuarios). |
| **Email Transaccional (`CF Email Service` + fallback Resend)** | **`$1 – $5`** | **`$35 – $55`** | **`$175 – $220`** | CF Email `$0.35/1k` (ahorra `~$55–$400/mes` vs Resend puro; marketing facturado a promotores). |
| **WhatsApp Utilitario (`+52`) + PostHog / OTel** | `$5 – $15` | `$60 – $120` | `$280 – $550` | WA utilitario `$0.0085 USD/msg` (solo opt-in); PostHog `1M` eventos/mes gratis. |
| **TOTAL MENSUAL ESTIMADO** | **`$28 – $85 USD`** | **`$330 – $665 USD`** | **`$1,525 – $2,770 USD`** | **A 100k–500k boletos: `$0.003 – $0.006 USD` por boleto emitido (`>99.6%` margen de infra).** |
