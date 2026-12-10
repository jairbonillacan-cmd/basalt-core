# AGENTS.md — `packages/config` (`@eventos/config`, Local <= 60 líneas)

> Complementa [`AGENTS.md`](../../AGENTS.md) raíz. Estación de sensores mecánicos del Harness (ADR-011 / ADR-012).

## Propósito y Fronteras
- **Responsabilidad única:** Reglas ESLint AST personalizadas (`eslint-plugin-eventos.mjs`) y pruebas de regresión de los sensores mecánicos del monorepo.
- **Tier de Riesgo por defecto:** `🔴 Rojo` si se debilita o desactiva una regla existente · `🟡 Amarillo` al añadir nuevos sensores (*Ratchet Rule*).
- **Prohibido:** Debilitar reglas para pasar CI (*No-Cheating Rule*) o importar código de `apps/*`.

## Invariantes Locales
1. Cada regla AST en `eslint-plugin-eventos.mjs` debe tener pruebas positivas (detecta violación) y negativas (acepta código válido) en `src/sensors.test.mjs`.
2. Ninguna regla puede introducir falsos positivos que obliguen a usar `eslint-disable`.
3. Todos los checks locales del Harness deben mantener `pnpm check:fast` en **`< 10s`**.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/config test
pnpm check:fast
```
