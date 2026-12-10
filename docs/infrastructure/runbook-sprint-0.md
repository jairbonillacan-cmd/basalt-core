# Runbook de Arranque — Fase 0 / Sprint 0 (Semanas 1–2) — `eventos.now`

Esta guía convierte el PRD v2.0.0, los ADRs (`001–012`), [`DESIGN.md`](../../DESIGN.md), los [Contratos API](../architecture/api-contracts.md), el [Sistema de Ingeniería Agéntica](../engineering/agentic-engineering-system.md) y el Blueprint de Infraestructura en pasos concretos, ordenados y verificables para completar la **Fase 0** (partiendo de **`S0-000` ya completado y verificado** en `packages/ui`) y dejar el **Harness operativo + entorno `dev`/`staging` desplegado** listo para comenzar **Sprint 1 (MVP Vendible)**.

> **Principio rector ([ADR-011](../adr/ADR-011-agentic-engineering-and-harness.md)) — *Trust First, Then Parallel*:** Toda la Fase 0 se ejecuta con **1 solo agente en serie** supervisado por el fundador (*Cocina Michelin*). Queda estrictamente prohibido lanzar agentes en paralelo (`git worktrees`) hasta que los sensores mecánicos (`<10s`), los 5 Golden Paths y los Artefactos de Verificación en Runtime estén 100% verdes.

---

## 1. Prerrequisitos Bloqueantes (Negocio, Legal y Cuentas — Días 1–5)

| # | Trámite / Cuenta | Responsable | Criterio de Cierre |
| :-: | :--- | :--- | :--- |
| 1 | **Dictamen Fiscal SAT (`Art. 113-A LISR / 18-J LIVA`)** | Legal / Fiscalista MX | Memorando escrito confirmando arquitectura no custodia con Stripe Connect Direct Charges y Mercado Pago Split, más cláusulas base de Términos y Reembolsos. |
| 2 | **Dominio y Cuenta Cloudflare (Workers Paid `$5/mes`)** | DevOps / Founder | Dominio `eventos.now` delegado a DNS Cloudflare, SSL `Full (Strict)`, cuenta Workers Paid activa, API Token CI con menor privilegio. |
| 3 | **Stripe México + Stripe Connect Platform** | Finanzas / Backend | Cuenta plataforma en modo Test & Live solicitada, Direct Charges habilitado, Apple Pay domain verification planificada y método SPEI activado. |
| 4 | **Mercado Pago Developers México (Marketplace Split)** | Finanzas / Backend | Aplicación creada con OAuth redirect URIs (`staging` y `prod`), credenciales de prueba y webhook `x-signature` configurado. |
| 5 | **Apple Developer (`$99/año`) + Google Cloud / Wallet + Meta Business** | Mobile / Founder | Apple Sign-In Service ID + Pass Type ID solicitado; Google OAuth Client ID; Meta Business App lista para WhatsApp Cloud API y CAPI. |
| 6 | **Base de Datos PostgreSQL Staging** | Backend | Proyecto Supabase Pro / Neon (Fase 1) creado con dos usuarios SQL separados: `app_migrator` (DDL) y `app_runtime_role` (restringido por RLS). |

---

## 2. Secuencia Técnica de Bootstrapping del Monorepo (Días 3–10)

### Paso 1: Inicialización de Workspace (`pnpm` + `Turborepo`), Skills Curadas y Harness Mecánico (Sensores `<10s`)
1. Crear `pnpm-workspace.yaml` apuntando a `apps/*` y `packages/*`, más `turbo.json` con tareas `build`, `lint`, `typecheck`, `test`, `cf-typegen`.
2. **Instalar y verificar el catálogo oficial de Agent Skills (reproducible en cualquier máquina/agente):**
   Ejecutar la instalación selectiva definida en [`docs/engineering/agentic-engineering-system.md` §2.4](../engineering/agentic-engineering-system.md#24-mapa-de-skills-obligatorias-y-recomendadas-por-paqueteestación) (añadir `-g` si se instala a nivel usuario o mantener `skills-lock.json` en proyecto):
   ```bash
   npx skills add GoogleChrome/modern-web-guidance --skill modern-web-guidance -y
   npx skills add cloudflare/skills --skill cloudflare durable-objects workers-best-practices frameworks-on-cloudflare workers-development turnstile-spin cloudflare-email-service web-perf -y
   npx skills add cloudflare/security-audit-skill --skill security-audit -y
   npx skills add supabase-community/supabase-plugin --skill supabase supabase-postgres-best-practices -y
   npx skills add vercel-labs/agent-skills --skill web-design-guidelines -y
   npx skills add emilkowalski/skills --skill mobile-native fix-layout-shift gestures animate-expo break-ui emil-design-eng learn-taste remove-animations ask-sonner -y
   ```
   - **Verificación obligatoria:** Comprobar con `npx skills list --json` (o `-g`) que estén presentes las **`22` skills Core** (`1` MWG + `8` Cloudflare + `1` Security Audit + `2` Supabase/Postgres + `1` Vercel Web Design Guidelines + `9` Emil Kowalski) y ausentes las `6` descartadas (`write-swift`, `choreograph`, `find-animation-opportunities`, `apple-design`, `animation-vocabulary`, `ask-emil`), y validar que `npx -y modern-web-guidance@latest search "modal dialog light dismiss"` responda con resultados JSON válidos.
3. Verificar los artefactos del Harness ya presentes en la raíz y completar los locales:
   - Confirmar [`AGENTS.md`](../../AGENTS.md) raíz (`<= 120` líneas), [`DESIGN.md`](../../DESIGN.md), [`feature_list.json`](../../feature_list.json) (`S0-000` ya en `passes: true`), [`progress.log`](../../progress.log) y [`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md).
   - Confirmar [`packages/ui/AGENTS.md`](../../packages/ui/AGENTS.md) y crear `AGENTS.md` local (`<= 60` líneas, usando [plantilla](../engineering/templates/AGENTS-package.template.md) con su sección `## Skills Obligatorias`) dentro de cada app y paquete nuevo (`apps/*`, `packages/ticketing-domain`, `packages/db`, `packages/config`).
4. Configurar `packages/config` + `scripts/` implementando **todos los sensores mecánicos obligatorios de [ADR-011](../adr/ADR-011-agentic-engineering-and-harness.md)**:
   - TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, prohibición de `any` / `@ts-ignore` / `as unknown as`.
   - **`dependency-cruiser`**: bloquea `web-studio`/`@tanstack/react-table` en `web-storefront`; bloquea `packages/db`/`postgres`/`drizzle-orm` en `apps/realtime-engine`; exige `packages/ticketing-domain` 100% puro sin I/O; bloquea dependencias circulares y cross-app.
   - **Reglas ESLint AST custom**: prohíben `Math.random()` en dominio/seguridad, operaciones `float` en `money*`, `blockConcurrencyWhile()` fuera del `constructor` de DOs, `prepare: false` en Hyperdrive, `NOW()`/`CURRENT_TIMESTAMP` en `HYPERDRIVE_READ`, `interface Env` manual y `console.log` no estructurado.
   - **`scripts/check-wrangler-configs.mjs`**: valida en todos los `wrangler.jsonc` `nodejs_compat`, `observability.enabled === true`, `observability.traces.enabled === true`, cero secretos en `vars`, `new_sqlite_classes` en DOs y cero drift con `wrangler types`.
   - **`size-limit`** (`web-storefront`: `JS <= 60 KB`, `CSS <= 25 KB`, `HTML <= 45 KB` gzip), **`knip`** (código muerto) y **`gitleaks`**.
   - Registrar los 4 comandos raíz canónicos en `package.json`: `pnpm check:fast` (`<10s`), `pnpm test:invariants` (`<25s`), `pnpm dev:smoke` (`<45s`) y `pnpm test:e2e` (`<90s`).

### Paso 2: Golden Path GP-1 — Dominio Puro Financiero y Criptográfico (`packages/ticketing-domain`)
1. Implementar y probar al **100% de cobertura** (unitarios + `10,000` iteraciones `fast-check`):
   - `money.ts`: tipo branded `Cents`, cálculo determinista en `BIGINT` centavos (`ticket`, `table`, `free`, `2x1`, descuentos, IVA `16%`, `buyer`/`organizer`/`split`, tarjeta vs SPEI).
   - `qr-crypto.ts`: formato compacto `v1`, firma y verificación **`Ed25519`** usando WebCrypto estándar (verificado tanto en `workerd` como en Node/Expo).
   - `ids.ts`: generador `UUIDv7` ordenable.
   - `slugs.ts`: validador regex + lista reservada de rutas (`/fees`, `/promoters`, `/login`, `/api`, `/o`, `/e`, `/r`, `/studio`, etc.).

### Paso 3: Esquema de Base de Datos y RLS (`packages/db`)
1. Traducir el DDL de [data-model-and-sql.md](../architecture/data-model-and-sql.md) a esquemas Drizzle + migraciones SQL explícitas.
2. Levantar Postgres 17 local vía Docker Compose y ejecutar migraciones + suite de pruebas automatizadas verificando:
   - Violación de `CHECK (sold_count + held_count <= capacity)` bloqueada por Postgres.
   - Doble inserción en `uniq_active_seat_lock` y `UNIQUE NULLS NOT DISTINCT` en mesas VIP rechazadas con código `23505`.
   - Aislamiento RLS cross-tenant (`orgA` recibe `0` filas de `orgB` en `events`, `orders`, `tickets`, `payment_accounts`, `cashless_wallets`, `audit_logs`).

### Paso 4: Provisión Cloudflare (`staging`) y Golden Paths GP-2, GP-3, GP-4
1. Crear recursos Cloudflare vía CLI / Terraform:
   - R2 buckets: `eventos-media-staging`, `eventos-private-docs-staging`.
   - Queues + DLQs: `eventos-payment-webhooks`, `eventos-cashless-ledger`, `eventos-search-index`, `eventos-waitlist-notify`.
   - **Dos** Hyperdrive configs hacia Postgres `staging`: `HYPERDRIVE_READ` (cache ON) y `HYPERDRIVE_WRITE` (cache OFF).
   - Cloudflare Email Service onboarding de `eventos.now` (`SPF`/`DKIM`/`DMARC`).
   - Turnstile widget para `staging.eventos.now` (y widget separado para `localhost`/`127.0.0.1` en dev).
   - Secrets Store `staging` con `ED25519_MASTER_KEK` (32 bytes aleatorios), Stripe Test y MP Test (y secretos locales equivalentes en dev).
2. Generar los 5 esqueletos de Workers con sus `wrangler.jsonc` (plantilla canónica de [cloudflare-infrastructure.md](./cloudflare-infrastructure.md)), implementar los **Golden Paths GP-2** (`api-core` Hono+Zod+RLS), **GP-3** (`InventoryCoordinatorDO` + `FanOutShardDO`) y **GP-4** (`OrderFulfillmentWorkflow` idempotente), y ejecutar `wrangler types` en cada Worker.
3. Verificar en tests locales con **`@cloudflare/vitest-pool-workers`** + Model-Based Testing (`fast-check.commands`) que:
   - `InventoryCoordinatorDO` mantiene `sold + held <= capacity` bajo 100 llamadas concurrentes y secuencias aleatorias de holds/expiraciones/reembolsos, y libera holds al dispararse `alarm()`.
   - `FanOutShardDO` hiberna WebSockets y restaura estado vía `deserializeAttachment()`.

### Paso 5: Integración de `@eventos/ui` (`S0-000` ✅) y Golden Path GP-5 (`apps/web-storefront` + `apps/web-studio`)
1. **Base UI ya completada y verificada (`S0-000` ✅):** [`packages/ui`](../../packages/ui/AGENTS.md) ya implementa los `60` primitivos atómicos con Identidad Oficial v2.2.0 (`El Timbre` + Signal Green `#00C853` + `Unbounded`/`DM Sans`/`Geist Mono` + 7 lockups `BrandLogo` + `TrustTierBadge` + 4 `EmptyState` SVG + 5 sellos `TicketPass` + port quirúrgico `devand-ui` + Dual Mode `--ev-motion-scale`, `29/29` tests verdes, CSS core `8.66 kB` gzip).
2. Scaffolding de `apps/web-storefront` (`--ev-motion-scale: 1`) y `apps/web-studio` (`<html data-motion="studio">` `0ms`) con **TanStack Start 1.0 GA + `@cloudflare/vite-plugin` + Tailwind CSS v4**, consumiendo `@eventos/ui` directamente.
3. Implementar la ruta canónica `/fees` (GP-5) con Outer + Cached Inner Entrypoint de **Workers Cache**, verificar `size-limit` (`JS <= 60 KB`, `CSS <= 25 KB`, `HTML <= 45 KB` gzip), Playwright E2E + `axe-core` WCAG 2.2 AA y el comando determinista `pnpm dev:smoke`.

---

## 3. Checklist "Definition of Ready" para Arrancar Sprint 1 (y Compuerta de Paralelismo)

### Gate A — Obligatorio antes de iniciar Sprint 1 (1 Agente en Serie)
- [x] **`S0-000` (`@eventos/ui` v2.2.0):** `60` primitivos, Marca v2.2.0, físicas `devand-ui`, `29/29` tests, CSS core `8.66 kB` gzip (`< 15 KB`) y verificación browser desktop/móvil 0 errores.
- [ ] Dictamen fiscal SAT Fase 0 recibido y validado.
- [ ] Harness mecánico 100% operativo: `pnpm check:fast` corre en **`< 10s`** (tsc, ESLint AST custom, `dependency-cruiser`, `check:wrangler`, `wrangler types`, `gitleaks`).
- [ ] Catálogo oficial de **`22` skills Core** instalado selectivamente y verificado (`npx skills list --json` + `npx -y modern-web-guidance@latest search`), con `## Skills Obligatorias` declarado en cada `AGENTS.md` local.
- [ ] `AGENTS.md` raíz (`<= 120` líneas), `DESIGN.md`, `AGENTS.md` locales, `feature_list.json` (`S0-000` a `S0-005` con `passes: true`) y `.github/PULL_REQUEST_TEMPLATE.md` activos.
- [ ] Los **5 Golden Paths (`GP-1` a `GP-5`)** implementados y usados como plantilla única del monorepo.
- [ ] `pnpm test:invariants` verde: `100%` branch coverage + `10,000` casos `fast-check` en `money.ts`/`Ed25519`, Model-Based Tests de DOs/holds/locks, y suite RLS cross-tenant en Postgres 17 efímero.
- [ ] `pnpm dev:smoke` y `pnpm test:e2e` verdes generando Artefactos de Verificación (screenshots, Playwright trace, `axe-core`, `size-limit`).
- [ ] Los 5 Workers desplegando en `staging` vía GitHub Actions en `<60s` con Workers Logs + Traces visibles en Cloudflare.
- [ ] `apps/mobile-staff` compilando build de desarrollo Expo (`expo-dev-client`) con `VisionCamera` y `expo-sqlite` en iOS y Android físicos.

### Gate B — Obligatorio antes de escalar a Agentes en Paralelo (`git worktrees`)
- [ ] `>= 15` *vertical slices* consecutivos de Fase 1 cerrados en serie con Artefactos de Verificación reales.
- [ ] Tasa de reversión (`revert rate`) `< 5%` y `0` violaciones silenciadas del Harness (*No-Cheating Rule*).
- [ ] Worktrees locales probados con aislamiento de puertos y esquemas Postgres independientes por rama.
