# DESIGN.md — Criterio Visual, Marca v2.2.0 y Reglas Anti-Slop (`eventos.now`)

> **Contrato vinculante (`learn-taste` + Ratchet Rule · [ADR-011](./docs/adr/ADR-011-agentic-engineering-and-harness.md) · [ADR-012](./docs/adr/ADR-012-brand-v2-design-system-and-dual-mode-motion.md)):** Fuente de verdad operativa para todo agente o humano que diseñe o construya pantallas en `web-storefront`, `web-studio`, `packages/ui` o `mobile-staff`.  
> **Activos maestros:** [`docs/brand/BRAND-IDENTITY.md`](./docs/brand/BRAND-IDENTITY.md) · [`docs/brand/DESIGN-SYSTEM.md`](./docs/brand/DESIGN-SYSTEM.md) · [`docs/brand/tokens/brand-tokens.json`](./docs/brand/tokens/brand-tokens.json).

---

## 1. Principios Estéticos No Negociables

1. **Monocromo OLED Primero, Color Solo con Propósito:**
   - El **90%+** de cualquier pantalla es negro OLED (`#000000` / `#070708`) o Alabastro cálido (`#fbf9fc` / `#f2f0ea`) con superficies escalonadas (`--ev-surface-lowest` → `--ev-surface-highest`) y bordes hairline (`--ev-outline-variant`).
   - El **CTA primario** es siempre monocromo invertido (`#ffffff` en oscuro / `#0a0a0c` en claro), nunca un botón verde o morado chillón.
2. **Racionamiento Estricto de Signal Green (`<= 5%` del Viewport):**
   - `--ev-brand-signal` (`#00C853` oscuro / `#00A846` gráfico claro) y `--ev-accent`/`--ev-success` (`#00C853` / `#008A38` texto claro AA `4.65:1`) se reservan **exclusivamente** a:
     - El punto cuadrado-redondeado `.now` (`rx = 22%`) en `<BrandLogo />` y `<TrustTierBadge tier={2} />`.
     - Señales en vivo (`liveDot` en `<Chip tone="live" />`), estado confirmado, ahorro SPEI y sellos autorizados.
   - El flyer del evento aporta el color editorial mediante `AmbientBackground` limitado estrictamente a **`<= 24%` de opacidad**.
3. **Prohibiciones Visuales Absolutas (Anti-Slop + Diferenciación Legal):**
   - **Prohibido** morado `#837dff` / gradientes púrpura genéricos de IA, glows neón excesivos, texto con gradiente o etiquetas con emojis decorativos (`"Nuevo ✨"`).
   - **Prohibido** usar `.corner-cut` biselado a 45° (marca visual de competidor).
   - **Prohibido** colocar muescas *ticket stub* (`.ev-ticket-notch`) en tarjetas genéricas de ajustes o formularios; se reservan exclusivamente a boletos emitidos (`<TicketPass />`), resumen de compra y `ticketShare` PNG.
   - **Prohibido** sobreescribir nuestra paleta con los 19 temas crudos de `devand-ui` o importar `devand-ui/styles.css` / `reset.css`.

---

## 2. Tipografía, Escala `rem` y Densidad

| Rol | Familia (SIL OFL) | Token / Clase | Uso Exclusivo |
| :--- | :--- | :--- | :--- |
| **Brand Display** | **`Unbounded`** (`400`, `700`) | `--ev-font-display` / `.ev-display` | Wordmark `eventos.now`, titulares hero de marca y sellos diagonales en `<TicketPass />`. Jamás en párrafos ni tablas. |
| **UI & Editorial** | **`DM Sans`** (`400`–`700`) | `--ev-font-sans` | Toda interfaz, titulares de evento (`text-wrap: balance`), cuerpo (`text-wrap: pretty`), formularios y botones. |
| **Datos & Dinero** | **`Geist Mono`** (`400`–`600`) | `--ev-font-mono` / `.ev-tabular` | Precios MXN, conteos regresivos (`10:00`), cantidades `Stepper`, códigos OTP, CLABEs SPEI, filas/asientos y seriales QR (`tabular-nums` obligatorio → `CLS = 0.00`). |

- **Escala 100% `rem`:** Nunca fijar `font-size` en `px` en `:root`/`html`; incluir `<meta name="text-scale" content="scale">`. Inputs siempre `font-size: max(1rem, 1em)` (`>= 16px` anti-zoom iOS).
- **Targets táctiles:** Mínimo `2.25rem` (`36px`) en escritorio y **`2.75rem` (`44px`)** automático bajo `@media (pointer: coarse)` (`--ev-target-min`).

---

## 3. Política de Movimiento Dual Mode (`--ev-motion-scale`)

| Superficie | Atributo en `<html>` | `--ev-motion-scale` | Regla de Diseño |
| :--- | :--- | :---: | :--- |
| **Storefront Público (`apps/web-storefront`)** | *(default)* | `1` | Físicas táctiles rápidas (`110–280ms`, `360ms` solo en bottom sheets). Emoción sin retrasar el checkout. |
| **Promoter Studio & Taquilla (`apps/web-studio`)** | `data-motion="studio"` | `0` | Respuesta instantánea (`0ms`) en tablas, formularios, modales y Command Palette (`instant-kbd`). Cero loops ambientales. |
| **Accesibilidad Vestibular** | `data-reduced-motion="true"` o OS `prefers-reduced-motion: reduce` | `0` | Desactiva `liquid-goo` (`0` nodos SVG inyectados), blur de entrada, tilt 3D/glare, shimmer y shakes. |

### Matriz de Selección de Modales y Sheets (`Dialog` / `Lightbox` / `PopoverMenu`)
| Caso de Uso | Componente y Variante Obligatoria | Por Qué |
| :--- | :--- | :--- |
| Confirmación estándar / calculadora `/fees` | `<Dialog animation="spring-pop" />` o `"fade-scale"` | Limpio, rápido (`200–240ms`), foco nativo top-layer. |
| Quick preview desde tarjeta o CTA puntual | `<Dialog animation="radial-origin" originEl={el} />` | Continuidad espacial desde el botón origen. |
| Ampliar flyer o póster de evento | `<Lightbox originEl={el} />` (`flip-morph`) | Morph 1:1 desde el póster real al zoom fullscreen. |
| Checkout móvil / pase Wallet / `FilterPanel` móvil | `<Dialog placement="sheet" animation="sheet-slide" snapPoints={["half", "full"]} />` | Arrastre 1:1 interrumpible, snap `half` ↔ `full`, `safe-area-inset-bottom`. |
| Cancelar evento, reembolsar o revocar QR | `<Dialog variant="danger" animation="danger-pop" />` + `<HoldConfirmButton />` | Fricción deliberada contra toques accidentales en acciones irreversibles. |
| Menús contextuales / acciones de cuenta / SplitButton | `<PopoverMenu variant="translucent" />` | Popover top-layer no bloqueante con light-dismiss y CSS Anchor Positioning. |
| Command Palette / atajos de teclado en Studio | `<Dialog animation="instant-kbd" />` | Apertura `0ms` sin fricción para flujos de alta frecuencia. |
| Destacado promocional puntual (Storefront) | `<Dialog animation="liquid-goo" originEl={el} />` | Inyecta singleton `<svg id="ev-liquid-goo">` bajo demanda; auto-desactivado en reduced motion. |

---

## 4. Ratchet List: Errores Visuales/UX Capturados y Bloqueados Para Siempre

Cada punto de esta lista se descubrió en verificación real en navegador y queda prohibido en todo PR futuro:

1. **Doble flecha en `<select>` en Chromium 135+:** Usar `appearance: none` solo ya no oculta la flecha nativa en ciertos contextos de WebView/Chromium; todo `<select>` personalizado debe usar `.ev-select` / `.ev-select-inline` con `@supports (appearance: base-select)` y `::picker-icon { display: none; }`.
2. **Doble animación en Bottom Sheet (`200%` travel):** Nunca combinar `@starting-style { transform: translateY(100%) }` en CSS con un segundo `translate3d(0, 100%, 0)` en WAAPI sobre el hijo interno; `sheet-slide` usa una sola transición nativa en `dialog.ev-dialog`.
3. **Scrollbars internos en modales animados (`liquid-goo` / `flip-morph`):** Animar el hijo interno con `scale(1.01)` dentro de `dialog` (`overflow: auto`) dispara barras de scroll falsas. Toda animación WAAPI de modal se ejecuta sobre el propio `<dialog>` con `fill: "backwards"` (nunca `fill: "both"` que congela `transform` tras terminar) y `overflow: hidden` temporal restaurado en `finally`/`cleanup()`.
4. **Snap `full` sin altura visible:** `max-height: 92dvh` no expande un sheet de contenido corto; `[data-snap="full"]` debe definir `min-height: min(76dvh, 44rem)` y `min-h-11 min-w-16` (`>= 44px`) en el botón del handle.
5. **Overflow horizontal en `390px` bajo datos extremos (`?data=worst`):** Todo hijo directo de CSS Grid o Flex que contenga texto truncable debe declarar `min-w-0` y nunca aplicar `overflow-x: hidden` en `html`/`body`.
6. **Controles flotantes chocando con `MobileDock`:** No colocar barras dev/switcher `position: fixed` encima de `MobileDock` en móvil (`390px`); anclarlos en `<header>` o dentro del flujo documental.
7. **Dependencias globales ausentes en tests/SSR:** Nunca hacer `instanceof SVGFilterElement` sin guard en utilidades DOM (`motion.ts`); verificar `tagName.toLowerCase() === "filter"` para compatibilidad total con SSR/jsdom/workerd.
8. **Presupuesto de peso innegociable:** `@eventos/ui` core CSS (`tokens.css` + `motion.css`) debe permanecer **`< 15 KB gzip`** (actual: **`8.66 kB` / `8.45 KiB` gzip**). Toda nueva animación debe usar solo propiedades compositor (`transform`, `opacity`), `blur <= 10px`, y jamás `transition: all`.
