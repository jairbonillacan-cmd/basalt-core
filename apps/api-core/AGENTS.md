# AGENTS.md — `apps/api-core` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Solo contiene reglas exclusivas del Core API Hono (`api.eventos.now`).

## Propósito y Fronteras
- **Responsabilidad única:** API REST v1 (`/api/v1/*`), Better Auth, adaptadores Stripe/MP, webhooks HMAC, Turnstile fail-closed y RPCs hacia `web-storefront`/`web-studio`.
- **Tier de Riesgo por defecto:** `🟡 Amarillo` (`🔴 Rojo` en pagos, webhooks, auth/RBAC, Turnstile, secretos).
- **Prohibido importar aquí:** `apps/*`, `@eventos/ui`, `react`.
- **Golden Path de referencia:** `src/index.ts` (Hono + `POST /api/v1/fees/simulate` + envelope RFC 9457).

## Skills Obligatorias
- **Ejecutar PRIMERO:** `cloudflare`, `workers-best-practices`, `workers-development`.
- **Según módulo:** `turnstile-spin`, `cloudflare-email-service` · **Tier Rojo:** `security-audit`.

## Invariantes Locales
1. Todo request recibe `X-Request-Id` (UUIDv7) y errores cumplen `apiErrorEnvelopeSchema`.
2. Todo cálculo monetario delega en `@eventos/ticketing-domain` (`Cents` BIGINT); cero `float`.
3. Toda mutación multi-tenant en Postgres usa `withRlsContext` (`HYPERDRIVE_WRITE`); lecturas públicas usan `roundToMinuteIso()` (`HYPERDRIVE_READ`).
4. Ejecutar `pnpm --filter @eventos/api-core cf-typegen` tras editar `wrangler.jsonc`; cero `interface Env` manual.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/api-core typecheck
pnpm --filter @eventos/api-core test
```
