# Mapa de Rutas, Pantallas y Composición UI (`@eventos/ui`) — `eventos.now`

**Versión:** `1.0.0` · **Fecha:** 2026-12-09  
**Relacionado:** [PRD v2.0.0](../prd/PRD-eventos-now.md) · [ADR-002](../adr/ADR-002-web-framework-and-monorepo.md) · [ADR-012](../adr/ADR-012-brand-v2-design-system-and-dual-mode-motion.md) · [DESIGN.md](../../DESIGN.md) · [Contratos API](./api-contracts.md)

> Este documento enlaza cada pantalla de **`apps/web-storefront`**, **`apps/web-studio`** y **`apps/mobile-staff`** con sus rutas, caché Edge, autenticación, modo de movimiento (`--ev-motion-scale`) y los **60+ primitivos ya implementados y verificados en `packages/ui` (`@eventos/ui`)**.

---

## 1. `apps/web-storefront` (`eventos.now` + Dominios Custom)

- **Motion Mode:** `Storefront` (`--ev-motion-scale: 1`).
- **Presupuesto global CI (`size-limit`):** `HTML <= 45 KB` · `JS inicial <= 60 KB` · `CSS total <= 25 KB` gzip (`@eventos/ui` core CSS actual: `8.66 kB` gzip).
- **Regla de aislamiento:** `zero-cookie` en SSR cacheado (`Outer/Inner Workers Cache`); nunca importa `web-studio` ni `@tanstack/react-table`.

| Ruta Canónica | Cache Edge & Tags | Auth | Primitivos `@eventos/ui` Compuestos | Módulos Lazy (`import()`) |
| :--- | :--- | :--- | :--- | :--- |
| **`/`** *(Home Descubrimiento)* | `s-maxage=300, swr=3600` · `feed` | Público (`me/summary` hidratado) | `TopNavbar` (`stickyFold`, `BrandLogo horizontal`), `SearchBar` (`/`), `FilterPanel` (popover desktop / sheet snap móvil), `ScrollRail` + `PosterCard` (`featured` 3D tilt-glare en Trending), grilla `PosterCard` (`4:5` `captionPlacement="below"`), `ChoiceGroup` (ciudades/fechas), `SiteFooter` (`BrandLogo` + `showPoweredBy` + `LocaleSelect`), `MobileDock` | — |
| **`/{city}`**, **`/{category}`**, **`/{date_window}`** y combinaciones | `s-maxage=300, swr=3600` · `feed`, `city:{c}`, `cat:{k}` | Público | `TopNavbar`, `Breadcrumb`, `SearchBar`, `FilterPanel`, `ChoiceGroup`, grilla `PosterCard` (`4:5`), `EmptyState` (`illustration="no-results"`), `Pagination`, `SiteFooter` | — |
| **`/e/{event_slug}`** *(Evento + Checkout Embebido)* | `s-maxage=60, swr=600` · `event:{id}` (disponibilidad viva vía RPC/WSS) | Público / Guest Checkout | `TopNavbar`, `OrganizerPill` (`AvatarGroup`), `HeroFlyer` (`onExpand` → `Lightbox` `flip-morph`), `AmbientBackground` (`<= 24%`), `Chip` (`live`, `warning`), `EventMetaRow` (`DateBadge`, Maps, `CopyButton`), `TicketTierRow` (`Stepper` + `soldOut` waitlist), `SeatGrid` + `SeatLegend` (fallback ARIA / mapas simples), `FeeBreakdown` (`SlotText` `tabular-nums`, ahorro SPEI), `StickyActionBar`, `Dialog` (`placement="end"` checkout slide-over / `placement="sheet"` snap móvil), `Input` + `PhoneInput` + `Checkbox` + `Countdown` (hold `10:00`), `Banner`, `Toaster` | `PixiJS v8` *(solo si `seat_map_id != null`)* · Stripe Payment Element / MP Bricks · `ticketShare`/`storyShare` Canvas 2D |
| **`/o/{org_slug}`** y **`/o/{org_slug}/past-shows`** | `s-maxage=300, swr=3600` · `org:{id}` | Público | `TopNavbar`, `ProfileHeaderCard` (`Avatar`, métricas, `SocialLinkPill`), `TrustTierBadge` (Tier 2/3 verificado), `Tabs` (Próximos / Pasados), `PosterCard`, `EmptyState` (`no-results`), `SiteFooter` (`showPoweredBy` en dominios custom) | — |
| **`/tickets`** y **`/tickets/{id}`** *(Billetera Comprador)* | `private, no-cache` *(nunca CDN)* | Sesión verificada (`owner_user_id`) | `TopNavbar`, `Tabs` (Próximos / Pasados), `TicketPass` (`interactive` 3D tilt-glare + 5 sellos oficiales + `BrandLogo mark`), `CashlessBalance` + `ActivityItem` *(Fase 3)*, `Button` (`Apple Wallet` / `Google Wallet`), `CopyButton`, `Dialog` (`radial-origin` transferencia / reventa), `EmptyState` (`illustration="no-tickets"`), `SkeletonHost` | `ticketShare` + `storyShare` (`OffscreenCanvas` 2D) |
| **`/login`** | `private` | Anónimo | `BrandLogo` (`stacked`), `Surface`, `AuthButton` (`passkey` Conditional UI, `apple`, `google`, `email`), `Divider`, `Input` (`otp` único `autocomplete="one-time-code"`), `Banner` | `webauthn-polyfills` *(condicional)* |
| **`/fees`** *(GP-5 Calculadora Transparente)* | `s-maxage=3600` · `static` | Público | `TopNavbar`, `Slider` magnético (`snapPoints`), `ChoiceGroup` (SPEI / Tarjeta / MP), `FeeBreakdown` (`SlotText`), `Details` (FAQ IVA 16% + PROFECO), `SiteFooter` | — |
| **`/promoters`**, **`/cashless`**, **`/staff-app`**, **`/presskit`** | `s-maxage=3600` · `static` | Público | `TopNavbar`, `FlowIn`, `SlotText`, `StepIndicator` (Onboarding Tier 1–3), `TrustTierBadge` (`card`), `QrActionCard` + `StoreBadge` (`BrandLogo staff`), `Details`, `SiteFooter` | — |
| **`/r/{code}`** *(Atribución RP)* | `302` Edge redirect | Público | Sin HTML: fija cookie `ev_rp={code}` (`30d`, `SameSite=Lax`) y redirige a `/e/{event_slug}?rp={code}` | — |
| **Error `404` / Offline** | `404` no-index | Público | `EmptyState` (`illustration="404"` o `"offline-retry"`) + `Button` primario | — |

---

## 2. `apps/web-studio` (`studio.eventos.now` — Promoter Studio Aislado)

- **Motion Mode:** **`Studio 0ms` (`<html data-motion="studio">` → `--ev-motion-scale: 0`)**. Toda transición de tabla, filtro, modal (`instant-kbd`) y tab responde sin retardo para edición intensiva por teclado.
- **Auth:** Sesión Better Auth + membresía en `organization_members` validada por middleware RBAC + PostgreSQL RLS.

| Ruta Studio | Roles RBAC | Primitivos `@eventos/ui` Compuestos |
| :--- | :--- | :--- |
| **`/onboarding`** | Usuario autenticado | `BrandLogo studio`, `StepIndicator` (3 pasos), `Input`, `PhoneInput`, `TrustTierBadge` (`card` Tiers 1–3), `Button` (`asyncState`), `Banner` |
| **`/`** *(Dashboard General)* | Todos los roles org | `NavRail` (`BrandLogo mark`), `StatCard` (con `Sparkline`), `DataTable` (órdenes recientes), `ActivityItem`, `TrustTierBadge` (`pill`), `PopoverMenu` (`translucent`) |
| **`/events`** y **`/events/new`** | `owner`, `admin` | `SearchBar`, `Tabs`, `DataTable` + `Pagination`, `Input` (`surfaceStyle="filled"`), `Textarea`, `FileDropzone` (*Flyer-to-Event* IA en Fase 3), `Calendar`, `TimeField`, `Select` (IANA timezone), `Switch` (`allow_mixed_cart`, waitlist, reventa), `SplitButton` (Publicar / Programar / Borrador) |
| **`/events/{id}/releases`** | `owner`, `admin` | `DataTable`, `Stepper`, `Input` (precio en MXN → `Cents`), `Switch` (`auto_advance`, `2x1`), `Dialog` (`instant-kbd`), `HoldConfirmButton` (pausar/cerrar fase) |
| **`/events/{id}/seat-map`** *(Fase 2)* | `owner`, `admin` | Editor visual Canvas/PixiJS lazy + barra de herramientas `Button` (`morph`), `Select`, `ChoiceGroup`, `Input` |
| **`/events/{id}/courtesies`** | `owner`, `admin`, `promoter_manager` | `Input`, `Textarea` (nota anfitrión), `FileDropzone` (CSV masivo), `DataTable`, `Button` (`asyncState`), `TicketPass` preview (`courtesy`) |
| **`/events/{id}/orders`** | `owner`, `admin`, `finance` | `SearchBar`, `FilterPanel`, `DataTable` + `Pagination`, `Dialog` (`danger-pop` + `HoldConfirmButton` para reembolsar y revocar QR), `Button` (exportar CSV / `ExportContainerDO`) |
| **`/events/{id}/rps`** | `owner`, `admin`, `promoter_manager` | `DataTable`, `CopyButton` (`/r/{code}`), `IconSwapButton`, `StatCard`, `Input` (comisión bps + cuota cortesías) |
| **`/events/{id}/checkin`** | `owner`, `admin`, `gate_supervisor` | `StatCard` en vivo (WSS), `Progress` (ocupación puerta), `DataTable` (`checkin_logs` + alertas duplicados), `QrActionCard` (QR de activación Staff) |
| **`/events/{id}/cashless`** *(Fase 3)* | `owner`, `admin`, `finance`, `gate_supervisor` | `StatCard` (recargas vs consumo vs remanente), `DataTable` (`cashless_ledger_entries`), `Slider` (tope offline), `HoldConfirmButton` (cierre anticipado) |
| **`/crm`** *(Fase 2)* | `owner`, `admin`, `promoter_manager` | `FilterPanel`, `DataTable`, `Banner` (LFPDPPP opt-in), `Textarea`, `Dialog` confirmación envío WhatsApp/Email |
| **`/finance`** & **`/settings/*`** | `owner`, `finance` *(step-up en pasarelas)* | `TrustTierBadge` (`card`), `Banner`, `Input` (Meta Pixel + CAPI token, TikTok token, RFC), `Switch`, `Details`, `Button` (descargar Kit de Marca & Venue Print Kit) |

---

## 3. `apps/mobile-staff` (`eventos.now Staff` — Expo React Native Offline-First)

- **Estética:** Misma polaridad **OLED puro `#000000`** (ahorro de batería en turnos de 8h en clubes oscuros) + **Signal Green `#00C853`** (válido), **Amber `#FBBF24`** (cortesía / re-ingreso), **Red `#FF5252`** (duplicado / revocado / inválido) + `Geist Mono` tabular + `<BrandLogo variant="staff" />`. Animaciones en UI thread con Reanimated (`animate-expo`).

| Pantalla | Scope Staff | Comportamiento y Regla Offline |
| :--- | :---: | :--- |
| **1. Activación de Evento** | Sin cuenta | Escanea QR de configuración del Studio o ingresa código de 6 chars → obtiene Staff JWT ligado a `event_id` y `scope`. |
| **2. Descarga de Manifiesto** | Todos | Descarga llave pública `Ed25519` + snapshot comprimido a `expo-sqlite` WAL (`<2s` para 20,000 boletos) con barra de progreso y badge `"Listo 100% Offline"`. |
| **3. Escáner de Puerta (`60 FPS`)** | `door_only`, `box_office` | `react-native-vision-camera` + verificación `Ed25519` `<3ms` + linterna táctil + flash pantalla completa (Verde/Ámbar/Rojo) + audio/haptics diferenciados + sync delta en segundo plano cada `3–5s`. |
| **4. Búsqueda Manual & Cortesías** | `door_only`, `box_office` | Búsqueda local FTS sobre `expo-sqlite` por nombre/email/serial para asistentes con batería agotada; registra `checkin_logs` igual que QR. |
| **5. POS Barra Cashless** *(Fase 3)* | `bar_cashless` | Grilla rápida de bebidas/productos → escaneo QR del boleto → débito atómico contra `CashlessEventDO` (`<20ms` MX) o contingencia offline acotada (`<= $300 MXN`, máx. `2` tx firmadas `device_sig`). |
| **6. Panel Supervisor en Vivo** | `gate_supervisor` | Aforo actual por fase/puerta, tasa de escaneo/min, alertas de intento de doble ingreso y estado de colas de sync de cada dispositivo. |
