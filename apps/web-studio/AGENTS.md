# AGENTS.md — `apps/web-studio` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Reglas exclusivas de Promoter Studio (`studio.eventos.now`, aislado 100% del Storefront).

## Propósito y Fronteras
- **Responsabilidad única:** Panel B2B para productoras/promotores (dashboard, creación de eventos, releases, cortesías, RPs, órdenes, finanzas y configuración).
- **Tier de Riesgo por defecto:** `🟡 Amarillo` (`🔴 Rojo` en finanzas, reembolsos, pasarelas, RBAC).
- **Prohibido importar aquí:** `apps/web-storefront`, `packages/db`, `postgres`.
- **Golden Path de referencia:** `src/routes/__root.tsx`, `src/routes/index.tsx`.

## Skills Obligatorias
- **Ejecutar PRIMERO:** `modern-web-guidance` (FIRST en toda tarea HTML/CSS/DOM/React).
- **Core:** `frameworks-on-cloudflare`, `remove-animations`, `break-ui`, `web-design-guidelines`.

## Invariantes Locales
1. **Motion Studio `0ms` obligatorio (`ADR-012`):** `<html data-motion="studio">` fijando `--ev-motion-scale: 0`; cero animaciones decorativas en tablas, filtros o modales por teclado (`instant-kbd`).
2. **Aislamiento total:** Ningún KB de `web-studio` puede ser importado por `web-storefront` (enforced por `dependency-cruiser`).
3. Ejecutar `pnpm --filter @eventos/web-studio cf-typegen` tras cambiar `wrangler.jsonc`.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/web-studio build
pnpm --filter @eventos/web-studio typecheck
```
