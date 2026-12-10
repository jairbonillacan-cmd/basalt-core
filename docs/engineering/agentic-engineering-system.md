# Sistema de Ingeniería Agéntica y Harness Engineering — `eventos.now`

**Versión:** `1.0.0` · **Fecha:** 2026-12-09  
**Fundamento:** [ADR-011](../adr/ADR-011-agentic-engineering-and-harness.md) · Filosofía de Lauren Tan (`@poteto`: *Trust First, Then Parallel*, *The Loop Comes Before the Factory*, *Cocina Michelin*, *Ratchet Rule*, `pstack`) + Harness Engineering (`Agent = Model + Harness: Guides + Sensors`).

---

## 1. Arquitectura del Harness (`Guides + Sensors`)

En ingeniería agéntica, **el modelo es un commodity y el Harness es la ventaja competitiva**. El sistema operativo del repositorio de `eventos.now` se organiza en dos planos complementarios que envuelven a cualquier agente (Antigravity, Claude Code, Codex, Cursor):

```mermaid
flowchart TB
  Founder["Fundador / Arquitecto (Head Chef)\nPRD + ADRs + feature_list.json + Expo Pass"]

  subgraph Guides["GUIDES (Controles Feedforward — Antes de actuar)"]
    RootAgents["AGENTS.md raiz (Mapa <=120 lineas)"]
    PkgAgents["AGENTS.md locales por app/paquete\n(Progressive Disclosure + Skills)"]
    SkillsMap["Skills Curadas por Estacion\n(MWG + Cloudflare + Postgres + Emil)"]
    Golden["Golden Paths\n(5 modulos canonicos de referencia)"]
    Manifest["feature_list.json + progress.log\n(Estado durable entre sesiones)"]
  end

  subgraph Loop["BUCLE DE EJECUCION (1 Agente -> Worktrees Paralelos)"]
    Agent["Agente en Worktree Aislado\n(Vertical Slice + Laziness + Attack Premise)"]
  end

  subgraph Sensors["SENSORS (Controles Feedback — Despues de actuar)"]
    Fast["Sensores Estaticos (<10s)\ndependency-cruiser + ESLint AST + wrangler check + tsc"]
    Formal["Verificacion Formal e Invariantes\nfast-check (10k) + State Machine / TLA+"]
    Runtime["Sensores de Runtime Reales\nvitest-pool-workers + Postgres RLS + Playwright E2E + size-limit"]
  end

  subgraph Review["REVISION ESCALABLE Y ANTI-ENTROPIA"]
    Artifacts["Artefactos de Verificacion (PR Template)\nTiers: Verde / Amarillo / Rojo"]
    GC["Garbage Collection Agentico Semanal\nknip + Golden Path Drift + Cleanup PRs"]
  end

  Founder --> Guides
  Guides --> Agent
  Agent --> Sensors
  Sensors -->|"Fallo -> Auto-correccion (max 2 intentos antes de Attack the Premise)"| Agent
  Sensors -->|"Verde + Evidencia Runtime"| Artifacts
  Artifacts -->|"Error nuevo -> Ratchet Rule (nuevo sensor/tipo)"| Sensors
  Artifacts -->|"Tier Verde automerge / Amarillo-Rojo fundador"| Founder
  GC -->|"Mantiene codebase limpio"| Guides
```

---

## 2. Guides (Controles Feedforward y Gestión de Contexto)

### 2.1 `AGENTS.md` Jerárquico: Mapa, Nunca Enciclopedia
Siguiendo la lección empírica de Harness Engineering, un único archivo monolítico de instrucciones degrada la atención del LLM y se pudre en semanas. En `eventos.now` aplicamos **revelación progresiva (*progressive disclosure*)**:

| Nivel | Ubicación | Presupuesto Máximo | Contenido Permitido |
| :--- | :--- | :---: | :--- |
| **Nivel 0 (Raíz)** | [`AGENTS.md`](../../AGENTS.md) | **`<= 120` líneas** | Mapa del monorepo, comandos exactos (`check:fast`, `dev:smoke`, `test:all`), protocolos no negociables (`Laziness`, `Attack the Premise`, `No-Cheating`, `Prove It Works`), tabla de Tiers de Riesgo y punteros a `docs/`. |
| **Nivel 1 (Por App/Paquete)** | `apps/*/AGENTS.md` y `packages/*/AGENTS.md` | **`<= 60` líneas c/u** | Invariantes locales exclusivos de esa estación (ej. en `apps/realtime-engine/AGENTS.md`: reglas SQLite DO, cero `await` atómico, cero Hyperdrive; en `packages/ticketing-domain/AGENTS.md`: cero I/O, branded `Cents`), Golden Path local y comando de test de esa carpeta. Ver [plantilla](./templates/AGENTS-package.template.md). |
| **Nivel 2 (Referencia Profunda)** | `docs/prd/`, `docs/adr/`, `docs/architecture/`, `docs/infrastructure/` | Sin límite (leído solo bajo demanda) | Especificación completa, DDL SQL, diagramas de secuencia, Threat Model, plantillas `wrangler.jsonc`. El agente lee solo el documento relevante para su *vertical slice*. |

**Contrato de Contexto Mínimo por Tarea:** Antes de editar código, un agente carga únicamente: (1) `AGENTS.md` raíz, (2) el `AGENTS.md` de la app/paquete objetivo, (3) la entrada de su slice en `feature_list.json`, (4) el ADR específico de ese dominio y (5) el Golden Path correspondiente. Nunca lee el repositorio entero ni ADRs no relacionados.

### 2.2 Los 5 Golden Paths Canónicos (Creados en Sprint 0)
Los agentes imitan estadísticamente los patrones que ven en el código existente. Por eso, antes de producir features en masa, creamos en Sprint 0 **5 módulos de referencia canónicos** impecables, documentados y cubiertos al 100% por sensores:

| # | Golden Path | Ubicación Futura | Qué Enseña por Ejemplo |
| :-: | :--- | :--- | :--- |
| **GP-1** | **Dominio Puro Financiero** | `packages/ticketing-domain/src/money.ts` + `money.prop.test.ts` | Branded type `Cents`, redondeo entero *half-up*, cálculo IVA `16%`, cero I/O, `10,000` casos `fast-check`. |
| **GP-2** | **Endpoint API + Zod + RLS** | `apps/api-core/src/routes/v1/health-and-fees.ts` + `*.rls.test.ts` | Hono + `@hono/zod-openapi`, middleware `withRlsTx` (`SET LOCAL`), logger JSON estructurado sin PII, uso correcto de `HYPERDRIVE_READ` vs `HYPERDRIVE_WRITE`. |
| **GP-3** | **Durable Object SQLite + Alarm + Hibernation** | `apps/realtime-engine/src/inventory-coordinator.do.ts` + `*.do.test.ts` | Constructor con `blockConcurrencyWhile` solo para DDL, `sql.exec` síncrono sin `await`, `setAlarm` único por `MIN(expires_at)`, RPC tipado y test con `@cloudflare/vitest-pool-workers`. |
| **GP-4** | **Workflow Idempotente** | `apps/workflows-worker/src/workflows/order-fulfillment.ts` | `step.do` determinista e idempotente (`ON CONFLICT DO NOTHING` / `idempotency_key`), retorno liviano sin blobs grandes, manejo de DLQ. |
| **GP-5** | **Ruta Storefront SSR Cacheada** | `apps/web-storefront/src/routes/fees.tsx` + `*.spec.ts` | TanStack Start 1.0, Outer/Inner Workers Cache con `Cache-Tag`, tokens OKLCH de `packages/ui`, cero importación de Studio, prueba Playwright + `axe-core` + `size-limit`. |

### 2.3 Estado Durable entre Sesiones (`feature_list.json` + `progress.log`) y Paralelismo con `git worktrees`
Para evitar que nuevas sesiones de agentes pierdan memoria, dupliquen trabajo o reescriban especificaciones:
- **`feature_list.json`** (activo en la raíz: [`feature_list.json`](../../feature_list.json); plantilla base en [`templates/feature_list.template.json`](./templates/feature_list.template.json)): inventario estructurado de `29` *vertical slices* atómicos (`S0-000` a `F3-004`). Cada entrada define `id`, `phase`, `rf_ref`, `risk_tier` (`green` | `yellow` | `red`), `title`, `owned_paths`, `depends_on`, `verification_command`, `artifacts_required` y `passes` (`false` → `true`).
  - **Regla de inmutabilidad:** Los agentes **nunca** borran ni editan los criterios de aceptación de `feature_list.json`; solo cambian `passes` de `false` a `true` tras ejecutar `verification_command` con salida exitosa y adjuntar el artefacto.
- **`progress.log`** (append-only, máx. 5 líneas por sesión): registra fecha, slice trabajado, commit SHA, artefacto verificado y siguiente bloqueante para handoff instantáneo entre sesiones.
- **Paralelismo Seguro con `git worktrees` (a partir de Fase 1 Tardía):**
  - Cada agente paralelo trabaja en su propio worktree (`git worktree add ../eventos-wt-<slice> -b feat/<slice>`) con su propio puerto local (`PORT_OFFSET`) y esquema/BD Postgres efímero (`eventos_dev_<slice>`).
  - **Regla anti-colisión:** Dos agentes paralelos **nunca** reciben slices con intersección en `owned_paths` (p. ej. si Agente A modifica `packages/db/src/schema/`, ningún otro agente toca migraciones hasta que Agente A haga merge).

### 2.4 Mapa de Skills Obligatorias y Recomendadas por Paquete/Estación

Las **Agent Skills** actúan como *Guides* especializados de dominio que actualizan al modelo sobre APIs web/cloud modernas y criterios de diseño/seguridad más allá de sus pesos de entrenamiento. Para proteger el presupuesto de ventana de contexto y nuestro techo de **`<= 60 KB` JS gzip** en Storefront, **no instalamos repositorios completos a ciegas**: usamos instalación selectiva (`--skill`) y activación por estación declarada en cada `AGENTS.md` local.

#### 2.4.1 Fuentes Oficiales y Comandos Exactos de Instalación Selectiva (Reproducibles)

| # | Fuente / Proveedor | Repositorio Oficial | Skills Adoptadas | Comando Exacto de Instalación Selectiva (`npx skills`) |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Google Modern Web Guidance** | [`GoogleChrome/modern-web-guidance`](https://github.com/GoogleChrome/modern-web-guidance) | `modern-web-guidance` *(excluye `chrome-extensions`)* | `npx skills add GoogleChrome/modern-web-guidance --skill modern-web-guidance -y` |
| 2 | **Cloudflare Skills** | [`cloudflare/skills`](https://github.com/cloudflare/skills) | `cloudflare`, `durable-objects`, `workers-best-practices`, `frameworks-on-cloudflare`, `workers-development`, `turnstile-spin`, `cloudflare-email-service`, `web-perf` *(8 de 25)* | `npx skills add cloudflare/skills --skill cloudflare durable-objects workers-best-practices frameworks-on-cloudflare workers-development turnstile-spin cloudflare-email-service web-perf -y` |
| 3 | **Cloudflare Security Audit** | [`cloudflare/security-audit-skill`](https://github.com/cloudflare/security-audit-skill) | `security-audit` | `npx skills add cloudflare/security-audit-skill --skill security-audit -y` |
| 4 | **Supabase & Postgres Best Practices** | [`supabase-community/supabase-plugin`](https://github.com/supabase-community/supabase-plugin) | `supabase`, `supabase-postgres-best-practices` | `npx skills add supabase-community/supabase-plugin --skill supabase supabase-postgres-best-practices -y` *(o `npx plugins add supabase-community/supabase-plugin` si se requiere además el MCP server)* |
| 5 | **Web Design Guidelines (Vercel Labs)** | [`vercel-labs/agent-skills`](https://github.com/vercel-labs/agent-skills) | `web-design-guidelines` *(1 de 9; excluye skills de Vercel/Next.js)* | `npx skills add vercel-labs/agent-skills --skill web-design-guidelines -y` |
| 6 | **Emil Kowalski Skills** | [`emilkowalski/skills`](https://github.com/emilkowalski/skills) | **9 Core** + **6 Situacionales** *(ver curación completa de las 22 skills abajo)* | **Core:** `npx skills add emilkowalski/skills --skill mobile-native fix-layout-shift gestures animate-expo break-ui emil-design-eng learn-taste remove-animations ask-sonner -y` |

> **Reproducibilidad en cualquier máquina o agente:** Ejecuta el bloque completo con `-g` (instalación global de usuario) o sin `-g` (nivel proyecto con `skills-lock.json` restaurable mediante `npx skills install --frozen-lockfile`). Para actualizar guías periódicamente (ej. nuevos baselines de `modern-web-guidance`), ejecuta `npx skills update`. En Windows usa `npx.cmd` o `pnpx`.

```bash
# Bootstrap reproducible del catálogo Core de eventos.now (añade -g para ámbito global)
npx skills add GoogleChrome/modern-web-guidance --skill modern-web-guidance -y
npx skills add cloudflare/skills --skill cloudflare durable-objects workers-best-practices frameworks-on-cloudflare workers-development turnstile-spin cloudflare-email-service web-perf -y
npx skills add cloudflare/security-audit-skill --skill security-audit -y
npx skills add supabase-community/supabase-plugin --skill supabase supabase-postgres-best-practices -y
npx skills add vercel-labs/agent-skills --skill web-design-guidelines -y
npx skills add emilkowalski/skills --skill mobile-native fix-layout-shift gestures animate-expo break-ui emil-design-eng learn-taste remove-animations ask-sonner -y

# Verificación mecánica de instalación y CLI de Modern Web Guidance
npx skills list --json
npx -y modern-web-guidance@latest search "modal dialog light dismiss"
```

#### 2.4.2 Curación Explícita de `emilkowalski/skills` (Protección de Contexto y Presupuesto `<60 KB` JS)

El repositorio oficial `emilkowalski/skills` publica **22 skills**. Para evitar ruido de contexto y sobre-animación que degrade conversión o peso JS, las clasificamos en tres niveles vinculantes:

| Categoría | Skills Exactas | Criterio Arquitectónico en `eventos.now` |
| :--- | :--- | :--- |
| **Core Obligatorias (`9`)** *(instaladas por defecto)* | `mobile-native`, `fix-layout-shift`, `gestures`, `animate-expo`, `break-ui`, `emil-design-eng`, `learn-taste`, `remove-animations`, `ask-sonner` *(cuando/si se adopte Sonner)* | Resuelven dolores reales de conversión y fiabilidad: ergonomía táctil móvil en Instagram/WhatsApp (`mobile-native`, `gestures`), `CLS = 0.00` (`fix-layout-shift`), QA contra datos extremos (`break-ui`), fluidez en Expo Staff (`animate-expo`), disciplina anti-bloat en `web-studio` (`remove-animations`), pulido de primitivos (`emil-design-eng`) y captura de criterio visual en `DESIGN.md`/lint alineada con nuestra **Ratchet Rule / Lauren Tan** (`learn-taste`). |
| **Situacionales — Bajo Demanda (`6` + `1` QA)** *(instalar/invocar solo cuando la tarea lo pida)* | `pick-ui-library`, `prototype`, `animate`, `animation-performance`, `review-animations`, `improve-animations` *(+ `interrupt-ui` opcional en QA de cancelaciones rápidas mid-animación)* | Alto valor puntual al elegir una librería de primitivos (`pick-ui-library`), explorar variantes divergentes (`prototype`), diseñar/depurar una transición puntual (`animate`, `animation-performance`) o auditar craft de movimiento (`review-animations`, `improve-animations`). Comando bajo demanda: `npx skills add emilkowalski/skills --skill pick-ui-library prototype animate animation-performance review-animations improve-animations -y`. |
| **Descartadas Explícitamente (`6`)** *(prohibido instalar en el perfil base)* | `write-swift`, `choreograph`, `find-animation-opportunities`, `apple-design`, `animation-vocabulary`, `ask-emil` | **`write-swift`**: sin código Swift nativo (app Staff usa Expo/RN). **`choreograph`** y **`find-animation-opportunities`**: incentivan secuencias decorativas que inflan JS (`>60 KB`) y ralentizan el checkout. **`apple-design`**: solapa con `emil-design-eng`/`mobile-native` y sesga hacia translucidez Apple en lugar de nuestra identidad *OLED Tactile Ticket Stub*. **`animation-vocabulary`**: glosario pedagógico que consume tokens sin producir sensores ni código. **`ask-emil`**: router redundante frente a este mapa por estación. |

#### 2.4.3 Mapeo Obligatorio por Paquete / Estación (*Cocina Michelin*)

| Estación / Alcance | Ejecutar PRIMERO | Skills Core Obligatorias | Situacionales (Bajo Demanda) |
| :--- | :--- | :--- | :--- |
| **`apps/web-storefront`** | **`modern-web-guidance`** *(obligatorio FIRST en toda tarea HTML/CSS/DOM/React)* | `frameworks-on-cloudflare`, `web-perf`, `mobile-native`, `fix-layout-shift`, `gestures`, `break-ui`, `web-design-guidelines` | `animate`, `animation-performance`, `review-animations`, `improve-animations` |
| **`apps/web-studio`** | **`modern-web-guidance`** *(FIRST)* | `frameworks-on-cloudflare`, `remove-animations`, `break-ui`, `web-design-guidelines` | `pick-ui-library`, `prototype` |
| **`packages/ui`** | **`modern-web-guidance`** *(FIRST)* | `emil-design-eng`, `learn-taste`, `pick-ui-library`, `ask-sonner` *(si aplica Sonner)*, `break-ui` | `prototype`, `animate`, `animation-performance`, `review-animations`, `improve-animations` |
| **`apps/api-core`, `apps/workflows-worker`** | **`workers-best-practices`** | `cloudflare`, `workers-best-practices`, `workers-development`, `turnstile-spin`, `cloudflare-email-service` | `security-audit` *(obligatoria en Tier Rojo)* |
| **`apps/realtime-engine`** | **`durable-objects`** | `durable-objects`, `workers-best-practices` | `security-audit` *(obligatoria en Tier Rojo)* |
| **`packages/db`** | **`supabase-postgres-best-practices`** | `supabase-postgres-best-practices`, `supabase` | `security-audit` *(obligatoria en migraciones/RLS)* |
| **`apps/mobile-staff`** | **`animate-expo`** | `animate-expo` | `break-ui` |
| **Todo PR 🔴 Tier Rojo** *(dinero/IVA, Stripe/MP, webhooks, `Ed25519`, Auth/RBAC, migraciones/RLS, DOs inventario/cashless, Turnstile/Secrets)* | **`security-audit`** | **`security-audit`** *(compuerta obligatoria adicional a las skills de la estación)* | — |

> **Regla operativa `modern-web-guidance`:** En `apps/web-storefront`, `apps/web-studio` y `packages/ui`, antes de escribir código HTML/CSS/DOM o agregar librerías cliente, el agente debe ejecutar `npx -y modern-web-guidance@latest search "<2-5 word query>"` y `retrieve "<id>"` para validar el estándar vigente de la plataforma web (dialogs/popovers, autofill/forms, View Transitions, CWV, WCAG 2.2, Passkeys, Temporal).

---

## 3. Fitness Functions Arquitectónicas y Sensores Mecánicos (`eventos.now`)

Todos los anti-patrones documentados en [system-architecture.md](../architecture/system-architecture.md), [`DESIGN.md`](../../DESIGN.md) y los ADRs 001–012 se traducen en **sensores ejecutables obligatorios**:

### 3.1 Grafo de Dependencias Automatizado (`dependency-cruiser`)

| Regla (`severity: error`) | Origen (`from`) | Destino Prohibido (`to`) | ADR Protegido |
| :--- | :--- | :--- | :---: |
| `no-studio-in-storefront` | `apps/web-storefront` | `apps/web-studio`, `@tanstack/react-table` | ADR-002 |
| `no-db-or-hyperdrive-in-do` | `apps/realtime-engine` | `packages/db`, `postgres`, `drizzle-orm` | ADR-003, ADR-004 |
| `pure-ticketing-domain` | `packages/ticketing-domain` | `apps/*`, `packages/db`, `packages/ui`, `node:fs`, `postgres`, `stripe` | ADR-001, ADR-005 |
| `no-circular-deps` | `apps/*`, `packages/*` | Cualquier ciclo de imports | General |
| `no-cross-app-imports` | `apps/([^/]+)` | `apps/(?!\1)` *(apps solo se comunican vía Service Bindings o `packages/*`)* | ADR-002 |

### 3.2 Reglas ESLint AST y Scripts de Auditoría Personalizados

| Sensor | Qué Detecta y Bloquea Mecánicamente | ADR Protegido |
| :--- | :--- | :---: |
| `no-math-random-in-critical` | `Math.random()` en `packages/ticketing-domain`, `apps/api-core`, `apps/realtime-engine` (obliga `crypto.getRandomValues` / `crypto.randomUUID`). | ADR-010 |
| `no-float-money-ops` | Operaciones aritméticas no enteras o `parseFloat` dentro de `packages/ticketing-domain/src/money*` (exige tipo branded `Cents` / `BigInt`). | ADR-001, ADR-005 |
| `no-do-block-concurrency-outside-ctor` | Llamadas a `blockConcurrencyWhile(...)` fuera del `constructor` en archivos `*.do.ts`. | ADR-004 |
| `no-hyperdrive-prepare-false` | Propiedad `prepare: false` en inicializaciones de cliente `postgres(...)`. | ADR-003 |
| `no-volatile-sql-in-hyperdrive-read` | Cadenas SQL con `NOW()`, `CURRENT_TIMESTAMP`, `CURRENT_DATE`, `RANDOM()` en módulos que consumen `HYPERDRIVE_READ`. | ADR-003 |
| `no-manual-env-interface` | Declaración `interface Env` o `type Env =` manual en `apps/*` (obliga `wrangler types`). | ADR-002, ADR-010 |
| `no-unstructured-console` | `console.log` / `console.error` que no usen el logger JSON estructurado (`logger.info`/`logger.error` con redactor PII). | ADR-010 |
| `no-type-escape-hatches` | `any`, `@ts-ignore`, `@ts-expect-error`, `as unknown as`, `eslint-disable` sin ticket de excepción. | ADR-011 |
| `scripts/check-wrangler-configs.mjs` | Verifica en todos los `apps/*/wrangler.jsonc`: `compatibility_date`, `compatibility_flags` incluye `"nodejs_compat"`, `observability.enabled === true`, `observability.traces.enabled === true`, cero secretos en `vars`, `new_sqlite_classes` en DOs y `wrangler types` sin drift (`git diff`). | ADR-010 |
| `size-limit` | Falla CI si `apps/web-storefront` excede **`60 KB` JS gzip**, **`25 KB` CSS gzip** o **`45 KB` HTML SSR gzip**, o si `@eventos/ui` CSS core supera **`15 KB` gzip**. | ADR-002, ADR-012, PRD |
| `brand-and-motion-lint` | Bloquea `#837dff`, `.corner-cut`, `transition: all`, `blur() > 10px`, imports monolíticos de `devand-ui` (`styles.css`/`reset.css`/`themes-data.js`) y `framer-motion`/`gsap` en `packages/ui` y `apps/web-storefront`. | ADR-012, `DESIGN.md` |

### 3.3 Verificación Formal y Exhaustiva de Invariantes Críticos
Para el corazón financiero y de concurrencia de `eventos.now`, los tests de ejemplo tradicionales no bastan. Aplicamos **dos niveles de rigor formal**:

1. **Property-Based Testing (`fast-check`, `>= 10,000` ejecuciones en CI, `1,000` en local):**
   - **Conservación monetaria:** Para cualquier carrito mixto (general + mesa + cortesía + 2x1 + cupón + `fee_bearer` `buyer|organizer|split` + método `card|spei|mp`), `buyer_total_cents === organizer_net_cents + platform_fee_cents + platform_vat_cents + gateway_fee_cents + gateway_vat_cents` al centavo exacto, todo entero `>= 0` y sin `NaN`/`Infinity`.
   - **Round-trip criptográfico `Ed25519`:** Cualquier ticket generado firma y verifica en `<3ms`; mutar 1 solo bit de `ticket_id`, `event_short_id`, `nonce` o `sig` provoca rechazo `100%` de las veces.
   - **Normalización de slugs:** Ningún slug aceptado colisiona con rutas reservadas ni viola `^[a-z0-9]+(?:-[a-z0-9]+)*$`.

2. **Model-Based Testing / Verificación de Máquinas de Estados (estilo TLA+ ligero con `fast-check.commands` + especificación formal opcional en Quint/TLA+ para Fase 2–3):**
   Modelamos los 4 sistemas con estado crítico frente a secuencias aleatorias de operaciones concurrentes, reintentos y fallos:
   - **Invariante M1 (Holds & Drops):** Bajo secuencias arbitrarias de `createHold`, `confirmHold`, `expireAlarm`, `releaseHold` y `refund`: `0 <= sold_count`, `0 <= held_count`, y **`sold_count + held_count <= capacity` en todo estado alcanzable**.
   - **Invariante M2 (Seat/Table Locks):** Bajo clics simultáneos y expiraciones: **ningún `inventory_unit_id` tiene más de 1 lock activo** y todo lock vencido regresa a `available` tras `alarm()`.
   - **Invariante M3 (Idempotencia de Webhooks y Workflows):** Reproducir el mismo webhook Stripe/MP `N` veces en desorden o simultáneamente emite exactamente **1 conjunto de tickets** y **1 registro `payout_records`**.
   - **Invariante M4 (Ledger Cashless):** En modo online, `cached_balance_cents === SUM(cashless_ledger_entries.amount_cents) >= 0`; en modo contingencia offline, la suma de débitos no sincronizados por QR nunca supera `cashless_offline_cap_c` (`$300 MXN` default) ni `2` transacciones consecutivas.

### 3.4 Sensores de Runtime Reales (Cero Mocks para Infraestructura Crítica)
- **Durable Objects & Workflows:** **`@cloudflare/vitest-pool-workers`** corriendo sobre `workerd` real (probando SQLite DO, `setAlarm()` avanzado con reloj de prueba, hibernación WebSocket y pasos idempotentes de Workflows).
- **PostgreSQL & RLS:** Contenedor Postgres 17 efímero ejecutando migraciones Drizzle reales y una suite obligatoria de **aislamiento cross-tenant** (comprueba que `app_runtime_role` con sesión de `orgA` obtiene `0` filas y error de permiso sobre `events`, `orders`, `tickets`, `payment_accounts` y `cashless_wallets` de `orgB`).
- **E2E Web & Accesibilidad:** **Playwright** sobre `wrangler dev` local ejecutando flujos completos de compra gratuita/test, selector de asientos, checkout y validación **`axe-core` WCAG 2.2 AA**, exportando **capturas PNG y Playwright Traces** como artefactos obligatorios de PR.

### 3.5 Presupuesto de Velocidad del Inner Loop (`<10s`) y Comandos Deterministas
Si los sensores locales son lentos, los agentes los evitan o queman tokens esperando. Imponemos un presupuesto estricto:

| Comando Raíz (`package.json`) | Presupuesto Máximo | Qué Ejecuta | Cuándo lo Corre el Agente |
| :--- | :---: | :--- | :--- |
| **`pnpm check:fast`** | **`< 10s`** | `tsc --noEmit` incremental + ESLint AST + `dependency-cruiser` + `check:wrangler` + unit tests rápidos del paquete tocado | Tras cada cambio significativo (inner loop) |
| **`pnpm test:invariants`** | **`< 25s`** | `fast-check` (dinero/IVA/`Ed25519`) + Model-Based Tests de holds/locks/ledger + `@cloudflare/vitest-pool-workers` | Antes de declarar terminado cualquier slice con lógica de dominio/DO/API |
| **`pnpm dev:smoke`** | **`< 45s`** | Comando único determinista: levanta Postgres efímero + migraciones + seed mínimo + `wrangler dev` + smoke test HTTP/WSS + verifica `0` errores en logs JSON + limpia | Antes de abrir PR (Runtime Verification-First) |
| **`pnpm test:e2e`** | **`< 90s`** | Playwright E2E + `axe-core` + `size-limit` + genera carpeta `artifacts/pr-evidence/` (screenshots, trace, reporte bundle) | En todo PR que toque Storefront, Studio o flujos de usuario |

---

## 4. Sistema de Revisión Humana Escalable (1 Solo Fundador)

El cuello de botella de un equipo `1 humano + N agentes` es la atención cognitiva del fundador. Para protegerla sin perder rigor:

### 4.1 Matriz de Autonomía por Zona de Riesgo

| Tier | Zonas del Repositorio | Evidencia Requerida del Agente | Acción del Fundador (Head Chef) |
| :---: | :--- | :--- | :--- |
| 🟢 **Verde** *(Autonomía Alta)* | `docs/`, copy/i18n, tests unitarios/E2E adicionales, componentes UI presentacionales en `packages/ui`, rutas informativas, limpieza `knip` de código muerto | `check:fast` + `test:e2e` verdes + screenshot si hay cambio visual + `size-limit` verde | **Automerge elegible** tras CI verde (o revisión express de 30s de artefactos) |
| 🟡 **Amarillo** *(Autonomía Supervisada)* | Rutas nuevas de `web-storefront` y `web-studio`, endpoints CRUD no financieros en `api-core`, búsqueda Meilisearch, Meta/TikTok CAPI, generadores Canvas, app Staff UI | Todos los sensores verdes + `dev:smoke` + screenshots/trace Playwright + delta `size-limit` + reporte de impacto | **Revisión por Artefactos en <5 min** (verifica comportamiento real y boundaries sin leer cada línea de boilerplate) |
| 🔴 **Rojo** *(Compuerta Humana Obligatoria)* | `packages/ticketing-domain/src/money*`, `qr-crypto*`, `apps/api-core/src/adapters/{stripe,mercadopago}*`, webhooks, `Better Auth`/RBAC, `packages/db/migrations/*`, políticas **RLS**, `InventoryCoordinatorDO`, `CashlessEventDO`, Turnstile/WAF/Secrets | Todo lo anterior + `test:invariants` (`10k` casos) + prueba RLS cross-tenant + revisión de impacto en rollback/compatibilidad | **Aprobación humana explícita con auditoría completa del diff** (prohibido automerge) |

### 4.2 Revisión Orientada a Artefactos de Verificación (*Expo Pass*)
La plantilla oficial [`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md) exige que cada PR responda primero a **"¿Cómo probaste en runtime que funciona?"** adjuntando:
1. Referencia al slice de `feature_list.json` y Tier de Riesgo (`Verde`/`Amarillo`/`Rojo`).
2. Salida verificada de `pnpm check:fast`, `pnpm test:invariants` y `pnpm dev:smoke`.
3. Artefactos visuales/runtime (capturas desktop/móvil antes y después, enlace a Playwright Trace, tabla de `size-limit`).
4. Declaración explícita de cumplimiento del **Laziness Protocol** (qué se borró o simplificó) y **No-Cheating** (`0` reglas silenciadas).

---

## 5. Higiene Anti-Entropía (*Agentic Garbage Collection*)

Porque los agentes copian cualquier residuo presente en el repo, el código muerto o inconsistente envenena las sesiones futuras. Ejecutamos una **rutina quincenal (y semanal en Fase 2+) de Garbage Collection Agéntico** en un worktree dedicado (`chore/agentic-gc-YYYY-MM-DD`):

1. **Detección mecánica de código muerto (`knip`):** Elimina archivos no referenciados, exports sin uso, dependencias sobrantes en `package.json` y tipos huérfanos.
2. **Auditoría de deriva contra Golden Paths:** Escanea apps y paquetes verificando que no hayan aparecido patrones duplicados (ej. dos formatos de error HTTP, dos wrappers de `fetch` o componentes duplicados fuera de `packages/ui`).
3. **Limpieza de deuda de documentación y `AGENTS.md`:** Verifica que `AGENTS.md` raíz siga `<= 120` líneas, que ningún enlace relativo esté roto y que cualquier corrección manual reciente haya sido promovida a sensor mecánico (*Ratchet Rule*).
4. **Entrega atómica:** Abre PRs pequeños separados por tipo (1 PR Tier Verde solo de borrados `knip`; 1 PR Tier Amarillo de alineación a Golden Path), fáciles de aprobar en `<2` minutos.
