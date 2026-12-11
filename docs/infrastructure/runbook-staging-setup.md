# Runbook de Infraestructura Staging — `eventos.now`

**Estado:** Recursos aprovisionados en Cloudflare + Supabase (sin despliegue público todavía).  
**Regla de seguridad:** Cero contraseñas, API keys o llaves privadas en git o `wrangler.jsonc`. Todo secreto entra vía `wrangler secret put --env staging`.

---

## 1. Inventario de Recursos Staging Aprovisionados

### 1.1 Base de Datos — Supabase PostgreSQL 17.12 (`us-west-1`, Free Tier `$0`)
- **Proyecto:** `eventos-now-staging` (`ref: jwgnwlmoerkfgbynerhf`)
- **Host directo (IPv6 nativo vía Hyperdrive):** `db.jwgnwlmoerkfgbynerhf.supabase.co:5432`
- **Migraciones aplicadas:** `0000_initial_schema`, `0001_rls_and_roles`, `0002a_composite_fks`, `0002b_rls_hardening_and_lockdown`, `0003_auth_and_webhook_rpcs` (`0003b`/`0003c`/`0003d`), `0004_cron_operations_rpcs` (`0004b`/`0004c`/`0004d`)
- **Postura de seguridad verificada:**
  - `29/29` tablas `public.*` con RLS activo (`rowsecurity = true`).
  - Data API PostgREST (`anon` / `authenticated`) completamente revocada en `public` y `app_private`.
  - Roles mínimos `LOGIN NOBYPASSRLS`:
    - `eventos_app_write` (hereda `app_runtime_role`, `statement_timeout = 15s`).
    - `eventos_app_read` (hereda `app_runtime_role`, `default_transaction_read_only = on`, `statement_timeout = 8s`).

### 1.2 Cloudflare Hyperdrive (Staging — Account `ca61aa30b41219a71168f5f408056f17`)
| Binding | Nombre en Cloudflare | Hyperdrive ID | Caching | Connection Limit |
| :--- | :--- | :--- | :--- | :---: |
| `HYPERDRIVE_WRITE` | `eventos-pg-write-staging` | `88be60a5a74140a9bea0c0c594eb3e12` | Deshabilitado (`disabled: true`) | `15` |
| `HYPERDRIVE_READ` | `eventos-pg-read-staging` | `972674bce73844c89352e140727e1156` | Activo (`max_age=60s`, `swr=300s`) | `15` |

### 1.3 Cloudflare R2 & Queues (Staging)
- **R2 Buckets:**
  - `MEDIA_BUCKET` → `eventos-media-staging`
  - `EXPORTS_BUCKET` → `eventos-exports-staging`
- **Queues + DLQs:**
  - `WEBHOOKS_QUEUE` → `eventos-webhooks-staging` (DLQ: `eventos-webhooks-dlq-staging`)
  - `CAPI_QUEUE` → `eventos-capi-attribution-staging` (DLQ: `eventos-capi-attribution-dlq-staging`)
  - `SEARCH_INDEX_QUEUE` → `eventos-search-index-staging`
  - `WAITLIST_QUEUE` → `eventos-waitlist-staging`

### 1.4 Cloudflare Turnstile (Staging)
- **Widget:** `eventos-now-staging` (`mode: managed`)
- **Sitekey pública (`PUBLIC_TURNSTILE_SITE_KEY`):** `0x4AAAAAAGp-nsZ0m_8FQTBh`
- **Dominios autorizados:** `127.0.0.1`, `localhost`, `staging.eventos.now`, `studio-staging.eventos.now`
- **Secret Key (`TURNSTILE_SECRET`):** obtener desde Cloudflare Dashboard → Turnstile → `eventos-now-staging` y cargar vía `set-staging-secrets.mjs`.

---

## 2. Carga Turnkey de Secretos Staging (`wrangler secret put --env staging`)

1. Crea un archivo local **ignorado por git** `.env.staging.local` en la raíz con las llaves sandbox/staging:
   - **Criptografía propia (generar con CSPRNG):**
     - `BETTER_AUTH_SECRET` (32+ bytes hex)
     - `ED25519_MASTER_KEK` (32 bytes base64)
     - `OAUTH_TOKEN_ENCRYPTION_KEY` (32 bytes base64)
     - `ED25519_SIGNING_PRIVATE_KEY_B64URL` (llave PKCS#8 Ed25519 base64url)
   - **Bot Protection:**
     - `TURNSTILE_SECRET` (del widget `eventos-now-staging`)
   - **Pasarelas Test / Sandbox (No Custodio):**
     - `STRIPE_SECRET_KEY` (`sk_test_...`) y `STRIPE_WEBHOOK_SECRET` (`whsec_...`)
     - `MP_CLIENT_ID`, `MP_CLIENT_SECRET`, `MP_WEBHOOK_SECRET` (opcional hasta activar Mercado Pago MX)
   - **Identidad OAuth & Correo (opcionales — fail-closed si faltan):**
     - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
     - `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_P8`
     - `RESEND_API_KEY` (failover de Cloudflare Email Service `EMAIL_SEND`)
     - `WHATSAPP_API_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`

2. Verifica qué secretos están listos sin subir nada:
   ```bash
   node scripts/set-staging-secrets.mjs --check --env-file .env.staging.local
   ```

3. Sube todos los secretos al entorno `staging` (vía `stdin`, sin exponer valores en argumentos del shell):
   ```bash
   node scripts/set-staging-secrets.mjs --env-file .env.staging.local
   ```

---

## 3. Orden de Despliegue Staging (Cuando Decidas Publicar)

> **IMPORTANTE:** No se ejecuta ningún deploy automático desde CI ni durante este setup. Cuando estés listo para publicar staging:

```bash
# 1. Durable Objects (sin dependencias externas)
pnpm --filter @eventos/realtime-engine exec wrangler deploy --env staging

# 2. Workflows + Queue Consumers + ExportContainerDO
pnpm --filter @eventos/workflows-worker exec wrangler deploy --env staging

# 3. API Core (Hyperdrive + Service Bindings a Realtime y Workflows)
pnpm --filter @eventos/api-core exec wrangler deploy --env staging

# 4. Web Storefront y Promoter Studio (después de build)
pnpm --filter @eventos/web-storefront build
pnpm --filter @eventos/web-storefront exec wrangler deploy --env staging

pnpm --filter @eventos/web-studio build
pnpm --filter @eventos/web-studio exec wrangler deploy --env staging
```
