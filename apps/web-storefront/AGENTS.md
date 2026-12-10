# AGENTS.md — `apps/web-storefront` (Local <= 60 líneas)

> Complementa el [`AGENTS.md`](../../AGENTS.md) raíz. Reglas exclusivas del Storefront público (`eventos.now`, Edge libre en México).

## Propósito y Fronteras
- **Responsabilidad única:** Superficie pública SEO, descubrimiento, `/e/{slug}`, checkout Guest-First, billetera `/tickets` y `/fees`.
- **Tier de Riesgo por defecto:** `🟡 Amarillo` (`🔴 Rojo` en checkout/pagos/auth).
- **Prohibido importar aquí:** `apps/web-studio`, `@tanstack/react-table`, `packages/db`, `postgres`, bundle monolítico `devand-ui`.
- **Golden Path de referencia:** `src/routes/fees.tsx` (GP-5 Calculadora Transparente PROFECO).

## Skills Obligatorias
- **Ejecutar PRIMERO:** `modern-web-guidance` (FIRST en toda tarea HTML/CSS/DOM/React).
- **Core:** `frameworks-on-cloudflare`, `web-perf`, `mobile-native`, `fix-layout-shift`, `gestures`, `break-ui`, `web-design-guidelines`.

## Invariantes Locales
1. **Presupuesto `size-limit`:** `HTML <= 45 KB`, `App/Ruta JS <= 60 KB`, `Total JS (c/ React 19 + TanStack) <= 145 KB`, `CSS <= 25 KB` gzip.
2. **HTML SSR zero-cookie cacheable:** Jamás leer cookies de sesión en SSR público ni emitir `Cache-Control: no-store` en páginas públicas (`bfcache`).
3. **Motion Storefront:** `--ev-motion-scale: 1` (respetando `prefers-reduced-motion: reduce`), cero `transition: all`, cero `scale(0)`, cero `#837dff`/`.corner-cut`.
4. Ejecutar `pnpm --filter @eventos/web-storefront cf-typegen` tras cambiar `wrangler.jsonc`.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/web-storefront build
pnpm --filter @eventos/web-storefront typecheck
pnpm test:e2e
```
