# Contratos Formales de API, WebSockets, Service Bindings y Sync Staff — `eventos.now`

**Versión:** `1.0.0` · **Fecha:** 2026-12-09  
**Relacionado:** [PRD v2.0.0](../prd/PRD-eventos-now.md) · [Arquitectura de Sistema](./system-architecture.md) · [Modelo de Datos & DDL SQL](./data-model-and-sql.md) · [Seguridad y Compliance](./security-and-compliance.md) · [ADRs 004–010](../adr/README.md)

> **Regla de fuente única:** Todos los esquemas Zod aquí definidos viven en `packages/ticketing-domain/src/schemas/` y generan OpenAPI 3.1 en `apps/api-core` mediante `@hono/zod-openapi`. Ningún monto monetario usa `float`: todo precio/comisión/IVA viaja en enteros `cents` (`integer`, MXN centavos).

---

## 1. Convenciones Globales y Envelope de Error Canónico

### 1.1 Headers Estándar
| Header | Uso | Requerido En |
| :--- | :--- | :--- |
| `Idempotency-Key` | UUIDv4/v7 determinista para reintentos seguros (`24h` TTL) | `POST /checkout/intents`, `POST /cashless/debit`, `POST /orgs/:orgId/orders/:id/refund` |
| `X-Turnstile-Token` | Token Cloudflare Turnstile validado fail-closed (`siteverify`) | `POST /holds`, `POST /seat-locks`, `POST /checkout/intents`, `POST /waitlist`, `/api/auth/*otp*` |
| `X-Queue-Pass` | Token HMAC-SHA256 emitido por `FanOutShardDO` (`TTL 10m`) | `POST /holds`, `POST /seat-locks` cuando `event.waiting_room_enabled = true` |
| `X-Request-Id` | Correlación extremo a extremo (inyectado en edge si falta) | Todas las respuestas (`api-core`, `realtime-engine`) |
| `X-Staff-Device-Id` | Identificador estable del dispositivo de puerta/barra | Todos los endpoints `/api/v1/staff/*` y `/api/v1/cashless/*` |

### 1.2 Envelope de Error Canónico (Inspirado en RFC 9457)
```json
{
  "error": {
    "code": "SEAT_ALREADY_HELD",
    "message": "El asiento A-12 acaba de ser apartado por otro comprador.",
    "retryable": false,
    "request_id": "019b04a2-8c1e-7a21-b410-9f4a20260001",
    "details": {
      "inventory_unit_id": "019b04a1-...",
      "retry_after_seconds": 0
    }
  }
}
```

### 1.3 Registro Canónico de Códigos de Error
| HTTP | `error.code` | `retryable` | Significado y Acción Cliente |
| :-: | :--- | :-: | :--- |
| `400` | `VALIDATION_ERROR` | `false` | Payload incumple schema Zod (`details.issues[]`). |
| `400` | `MIXED_CART_DISABLED` | `false` | El evento tiene `allow_mixed_cart = false` y se mezclaron mesas + generales. |
| `400` | `ORPHAN_SEAT_PROHIBITED` | `false` | Selección deja 1 asiento aislado en fila con regla anti-huérfano activa. |
| `401` | `AUTH_REQUIRED` / `STAFF_TOKEN_EXPIRED` | `false` | Sesión ausente o JWT de staff expirado/revocado. |
| `403` | `TURNSTILE_FAILED` | `true` | Validación Turnstile fallida/expirada; solicitar nuevo reto. |
| `403` | `QUEUE_PASS_INVALID` | `true` | Drop activo sin `QueuePassToken` vigente; redirigir a Waiting Room. |
| `403` | `RBAC_FORBIDDEN` | `false` | Rol insuficiente en `organization_members` o política RLS. |
| `403` | `TIER_PAYMENTS_LOCKED` | `false` | Organización en Trust Tier 1 intentando publicar precio `> 0` sin KYC/pasarela. |
| `409` | `HOLD_SOLD_OUT` | `false` | Sin capacidad disponible en `InventoryCoordinatorDO`; ofrecer CTA Waitlist. |
| `409` | `SEAT_ALREADY_HELD` | `false` | Otro usuario tomó el asiento/mesa (`UNIQUE` en DO SQLite / PG). |
| `409` | `PROMO_LIMIT_REACHED` | `false` | Código promocional agotado o fuera de vigencia. |
| `409` | `QR_ALREADY_SCANNED` | `false` | Boleto ya escaneado en puerta (`details.checked_in_at`, `device_id`). |
| `409` | `QR_REVOKED` | `false` | Boleto transferido, revendido, reembolsado o revocado manualmente. |
| `409` | `CASHLESS_INSUFFICIENT_FUNDS` | `false` | Saldo en `CashlessEventDO` menor al monto solicitado. |
| `409` | `CASHLESS_OFFLINE_CAP_EXCEEDED` | `false` | Supera `cashless_offline_cap_c` (`$300 MXN`) o máx. `2` tx offline sin sync. |
| `422` | `FEE_CALCULATION_MISMATCH` | `false` | El total esperado por el cliente difiere del cálculo server-side en `Cents`. |
| `429` | `RATE_LIMITED` | `true` | Límite WAF/Worker excedido (`Retry-After` en headers y `details`). |
| `503` | `GATEWAY_UNAVAILABLE` | `true` | Pasarela temporalmente caída; ofrecer pasarela alternativa si está conectada. |

---

## 2. Superficie HTTP REST v1 (`api.eventos.now/api/v1`)

### 2.1 Autenticación e Identidad (`Better Auth` + Endpoints Auxiliares)
| Método y Ruta | Auth / Guard | Request / Query | Respuesta `200` |
| :--- | :--- | :--- | :--- |
| `ALL /api/auth/*` | Turnstile en OTP | Flujo nativo Better Auth (Apple, Google, Passkeys WebAuthn + Signal API, Email/WA OTP) | Cookies `HttpOnly; Secure; SameSite=Lax; Domain=.eventos.now` |
| `GET /api/v1/me/summary` | Opcional (cookie) | — | `{ authenticated, user?: { id, fullName, email, avatarUrl }, activeTicketsCount, organizations: [{ id, slug, name, role, trustTier }] }` |
| `GET /.well-known/webauthn` | Público (Storefront) | — | `{ origins: ["https://eventos.now", "https://studio.eventos.now"] }` |

### 2.2 Catálogo Público, Búsqueda y Simulador (`/fees`)
| Método y Ruta | Cache Edge / DB | Query / Body | Respuesta `200` |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/search` | Cache `30s` / Meilisearch (fallback `DB_READ`) | `?q=&city=&category=&date_window=&limit=20&cursor=` | `{ hits: EventCardDTO[], facets: { cities, categories, windows }, total, degraded: boolean }` |
| `GET /api/v1/events/:slug/availability` | Cache `5s` / `REALTIME` RPC | — | `{ eventId, status, waitingRoomActive, seq, releases: [{ id, status, remaining, urgency: 'available'|'low'|'sold_out' }] }` |
| `POST /api/v1/fees/simulate` | Público (puro `ticketing-domain`) | `{ items: [{ kind: 'general'|'table'|'cortesia', unitPriceCents, qty }], method: 'spei'|'card'|'apple_pay'|'mp', feeBearer: 'buyer'|'organizer'|'split', splitBuyerBps?, discountCents? }` | `FeeBreakdownDTO`: `{ subtotalCents, discountCents, platformFeeCents, platformVatCents, gatewayFeeCents, gatewayVatCents, buyerTotalCents, organizerNetCents, speiSavingsCents }` |

### 2.3 Holds Atómicos, Bloqueos de Asientos y Checkout Guest-First
| Método y Ruta | Guard / Tier | Request Body | Respuesta |
| :--- | :--- | :--- | :--- |
| `POST /api/v1/holds` | Turnstile (`hold_create`) + QueuePass opcional · `🔴 Rojo` | `{ eventId, items: [{ releaseId, qty, inventoryUnitIds?: string[] }], promoCode?, rpCode? }` | `201`: `{ holdToken, orderId, orderCode, expiresAt, seq, breakdown: FeeBreakdownDTO }` |
| `DELETE /api/v1/holds/:holdToken` | Session / Hold owner | — | `204 No Content` (libera stock en `InventoryCoordinatorDO` y emite delta WSS) |
| `POST /api/v1/seat-locks` | Turnstile + QueuePass · `🔴 Rojo` | `{ eventId, holdToken, inventoryUnitId }` | `201`: `{ inventoryUnitId, status: 'held', expiresAt, seq }` · `409 SEAT_ALREADY_HELD` |
| `DELETE /api/v1/seat-locks/:unitId` | Hold owner | `?eventId=&holdToken=` | `204 No Content` |
| `GET /api/v1/events/:id/seat-deltas` | Público (reconciliación WSS) | `?since={seq}` | `200`: `{ seq, fullSnapshotRequired: boolean, units: [{ id, status }] }` |
| `POST /api/v1/checkout/intents` | Turnstile (`checkout_submit`) + `Idempotency-Key` · `🔴 Rojo` | `{ orderId, holdToken, method: 'card'|'apple_pay'|'google_pay'|'spei'|'mp_wallet'|'oxxo'|'free', expectedTotalCents, buyer: { fullName, email, phoneE164?, marketingOptIn, customAnswers? }, analytics: { eventId, fbp?, fbc? } }` | `200`: `{ orderId, status, gateway, clientSecret?, mpPreferenceId?, spei?: { clabe, reference, bankName, expiresAt }, freeFulfilled?: boolean, breakdown: FeeBreakdownDTO }` |
| `GET /api/v1/orders/:id/status` | Order token / sesión | — | `200`: `{ orderId, orderCode, status, paidAt?, ticketsReady: boolean, ticketsCount }` |
| `POST /api/v1/waitlist` | Turnstile (`waitlist_join`) | `{ eventId, ticketTypeId?, email, phoneE164?, desiredQty }` | `201`: `{ entryId, positionEstimate }` |

### 2.4 Billetera del Comprador, Wallets Nativos, Transferencia y Reventa (`RF-06`, `RF-07`)
| Método y Ruta | Auth | Request Body | Respuesta |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/me/tickets` | Sesión verificada (`DB_WRITE`) | `?scope=upcoming|past` | `200`: `{ tickets: TicketPassDTO[] }` (incluye `qrPayloadV1`, `uiStatus`: `'valid'|'scanned'|'courtesy'|'vip-table'|'transferred'|'revoked'`, `cashlessBalanceCents?`) |
| `GET /api/v1/tickets/:id/apple-pass` | Sesión dueño | — | `200 application/vnd.apple.pkpass` (binario firmado) |
| `POST /api/v1/tickets/:id/google-wallet` | Sesión dueño | — | `200`: `{ saveUrl }` (JWT firmado `EventTicketObject`) |
| `POST /api/v1/tickets/:id/transfer` | Sesión dueño · `🔴 Rojo` | `{ recipientEmail, recipientName, recipientPhoneE164? }` | `201`: `{ transferId, status: 'pending_accept', expiresAt }` (al aceptar, revoca `qr_nonce` anterior y emite nuevo `Ed25519`) |
| `POST /api/v1/tickets/:id/resale` | Sesión dueño · `🔴 Rojo` | `{ askingPriceCents }` (`<= max_allowed_cents`) | `201`: `{ listingId, askingPriceCents, maxAllowedCents, status: 'active' }` |

### 2.5 Promoter Studio Multi-Tenant (`studio.eventos.now` → `api-core`, RLS Obligatorio)
| Método y Ruta | Roles RBAC Permitidos | Notas de Contrato |
| :--- | :--- | :--- |
| `POST /api/v1/orgs` | Cualquier usuario verificado | Crea `Organization` en **Trust Tier 1** (`owner`), valida `slug` reservado. |
| `POST /api/v1/orgs/:orgId/payments/connect` | `owner` *(step-up Passkey/OTP)* · `🔴 Rojo` | Inicia onboarding Stripe Connect Express/Standard o Mercado Pago OAuth. |
| `GET / POST / PATCH /api/v1/orgs/:orgId/events` | `owner`, `admin` | `PATCH` a `published` con releases `price_cents > 0` exige `trust_tier >= 2` y `charges_enabled = true`. |
| `CRUD /api/v1/orgs/:orgId/events/:eventId/releases` | `owner`, `admin` | Cambios de `capacity` sincronizan vía RPC hacia `InventoryCoordinatorDO` y registran `audit_logs`. |
| `POST /api/v1/orgs/:orgId/events/:eventId/courtesies` | `owner`, `admin`, `promoter_manager` | Emite cortesías `$0` (individual o lote `<= 500`), firma `Ed25519` y encola envío email/WA. |
| `CRUD /api/v1/orgs/:orgId/events/:eventId/seat-maps` | `owner`, `admin` | Guarda `sections_json` + `inventory_units` (`UNIQUE NULLS NOT DISTINCT`) para `PixiJS v8`. |
| `CRUD /api/v1/orgs/:orgId/events/:eventId/rps` | `owner`, `admin`, `promoter_manager` | Crea `/r/{code}`, metas de cortesías y reporte de comisiones. |
| `POST /api/v1/orgs/:orgId/orders/:orderId/refund` | `owner`, `finance` · `🔴 Rojo` | `Idempotency-Key`; dispara `RefundAndRevokeWorkflow` (pasarela + revocación QR + `audit_logs`). |
| `POST /api/v1/orgs/:orgId/reports/export` | `owner`, `admin`, `finance` | `<= 10k` filas stream CSV directo; `> 10k` filas delega a `ExportContainerDO` → URL firmada R2. |
| `POST /api/v1/orgs/:orgId/staff-codes` | `owner`, `admin`, `gate_supervisor` | Genera código 6-chars + QR de configuración (`door_only` | `bar_cashless` | `box_office`, vigencia acotada). |
| `POST /api/v1/orgs/:orgId/domains` | `owner` *(Tier 3)* | Registra Custom Hostname vía Cloudflare for SaaS (`custom.eventos.now`). |

### 2.6 App Móvil Staff Offline-First & Cashless QR (`RF-12`, `RF-13`)
| Método y Ruta | Auth | Contrato Request / Response |
| :--- | :--- | :--- |
| `POST /api/v1/staff/activate` | Código de evento (sin cuenta) | Body: `{ accessCode, deviceId, deviceName }` → `200`: `{ staffJwt, eventId, scope, eventTitle, startsAt, endsAt, cashlessOfflineCapCents }` |
| `GET /api/v1/staff/events/:id/manifest` | Staff JWT | `200` gzip: `{ eventId, qrKeyVersion, publicKeyEd25519B64, prevPublicKeys[], cursor, tickets: [[id, typeKind, status, nonceB64, holderName, seatLabel]], cashlessBalances?: [[ticketId, balanceCents]] }` |
| `GET /api/v1/staff/events/:id/deltas?since={cursor}` | Staff JWT (polling `3–5s`) | `200`: `{ cursor, updatedTickets: [...], revokedNonces: string[], cashlessUpdates?: [...] }` |
| `POST /api/v1/staff/checkins/batch` | Staff JWT · `🔴 Rojo` | Body: `{ deviceId, scans: [{ clientScanId, ticketId, nonceB64, scannedAtDevice, offlineMode, localResult }] }` → `200`: `{ results: [{ clientScanId, authoritativeStatus: 'accepted'|'duplicate'|'revoked', conflictWithDevice? }], cursor }` |
| `POST /api/v1/cashless/debit` | Staff JWT (`bar_cashless`) + `Idempotency-Key` · `🔴 Rojo` | Body: `{ eventId, ticketId, amountCents, itemsSummary, idempotencyKey, offlineMode, deviceSig? }` → `200`: `{ approved: true, newBalanceCents, ledgerSeq }` |

### 2.7 Webhooks de Pasarelas y Mensajería (`🔴 Tier Rojo`)
| Endpoint | Verificación Criptográfica Obligatoria en Edge | Persistencia & Flujo |
| :--- | :--- | :--- |
| `POST /api/webhooks/stripe` | `stripe.webhooks.constructEventAsync(rawBody, stripe-signature, secret, 300, createSubtleCryptoProvider())` | `INSERT webhook_events ON CONFLICT DO NOTHING` → encola en `PAYMENT_WEBHOOKS_Q` → `200` en `<30ms` |
| `POST /api/webhooks/mercadopago` | Parse `x-signature` (`ts`, `v1`), `abs(now - ts) <= 300`, HMAC-SHA256 de `id:${dataId};request-id:${reqId};ts:${ts};` + `timingSafeEqual` | `INSERT webhook_events ON CONFLICT DO NOTHING` → encola en `PAYMENT_WEBHOOKS_Q` → `200` en `<30ms` |
| `POST /api/webhooks/whatsapp` | `X-Hub-Signature-256` HMAC-SHA256 sobre raw body | Actualiza estado de entrega/opt-out (`marketing_opt_in = false`) en Postgres |

---

## 3. Protocolo WebSocket en Tiempo Real (`wss://rt.eventos.now`)

Conexión terminada en **`FanOutShardDO`** con **WebSocket Hibernation API** (`$0` costo en reposo):

```text
wss://rt.eventos.now/ws?channel=seat_map&eventId={uuid}&shard={0..63}&since={seq}
wss://rt.eventos.now/ws?channel=waiting_room&eventId={uuid}&clientId={uuid}
```

### 3.1 Frames Servidor → Cliente (JSON Compacto)
```ts
export type RealtimeServerFrame =
  | { t: "hello"; shard: number; seq: number; serverTimeMs: number }
  | { t: "seat_delta"; seq: number; changes: Array<[unitId: string, status: "a" | "h" | "s" | "b"]> } // available|held|sold|blocked
  | { t: "release_delta"; seq: number; releases: Array<[releaseId: string, remaining: number, status: string]> }
  | { t: "resync_required"; seq: number } // cliente dispara GET /events/:id/seat-deltas
  | { t: "queue_state"; position: number; aheadEstimate: number; etaSeconds: number; dropLive: boolean }
  | { t: "queue_pass"; token: string; expiresAt: string } // HMAC QueuePassToken 10m
  | { t: "pong"; ts: number };
```

### 3.2 Frames Cliente → Servidor
```ts
export type RealtimeClientFrame =
  | { t: "ping"; ts: number }
  | { t: "ack"; seq: number };
```
- **Regla de Hibernación:** Todo `WebSocket` guarda `{ channel, eventId, clientId, lastSeq }` vía `ws.serializeAttachment(...)` y jamás retiene estado mutable exclusivo en memoria del Worker.

---

## 4. Contratos RPC Internos (`Cloudflare Service Bindings`)

Comunicación Worker → Worker sin latencia DNS/TLS externa (tipada con `WorkerEntrypoint` y generada vía `wrangler types`):

```ts
// env.REALTIME (apps/realtime-engine)
export interface RealtimeServiceRpc {
  createHold(input: {
    eventId: string;
    holdToken: string;
    sessionId: string;
    items: Array<{ releaseId: string; qty: number; unitIds?: string[] }>;
    ttlSeconds: number;
  }): Promise<
    | { ok: true; expiresAt: string; seq: number }
    | { ok: false; code: "HOLD_SOLD_OUT" | "SEAT_ALREADY_HELD"; conflictUnitId?: string }
  >;
  releaseHold(eventId: string, holdToken: string): Promise<{ released: boolean; seq: number }>;
  markHoldSold(eventId: string, holdToken: string, orderId: string): Promise<{ finalized: boolean; seq: number }>;
  syncReleaseCapacity(eventId: string, releaseId: string, capacity: number): Promise<void>;
  cashlessTopUp(eventId: string, ticketId: string, amountCents: number, idempotencyKey: string): Promise<{ balanceCents: number; seq: number }>;
  cashlessDebit(input: {
    eventId: string;
    ticketId: string;
    amountCents: number;
    idempotencyKey: string;
    deviceId: string;
  }): Promise<
    | { ok: true; newBalanceCents: number; seq: number }
    | { ok: false; code: "CASHLESS_INSUFFICIENT_FUNDS" | "WALLET_FROZEN"; balanceCents: number }
  >;
}

// env.API_CORE (apps/api-core) — consumido por web-storefront SSR, web-studio y rehidratación DO
export interface ApiCoreServiceRpc {
  getCatalogPage(input: { city?: string; category?: string; window?: string; nowMinuteIso: string }): Promise<CatalogPageDTO>;
  getEventPageBySlug(slug: string, nowMinuteIso: string): Promise<EventDetailDTO | null>;
  getOrganizerPageBySlug(slug: string, nowMinuteIso: string): Promise<OrganizerDetailDTO | null>;
  getEventInventorySnapshot(eventId: string): Promise<EventInventorySnapshotDTO>; // usado solo en cold hydrate del DO
}

// env.WORKFLOWS_SVC (apps/workflows-worker)
export interface WorkflowsServiceRpc {
  triggerOrderFulfillment(input: { orderId: string; provider: string; externalTxId: string }): Promise<{ workflowId: string }>;
  triggerRefundAndRevoke(input: { orderId: string; reason: string; actorUserId: string }): Promise<{ workflowId: string }>;
  triggerExportJob(input: { orgId: string; eventId?: string; kind: "orders_csv" | "attendees_xlsx" | "fiscal_summary"; requestedBy: string }): Promise<{ jobId: string }>;
}
```

---

## 5. Proyección Canónica de Estados `PostgreSQL → UI (@eventos/ui)`

Para eliminar divergencias entre backend y frontend, la proyección de `tickets.status` + `ticket_types.kind` hacia `<TicketPass status={...} />` es determinista y se calcula en `packages/ticketing-domain`:

| Condición en PostgreSQL | `TicketPassStatus` (`@eventos/ui`) | Sello Visible |
| :--- | :---: | :--- |
| `tickets.status = 'checked_in'` | `"scanned"` | **`ESCANEADO`** |
| `tickets.status = 'transferred'` | `"transferred"` | **`TRANSFERIDO`** |
| `tickets.status IN ('revoked', 'refunded')` | `"revoked"` | **`REVOCADO`** |
| `tickets.status = 'valid'` y `ticket_types.kind = 'cortesia'` | `"courtesy"` | **`CORTESÍA`** |
| `tickets.status = 'valid'` y `ticket_types.kind = 'table'` | `"vip-table"` | **`MESA VIP`** |
| `tickets.status IN ('valid', 'resale_listed')` (resto) | `"valid"` | *(Sin sello — QR activo)* |
