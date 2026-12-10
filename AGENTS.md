# AGENTS.md — `eventos.now` (Mapa Operativo)

> **Regla de oro:** Este archivo es un **mapa (`<= 120` líneas), NO una enciclopedia**. Lee solo los documentos relevantes para tu *vertical slice* activo y el `AGENTS.md` local del paquete donde trabajes. Toda regla nueva debe convertirse en sensor mecánico (*Ratchet Rule*), no en más prosa aquí.

## 1. Arquitectura en 30 Segundos
- **Plataforma:** Boletera no custodia, descubrimiento local SEO, mapas en vivo y Cashless QR (`eventos.now`).
- **Stack:** 100% Cloudflare-Native TypeScript (`TanStack Start 1.0 GA` + `Hono` + `Two-Tier Sharded Durable Objects` + `Workflows/Queues/Containers` + `Dual Hyperdrive`) + `PostgreSQL 17/18 (Drizzle + RLS)` + `Better Auth` + `Meilisearch` + `Expo Staff App`.
- **Topología del monorepo (`pnpm` + Turborepo):**
  - `apps/web-storefront` (`eventos.now`, Edge libre MX, `App JS <= 60 KB / Total JS <= 145 KB`, `CSS <= 25 KB`, `HTML <= 45 KB` gzip, `--ev-motion-scale: 1`)
  - `apps/web-studio` (`studio.eventos.now`, aislado 100% del storefront, `data-motion="studio"` `0ms`)
  - `apps/api-core` (`api.eventos.now`, Hono + Better Auth + Stripe/MP + Dual Hyperdrive + Placement)
  - `apps/realtime-engine` (`InventoryCoordinatorDO`, `FanOutShardDO`, `CashlessEventDO` — **cero Postgres directo**)
  - `apps/workflows-worker` (Workflows idempotentes + Queue Consumers + Crons + `ExportContainerDO`)
  - `apps/mobile-staff` (Expo + `VisionCamera` + `expo-sqlite` WAL + `Ed25519`)
  - `packages/ticketing-domain` (100% puro sin I/O: centavos `Cents`, IVA `16%`, `Ed25519`, `UUIDv7`, schemas Zod)
  - `packages/db` (Drizzle + migraciones + RLS) · **`packages/ui` (✅ implementado):** `@eventos/ui` Brand v2.2.0 (`El Timbre`) + físicas `devand-ui` (`8.66 kB` gzip CSS core)

## 2. Mapa de Documentación (Leer Bajo Demanda)
- **Producto y requisitos (v2.0.0):** [`docs/prd/PRD-eventos-now.md`](./docs/prd/PRD-eventos-now.md)
- **Decisiones vinculantes (ADRs 001–012):** [`docs/adr/README.md`](./docs/adr/README.md)
- **Marca v2.2.0 y Criterio Visual:** [`DESIGN.md`](./DESIGN.md) · [`docs/brand/BRAND-IDENTITY.md`](./docs/brand/BRAND-IDENTITY.md)
- **Arquitectura, flujos y resiliencia:** [`docs/architecture/system-architecture.md`](./docs/architecture/system-architecture.md)
- **Contratos API, WebSocket y RPC:** [`docs/architecture/api-contracts.md`](./docs/architecture/api-contracts.md)
- **Mapa de Rutas y Composición `@eventos/ui`:** [`docs/architecture/frontend-routes-and-ui-map.md`](./docs/architecture/frontend-routes-and-ui-map.md)
- **Esquema PostgreSQL, RLS y SQLite DO:** [`docs/architecture/data-model-and-sql.md`](./docs/architecture/data-model-and-sql.md)
- **Seguridad, `Ed25519` y Compliance MX:** [`docs/architecture/security-and-compliance.md`](./docs/architecture/security-and-compliance.md)
- **Infraestructura Cloudflare y `wrangler.jsonc`:** [`docs/infrastructure/cloudflare-infrastructure.md`](./docs/infrastructure/cloudflare-infrastructure.md)
- **Sistema Agéntico, Harness y `feature_list.json`:** [`docs/engineering/agentic-engineering-system.md`](./docs/engineering/agentic-engineering-system.md) · [`feature_list.json`](./feature_list.json)
- **Arranque Sprint 0:** [`docs/infrastructure/runbook-sprint-0.md`](./docs/infrastructure/runbook-sprint-0.md)

## 3. Protocolos Obligatorios del Agente (ADR-011)
1. **Contexto mínimo:** Antes de editar, carga solo este archivo, el `AGENTS.md` local, el slice activo en `feature_list.json`, el ADR de ese dominio y su Golden Path.
2. **Laziness Protocol:** Aplica el **diff más pequeño posible** con sesgo hacia **borrar código innecesario**. Prohibido añadir abstracciones especulativas o refactors fuera de alcance.
3. **Attack the Premise:** Si **2 intentos consecutivos** de arreglar un fallo no funcionan, **DETENTE**, escribe la premisa compartida por ambos intentos y pruébala directamente antes de intentar un 3er cambio.
4. **Prove It Works (Runtime Verification-First):** *"Compila"* NO es Done. Debes ejecutar el código en runtime y adjuntar **Artefactos de Verificación** reales (salidas de tests/invariantes/DOs/RLS, screenshot/trace Playwright, delta `size-limit`).
5. **No-Cheating Rule (Prohibición absoluta):** Jamás uses `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `any`, `as unknown as`, `test.skip`, ni subas límites de `size-limit` ni marques `passes: true` en `feature_list.json` sin evidencia real ejecutada.
6. **Ratchet Rule:** Si descubres un bug repetible, agrega una barrera mecánica (tipo branded, constraint SQL, regla ESLint/dependency-cruiser o property test) en lugar de inflar este archivo.

## 4. Comandos Canónicos del Harness (Activos desde Sprint 0)
```bash
pnpm check:fast       # <10s: tsc + ESLint AST + dependency-cruiser + check:wrangler + unit tests
pnpm test:invariants  # <25s: fast-check (10k) + state-machine tests + vitest-pool-workers + RLS
pnpm dev:smoke        # <45s: bootstrap Postgres efímero + migraciones + wrangler dev + smoke HTTP/WSS
pnpm test:e2e         # <90s: Playwright E2E + axe-core WCAG 2.2 AA + size-limit + artefactos PR
pnpm run cf-typegen   # Regenerar tipos Env con wrangler types tras cambiar cualquier wrangler.jsonc
```

## 5. Invariantes Intocables de `eventos.now`
- Dinero siempre en enteros `Cents` (`BIGINT`), nunca `float`; `crypto.getRandomValues`/`randomUUID`, nunca `Math.random()`.
- Cero conexiones Hyperdrive/Postgres dentro de Durable Objects (`apps/realtime-engine`); cero `await` entre lectura/escritura atómica en DO; `blockConcurrencyWhile` solo en constructor.
- En Hyperdrive: mantener `prepare: true` en `postgres.js`; nunca usar `NOW()`/`CURRENT_TIMESTAMP` en `HYPERDRIVE_READ`.
- Todo `wrangler.jsonc` exige `compatibility_flags: ["nodejs_compat"]`, `observability.enabled: true`, `observability.traces.enabled: true` y cero secretos en `vars`.
- Storefront público (`apps/web-storefront`): jamás importar `web-studio` ni `@tanstack/react-table`; HTML SSR público siempre *zero-cookie* cacheable.
- Identidad v2.2.0 y `@eventos/ui` (ADR-012): Signal Green `#00C853` solo en `.now` y señales vivas (`<= 5%`), cero `#837dff`/`.corner-cut`, cero import monolítico de `devand-ui`, CSS core `< 15 KB gzip`, `blur <= 10px`, Dual Mode `--ev-motion-scale`.

## 6. Matriz de Autonomía y Riesgo por PR
- 🟢 **Tier Verde** *(docs, copy, tests extra, UI pura en `packages/ui`, limpieza `knip`)*: Automerge elegible con CI + artefactos verdes.
- 🟡 **Tier Amarillo** *(rutas Storefront/Studio, CRUD no financiero, búsqueda, CAPI, Canvas, UI Staff)*: Revisión humana por Artefactos en `<5 min`.
- 🔴 **Tier Rojo** *(dinero/IVA, Stripe/MP, webhooks, `Ed25519`, `Better Auth`/RBAC, migraciones SQL, RLS, `InventoryCoordinatorDO`, `CashlessEventDO`, Turnstile/Secrets)*: **Compuerta humana obligatoria + auditoría de diff + `test:invariants` verde + skill `security-audit`**.

## 7. Skills Obligatorias por Estación (Resumen)
> Catálogo oficial, curación de `emilkowalski/skills` y comandos de instalación selectiva en [`docs/engineering/agentic-engineering-system.md` §2.4](./docs/engineering/agentic-engineering-system.md#24-mapa-de-skills-obligatorias-y-recomendadas-por-paqueteestación).
- **`web-storefront`:** **`modern-web-guidance` (FIRST)**, `frameworks-on-cloudflare`, `web-perf`, `mobile-native`, `fix-layout-shift`, `gestures`, `break-ui`, `web-design-guidelines`.
- **`web-studio`:** **`modern-web-guidance` (FIRST)**, `frameworks-on-cloudflare`, `remove-animations`, `break-ui`, `web-design-guidelines`.
- **`packages/ui`:** **`modern-web-guidance` (FIRST)**, `emil-design-eng`, `learn-taste`, `pick-ui-library`, `ask-sonner`, `break-ui`.
- **`api-core` / `workflows-worker`:** `cloudflare`, `workers-best-practices`, `workers-development`, `turnstile-spin`, `cloudflare-email-service`.
- **`realtime-engine`:** `durable-objects`, `workers-best-practices` · **`packages/db`:** `supabase-postgres-best-practices`, `supabase` · **`mobile-staff`:** `animate-expo`.
- **Todo PR 🔴 Tier Rojo:** **`security-audit`**.
