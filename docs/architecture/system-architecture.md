# Arquitectura de Sistema — `eventos.now`

**Versión:** `2.0.0` · **Fecha:** 2026-12-09  
**Stack Core:** 100% Cloudflare-Native TypeScript (`TanStack Start 1.0 GA` + `Hono` + `Two-Tier Sharded Durable Objects` + `Workflows` + `Queues` + `Containers` + `Dual Hyperdrive`) + `PostgreSQL 17/18` + `Meilisearch` + `@eventos/ui` (Brand v2.2.0 + `devand-ui` physics) + `Expo Staff App`.  
**Especificaciones Complementarias:** [Contratos API / WebSocket / RPC](./api-contracts.md) · [Mapa de Rutas & UI (`@eventos/ui`)](./frontend-routes-and-ui-map.md) · [Modelo de Datos & DDL SQL](./data-model-and-sql.md) · [Seguridad & Threat Model](./security-and-compliance.md) · [ADRs 001–012](../adr/README.md)

---

## 1. Visión Topológica Multi-Worker

Para lograr simultáneamente **latencia local `<25ms` en los 4 PoPs de México** (`CDMX`, `QRO`, `GDL`, `MTY`) en el Storefront público y **mínima latencia en transacciones multi-query a PostgreSQL**, `eventos.now` divide la plataforma en **5 Workers especializados** conectados internamente mediante **Cloudflare Service Bindings** (RPC sin latencia HTTP externa ni exposición pública innecesaria):

| Worker / Servicio | Dominio / Exposición | Placement | Responsabilidad Única |
| :--- | :--- | :--- | :--- |
| **`web-storefront`** (`apps/web-storefront`) | `eventos.now` + dominios custom (`CF for SaaS`) | **Edge libre (PoPs MX)** | SSR SEO programático, Outer + Cached Inner Entrypoints (`Workers Cache`), Workers Static Assets (`$0`), páginas de evento, checkout UI, PixiJS v8, Canvas `ticketShare`/`storyShare`, `/tickets`. |
| **`web-studio`** (`apps/web-studio`) | `studio.eventos.now` | **Edge libre** | Promoter Studio aislado (dashboard, creación de eventos, editor de venues, cortesías, RPs, CRM, conciliación). Cero bytes compartidos con el bundle público. |
| **`api-core`** (`apps/api-core`) | `api.eventos.now` + Service Binding `API_CORE` | **Explicit Placement Hint** (`aws:us-east-1` en Fase 1 → `aws:mx-central-1` en Fase 2/3) | API Hono + Zod, `Better Auth`, endpoints `/api/me/summary`, `/api/search`, checkout/pasarelas (Stripe Connect + MP Split), webhooks HMAC, API REST para App Staff Expo y puerta única de acceso a **Hyperdrive (`DB_READ` / `DB_WRITE`)**. |
| **`realtime-engine`** (`apps/realtime-engine`) | `rt.eventos.now` (WSS) + Service Binding `REALTIME` | **PoP MX / `locationHint: wnam`** | Aloja y exporta los 3 Durable Objects SQLite: `InventoryCoordinatorDO`, `FanOutShardDO` (WebSocket Hibernation + Fila Virtual) y `CashlessEventDO`. Nunca abre conexiones directas a Postgres. |
| **`workflows-worker`** (`apps/workflows-worker`) | Interno (Queues + Workflows + Cron) | **Explicit Placement Hint** (mismo que Postgres) | Ejecuta `OrderFulfillmentWorkflow`, `RefundAndRevokeWorkflow`, `CashlessCloseoutWorkflow`, consumidores de Queues (`payment-webhooks`, `cashless-ledger`, `search-index`, `waitlist-notify`), Cron Triggers de reconciliación y control de `ExportContainer` (Cloudflare Containers). |

---

## 2. Diagrama de Arquitectura de Contenedores (C4 Nivel 2)

```mermaid
flowchart TB
  subgraph Clients["Clientes y Dispositivos"]
    BuyerWeb["Browser Comprador\n(React 19 + PixiJS v8 + Canvas 2D)"]
    PromoterWeb["Browser Promotor\n(Promoter Studio React 19)"]
    Wallets["Apple Wallet (.pkpass)\n& Google Wallet"]
    StaffApp["App Staff Offline-First\n(Expo + VisionCamera + expo-sqlite)"]
  end

  subgraph Perimeter["Perimetro Edge Global (Cloudflare PoPs MX: CDMX / QRO / GDL / MTY)"]
    WAF["WAF + DDoS L3-L7 + Rate Limits\n+ Turnstile + CF for SaaS"]
    Storefront["Worker: web-storefront\n(TanStack Start 1.0 + Workers Cache\n+ Workers Static Assets $0)"]
    Studio["Worker: web-studio\n(TanStack Start 1.0 aislado)"]
    R2Img["Cloudflare R2 ($0 egress)\n+ Cloudflare Images (AVIF/WebP)"]
  end

  subgraph Realtime["Coordinacion en Vivo (Worker: realtime-engine)"]
    FanOut["FanOutShardDO (x8 normal / x64 drop)\nWebSocket Hibernation + Waiting Room"]
    InvDO["InventoryCoordinatorDO (1/evento)\nSQLite Sincrono + DO Alarms 10m"]
    CashDO["CashlessEventDO (1/evento)\nSQLite Debito Atomico <20ms MX"]
  end

  subgraph Core["API & Orquestacion (Placement cerca de PostgreSQL)"]
    ApiCore["Worker: api-core (Hono + Zod)\nBetter Auth + Pagos + Webhooks + Staff API"]
    Queues["Cloudflare Queues + DLQs\n(webhooks, ledger, search, waitlist)"]
    Workflows["Worker: workflows-worker\n(OrderFulfillment, Refund, CashlessCloseout)"]
    Containers["Cloudflare Containers\n(ExportContainer: CSV/XLSX/PDF >10k)"]
  end

  subgraph Data["Datos Permanentes y Busqueda"]
    HDRead["Hyperdrive DB_READ\n(Pooling + Query Cache)"]
    HDWrite["Hyperdrive DB_WRITE\n(Pooling estricto, Cache OFF)"]
    PG[("PostgreSQL 17/18 + RLS\n(Fase 1: Supabase/Neon -> Fase 2/3: AWS RDS mx-central-1)")]
    Search[("Meilisearch / Typesense\n(<25ms, sinonimos MX)")]
  end

  subgraph External["Pasarelas, Comms y Telemetria"]
    Stripe["Stripe Connect Direct Charges\n(Card, Apple/Google Pay, SPEI)"]
    MP["Mercado Pago Split\n(Cuenta MP, MSI, OXXO)"]
    Comms["Cloudflare Email Service + Resend\n+ WhatsApp Cloud API + APNs/GWallet"]
    Growth["Meta CAPI + TikTok Events API\n+ PostHog + OpenTelemetry"]
  end

  BuyerWeb -->|"HTTPS"| WAF
  PromoterWeb -->|"HTTPS studio.*"| WAF
  StaffApp -->|"HTTPS + Ed25519 Sync"| WAF
  WAF --> Storefront
  WAF --> Studio
  WAF -->|"Media"| R2Img
  WAF -->|"Webhooks / API"| ApiCore

  BuyerWeb <-->|"WSS Local MX"| FanOut
  FanOut <-->|"RPC Batch 50ms"| InvDO
  Storefront -->|"Service Binding"| ApiCore
  Storefront -->|"Service Binding"| InvDO
  Studio -->|"Service Binding"| ApiCore
  Studio -->|"Exports pesados"| Containers

  ApiCore -->|"RPC Holds / Locks"| InvDO
  ApiCore -->|"RPC Debito Barra"| CashDO
  InvDO -->|"Waitlist / Sync"| Queues
  CashDO -->|"Asientos Ledger"| Queues
  ApiCore -->|"Webhooks / Index"| Queues

  ApiCore --> HDRead
  ApiCore --> HDWrite
  Workflows --> HDWrite
  Queues --> Workflows
  Queues --> Search
  HDRead --> PG
  HDWrite --> PG

  ApiCore --> Search
  ApiCore --> Stripe
  ApiCore --> MP
  Stripe -->|"Webhook HMAC"| ApiCore
  MP -->|"Webhook x-signature"| ApiCore
  Workflows --> Comms
  Workflows --> Growth
  Comms --> Wallets
```

---

## 3. Flujos Críticos de Ingeniería (Sequence Diagrams)

### 3.1 Flujo 1: Drop Masivo (`50,000` Concurrentes en `60s`) y Reserva Sin Sobreventa

```mermaid
sequenceDiagram
  autonumber
  participant Fan as Comprador (Movil MX)
  participant Edge as web-storefront + Turnstile
  participant Shard as FanOutShardDO (1..64)
  participant Coord as InventoryCoordinatorDO
  participant API as api-core (Hono)
  participant PG as PostgreSQL (DB_WRITE)

  Fan->>Edge: GET /e/afrodise-helipad
  Edge-->>Fan: HTML SSR cacheado (<45 KB, <50ms MX)
  alt Modo Drop Activo (Waiting Room)
    Fan->>Shard: WSS Connect (shard = hash(clientId) % 64)
    Note over Shard: WebSocket Hibernation ($0 en espera)
    Coord-->>Shard: RPC batch: capacidad libre para 200 turnos
    Shard-->>Fan: QueuePassToken (HMAC-SHA256, TTL 10m)
  end
  Fan->>API: POST /api/v1/holds (releaseId, qty, turnstileToken, queuePass)
  API->>API: Valida Turnstile siteverify (action=hold_create, hostname) + QueuePass
  API->>Coord: RPC createHold(holdId, releaseId, qty, sessionId)
  Note over Coord: SQLite sincrono (1 hilo, sin await intermedio)
  Note over Coord: UPDATE releases SET held=held+qty WHERE sold+held+qty<=cap
  Note over Coord: INSERT active_holds (expires_at=+10m) y setAlarm(MIN(expires_at))
  alt Sin Cupo
    Coord-->>API: SOLD_OUT
    API-->>Fan: 409 Conflict + CTA Waitlist
  else Hold Aprobado
    Coord-->>API: 201 HoldCreated (expiresAt, seq)
    Coord-->>Shard: Batch broadcast delta disponibilidad (cada 50ms)
    API->>PG: INSERT orders (status='pending', expires_at) via DB_WRITE
    API-->>Fan: 201 Hold Activo (Countdown 10:00 + Desglose IVA exacto)
  end
```

### 3.2 Flujo 2: Selección de Asientos y Mesas VIP en Tiempo Real (`PixiJS v8`)

```mermaid
sequenceDiagram
  autonumber
  participant FanA as Comprador A (PixiJS v8)
  participant FanB as Comprador B (PixiJS v8)
  participant Shard as FanOutShardDO
  participant Coord as InventoryCoordinatorDO

  FanA->>Shard: WSS Connect (?eventId=X&since=lastSeq)
  FanB->>Shard: WSS Connect (?eventId=X&since=lastSeq)
  FanA->>Coord: POST /api/v1/seat-locks (unitId=A-12, holdToken)
  Note over Coord: SQLite UNIQUE(unit_id) WHERE released_at IS NULL
  Coord-->>FanA: 201 Locked (expiresAt=+10m, seq=4821)
  FanB->>Coord: POST /api/v1/seat-locks (unitId=A-12, holdTokenB)
  Coord-->>FanB: 409 Already Held
  Coord->>Shard: RPC pushDelta(seq=4821, [{ unitId: "A-12", status: "held" }])
  Shard-->>FanB: WSS delta (PixiJS cambia A-12 a gris en <50ms MX)
  Note over Coord: Si pasan 10m sin pago -> alarm() libera A-12 y emite status="available"
```

### 3.3 Flujo 3: Checkout Multi-Pasarela No Custodio + Fulfillment Durable + CAPI

```mermaid
sequenceDiagram
  autonumber
  participant Fan as Comprador
  participant API as api-core
  participant GW as Stripe Connect / Mercado Pago
  participant Q as payment-webhooks-queue
  participant WF as OrderFulfillmentWorkflow
  participant PG as PostgreSQL (DB_WRITE)
  participant DO as InventoryCoordinatorDO
  participant Ext as Email/WA + Wallets + Meta/TikTok CAPI

  Fan->>API: POST /api/v1/checkout/intents (orderId, method: apple_pay|card|spei|mp, analyticsEventId)
  API->>API: domain.calculateBreakdownCents() (BIGINT + IVA 16%)
  alt Stripe Connect Direct Charge (Card / Apple Pay / SPEI)
    API->>GW: PaymentIntent (stripeAccount=org.acct, application_fee_amount, Idempotency-Key)
    GW-->>API: client_secret / CLABE SPEI
  else Mercado Pago Split
    API->>GW: POST /checkout/preferences (marketplace_fee, external_reference=orderId)
    GW-->>API: preference_id / init_point
  end
  API-->>Fan: 200 Payment Session (desglose exacto)
  Fan->>GW: Autoriza pago (FaceID / SPEI / MP)
  GW->>API: POST /api/webhooks/{stripe|mp} (firma HMAC)
  API->>API: Verifica HMAC (crypto.subtle) + INSERT webhook_events ON CONFLICT DO NOTHING
  API->>Q: Encola { orderId, provider, externalTxId }
  API-->>GW: 200 OK (<30ms)
  Q->>WF: Crea instancia idempotente id="fulfill:"+orderId
  WF->>PG: step.do("commit"): BEGIN -> order='paid', held->sold, INSERT tickets Ed25519 -> COMMIT
  WF->>DO: step.do("finalize-do"): RPC markHoldSold(holdId)
  par Efectos Idempotentes en Paralelo
    WF->>Ext: step.do("wallets"): Generar .pkpass + Google Wallet
    WF->>Ext: step.do("comms"): CF Email Service (fallback Resend) + WhatsApp Utility
    WF->>Ext: step.do("capi"): Meta CAPI + TikTok Events API (mismo analyticsEventId)
    WF->>Q: step.do("cache-search"): search-index-queue + Purge Cache-Tag event:{id}
  end
```

### 3.4 Flujo 4: Puerta Offline-First (`Ed25519`) y Barra Cashless QR

```mermaid
sequenceDiagram
  autonumber
  participant Staff as App Staff (Expo + VisionCamera)
  participant SQL as expo-sqlite (WAL Local)
  participant API as api-core
  participant CashDO as CashlessEventDO (PoP MX)
  participant Q as cashless-ledger-queue
  participant PG as PostgreSQL

  Note over Staff,API: Pre-evento: Staff escanea QR de acceso de evento
  Staff->>API: GET /api/v1/staff/events/{id}/manifest
  API-->>Staff: { publicKeyEd25519, ticketsCompact[], revokedNonces[], cursor }
  Staff->>SQL: Carga snapshot inicial (<2s para 20,000 tickets)

  Note over Staff,SQL: Puerta (Online u Offline 100%)
  Staff->>Staff: Escanea QR (60 FPS) -> verifica firma Ed25519 (<3ms)
  Staff->>SQL: Verifica no revocado y no escaneado -> marca checked_in local
  alt Hay Conexion
    Staff->>API: POST /api/v1/staff/checkins/batch + GET deltas?since=cursor (cada 3-5s)
  end

  Note over Staff,PG: Barra Cashless QR (Fase 3)
  alt Barra Online (PoP MX <20ms)
    Staff->>API: POST /api/v1/cashless/debit (ticketId, amountCents, idempotencyKey)
    API->>CashDO: RPC debit(ticketId, amountCents, idempotencyKey, deviceId)
    Note over CashDO: SQLite sincrono: balance >= amount & UNIQUE(idempotency_key)
    CashDO-->>API: 200 Approved (newBalanceCents)
    CashDO->>Q: Encola asiento inmutable cashless_ledger_entries
    Q->>PG: Batch INSERT ledger + UPDATE cached_balance_cents
  else Contingencia Offline (Caida total de red)
    Staff->>SQL: Valida saldo foto local y amount <= offline_allowance_cents (max 2 tx)
    Staff->>SQL: Registra debit firmado con device_sig en sync_outbox
  end
```

### 3.5 Flujo 5: SEO Programático Cacheado con Workers Cache (Outer / Inner Entrypoints)

```mermaid
sequenceDiagram
  autonumber
  participant User as Visitante / Googlebot
  participant Outer as web-storefront (Outer Entrypoint)
  participant Cache as Cloudflare Workers Cache
  participant Inner as web-storefront (Cached Inner Entrypoint)
  participant API as api-core (HYPERDRIVE_READ)

  User->>Outer: GET /cdmx/musica/esta-semana?fbclid=xyz&utm_source=ig
  Outer->>Outer: Normaliza URL (strip fbclid/utm_*), ignora cookies de sesion
  Outer->>Cache: Lookup por URL canonica + locale
  alt Cache HIT (>95% trafico)
    Cache-->>Outer: HTML SSR (<45 KB) en <15ms MX
  else Cache MISS
    Outer->>Inner: Invoca Inner Entrypoint
    Inner->>API: RPC getCatalogPage(city=cdmx, cat=musica, window=this_week, nowMinute)
    API-->>Inner: Datos eventos + JSON-LD + facetas
    Inner-->>Cache: Guarda HTML (Cache-Control: s-maxage=300, swr=3600; Cache-Tag: feed, city:cdmx)
  end
  Outer-->>User: 200 HTML SSR (TTFB <50ms)
  opt Usuario tiene cookie de sesion en navegador
    User->>API: GET /api/me/summary (en paralelo tras primer pintado)
    API-->>User: { user, avatar, pendingTicketsCount }
  end
```

---

## 4. Contratos de API, WebSockets y Service Bindings

> **Especificación formal completa (esquemas Zod/TypeScript, códigos de error RFC-9457, frames WSS `seat_map`/`waiting_room`, firmas RPC internas y protocolo de sincronización offline Staff):** [`docs/architecture/api-contracts.md`](./api-contracts.md).  
> **Mapa pantalla por pantalla (`web-storefront`, `web-studio`, `mobile-staff`) enlazado a los 60+ primitivos de `@eventos/ui`:** [`docs/architecture/frontend-routes-and-ui-map.md`](./frontend-routes-and-ui-map.md).

### 4.1 Superficie HTTP Pública (`api.eventos.now/api/v1`)
| Grupo | Endpoints Clave | Auth / Protección |
| :--- | :--- | :--- |
| **Auth (`Better Auth`)** | `ALL /api/auth/*`, `GET /api/me/summary` | Cookies `.eventos.now`, Turnstile en OTP |
| **Catálogo & Búsqueda** | `GET /api/v1/search`, `GET /api/v1/events/:slug/availability`, `GET /api/v1/fees/simulate` | Público, cacheado en Edge (`30–60s`) |
| **Holds & Asientos** | `POST /api/v1/holds`, `DELETE /api/v1/holds/:id`, `POST /api/v1/seat-locks`, `GET /api/v1/events/:id/seat-deltas` | Turnstile (`hold_create`), Queue Pass si drop activo |
| **Checkout & Órdenes** | `POST /api/v1/checkout/intents`, `GET /api/v1/orders/:id/status`, `POST /api/v1/waitlist` | Turnstile (`checkout_submit`), Idempotency-Key |
| **Billetera Comprador** | `GET /api/v1/me/tickets`, `GET /api/v1/tickets/:id/apple-pass`, `POST /api/v1/tickets/:id/transfer`, `POST /api/v1/tickets/:id/resale` | Sesión verificada (`owner_user_id`) |
| **Promoter Studio** | `CRUD /api/v1/orgs/:orgId/events`, `.../releases`, `.../courtesies`, `.../rps`, `.../seat-maps`, `.../reports/export`, `POST /api/v1/orgs/:orgId/payments/connect` | Sesión + RBAC (`organization_members`) + RLS |
| **Staff Móvil** | `POST /api/v1/staff/activate`, `GET /api/v1/staff/events/:id/manifest`, `POST /api/v1/staff/checkins/batch`, `POST /api/v1/cashless/debit` | Staff JWT de corta vida ligado a `event_id` + scope |
| **Webhooks** | `POST /api/webhooks/stripe`, `POST /api/webhooks/mercadopago`, `POST /api/webhooks/whatsapp` | Firma criptográfica HMAC/Ed25519 en Edge |

### 4.2 Contratos RPC entre Workers (`Service Bindings`)
- `web-storefront` → `env.API_CORE` (RPC para SSR cache miss sin viaje DNS público) y `env.REALTIME` (RPC para estado en vivo de drops).
- `api-core` → `env.REALTIME` (RPC directo a `InventoryCoordinatorDO` y `CashlessEventDO`).
- `workflows-worker` → `env.REALTIME` (RPC `markHoldSold` / `revokeTicketNonce`) y `env.EXPORT_CONTAINER` (RPC a `ExportContainer`).

---

## 5. Estructura Exacta del Monorepo (`pnpm` + `Turborepo`)

```text
eventos-now/
├── AGENTS.md                      # Mapa operativo raíz (<=120 líneas, ADR-011)
├── DESIGN.md                      # Contrato vinculante de estética, marca v2.2.0 y motion (ADR-012)
├── feature_list.json              # Manifiesto durable de 29 vertical slices (S0-000✅ a F3-004)
├── progress.log                   # Bitácora append-only de handoff entre sesiones
├── .github/
│   └── PULL_REQUEST_TEMPLATE.md   # Plantilla PR orientada a Artefactos de Verificación
├── scripts/
│   ├── check-wrangler-configs.mjs # Auditoría mecánica de wrangler.jsonc y observabilidad
│   └── dev-smoke.mjs              # Bootstrap determinista + smoke test local (<45s)
├── pnpm-workspace.yaml
├── turbo.json
├── package.json
├── apps/
│   ├── web-storefront/            # TanStack Start 1.0 GA (eventos.now + dominios custom)
│   │   ├── wrangler.jsonc         # Static Assets + Workers Cache + Service Bindings
│   │   └── src/
│   │       ├── routes/            # /, /$city, /o/$orgSlug, /e/$eventSlug, /tickets, /fees
│   │       ├── features/
│   │       │   ├── seat-map/      # Lazy-loaded PixiJS v8 + ARIA fallback
│   │       │   ├── share-canvas/  # Lazy-loaded ticketShare + storyShare (Canvas 2D)
│   │       │   └── checkout/      # Payment Element + MP Bricks + SPEI + Turnstile
│   │       └── worker.ts          # Outer Gateway + Cached Inner Entrypoints
│   ├── web-studio/                # TanStack Start 1.0 GA (studio.eventos.now, aislado)
│   │   ├── wrangler.jsonc
│   │   └── src/routes/            # Dashboard, Events, SeatMapEditor, RPs, CRM, Finance
│   ├── api-core/                  # Hono + Zod + Better Auth + Stripe/MP + Staff API
│   │   ├── wrangler.jsonc         # Placement Hint + Dual Hyperdrive + Secrets Store
│   │   └── src/
│   │       ├── adapters/          # stripe.ts, mercadopago.ts, search.ts, mail.ts
│   │       ├── middleware/        # auth.ts, rbac.ts, rls-tx.ts, turnstile.ts, logger.ts
│   │       └── routes/            # v1/* y webhooks/*
│   ├── realtime-engine/           # Durable Objects Worker
│   │   ├── wrangler.jsonc         # new_sqlite_classes: Inventory, FanOut, Cashless
│   │   └── src/
│   │       ├── inventory-coordinator.do.ts
│   │       ├── fanout-shard.do.ts
│   │       └── cashless-event.do.ts
│   ├── workflows-worker/          # Workflows + Queue Consumers + Crons + Containers
│   │   ├── wrangler.jsonc
│   │   ├── containers/export/     # Dockerfile ligero Node/Python para XLSX/PDF >10k
│   │   └── src/
│   │       ├── workflows/         # order-fulfillment.ts, refund-revoke.ts, cashless-closeout.ts
│   │       └── consumers/         # webhooks.ts, ledger.ts, search.ts, waitlist.ts
│   └── mobile-staff/              # React Native + Expo + VisionCamera + expo-sqlite
│       ├── app.json
│       └── src/                   # scanner/, offline-db/, cashless-pos/, sync/
└── packages/
    ├── ticketing-domain/          # 100% puro sin I/O (compartido por TODOS los apps)
    │   └── src/
    │       ├── money.ts           # Cents BIGINT, redondeo half-up, fórmula IVA 16%
    │       ├── qr-crypto.ts       # Formato payload v1 + firma/verificación Ed25519 WebCrypto
    │       ├── ids.ts             # Generador UUIDv7 determinista/ordenable
    │       ├── slugs.ts           # Validación + lista reservada de rutas
    │       └── schemas/           # Contratos Zod compartidos (API, WS, Webhooks, Staff)
    ├── db/                        # Drizzle ORM + migraciones SQL + políticas RLS
    │   └── src/schema/
    ├── ui/                        # ✅ Implementado: @eventos/ui (Marca v2.2.0 + físicas devand-ui, 60 primitivos, 8.66 kB gzip CSS core)
    └── config/                    # tsconfig, eslint AST custom, dependency-cruiser, vitest, size-limit, knip
```

---

## 6. Lista de Anti-Patrones Prohibidos (Enforced Mecánicamente por el Harness — ADR-011)

> Cada anti-patrón de esta lista cuenta con un **sensor mecánico obligatorio** (`dependency-cruiser`, ESLint AST, `check:wrangler`, `size-limit`, `fast-check` o `@cloudflare/vitest-pool-workers`) especificado en [agentic-engineering-system.md](../engineering/agentic-engineering-system.md).

1. **NUNCA** abrir una conexión Hyperdrive / PostgreSQL dentro de un Durable Object.
2. **NUNCA** usar `blockConcurrencyWhile()` dentro de métodos RPC/fetch de un Durable Object (solo en el constructor para DDL SQLite).
3. **NUNCA** hacer `await` entre lectura y escritura atómica dentro de `InventoryCoordinatorDO` o `CashlessEventDO`.
4. **NUNCA** lanzar un Cloudflare Workflow por cada hold de 10 minutos durante un drop (usar `DO Alarms`; Workflows solo post-pago).
5. **NUNCA** configurar `prepare: false` en `postgres.js` sobre Hyperdrive ni incluir `NOW()`/`CURRENT_TIMESTAMP` en queries de `HYPERDRIVE_READ`.
6. **NUNCA** usar `float`/`number` decimal para representar dinero ni mezclar bundles de `web-studio` en `web-storefront`.
7. **NUNCA** escribir `interface Env` a mano (siempre generar con `wrangler types`) ni omitir `observability.traces.enabled: true`.
8. **NUNCA** devolver `Cache-Control: no-store` ni leer cookies de sesión en el render SSR cacheado de páginas públicas del catálogo.
9. **NUNCA** importar el bundle monolítico de `devand-ui`, usar `#837dff`/`.corner-cut`, `transition: all`, `blur() > 10px` o violar el presupuesto CSS core `< 15 KB gzip` en `packages/ui` ([ADR-012](../adr/ADR-012-brand-v2-design-system-and-dual-mode-motion.md)).

---

## 7. Matriz de Modos de Falla, Resiliencia y Degradación Elegante

| Componente / Dependencia | Modo de Falla | Impacto Acotado | Degradación Elegante y Recuperación Automática |
| :--- | :--- | :--- | :--- |
| **Stripe Connect API** | 5xx / timeout en creación de PaymentIntent | Solo método Stripe afectado | Si el organizador también tiene Mercado Pago conectado, checkout ofrece cambio inmediato a MP Split; `Idempotency-Key` determinista por `(orderId, attempt)` impide cobros duplicados al reintentar. |
| **Mercado Pago API** | Latencia alta / webhook retrasado | Solo método MP afectado | `orders` permanece `pending` hasta vencimiento de hold; Cron cada 5 min reconcilia intents dudosos antes de liberar stock; webhook tardío sobre orden expirada dispara `RefundAndRevokeWorkflow` automático si el inventario ya se agotó. |
| **Meilisearch / Typesense** | Caída del nodo de búsqueda | Búsqueda instantánea degradada | `GET /api/v1/search` cae automáticamente a Edge Cache stale (`stale-if-error=300`) + fallback SQL indexado en `HYPERDRIVE_READ` (`ILIKE` sobre `idx_events_public_feed`) con `degraded: true` en telemetría. |
| **Cloudflare Email Service** | Bounce / cuota / indisponibilidad | Entrega de email transaccional | `OrderFulfillmentWorkflow` reintenta con backoff exponencial y hace failover transparente a **Resend**; el boleto ya está visible en pantalla y `/tickets` en `<3s`. |
| **Durable Object (`InventoryCoordinatorDO`)** | Evicción por inactividad o migración de PoP | Pérdida de estado en RAM (no en SQLite) | Estado caliente vive en **SQLite persistente del DO** (`new_sqlite_classes`); ante arranque en frío o corrupción extrema, re-hidrata desde PostgreSQL vía `env.API_CORE` RPC en `constructor` (`blockConcurrencyWhile`). |
| **PostgreSQL Read Lag / Caída Primaria** | Latencia o failover Multi-AZ (`<60s`) | Escrituras pausadas brevemente | Storefront público sigue sirviendo `>95%` del tráfico desde **Workers Cache** (`stale-while-revalidate=3600`); `payment-webhooks-queue` retiene pagos confirmados en Queue + DLQ hasta `5` reintentos con `0` pérdida de órdenes. |
| **Red 4G / WiFi del Venue (Puerta y Barras)** | Apagón total de señal en club/festival | Sin sync en tiempo real | **Puerta:** 100% operativa offline con `expo-sqlite` WAL + verificación `Ed25519` `<3ms`. **Barras Cashless:** degrada a tope estricto de contingencia (`cashless_offline_cap_c` `$300 MXN`, máx. `2` tx offline por QR firmadas `device_sig`) y drena outbox al reconectar. |
| **Cloudflare Images / R2** | Error temporal en transformación de imagen | Flyers sin versión AVIF | Fallback inmediato en `<PosterCard>` / `<HeroFlyer>` hacia URL directa R2 o fondo `AmbientBackground` (`<= 24%`) + `<BrandLogo variant="mark" />` sin CLS (`aspect-ratio` fijo). |

---

## 8. Observabilidad, SLIs y Alertas Accionables

| SLI / Señal | Fuente | Umbral Warning | Umbral Crítico (Página inmediata) | Acción Operativa |
| :--- | :--- | :---: | :---: | :--- |
| **Error Rate 5xx (`api-core` / `realtime-engine`)** | Workers Logs & Traces | `> 0.5%` (5m) | `> 2.0%` (2m) | Rollback instantáneo (<5s) vía Workers Versions si coincide con deploy gradual. |
| **Webhook Processing Lag / DLQ Depth** | Cloudflare Queues | `DLQ > 0` | `DLQ >= 5` o lag `> 60s` | Inspeccionar payload en DLQ, corregir parser/adapter y re-encolar idempotentemente. |
| **Invariante de Inventario (Cron Reconciliación)** | `workflows-worker` Cron | Cualquier drift `DO vs PG > 0` | `sold_count > capacity` (`> 0`) | Congelar release afectada, auditar `audit_logs` y disparar resync autoritativo desde PostgreSQL. |
| **Storefront CWV RUM (`LCP`, `INP`, `CLS`)** | `web-vitals/attribution` → PostHog / Analytics Engine | `LCP > 1.5s` o `INP > 150ms` | `LCP > 2.2s` o `CLS > 0.05` | Revisar `size-limit`, preload LCP y LoAF traces. |
| **Card Testing / Abuso OTP** | Workers Analytics Engine | `failed_pay > 15%` o `otp_verify < 40%` | `failed_pay > 25%` (5m) | Endurecer regla WAF / Turnstile interactive en el evento o ASN afectado. |
