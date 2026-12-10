# ADR-002: Framework Web, Estructura de Monorepo y Design System Propio

- **Estado:** `Accepted`
- **Fecha:** 2026-12-09
- **Decisores:** Arquitectura / Frontend Lead (`eventos.now`)
- **Relacionado:** [PRD](../prd/PRD-eventos-now.md) · [ADR-001](./ADR-001-core-stack-cloudflare-native.md) · [ADR-008](./ADR-008-search-seo-edge-caching-and-media.md) · [ADR-012](./ADR-012-brand-v2-design-system-and-dual-mode-motion.md) · [DESIGN.md](../../DESIGN.md)

---

## 1. Contexto y Problema

La ingeniería inversa de `shows.link` evidenció dos defectos frontend críticos que debemos erradicar de raíz:
1. **Acoplamiento de superficie pública y panel B2B:** `shows.link` carga `910.8 KB` de CSS de Filament v5 (`app-CHXDtLVO.css`), `262 KB` de Livewire y `673 KB` de `filament-phone-input.js` en páginas públicas donde el comprador solo quiere ver un flyer y pagar.
2. **HTML SSR no cacheable de `610.8 KB`:** Embeber el catálogo en el DOM impide cachear la portada en CDN y degrada TTFB/LCP en conexiones móviles 4G.

Necesitamos elegir el framework full-stack web y la organización de monorepo que maximicen Core Web Vitals (`LCP < 1.2s`, `App/Ruta JS <= 60 KB gzip`, `Total JS incl. runtime React 19 + TanStack Start <= 145 KB gzip`, `CSS <= 25 KB gzip`), SEO programático (`10,000+` rutas SSR), DX con TypeScript y compatibilidad de primera clase con Cloudflare Workers (`@cloudflare/vite-plugin`).

## 2. Opciones Consideradas

| Opción | Pros | Contras |
| :--- | :--- | :--- |
| **Opción 1: TanStack Start 1.0 GA + React 19 + Hono (API dedicada)** | Estable (GA 13 oct. 2026); socio oficial de Cloudflare Workers; `@cloudflare/vite-plugin` con Vite Environment API; `createServerFn` y Router 100% tipados de punta a punta; streaming SSR + Workers Static Assets (`$0`); bundle ligero sin overhead de RSC/Node shims de Next.js. | Ecosistema de plugins de terceros más joven que Next.js (aunque hereda todo el ecosistema React 19 + Vite). |
| **Opción 2: React Router v7/v8 (Framework Mode) + React 19** | También soportado oficialmente en `@cloudflare/vite-plugin`; excelente modelo de `loaders`/`actions` y progresividad web. | Menos ergonomía en búsqueda/filtros complejos URL-driven (`searchParams` tipados) comparado con TanStack Router; menor integración nativa con TanStack Query/Table. |
| **Opción 3: Next.js (`vinext` / OpenNext en Cloudflare)** | Amplio talento disponible; ecosistema masivo. | Complejidad innecesaria de RSC/App Router caching semantics sobre Workers; mayor peso de runtime cliente; mayor fricción con bindings nativos de Cloudflare (`DO`, `Hyperdrive`, `Queues`). |
| **Opción 4: Astro (Storefront) + React SPA (Studio)** | HTML ultra-ligero en páginas de contenido puro. | Dos frameworks/routers distintos que mantener; peor ergonomía en páginas de evento altamente interactivas (checkout + WebSockets + PixiJS + estado compartido de carrito). |

## 3. Decisión

1. **Framework Web Principal:** **`TanStack Start 1.0 GA` + `React 19` + `Vite 6+` + `@cloudflare/vite-plugin`**, desplegado como **Cloudflare Worker con Workers Static Assets (`$0`)** — jamás sobre Cloudflare Pages (legacy).
2. **Separación estricta de Bundles y Despliegues:**
   - **`apps/web-storefront` (`eventos.now` y dominios custom):** Storefront público SEO, páginas de evento, checkout Guest-First, billetera `/tickets` y perfiles `/o/{slug}`. Presupuesto estricto en CI (aprobado con precisión dual en S0-005): **HTML `<45 KB` gzip, CSS `<= 25 KB` gzip, JS de aplicación/ruta `<= 60 KB` gzip y JS total incluyendo runtime React 19 + TanStack Start `<= 145 KB` gzip** (`~125 kB` piso físico del framework cliente). Módulos pesados (`PixiJS v8`, `libphonenumber-js/min`, generadores Canvas 2D) cargados exclusivamente vía *dynamic `import()`* bajo demanda.
   - **`apps/web-studio` (`studio.eventos.now`):** Promoter Studio (dashboard, editor de eventos, tablas `TanStack Table v8`, editor visual de mapas de venues, CRM, reportes fiscales). Aislado en su propio Worker/subdominio para que ningún KB de CSS o JS administrativo contamine jamás al comprador.
   - **`apps/api-core` (`api.eventos.now` + Service Bindings):** API REST/RPC en **Hono** + **Zod** (`@hono/zod-openapi`) que atiende: app móvil Expo Staff, webhooks de Stripe/Mercado Pago, endpoints públicos `/api/search`, `/api/me/summary` y RPC interno vía Cloudflare Service Bindings (cero latencia HTTP pública entre Workers).
3. **Monorepo Unificado (`pnpm` + `Turborepo`):**
   - `apps/web-storefront` (TanStack Start 1.0 — Edge libre en PoPs MX)
   - `apps/web-studio` (TanStack Start 1.0 — Promoter Studio)
   - `apps/api-core` (Hono API + Placement cercano a Postgres + Webhooks + Auth)
   - `apps/realtime-engine` (Worker exportando Durable Objects: `InventoryCoordinatorDO`, `FanOutShardDO`, `CashlessEventDO`)
   - `apps/workflows-worker` (Cloudflare Workflows + Queue Consumers + Container controller)
   - `apps/mobile-staff` (React Native + Expo + VisionCamera + `expo-sqlite`)
   - `packages/ticketing-domain` (Aritmética pura en centavos/IVA, máquinas de estado, payload & verificación `Ed25519`, schemas Zod)
   - `packages/db` (Drizzle ORM schema, migraciones SQL, políticas RLS)
   - `packages/ui` (Design System `eventos.now` en Tailwind CSS v4 OKLCH + primitivos nativos `<dialog>`/`popover`/`<details>` + Base UI solo donde no exista primitivo nativo)
   - `packages/config` (ESLint, TypeScript `strict`, Vitest, `size-limit`)
4. **Design System Propio (`@eventos/ui` — Marca v2.2.0 `El Timbre` + Port Quirúrgico `devand-ui`, ver [ADR-012](./ADR-012-brand-v2-design-system-and-dual-mode-motion.md)):**
   - **Tailwind CSS v4 (OKLCH + `light-dark()` + `color-mix()`)** + elementos web nativos (`<dialog>` top-layer, `popover`, `<details>::details-content`, `:focus-visible` WCAG 2.2 AA).
   - **3 familias tipográficas SIL OFL en escala `rem`:** **`Unbounded`** (`400`/`700`, identidad display/wordmark/sellos), **`DM Sans`** (UI y lectura, `text-wrap: balance`/`pretty`) y **`Geist Mono`** (`tabular-nums` en precios, OTP y contadores), con `<meta name="text-scale" content="scale">` sin sobrescribir `font-size` en `:root`/`html`.
   - **Identidad oficial v2.2.0 + físicas táctiles `devand-ui` (ya implementado y verificado en `packages/ui`: `60` archivos de componentes, `29/29` tests, CSS core `8.66 kB` / `8.45 KiB` gzip `< 15 KB`):** Núcleo monocromo OLED (`#000000`/`#070708`) + Alabastro Claro (`#fbf9fc`), **Signal Green `#00C853`** (`#00A846` gráfico / `#008A38` texto AA) exclusivo para `.now` (`rx=22%`) y señales en vivo, halos dinámicos por flyer `<= 24%`, 7 lockups de `<BrandLogo />`, Trust Tiers GRA-40, 5 sellos `TicketPass`, 4 `EmptyState` SVG, 9 físicas de modal/sheet conscientes de `originEl`, y **Dual Mode `--ev-motion-scale`** (`Storefront = 1`, `Studio 0ms = 0`, `Reduced = 0`). Prohibido `.corner-cut`, `#837dff` o importar el bundle monolítico de `devand-ui`.
5. **Estándares Modern Web Platform Obligatorios (Auditados con Google `modern-web-guidance`):**
   - **Modales, Sheets y Popovers sin hacks legacy:** Modales bloqueantes con `<dialog>.showModal()` (sin `role="dialog"`, `aria-modal` ni focus traps manuales), `closedby="any"` + fallback pointer para Safari, Invoker Commands (`command`/`commandfor` con carga condicional de `invokers-polyfill`), y bloqueo de scroll por CSS (`dialog:modal { overscroll-behavior: contain }` + `dialog::backdrop { overflow: hidden; overscroll-behavior: contain }` — **prohibido** aplicar `overflow: hidden` o `position: fixed` a `html`/`body`). Menús, dropdowns y tooltips usan **`popover`** nativo (`@oddbird/popover-polyfill` solo por feature detection); drawers/sheets deslizables usan `<dialog>` + CSS Scroll Snap + `100svh` (nunca `100vh`/`100dvh`) + `IntersectionObserver`. Acordeones usan `<details>::details-content` sin colocar `<h1>`–`<h6>` dentro de `<summary>`.
   - **Formularios, Autofill de Checkout y OTP:** Búsqueda envuelta en `<search>`. Checkout Guest-First usa campo único `autocomplete="name"` (Unicode `\p{L}`), `type="email" autocomplete="email" autocorrect="off" autocapitalize="none" spellcheck="false"`, `type="tel" autocomplete="tel"`, `enterkeyhint`, hints de formato **arriba** del input (`aria-describedby`), `font-size: max(1rem, 1em)` (`>= 16px` anti-zoom iOS), `min-height: 48px` (`52px` en `pointer: coarse`) y validación diferida `:user-invalid`/`:user-valid` sincronizada con `aria-invalid="false"|"true"` + live region `polite` centralizada (nunca `:invalid` al cargar ni deshabilitar submit para validar). Todo OTP/PIN usa **un único** `<input type="text" inputmode="numeric" autocomplete="one-time-code">` (prohibido dividir en 6 cajas o usar `type="number"`/`type="tel"`) + formato SMS `@eventos.now #<otp>` + **WebOTP API** progresiva (`AbortController` + `form.requestSubmit()`).
   - **View Transitions seguras para Accesibilidad y `bfcache`:** En navegación SPA de TanStack Router, envolver cambios en `document.startViewTransition()` con feature detection, limpiar `view-transition-name` temporales en `transition.finished.finally()` (evita romper futuras transiciones y el `bfcache`), **enrutar foco programáticamente** al heading del destino (`tabindex="-1"`) tras `finished`, y deshabilitar animaciones bajo `prefers-reduced-motion: reduce`. Para transiciones cross-document (MPA), combinar `@view-transition { navigation: auto }`, `<link rel="expect" href="#main-content" blocking="render">`, `blocking="render"` solo en el script mínimo de tema y `<link rel="preload" as="image" fetchpriority="high">` en el flyer hero (nunca `blocking="render"` en analytics/3P).
   - **Core Web Vitals (LCP, INP, CLS) y Carga Moderna:** Flyer LCP renderizado en HTML SSR `<img>` con `fetchpriority="high"`, `width`/`height` explícitos y `<picture>` AVIF/WebP + `srcset`/`sizes` (**prohibido** `loading="lazy"` en LCP); `fetchpriority="low"` reservado a slides ocultos sobre el pliegue (nunca combinado con `loading="lazy"` estándar debajo del pliegue); `content-visibility: auto` emparejado obligatoriamente con `contain-intrinsic-size` en feeds largos off-screen; tareas `>50ms` partidas con `scheduler.yield()` y `>250ms` en Web Workers/`OffscreenCanvas`; RUM con `web-vitals/attribution` (`onINP` + Long Animation Frames API vía `sendBeacon`); **prohibido** `Cache-Control: no-store` en páginas públicas (protege `bfcache`). *Nota:* Speculation Rules (`<script type="speculationrules">`) solo aplican a navegaciones MPA cross-document (excluyendo `/logout`, `/studio/*` y mutaciones), nunca a soft navigations SPA donde TanStack Router gestiona el preload.
   - **Accesibilidad WCAG 2.2 AA y Fechas Multi-Zona:** Landmarks semánticos + skip link (`tabindex="-1"`), reflow `320px` sin `overflow-x: hidden` en raíz, targets `>= 24×24px` (`>= 44×44px` en `pointer: coarse`, WCAG 2.5.8), `scroll-padding-top`/`bottom` para headers y barras sticky (WCAG 2.4.11), `touch-action` acotado por eje (`pan-y`/`pan-x`, reservando `none` solo a `PixiJS`), `outline` con `forced-colors` fallback, y **`Temporal.ZonedDateTime`** (con `temporal-polyfill` condicional) para horarios de eventos con IANA timezones.

## 4. Consecuencias y Guardrails

- **Positivas:** Tipado estricto compartido extremo a extremo (BD → Dominio → API → Web → Expo); *code-splitting* limpio que recorta >90% el peso de red frente a `shows.link`; navegación instantánea, `bfcache` intacto, formularios de checkout sin fricción y cero deuda de patrones web obsoletos.
- **Negativas:** Dos apps web (`storefront` y `studio`) requieren mantener tokens compartidos en `packages/ui` y cookies de sesión compartidas en el dominio padre `.eventos.now`.
- **Guardrails de CI y Agentes:**
  1. `size-limit` bloquea cualquier PR que haga crecer `apps/web-storefront` por encima de `60 KB` gzip en JS de aplicación/ruta, `145 KB` gzip en JS total (incluyendo runtime React 19 + TanStack Start) o `25 KB` gzip en CSS.
  2. Regla `dependency-cruiser`/ESLint prohíbe importar librerías del Studio (`@tanstack/react-table`, editores drag-and-drop) dentro de `apps/web-storefront`.
  3. Toda configuración de Cloudflare usa `wrangler.jsonc` y `wrangler types` para generar `Env` automáticamente (prohibido escribir `interface Env` manual).
  4. Todo agente que toque `apps/web-storefront`, `apps/web-studio` o `packages/ui` debe ejecutar **`modern-web-guidance` FIRST** (`npx -y modern-web-guidance@latest search/retrieve`) y validar en CI `axe-core` WCAG 2.2 AA + Lighthouse CWV.
