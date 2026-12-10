# Design System & Especificación de Ingeniería UI — `eventos.now` (`@eventos/ui`)

> **Versión:** `2.2.0` · **Fuente de tokens:** [`tokens/brand-tokens.json`](./tokens/brand-tokens.json) · [`packages/ui/src/styles/tokens.css`](../../packages/ui/src/styles/tokens.css)  
> **Alcance:** `apps/web-storefront` (`eventos.now`), `apps/web-studio` (`studio.eventos.now`) y guías cromáticas para `apps/mobile-staff` (Expo).

---

## 1. Principios de Diseño e Invariantes Técnicos

1. **OLED-First, Light-Ready (`light-dark()`):** Toda la paleta usa CSS nativo `light-dark()` + `color-scheme: light dark`, sin duplicación de hojas ni flashes al hidratar.
2. **Escala 100 % en `rem`:** Prohibido definir tipografía o espaciados críticos en `px` fijos que rompan preferencias de accesibilidad (`prefers-reduced-motion`, zoom 200 % WCAG 2.2 AA).
3. **Presupuesto estricto de rendimiento Storefront:**
   - `@eventos/ui` CSS comprimido: **`< 15 KB gzip`** (Storefront total `< 25 KB gzip`).
   - Storefront público JS: **`<= 60 KB gzip`** · HTML SSR público *zero-cookie* `<= 45 KB gzip`.
   - Prohibido importar `web-studio`, `@tanstack/react-table` o librerías pesadas en `packages/ui` o `web-storefront`.
4. **Muescas semicirculares con disciplina quirúrgica:** Las muescas semicirculares laterales (`--ev-notch`) se reservan exclusivamente al **isologo `100×64`**, **boletos digitales (`TicketPass` / `ticketShare`)** y **resúmenes de compra**. Jamás usar esquinas biseladas a 45° (`.corner-cut`).

---

## 2. Tokens de Color y Contraste WCAG 2.2 AA

| Token CSS | Oscuro (OLED Default) | Claro (Alabastro / Chalk) | Contraste Mínimo | Rol |
| :--- | :---: | :---: | :---: | :--- |
| `--ev-bg` | `#000000` (Brand `#070708`) | `#FBF9FC` (Print `#F2F0EA`) | — | Lienzo base |
| `--ev-on-bg` | `#ECEBEF` | `#17171B` | `>= 15:1` (AAA) | Texto primario |
| `--ev-surface-lowest` | `#09090B` | `#FFFFFF` | — | Tarjeta base |
| `--ev-surface-low` | `#101012` | `#F5F3F6` | — | Ticket stub / Panel M3 |
| `--ev-surface` | `#17171A` | `#EEECF1` | — | Contenedor estándar / Chips |
| `--ev-surface-high` | `#202024` | `#E5E3E9` | — | Estado hover |
| `--ev-surface-highest` | `#28282D` | `#DBD8E0` | — | Elevación superior |
| `--ev-primary` | `#FFFFFF` | `#0A0A0C` | `>= 18:1` (AAA) | CTA primario monocromo |
| `--ev-brand-signal` | `#00C853` | `#00A846` | `9.3:1` / `3.15:1` | Punto `.now` (`rx 22%`) y acentos gráficos |
| `--ev-success` / `--ev-accent` (`oled`) | `#00C853` | `#008A38` | `9.3:1` / `4.65:1` (AA) | Estado `VÁLIDO`, `PoPs MX`, ahorro SPEI |
| `--ev-warning` | `#FBBF24` | `#B45309` | `>= 4.5:1` | Cortesías, holds de `10 min`, alertas |
| `--ev-danger` | `#FF7B72` | `#BA1A1A` | `>= 4.5:1` | QR ya usado/revocado, errores de pago |
| `--ev-outline-variant` | `oklch(1 0 0 / 0.11)` | `oklch(0 0 0 / 0.09)` | — | Bordes hairline `1px` |

### Halos Dinámicos por Flyer (`AmbientBackground`)
El Storefront extrae el tono dominante del póster del evento en un gradiente radial sutil (`<= 24 %` opacidad sobre `#000000`) usando los presets calibrados de `tokens.css` (`oled`, `volt`, `cyan`, `coral`, `emerald`, `cobalt`, `pink`) sin alterar jamás la legibilidad de textos ni del logotipo.

---

## 3. Sistema Tipográfico (`3` Roles SIL OFL)

| Rol | Familia | Pesos | Uso Obligatorio |
| :--- | :--- | :---: | :--- |
| **Brand & Hero OOH** | `Unbounded` | `700` + `400` | Exclusivo para el wordmark `eventos.now` (`<path>` en `<BrandLogo />`), portadas de presskit y señalética A4/OOH. |
| **UI & Editorial** | `DM Sans` (`--ev-font-sans`) | `400–700` | Toda la interfaz web, fichas de evento, checkout y Studio. Titulares con `letter-spacing: -0.025em` y `text-wrap: balance`; cuerpo con `text-wrap: pretty`. |
| **Datos & Finanzas** | `Geist Mono` (`--ev-font-mono`, `.ev-tabular`) | `400–700` | Obligatorio con `font-variant-numeric: tabular-nums` en precios (`$1,071.92 MXN`), desgloses SPEI/IVA, OTP, cronómetros, aforos y folios `Ed25519`. |

---

## 4. Geometría, Radios y Motion Táctil

- **Radios táctiles (`rem`):** `--ev-radius-xs: 0.5rem`, `--ev-radius-sm: 0.75rem`, `--ev-radius-md: 1rem`, `--ev-radius-lg: 1.5rem`, `--ev-radius-xl: 2rem`, `--ev-radius-pill: 9999px`.
- **Targets táctiles mínimos:** `2.25rem` (`36px`) en escritorio con ratón y `2.75rem` (`44px`) automático en `@media (pointer: coarse)` (WCAG 2.5.5 / 2.5.8).
- **Reglas de movimiento (`motion.css`):**
  - Curva primaria: `--ev-ease-out: cubic-bezier(0.23, 1, 0.32, 1)`.
  - Duraciones frecuentes `< 300 ms` (`110ms` press, `150ms` fast, `220ms` base); `400ms` reservado a sheets/drawers.
  - Prohibido `transition: all`, `scale(0)` o `ease-in` en entradas UI.
  - Todo `:hover` animado vive dentro de `@media (hover: hover) and (pointer: fine)` y todo `blur()` (`<= 12px`) dentro de `@media (prefers-reduced-motion: no-preference)`.
  - Modales y acordeones usan primitivos nativos `<dialog>` (top-layer + `overscroll-behavior: contain`) y `<details>` (`::details-content`).

---

## 5. Componente Oficial `<BrandLogo />` (`@eventos/ui`)

Ubicación: [`packages/ui/src/components/BrandLogo.tsx`](../../packages/ui/src/components/BrandLogo.tsx). Renderiza **exactamente los mismos `<path>` vectoriales** congelados en `docs/brand/assets/svg/` (`0` fuentes externas, `0` riesgo de deformación).

```tsx
import { BrandLogo } from "@eventos/ui";

// 1. Lockup horizontal principal (hereda currentColor y var(--ev-brand-signal))
<BrandLogo variant="horizontal" size="md" />

// 2. Solo palabras (wordmark) o solo isologo hueco 100×64
<BrandLogo variant="wordmark" size="sm" />
<BrandLogo variant="mark" tone="signal" size="lg" />

// 3. Dentro de un enlace <a aria-label="Inicio de eventos.now"> (modo decorativo)
<a href="/" aria-label="Inicio de eventos.now">
  <BrandLogo variant="horizontal" size="sm" decorative />
</a>
```

| Prop | Valores | Default | Comportamiento |
| :--- | :--- | :---: | :--- |
| `variant` | `"horizontal" \| "stacked" \| "wordmark" \| "mark"` | `"horizontal"` | Mantiene el ratio inmutable `100×64` del isologo hueco. |
| `tone` | `"auto" \| "mono" \| "signal"` | `"auto"` | `auto`: tinta `currentColor` + punto `--ev-brand-signal`; `mono`: 1 tinta; `signal`: isologo en `#00C853`. |
| `size` | `"sm" \| "md" \| "lg"` | `"md"` | Escala en `rem` (`w-auto` para jamás distorsionar el ratio). |
| `decorative` | `boolean` | `false` | Si es `true`, aplica `aria-hidden="true"` y omite `role="img"`. |

---

## 6. Plantillas Vectoriales de Producto, Social OG y Venue (`16` SVGs)

Todas construidas en **SVG 100 % determinista** importando la misma geometría base en [`kit-producto/`](./kit-producto):

![Resumen visual del Kit de Producto, OG Cards y Venue](./kit-producto/00-kit-producto-overview.png)

- **Dynamic OG Cards (`1200×630`):** [`og-01-home.svg`](./kit-producto/svg/og-01-home.svg) · [`og-02-promoters.svg`](./kit-producto/svg/og-02-promoters.svg) · [`og-03-evento-template.svg`](./kit-producto/svg/og-03-evento-template.svg) · [`og-04-organizador-template.svg`](./kit-producto/svg/og-04-organizador-template.svg)
- **Motores virales y sellos:** [`ticket-stub-share-4x5.svg`](./kit-producto/svg/ticket-stub-share-4x5.svg) (`1080×1350`) · [`story-share-9x16.svg`](./kit-producto/svg/story-share-9x16.svg) (`1080×1920`) · [`ticket-stamps-set.svg`](./kit-producto/svg/ticket-stamps-set.svg)
- **Estados vacíos (`<3 KB` SVG) & Trust Tiers:** [`empty-state-404.svg`](./kit-producto/svg/empty-state-404.svg) · [`empty-state-no-results.svg`](./kit-producto/svg/empty-state-no-results.svg) · [`empty-state-no-tickets.svg`](./kit-producto/svg/empty-state-no-tickets.svg) · [`empty-state-offline-retry.svg`](./kit-producto/svg/empty-state-offline-retry.svg) · [`trust-tiers-badges.svg`](./kit-producto/svg/trust-tiers-badges.svg)
- **Kit físico imprimible de Venue (PDF A4/A5 + SVGs):** [`eventos-now-venue-print-kit-v2.2.pdf`](./kit-producto/eventos-now-venue-print-kit-v2.2.pdf) · [`venue-sign-door-a4-dark.svg`](./kit-producto/svg/venue-sign-door-a4-dark.svg) · [`venue-sign-door-a4-light.svg`](./kit-producto/svg/venue-sign-door-a4-light.svg) · [`venue-badge-staff-lanyard.svg`](./kit-producto/svg/venue-badge-staff-lanyard.svg) · [`venue-cashless-bar-tent-a5.svg`](./kit-producto/svg/venue-cashless-bar-tent-a5.svg)
