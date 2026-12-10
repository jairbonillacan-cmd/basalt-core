# AGENTS.md — `apps/workflows-worker` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Reglas exclusivas de Cloudflare Workflows, Queue Consumers y Crons.

## Propósito y Fronteras
- **Responsabilidad única:** Orquestación durable idempotente (`OrderFulfillmentWorkflow`, `RefundAndRevokeWorkflow`, `CashlessCloseoutWorkflow`), consumidores de Queues y Crons de reconciliación.
- **Tier de Riesgo por defecto:** `🟡 Amarillo` (`🔴 Rojo` en emisión/reembolsos/cierre Cashless).
- **Prohibido importar aquí:** `apps/*`, `@eventos/ui`, `react`.
- **Golden Path de referencia:** `src/index.ts`.

## Skills Obligatorias
- **Core:** `cloudflare`, `workers-best-practices`, `workers-development`, `cloudflare-email-service` · **Tier Rojo:** `security-audit`.

## Invariantes Locales
1. Todo ID de Workflow es determinista (`fulfill:${orderId}`, `refund:${orderId}`, `closeout:${eventId}`).
2. Todo paso (`step.do`) es idempotente y devuelve únicamente JSON serializable; jamás usar Workflows para holds de 10 min en drops (ADR-004).
3. Ejecutar `pnpm --filter @eventos/workflows-worker cf-typegen` tras cambiar `wrangler.jsonc`; cero `interface Env` manual.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/workflows-worker typecheck
pnpm --filter @eventos/workflows-worker test
```
