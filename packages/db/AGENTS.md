# AGENTS.md — `packages/db` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Solo contiene reglas exclusivas de persistencia PostgreSQL 17/18 + Drizzle + RLS.

## Propósito y Fronteras
- **Responsabilidad única:** Esquema canónico Drizzle (`25` tablas), migraciones SQL deterministas, constraints físicos anti-sobreventa, políticas RLS multi-tenant y helpers Dual Hyperdrive (`DB_READ` / `DB_WRITE`).
- **Tier de Riesgo por defecto:** `🔴 Rojo` (compuerta humana obligatoria + `test:rls` + `security-audit`).
- **Prohibido importar aquí:** `apps/*`, `@eventos/ui`, `react`, `stripe`, Durable Object internals.
- **Golden Path de referencia:** `src/schema/index.ts`, `src/client.ts`, `migrations/0000_initial_schema.sql`, `migrations/0001_rls_and_roles.sql`.

## Skills Obligatorias
- **Ejecutar PRIMERO:** `supabase-postgres-best-practices`, `supabase`.
- **Compuerta Tier Rojo obligatoria:** `security-audit`.

## Invariantes Locales (Enforced por Sensores + Postgres 17)
1. **Hyperdrive Dual (`ADR-003`):** `postgres.js` siempre con `prepare: true` (default) y `fetch_types: false`; jamás usar `NOW()`/`CURRENT_TIMESTAMP` en `HYPERDRIVE_READ` (usar `roundToMinuteIso()` como parámetro `$1`).
2. **Dinero e Identidad:** Toda PK es `UUID` (`UUIDv7` de `@eventos/ticketing-domain`), todo dinero es `BIGINT` (`mode: "bigint"`), todo timestamp es `TIMESTAMPTZ` y toda FK tiene índice explícito.
3. **Anti-Sobreventa + RLS:** `CHECK (sold_count + held_count <= capacity)`, `UNIQUE NULLS NOT DISTINCT` en `inventory_units`, `uniq_active_seat_lock` parcial, `FORCE ROW LEVEL SECURITY` y políticas `TO app_runtime_role` con `(SELECT ...)` y `USING` + `WITH CHECK`.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/db typecheck
pnpm --filter @eventos/db test
pnpm --filter @eventos/db test:rls
```

## Artefactos de Verificación Requeridos en PR
- Log real de migración sobre PostgreSQL 17 (`SELECT version()`).
- Pruebas físicas de rechazo `CHECK` sobreventa (`23514`), `UNIQUE NULLS NOT DISTINCT` (`23505`), `uniq_active_seat_lock` (`23505`) y `orgA` vs `orgB` `0` filas bajo `app_runtime_role`.
