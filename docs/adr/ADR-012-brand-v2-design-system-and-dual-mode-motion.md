# ADR-012: Identidad Oficial v2.2.0 (`El Timbre`), Design System `@eventos/ui` y Arquitectura de Movimiento Dual Mode (`devand-ui`)

- **Estado:** `Accepted` *(Implementado y verificado en `packages/ui`)*
- **Fecha:** 2026-12-09
- **Decisores:** Fundador / Arquitectura / Design Engineering (`eventos.now`)
- **Relacionado:** [PRD §6](../prd/PRD-eventos-now.md#6-identidad-oficial-v220-design-system-eventosui-y-movimiento-dual-mode) · [ADR-002](./ADR-002-web-framework-and-monorepo.md) · [ADR-011](./ADR-011-agentic-engineering-and-harness.md) · [DESIGN.md](../../DESIGN.md) · [BRAND-IDENTITY.md](../brand/BRAND-IDENTITY.md) · [brand-tokens.json](../brand/tokens/brand-tokens.json)

---

## 1. Contexto y Problema

Tras establecer los cimientos técnicos del monorepo ([ADR-002](./ADR-002-web-framework-and-monorepo.md)) y completar la identidad gráfica definitiva **`eventos.now` v2.2.0** ([`docs/brand/`](../brand/BRAND-IDENTITY.md)), surgieron tres requisitos que las decisiones iniciales aún no cerraban con rigor vinculante:

1. **Coherencia total de marca y diferenciación legal/estética:** `shows.link` utiliza esquinas biseladas a 45° (`.corner-cut`) y acento morado (`#837dff`) sobre Filament CSS (`910.8 KB`). `eventos.now` requiere un lenguaje visual propietario, reconocible en 1 segundo en OLED móvil, puerta física, Apple Wallet e Instagram Stories, sin solapar legal ni visualmente con competidores.
2. **Físicas de interacción táctiles de alto nivel sin bloat de runtime:** Queremos la sensación táctil y responsiva de librerías modernas (`devand-ui` / ergonomía Stepbro: modales conscientes de `originEl`, sheets con snap points, botones `hold-confirm` / `async` 0-CLS, 3D hover tilt/glare, `SlotText` odómetro) **sin importar bundles monolíticos ni librerías JS pesadas** (`framer-motion`, `gsap`, `devand-ui/styles.css` + `reset.css` + 19 temas crudos que romperían Tailwind Preflight y el techo de `60 KB` JS / `25 KB` CSS del Storefront).
3. **Tensión entre emoción (Storefront) y velocidad operativa (Promoter Studio / Taquilla):** El comprador B2C se beneficia de micro-interacciones expresivas (`200–360ms`), mientras que un promotor editando 40 precios o un operador en taquilla necesita respuesta instantánea (`0ms`) y usuarios con sensibilidad vestibular exigen `prefers-reduced-motion: reduce`.

---

## 2. Opciones Consideradas

| Opción | Pros | Contras |
| :--- | :--- | :--- |
| **Opción 1 (Elegida): `@eventos/ui` propio sobre Tailwind v4 OKLCH + Web Platform Nativa + Port Quirúrgico de `devand-ui` + Dual Mode `--ev-motion-scale`** | Identidad v2.2.0 intocable (`El Timbre` + Signal Green `#00C853`); CSS core real verificado en **`8.66 kB` (`8.45 KiB`) gzip** (`< 15 KB` techo); 0 dependencias pesadas de animación; 60 archivos de primitivos tipados en React 19; Dual Mode nativo en CSS (`Storefront=1` / `Studio=0` / `Reduced=0`). | Requiere disciplina continua en `packages/ui` para mantener cada primitivo accesible (WCAG 2.2 AA) y libre de bloat. |
| **Opción 2: Importar `devand-ui` completo (`styles.css` + `themes-data.js` + `reset.css`)** | Instalación inmediata de todos los presets. | Colisiona con Tailwind v4 Preflight, sobreescribe tokens de marca con 19 temas ajenos y rompe el presupuesto CSS/JS del Storefront. |
| **Opción 3: `shadcn/ui` + `framer-motion` / `motion` + `@radix-ui/*` completo** | Amplia documentación comunitaria. | Agrega `35–55 KB` JS gzip solo en runtime de animaciones/primitivos duplicando `<dialog>`, `popover` y `<details>` que ya existen nativamente en la plataforma web moderna; estandariza la estética hacia "AI slop genérico". |

---

## 3. Decisión

### 3.1 Identidad Oficial `eventos.now` v2.2.0 (Inmutable)
1. **Núcleo Monocromo OLED + Alabastro (`light-dark()`):**
   - **OLED Oscuro (default Storefront & Staff):** `#000000` fondo raíz, `#070708` obsidiana de marca, escala M3 `#09090b → #101012 → #17171a → #202024 → #28282d`, CTA primario invertido `#ffffff` / tinta `#0a0a0c`.
   - **Alabastro Claro (Light Mode & Editorial):** `#fbf9fc` fondo raíz, `#f2f0ea` tiza de marca, CTA primario `#0a0a0c` / tinta `#ffffff`.
2. **Acento Propietario — Signal Green Racionado:**
   - `--ev-brand-signal`: `#00C853` (oscuro) / `#00A846` (gráfico claro); `--ev-accent` / `--ev-success`: `#00C853` (oscuro) / `#008A38` (texto claro, contraste WCAG AA `4.65:1`).
   - Reservado exclusivamente al punto cuadrado-redondeado `.now` (`rx = 22%`), señales en vivo (`liveDot`), estados de confirmación/ahorro SPEI y sellos autorizados (`<= 5%` del viewport).
   - **Prohibición absoluta:** Jamás usar morado `#837dff` ni biseles `.corner-cut` a 45°. Halos dinámicos derivados del flyer (`AmbientBackground`) estrictamente acotados a `<= 24%` de opacidad.
3. **Sistema Tipográfico de 3 Roles (100% SIL OFL, escala `rem`):**
   - **Brand Display (`--ev-font-display`):** **`Unbounded`** (`400`/`700`) — exclusiva para wordmark, titulares display de marca y sellos de `TicketPass`.
   - **UI & Editorial (`--ev-font-sans`):** **`DM Sans`** — lectura, botones, formularios y navegación (`text-wrap: balance` / `pretty`).
   - **Datos, Dinero & Códigos (`--ev-font-mono`):** **`Geist Mono`** + `font-variant-numeric: tabular-nums` obligatorio en precios, totales, conteos regresivos, OTP y seriales QR.
4. **Activos Vectoriales Canónicos en `@eventos/ui`:**
   - Isologo hueco `100×64` (`El Timbre`, centro hueco sin caja verde interior) en `<BrandLogo />` con 7 lockups oficiales: `horizontal`, `stacked`, `wordmark`, `mark`, `studio`, `staff`, `powered-by`.
   - `<TrustTierBadge />` (GRA-40 Tiers 1–3 en `pill` y `card`), `<EmptyState />` con las 4 ilustraciones SVG oficiales (`no-tickets`, `no-results`, `404`, `offline-retry`, `< 1.2 KB` c/u), y `<TicketPass />` con los 5 sellos oficiales (`scanned`, `courtesy`, `vip-table`, `transferred`, `revoked`).

### 3.2 Port Quirúrgico de `devand-ui` en `packages/ui`
Portamos únicamente las físicas de mayor ROI conversor/ergonómico a TypeScript estricto + WAAPI (`src/utils/motion.ts`) + CSS tokens (`src/styles/tokens.css`, `src/styles/motion.css`):
- **9 físicas de Modal / Sheet conscientes de `originEl` sobre `<dialog>` top-layer:** `fade-scale`, `spring-pop`, `radial-origin`, `flip-morph`, `flow-in-blur` (`blur <= 10px`), `sheet-slide` (drag 1:1 interrumpible + `snapPoints: ["half", "full"]`), `danger-pop`, `liquid-goo` (inyecta singleton `<svg id="ev-liquid-goo">` solo bajo demanda y se desactiva en reduced motion) e `instant-kbd` (`0ms` para Command Palette / Studio).
- **Controles táctiles de alta fiabilidad:** 7 variantes de `Button` (`primary`, `surface`, `tonal`, `glass`, `ghost`, `danger`, `outline`), profundidades `bright`/`cap`, `asyncState` cero-CLS, `HoldConfirmButton` (acciones destructivas en Studio), `SplitButton`, `IconSwapButton`, `PopoverMenu variant="translucent"`, `Input surfaceStyle="elevated"|"filled"|"glass"`, `Slider` magnético (`snapPoints`), `SkeletonHost` (`aria-busy` + `inert`), `Toast` consciente de modales `dialog:modal`, `useTiltGlare` (restringido a `@media (hover: hover) and (pointer: fine)`).

### 3.3 Arquitectura Dual Mode (`--ev-motion-scale`)
- **Storefront (`apps/web-storefront`):** `--ev-motion-scale: 1` (default) — físicas táctiles y transiciones `< 300ms` (`360ms` en bottom sheets).
- **Studio / Taquilla (`apps/web-studio`):** `<html data-motion="studio">` → `--ev-motion-scale: 0` — todas las duraciones `--ev-dur-*` colapsan a `0ms` automáticamente y las animaciones ambientales se apagan para flujos de alta frecuencia por teclado.
- **Accesibilidad Vestibular:** `@media (prefers-reduced-motion: reduce)` y `[data-reduced-motion="true"]` fijan `--ev-motion-scale: 0`, desactivan `liquid-goo`, tilt/glare, shimmer y blur de entrada.

---

## 4. Consecuencias y Guardrails

- **Estado verificado (`packages/ui`):** `60` archivos de componentes atómicos (~`65` primitivos exportados), **`29/29` tests unitarios verdes**, core CSS (`tokens.css` + `motion.css` minificado) **`43.55 kB` raw / `8.66 kB` (`8.45 KiB`) gzip** (42% debajo del techo `< 15 KB gzip`), verificación live en escritorio (`1280×900`) y móvil (`390×844`, `Demo` y `?data=worst`) con `0px` overflow horizontal y `0` errores de consola.
- **Guardrails Mecánicos (Ratchet Rule):**
  1. Presupuesto CSS core `@eventos/ui` **`< 15 KB gzip`** (`<= 25 KB gzip` Storefront total con Tailwind v4).
  2. Prohibido importar `devand-ui/styles.css`, `themes-data.js`, `reset.css`, `framer-motion` o `gsap` en `packages/ui` o `apps/web-storefront`.
  3. Prohibido `transition: all`, `scale(0)`, `ease-in` en entradas UI, `blur() > 10px`, colores `#837dff` o clases `.corner-cut`.
  4. Todo `<select>` estilizado conserva `@supports (appearance: base-select)` + `::picker-icon { display: none; }` para evitar dobles flechas en Chromium 135+.
  5. Toda animación WAAPI en `<dialog>` anima el propio `<dialog>` con `fill: "backwards"` (nunca `fill: "both"` ni el hijo interno sobre `overflow: auto`) y devuelve `cleanup()` determinista.
  6. Criterio visual y lecciones aprendidas persistidas en [`DESIGN.md`](../../DESIGN.md).
