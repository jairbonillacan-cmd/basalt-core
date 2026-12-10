# ADR-010: Seguridad Perimetral, Anti-Bots (Turnstile), Gestión de Secretos y Observabilidad

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Security & SRE Lead (`eventos.now`)
- **Relacionado:** [PRD RF-04, Sec. 5, Sec. 8](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [Seguridad y Compliance](../architecture/security-and-compliance.md)

---

## 1. Contexto y Problema

Las boleteras son uno de los blancos más atacados en internet:
- **Scalper bots** que agotan preventas en segundos y saturan inventarios.
- **Card testing** (atacantes probando miles de tarjetas robadas sobre boletos baratos o gratuitos).
- **Webhooks falsificados** o ataques de replay para generar boletos sin pagar.
- **Abuso de OTP / SMS pumping** sobre WhatsApp y correo transaccional.
- **Fugas de secretos** (llaves `Ed25519`, tokens OAuth de Mercado Pago, Stripe keys, CAPI tokens de organizadores).

Adicionalmente, las buenas prácticas oficiales de Cloudflare Workers exigen observabilidad nativa desde el Día 1 (`observability.enabled` + `observability.traces.enabled`) porque errores silenciosos en aislamiento serverless son invisibles sin trazas estructuradas.

## 2. Decisión

### 2.1 Defensa Perimetral y Anti-Bot Canónica
1. **Cloudflare WAF + DDoS L3–L7 + Rate Limiting en Edge:**
   - Reglas administradas OWASP + Rate Limiting por IP/ASN/Fingerprint sobre `/api/holds`, `/api/checkout/*`, `/api/auth/*` y `/api/webhooks/*`.
   - Zero origin exposure: ningún Worker expone IP de origen; los webhooks de Stripe/MP se validan por firma criptográfica HMAC-SHA256 usando comparación en tiempo constante (`crypto.subtle.timingSafeEqual`).
2. **Cloudflare Turnstile (Integración Canónica Obligatoria):**
   - Superficies protegidas con `data-action` estable y dedicado:
     - `hold_create` (al solicitar reserva de boletos/asientos)
     - `checkout_submit` (al iniciar PaymentIntent / preferencia MP)
     - `auth_otp` (al solicitar Email/WhatsApp OTP)
     - `waitlist_join` (al unirse a lista de espera)
     - `org_create` (al crear nueva organización promotora)
   - **Validación estricta server-side (`siteverify`):** Cada handler rechaza en *fail-closed* (`403`) si falla cualquiera de estas comprobaciones:
     1. `result.success === true`
     2. `result.action === expectedAction`
     3. `expectedHostnames.has(result.hostname)` (allowlist estricta por entorno; **`localhost` y `127.0.0.1` estrictamente prohibidos en la allowlist de producción**).
   - **Ciclo de vida single-use:** Los tokens Turnstile se canjean una sola vez; en formularios SPA/React que permanecen montados tras error, cada superficie guarda su `widgetId` y ejecuta `window.turnstile.reset(widgetId)`.

### 2.2 Gestión de Secretos y Cifrado en Reposo
1. **Cloudflare Secrets Store (Secretos compartidos entre múltiples Workers):**
   - `ED25519_MASTER_KEK` (Key Encryption Key para cifrar llaves privadas por evento y tokens OAuth de organizadores)
   - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `MP_CLIENT_SECRET`, `MP_WEBHOOK_SECRET`
   - `WHATSAPP_ACCESS_TOKEN`, `META_APP_SECRET`, `APPLE_PASS_CERT_P12_B64`
   - Separación física estricta de entornos (`dev`, `staging`, `production`) con permisos de menor privilegio.
2. **Worker Secrets (`wrangler secret put`)** para credenciales exclusivas de un único Worker (ej. `BETTER_AUTH_SECRET`, `TURNSTILE_SECRET` por Worker).
3. **Cifrado Envelope AES-256-GCM en PostgreSQL:** Los tokens OAuth de Mercado Pago de cada organizador (`payment_accounts.oauth_tokens_enc`), los tokens CAPI (`organizations.meta_capi_token_enc`) y las llaves privadas `Ed25519` de eventos (`events.qr_private_key_enc`) se cifran a nivel de aplicación con `AES-256-GCM` y IV único antes de tocar PostgreSQL.
4. **Prohibición absoluta en código y repositorio:** Jamás commitear secretos en `wrangler.jsonc` (`vars` solo para valores públicos no sensibles), ni usar `Math.random()` para tokens (solo `crypto.randomUUID()` / `crypto.getRandomValues()`).

### 2.3 Observabilidad, Trazas y Producto desde el Día 1
1. **Cloudflare Workers Logs & Traces (Mandatorio en todos los `wrangler.jsonc`):**
   ```jsonc
   {
     "compatibility_date": "2026-12-09",
     "compatibility_flags": ["nodejs_compat"],
     "observability": {
       "enabled": true,
       "logs": { "enabled": true, "head_sampling_rate": 1 },
       "traces": { "enabled": true, "head_sampling_rate": 0.05 }
     }
   }
   ```
   - Logging **100% JSON estructurado** (`console.log(JSON.stringify({ level, service, traceId, orgId, eventId, action, durationMs }))`) con **redacción automática de PII** (emails, teléfonos, tokens, cookies jamás impresos en logs).
   - `head_sampling_rate` de trazas ajustable (`1.0` en `staging`, `0.05–0.10` en `production`, `1.0` en errores y webhooks financieros).
2. **Telemetría Distribuida & Producto:**
   - **OpenTelemetry (OTLP export)** hacia Grafana Cloud / Axiom / Sentry para correlacionar latencias Storefront → `api-core` → Hyperdrive/Postgres → `InventoryCoordinatorDO` → Stripe/MP.
   - **PostHog** (`1M` eventos/mes gratis) para embudos de conversión B2C/B2B, retención de promotores y *feature flags* progresivos (complementable con Cloudflare Flagship en el Edge).
   - **Cloudflare Web Analytics** + **Workers Analytics Engine** para métricas RUM de Core Web Vitals y dashboards operativos de alta cardinalidad (ej. escaneos/minuto por puerta en festivales).

## 3. Consecuencias y Guardrails

- **Positivas:** Visibilidad inmediata de cualquier cuello de botella en producción o en un drop; cero fugas de secretos entre entornos; protección anti-bot invisible sin degradar conversión humana con CAPTCHAs intrusivos.
- **Negativas:** Disciplina estricta requerida para no filtrar PII en logs estructurados y mantener rotaciones periódicas de llaves.
- **Guardrails de CI/CD:**
  1. Escaneo automático de secretos (`gitleaks` / `trufflehog`) en cada commit/PR.
  2. Test automatizado en CI que verifica que **todos** los `wrangler.jsonc` del monorepo tengan `observability.enabled === true`, `observability.traces.enabled === true`, `compatibility_flags` con `nodejs_compat` y cero secretos hardcodeados en `vars`.
  3. Regla de linting prohibiendo `console.log("string " + var)` no estructurado y `Math.random()` en paquetes de dominio/seguridad.
