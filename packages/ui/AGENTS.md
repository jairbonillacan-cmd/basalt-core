# AGENTS.md — `packages/ui` (`@eventos/ui`, Local <= 60 líneas)

> Complementa [`AGENTS.md`](../../AGENTS.md) raíz. Estación del Design System y componentes atómicos de `eventos.now`.

## Propósito y Fronteras
- **Responsabilidad única:** Primitivos atómicos accesibles (`60` módulos), Identidad Oficial v2.2.0 (`El Timbre` + Signal Green `#00C853` + `Unbounded`/`DM Sans`/`Geist Mono`) y físicas táctiles portadas de `devand-ui` con Dual Mode `--ev-motion-scale` ([ADR-012](../../docs/adr/ADR-012-brand-v2-design-system-and-dual-mode-motion.md), [`DESIGN.md`](../../DESIGN.md)).
- **Tier de Riesgo por defecto:** `🟢 Verde` (componentes presentacionales y tokens) · `🟡 Amarillo` (modales/sheets/focus/a11y/motion).
- **Prohibido importar aquí:** `apps/*`, `packages/db`, `framer-motion`, `gsap`, `@material/web`, bundle monolítico de `devand-ui` (`styles.css`/`reset.css`/`themes-data.js`), `#837dff` o `.corner-cut`.
- **Presupuesto de peso:** CSS core (`tokens.css` + `motion.css`) estrictamente **`< 15 KB gzip`** (actual: `8.66 kB` gzip) para proteger el techo `<= 25 KB` del Storefront.

## Skills Obligatorias
- **Ejecutar PRIMERO:** **`modern-web-guidance`** (`npx -y modern-web-guidance@latest search/retrieve`) antes de crear o modificar cualquier primitivo HTML/CSS/DOM/React.
- **Core de esta estación:** `emil-design-eng`, `learn-taste` (persistir criterio visual en `DESIGN.md`/lint bajo *Ratchet Rule*), `pick-ui-library`, `ask-sonner`, `break-ui`.
- **Situacionales (bajo demanda):** `prototype`, `animate`, `animation-performance`, `review-animations`, `improve-animations`.
- **Ver catálogo e instalación:** [`docs/engineering/agentic-engineering-system.md`](../../docs/engineering/agentic-engineering-system.md#24-mapa-de-skills-obligatorias-y-recomendadas-por-paqueteestación).

## Invariantes Locales
1. Escala 100% en `rem` + `Unbounded`/`DM Sans`/`Geist Mono` (`tabular-nums` en dinero/contadores) + Signal Green racionado (`<= 5%`) y halos `AmbientBackground <= 24%`.
2. Prohibido `transition: all`, `scale(0)`, `ease-in` en entradas UI o `outline: none` sin `:focus-visible` `>= 3:1` (`forced-colors`).
3. Toda animación `blur()` debe ser `<= 10px`; toda duración escala por `--ev-motion-scale` (`Storefront=1`, `Studio=0`, `Reduced=0`); `#ev-liquid-goo` singleton solo bajo demanda y desactivado en reduced motion.
4. Toda animación `:hover` y tilt/glare va en `@media (hover: hover) and (pointer: fine)`; `<select>` usa `@supports (appearance: base-select)` + `::picker-icon { display: none; }`.
5. `<dialog>` anima el propio `<dialog>` con `fill: "backwards"` y `cleanup()` determinista; `<details>` usa `::details-content`; todo hijo Grid/Flex truncable lleva `min-w-0`.

## Comandos de Verificación Local
```bash
pnpm --filter @eventos/ui typecheck
pnpm --filter @eventos/ui test
pnpm --filter @eventos/ui build
pnpm --filter @eventos/ui dev
```
