# AGENTS.md — `apps/realtime-engine` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Solo contiene reglas exclusivas del motor de Durable Objects (`Two-Tier Sharded DOs` + `CashlessEventDO`).

## Propósito y Fronteras
- **Responsabilidad única:** Coordinación single-thread de inventario/asientos (`InventoryCoordinatorDO`), fan-out WebSocket Hibernation (`FanOutShardDO`) y débitos atómicos Cashless QR (`CashlessEventDO`).
- **Tier de Riesgo por defecto:** `🔴 Rojo` (compuerta humana obligatoria + `@cloudflare/vitest-pool-workers` + `security-audit`).
- **Prohibido importar aquí:** `packages/db`, `postgres`, `drizzle-orm`, `pg`, `apps/*`, `@eventos/ui`. **Jamás** declarar bindings `hyperdrive` en `wrangler.jsonc`.
- **Golden Path de referencia:** `src/inventory-coordinator-do.ts`, `src/fanout-shard-do.ts`, `src/cashless-event-do.ts`, `src/index.ts`.

## Skills Obligatorias
- **Ejecutar PRIMERO:** `durable-objects`, `workers-best-practices`.
- **Compuerta Tier Rojo obligatoria:** `security-audit`.

## Invariantes Locales (Enforced por Sensores + `workerd`)
1. **Cero `await` entre lectura y escritura crítica:** Todas las mutaciones de stock/locks/saldos corren síncronamente dentro de `this.ctx.storage.transactionSync(...)` sobre SQLite (`new_sqlite_classes`).
2. **`blockConcurrencyWhile` solo en constructor:** Exclusivamente para inicializar tablas SQLite; jamás en métodos RPC ni alrededor de `fetch()`.
3. **WebSocket Hibernation stateless en RAM:** Todo metadato de conexión se persiste con `ws.serializeAttachment(...)` y se restaura con `ws.deserializeAttachment()`.
4. **Tipos generados:** Ejecutar `pnpm --filter @eventos/realtime-engine cf-typegen` tras cambiar `wrangler.jsonc`; prohibido `interface Env` manual.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/realtime-engine cf-typegen
pnpm --filter @eventos/realtime-engine typecheck
pnpm --filter @eventos/realtime-engine test
```

## Artefactos de Verificación Requeridos en PR
- `vitest-pool-workers`: `100` holds concurrentes con `0` sobreventa, expiración por `DO Alarm`, restauración de WebSocket Hibernation y doble débito Cashless idempotente.
