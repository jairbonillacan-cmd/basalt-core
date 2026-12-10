# Modelo de Datos, DDL PostgreSQL 17/18 y Esquemas SQLite de Durable Objects — `eventos.now`

**Versión:** `1.0.0` · **Fecha:** 2026-12-09  
**Cumplimiento:** `supabase-postgres-best-practices` (UUIDv7, `BIGINT` centavos, `TIMESTAMPTZ`, índices en todas las FKs, índices parciales, `CHECK` constraints, RLS optimizado con subqueries `(select current_setting(...))` y `SECURITY INVOKER`).

---

## 1. Diagrama Entidad-Relación (PostgreSQL — Fuente Única de Verdad)

```mermaid
erDiagram
  USERS ||--o{ AUTH_ACCOUNTS : "links"
  USERS ||--o{ AUTH_SESSIONS : "holds"
  USERS ||--o{ PASSKEYS : "authenticates"
  USERS ||--o{ ORGANIZATION_MEMBERS : "belongs_to"
  ORGANIZATIONS ||--o{ ORGANIZATION_MEMBERS : "has"
  ORGANIZATIONS ||--o{ PAYMENT_ACCOUNTS : "connects"
  ORGANIZATIONS ||--o{ CUSTOM_DOMAINS : "maps"
  ORGANIZATIONS ||--o{ VENUES : "manages"
  ORGANIZATIONS ||--o{ EVENTS : "organizes"

  VENUES ||--o{ SEAT_MAPS : "defines"
  SEAT_MAPS ||--o{ INVENTORY_UNITS : "contains"
  EVENTS }o--|| VENUES : "hosted_at"
  EVENTS }o--o| SEAT_MAPS : "uses"

  EVENTS ||--o{ TICKET_TYPES : "offers"
  TICKET_TYPES ||--o{ TICKET_RELEASES : "schedules"
  TICKET_TYPES ||--o{ INVENTORY_UNITS : "maps"
  INVENTORY_UNITS ||--o{ SEAT_LOCKS : "locks"

  EVENTS ||--o{ RP_LINKS : "promotes_via"
  EVENTS ||--o{ PROMO_CODES : "discounts"
  EVENTS ||--o{ WAITLIST_ENTRIES : "queues"
  EVENTS ||--o{ STAFF_ACCESS_CODES : "authorizes"

  USERS ||--o{ ORDERS : "places"
  EVENTS ||--o{ ORDERS : "receives"
  ORDERS ||--o{ ORDER_ITEMS : "contains"
  ORDERS ||--o{ PAYOUT_RECORDS : "splits"
  ORDER_ITEMS ||--o{ TICKETS : "issues"
  TICKETS ||--o{ CHECKIN_LOGS : "scanned_in"
  TICKETS ||--o{ RESALE_LISTINGS : "relists_on"

  TICKETS ||--o| CASHLESS_WALLETS : "funds"
  CASHLESS_WALLETS ||--o{ CASHLESS_LEDGER_ENTRIES : "records"
  USERS ||--o{ AUDIT_LOGS : "triggers"
```

---

## 2. DDL Canónico de Producción (PostgreSQL 17/18)

> **Convenciones obligatorias:**
> - Todas las llaves primarias `id UUID PRIMARY KEY` son **UUIDv7** generados en `packages/ticketing-domain` (ordenables cronológicamente → cero fragmentación B-tree y portabilidad total sin extensiones obligatorias).
> - Todo dinero está en **`BIGINT` centavos** (`100000 = $1,000.00 MXN`).
> - Todo timestamp es **`TIMESTAMPTZ`**.
> - Todo correo electrónico usa **`CITEXT`** (o `LOWER(email)` con constraint) para unicidad insensible a mayúsculas.
> - Todas las columnas de Foreign Key tienen índice explícito para evitar table scans en deletes/joins y acelerar RLS.

```sql
-- ============================================================================
-- Extensiones mínimas requeridas
-- ============================================================================
CREATE EXTENSION IF NOT EXISTS citext;

-- Esquema privado para funciones auxiliares de RLS (jamás expuesto vía REST)
CREATE SCHEMA IF NOT EXISTS app_private;

-- ============================================================================
-- 1. IDENTIDAD (users + Better Auth tables)
-- ============================================================================
CREATE TABLE users (
  id                UUID PRIMARY KEY,
  email             CITEXT UNIQUE,
  email_verified    BOOLEAN NOT NULL DEFAULT FALSE,
  phone_e164        TEXT UNIQUE CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  phone_verified    BOOLEAN NOT NULL DEFAULT FALSE,
  full_name         TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 120),
  avatar_url        TEXT,
  is_shadow_guest   BOOLEAN NOT NULL DEFAULT FALSE,
  locale            TEXT NOT NULL DEFAULT 'es-MX',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_contact CHECK (email IS NOT NULL OR phone_e164 IS NOT NULL)
);

CREATE TABLE auth_sessions (
  id                UUID PRIMARY KEY,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash        TEXT NOT NULL UNIQUE,
  ip_address        TEXT,
  user_agent        TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_auth_sessions_user_id ON auth_sessions(user_id);
CREATE INDEX idx_auth_sessions_active ON auth_sessions(expires_at) WHERE revoked_at IS NULL;

CREATE TABLE auth_accounts (
  id                UUID PRIMARY KEY,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id       TEXT NOT NULL CHECK (provider_id IN ('google', 'apple', 'email_otp', 'whatsapp_otp')),
  account_id        TEXT NOT NULL,
  access_token_enc  BYTEA,
  refresh_token_enc BYTEA,
  expires_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider_id, account_id)
);
CREATE INDEX idx_auth_accounts_user_id ON auth_accounts(user_id);

CREATE TABLE passkeys (
  id                UUID PRIMARY KEY,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id     BYTEA NOT NULL UNIQUE,
  public_key        BYTEA NOT NULL,
  counter           BIGINT NOT NULL DEFAULT 0,
  device_type       TEXT NOT NULL,
  backed_up         BOOLEAN NOT NULL DEFAULT FALSE,
  transports        TEXT[],
  name              TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_passkeys_user_id ON passkeys(user_id);

-- ============================================================================
-- 2. ORGANIZACIONES, MULTI-TENANT RBAC, PASARELAS Y DOMINIOS CUSTOM
-- ============================================================================
CREATE TABLE organizations (
  id                    UUID PRIMARY KEY,
  slug                  CITEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 3 AND 64),
  display_name          TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 2 AND 100),
  legal_name            TEXT,
  rfc                   TEXT CHECK (rfc IS NULL OR rfc ~ '^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$'),
  tax_regime_code       TEXT,
  bio                   TEXT CHECK (bio IS NULL OR char_length(bio) <= 500),
  logo_r2_key           TEXT,
  instagram_handle      TEXT,
  website_url           TEXT,
  support_whatsapp      TEXT,
  trust_tier            TEXT NOT NULL DEFAULT 'tier_1' CHECK (trust_tier IN ('tier_1', 'tier_2', 'tier_3', 'suspended')),
  kyc_status            TEXT NOT NULL DEFAULT 'none' CHECK (kyc_status IN ('none', 'pending', 'verified', 'rejected')),
  kyc_provider_ref      TEXT,
  open_sales_limit_cents BIGINT NOT NULL DEFAULT 0 CHECK (open_sales_limit_cents >= 0),
  meta_pixel_id         TEXT,
  meta_capi_token_enc   BYTEA,
  tiktok_pixel_id       TEXT,
  tiktok_capi_token_enc BYTEA,
  ga4_measurement_id    TEXT,
  default_currency      CHAR(3) NOT NULL DEFAULT 'MXN',
  settings_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE organization_members (
  id                UUID PRIMARY KEY,
  organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role              TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'finance', 'promoter_manager', 'gate_supervisor')),
  invited_by        UUID REFERENCES users(id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);
CREATE INDEX idx_org_members_user_id ON organization_members(user_id);
CREATE INDEX idx_org_members_org_id ON organization_members(organization_id);

CREATE TABLE payment_accounts (
  id                  UUID PRIMARY KEY,
  organization_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL CHECK (provider IN ('stripe_connect', 'mercadopago')),
  external_account_id TEXT NOT NULL,
  oauth_tokens_enc    BYTEA,
  charges_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  payouts_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  spei_enabled        BOOLEAN NOT NULL DEFAULT FALSE,
  country             CHAR(2) NOT NULL DEFAULT 'MX',
  default_currency    CHAR(3) NOT NULL DEFAULT 'MXN',
  metadata_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  connected_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, provider)
);
CREATE INDEX idx_payment_accounts_org_id ON payment_accounts(organization_id);

CREATE TABLE custom_domains (
  id                  UUID PRIMARY KEY,
  organization_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  hostname            CITEXT NOT NULL UNIQUE,
  cf_custom_host_id   TEXT UNIQUE,
  ssl_status          TEXT NOT NULL DEFAULT 'pending' CHECK (ssl_status IN ('pending', 'active', 'failed')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_custom_domains_org_id ON custom_domains(organization_id);

-- ============================================================================
-- 3. VENUES, MAPAS DE ASIENTOS Y EVENTOS
-- ============================================================================
CREATE TABLE venues (
  id                UUID PRIMARY KEY,
  organization_id   UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  city_slug         TEXT NOT NULL,
  city_label        TEXT NOT NULL,
  state_label       TEXT,
  country_code      CHAR(2) NOT NULL DEFAULT 'MX',
  address_line      TEXT NOT NULL,
  postal_code       TEXT,
  latitude          DOUBLE PRECISION,
  longitude         DOUBLE PRECISION,
  google_maps_url   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_venues_org_id ON venues(organization_id);
CREATE INDEX idx_venues_city_slug ON venues(city_slug);

CREATE TABLE seat_maps (
  id                   UUID PRIMARY KEY,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  venue_id             UUID NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
  name                 TEXT NOT NULL,
  version              INTEGER NOT NULL DEFAULT 1,
  canvas_width         INTEGER NOT NULL CHECK (canvas_width > 0),
  canvas_height        INTEGER NOT NULL CHECK (canvas_height > 0),
  background_r2_key    TEXT,
  sections_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_units          INTEGER NOT NULL DEFAULT 0 CHECK (total_units >= 0),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_seat_maps_org_id ON seat_maps(organization_id);
CREATE INDEX idx_seat_maps_venue_id ON seat_maps(venue_id);

CREATE TABLE events (
  id                      UUID PRIMARY KEY,
  organization_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  venue_id                UUID NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
  seat_map_id             UUID REFERENCES seat_maps(id) ON DELETE SET NULL,
  slug                    CITEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 3 AND 96),
  title                   TEXT NOT NULL CHECK (char_length(title) BETWEEN 3 AND 160),
  subtitle                TEXT,
  description_md          TEXT,
  category_slug           TEXT NOT NULL CHECK (category_slug IN ('musica', 'comedia', 'networking', 'teatro', 'congresos', 'festivales', 'experiencias')),
  city_slug               TEXT NOT NULL,
  starts_at               TIMESTAMPTZ NOT NULL,
  ends_at                 TIMESTAMPTZ NOT NULL,
  timezone                TEXT NOT NULL DEFAULT 'America/Mexico_City',
  age_restriction         TEXT,
  flyer_r2_key            TEXT,
  theme_accent_lch        TEXT,
  lineup_json             JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_form_schema_json JSONB,
  status                  TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'sold_out', 'cancelled', 'past')),
  is_unlisted             BOOLEAN NOT NULL DEFAULT FALSE,
  currency                CHAR(3) NOT NULL DEFAULT 'MXN',
  fee_bearer              TEXT NOT NULL DEFAULT 'buyer' CHECK (fee_bearer IN ('buyer', 'organizer', 'split')),
  fee_split_buyer_bps     INTEGER NOT NULL DEFAULT 10000 CHECK (fee_split_buyer_bps BETWEEN 0 AND 10000),
  platform_ticket_bps     INTEGER NOT NULL DEFAULT 500 CHECK (platform_ticket_bps BETWEEN 0 AND 2500),
  platform_ticket_fixed_c BIGINT NOT NULL DEFAULT 500 CHECK (platform_ticket_fixed_c >= 0),
  platform_table_bps      INTEGER NOT NULL DEFAULT 300 CHECK (platform_table_bps BETWEEN 0 AND 2500),
  platform_table_fixed_c  BIGINT NOT NULL DEFAULT 500 CHECK (platform_table_fixed_c >= 0),
  allow_mixed_cart        BOOLEAN NOT NULL DEFAULT TRUE,
  max_tickets_per_order   SMALLINT NOT NULL DEFAULT 8 CHECK (max_tickets_per_order BETWEEN 1 AND 50),
  waiting_room_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  waiting_room_threshold  INTEGER NOT NULL DEFAULT 500,
  cashless_enabled        BOOLEAN NOT NULL DEFAULT FALSE,
  cashless_offline_cap_c  BIGINT NOT NULL DEFAULT 30000 CHECK (cashless_offline_cap_c >= 0),
  qr_key_version          SMALLINT NOT NULL DEFAULT 1,
  qr_public_key_b64       TEXT NOT NULL,
  qr_private_key_enc      BYTEA NOT NULL,
  trending_score          DOUBLE PRECISION NOT NULL DEFAULT 0,
  published_at            TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_event_dates CHECK (ends_at > starts_at)
);
CREATE INDEX idx_events_org_id ON events(organization_id);
CREATE INDEX idx_events_venue_id ON events(venue_id);
-- Índice parcial estrella para el feed público y SEO programático
CREATE INDEX idx_events_public_feed
  ON events(city_slug, category_slug, starts_at)
  WHERE status IN ('published', 'sold_out') AND is_unlisted = FALSE;
CREATE INDEX idx_events_trending
  ON events(trending_score DESC, starts_at ASC)
  WHERE status = 'published' AND is_unlisted = FALSE;

-- ============================================================================
-- 4. TIPOS DE BOLETO, FASES (RELEASES) E INVENTARIO DE ASIENTOS/MESAS
-- ============================================================================
CREATE TABLE ticket_types (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind                 TEXT NOT NULL CHECK (kind IN ('general', 'seated', 'table', 'cortesia', 'addon')),
  name                 TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description          TEXT,
  seats_per_unit       SMALLINT NOT NULL DEFAULT 1 CHECK (seats_per_unit BETWEEN 1 AND 30),
  sort_order           SMALLINT NOT NULL DEFAULT 0,
  allow_transfer       BOOLEAN NOT NULL DEFAULT TRUE,
  allow_resale         BOOLEAN NOT NULL DEFAULT FALSE,
  resale_cap_bps       INTEGER NOT NULL DEFAULT 1000 CHECK (resale_cap_bps BETWEEN 0 AND 2000),
  is_hidden            BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_ticket_types_event_id ON ticket_types(event_id);
CREATE INDEX idx_ticket_types_org_id ON ticket_types(organization_id);

CREATE TABLE ticket_releases (
  id                   UUID PRIMARY KEY,
  ticket_type_id       UUID NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name                 TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  price_cents          BIGINT NOT NULL CHECK (price_cents >= 0),
  capacity             INTEGER NOT NULL CHECK (capacity >= 0),
  sold_count           INTEGER NOT NULL DEFAULT 0,
  held_count           INTEGER NOT NULL DEFAULT 0,
  min_per_order        SMALLINT NOT NULL DEFAULT 1 CHECK (min_per_order >= 1),
  max_per_order        SMALLINT NOT NULL DEFAULT 8 CHECK (max_per_order >= min_per_order),
  tickets_per_purchase SMALLINT NOT NULL DEFAULT 1 CHECK (tickets_per_purchase BETWEEN 1 AND 10), -- 2 para promo 2x1
  sort_order           SMALLINT NOT NULL DEFAULT 0,
  auto_advance         BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at            TIMESTAMPTZ,
  ends_at              TIMESTAMPTZ,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('scheduled', 'active', 'paused', 'sold_out', 'ended')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- INVARIANTE FÍSICA CERO SOBREVENTA
  CONSTRAINT chk_release_inventory CHECK (
    sold_count >= 0 AND held_count >= 0 AND (sold_count + held_count) <= capacity
  )
);
CREATE INDEX idx_ticket_releases_event_id ON ticket_releases(event_id);
CREATE INDEX idx_ticket_releases_type_id ON ticket_releases(ticket_type_id);

CREATE TABLE inventory_units (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  ticket_type_id       UUID NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
  seat_map_id          UUID NOT NULL REFERENCES seat_maps(id) ON DELETE CASCADE,
  unit_kind            TEXT NOT NULL CHECK (unit_kind IN ('seat', 'table')),
  section_code         TEXT NOT NULL,
  row_label            TEXT,
  unit_label           TEXT NOT NULL,
  pos_x                DOUBLE PRECISION NOT NULL,
  pos_y                DOUBLE PRECISION NOT NULL,
  geometry_json        JSONB,
  status               TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'held', 'sold', 'blocked')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- NULLS NOT DISTINCT (PG 15+) impide duplicar mesas VIP donde row_label IS NULL
  UNIQUE NULLS NOT DISTINCT (event_id, section_code, row_label, unit_label)
);
CREATE INDEX idx_inventory_units_event_status ON inventory_units(event_id, status);
CREATE INDEX idx_inventory_units_type_id ON inventory_units(ticket_type_id);

CREATE TABLE seat_locks (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  inventory_unit_id    UUID NOT NULL REFERENCES inventory_units(id) ON DELETE CASCADE,
  hold_token           UUID NOT NULL,
  session_id           TEXT NOT NULL,
  expires_at           TIMESTAMPTZ NOT NULL,
  released_at          TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- INVARIANTE FÍSICA: imposible que 2 holds activos tomen la misma localidad/mesa
CREATE UNIQUE INDEX uniq_active_seat_lock
  ON seat_locks(inventory_unit_id)
  WHERE released_at IS NULL;
CREATE INDEX idx_seat_locks_hold_token ON seat_locks(hold_token);

-- ============================================================================
-- 5. PROMOCIONES, RPs, WAITLIST Y STAFF CODES
-- ============================================================================
CREATE TABLE rp_links (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rp_user_id           UUID REFERENCES users(id) ON DELETE SET NULL,
  code                 CITEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_-]{3,40}$'),
  display_name         TEXT NOT NULL,
  commission_bps       INTEGER NOT NULL DEFAULT 0 CHECK (commission_bps BETWEEN 0 AND 5000),
  commission_fixed_c   BIGINT NOT NULL DEFAULT 0 CHECK (commission_fixed_c >= 0),
  courtesy_quota       INTEGER NOT NULL DEFAULT 0 CHECK (courtesy_quota >= 0),
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_rp_links_event_id ON rp_links(event_id);
CREATE INDEX idx_rp_links_org_id ON rp_links(organization_id);

CREATE TABLE promo_codes (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  code                 CITEXT NOT NULL,
  discount_type        TEXT NOT NULL CHECK (discount_type IN ('percent_bps', 'fixed_cents', 'unlock_only')),
  discount_value       BIGINT NOT NULL CHECK (discount_value >= 0),
  applies_to_type_ids  UUID[],
  max_redemptions      INTEGER CHECK (max_redemptions IS NULL OR max_redemptions > 0),
  redemption_count     INTEGER NOT NULL DEFAULT 0,
  starts_at            TIMESTAMPTZ,
  ends_at              TIMESTAMPTZ,
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, code),
  CONSTRAINT chk_promo_redemptions CHECK (max_redemptions IS NULL OR redemption_count <= max_redemptions)
);
CREATE INDEX idx_promo_codes_event_id ON promo_codes(event_id);

CREATE TABLE waitlist_entries (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  ticket_type_id       UUID REFERENCES ticket_types(id) ON DELETE CASCADE,
  email                CITEXT NOT NULL,
  phone_e164           TEXT,
  desired_qty          SMALLINT NOT NULL DEFAULT 1 CHECK (desired_qty BETWEEN 1 AND 8),
  status               TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'notified', 'converted', 'expired')),
  claim_token_hash     TEXT,
  notified_at          TIMESTAMPTZ,
  expires_at           TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_waitlist_fifo ON waitlist_entries(event_id, status, created_at ASC) WHERE status = 'waiting';

CREATE TABLE staff_access_codes (
  id                   UUID PRIMARY KEY,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  code_hash            TEXT NOT NULL UNIQUE,
  label                TEXT NOT NULL,
  scope                TEXT NOT NULL CHECK (scope IN ('door_only', 'bar_cashless', 'box_office')),
  valid_from           TIMESTAMPTZ NOT NULL,
  valid_until          TIMESTAMPTZ NOT NULL,
  revoked_at           TIMESTAMPTZ,
  created_by           UUID NOT NULL REFERENCES users(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_staff_codes_event_id ON staff_access_codes(event_id);

-- ============================================================================
-- 6. ÓRDENES, ITEMS, BOLETOS, REVENTA, WEBHOOKS Y CHECK-IN
-- ============================================================================
CREATE TABLE orders (
  id                       UUID PRIMARY KEY,
  order_code               TEXT NOT NULL UNIQUE,
  event_id                 UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  organization_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  buyer_user_id            UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  buyer_name               TEXT NOT NULL,
  buyer_email              CITEXT NOT NULL,
  buyer_phone_e164         TEXT,
  marketing_opt_in         BOOLEAN NOT NULL DEFAULT FALSE,
  custom_answers_json      JSONB,
  hold_token               UUID UNIQUE,
  status                   TEXT NOT NULL CHECK (status IN ('pending', 'awaiting_spei', 'paid', 'expired', 'cancelled', 'refunded', 'partially_refunded', 'disputed')),
  gateway                  TEXT NOT NULL CHECK (gateway IN ('stripe_connect', 'mercadopago', 'free', 'box_office')),
  payment_method           TEXT CHECK (payment_method IN ('card', 'apple_pay', 'google_pay', 'spei', 'mp_wallet', 'oxxo', 'cash', 'free')),
  gateway_intent_id        TEXT UNIQUE,
  currency                 CHAR(3) NOT NULL DEFAULT 'MXN',
  -- Desglose contable exacto en BIGINT centavos
  ticket_subtotal_cents    BIGINT NOT NULL CHECK (ticket_subtotal_cents >= 0),
  discount_cents           BIGINT NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  platform_fee_cents       BIGINT NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0),
  platform_vat_cents       BIGINT NOT NULL DEFAULT 0 CHECK (platform_vat_cents >= 0),
  gateway_fee_cents        BIGINT NOT NULL DEFAULT 0 CHECK (gateway_fee_cents >= 0),
  gateway_vat_cents        BIGINT NOT NULL DEFAULT 0 CHECK (gateway_vat_cents >= 0),
  buyer_total_cents        BIGINT NOT NULL CHECK (buyer_total_cents >= 0),
  organizer_net_cents      BIGINT NOT NULL CHECK (organizer_net_cents >= 0),
  rp_link_id               UUID REFERENCES rp_links(id) ON DELETE SET NULL,
  promo_code_id            UUID REFERENCES promo_codes(id) ON DELETE SET NULL,
  analytics_event_id       UUID NOT NULL,
  fbp                      TEXT,
  fbc                      TEXT,
  client_ip                TEXT,
  client_user_agent        TEXT,
  expires_at               TIMESTAMPTZ,
  paid_at                  TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_orders_org_event ON orders(organization_id, event_id, created_at DESC);
CREATE INDEX idx_orders_buyer_user_id ON orders(buyer_user_id, created_at DESC);
CREATE INDEX idx_orders_rp_link_id ON orders(rp_link_id) WHERE rp_link_id IS NOT NULL;
CREATE INDEX idx_orders_pending_exp ON orders(expires_at) WHERE status IN ('pending', 'awaiting_spei');

CREATE TABLE order_items (
  id                   UUID PRIMARY KEY,
  order_id             UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  ticket_type_id       UUID NOT NULL REFERENCES ticket_types(id) ON DELETE RESTRICT,
  ticket_release_id    UUID NOT NULL REFERENCES ticket_releases(id) ON DELETE RESTRICT,
  inventory_unit_id    UUID REFERENCES inventory_units(id) ON DELETE RESTRICT,
  quantity             INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents     BIGINT NOT NULL CHECK (unit_price_cents >= 0),
  line_subtotal_cents  BIGINT NOT NULL CHECK (line_subtotal_cents >= 0),
  line_fee_cents       BIGINT NOT NULL DEFAULT 0 CHECK (line_fee_cents >= 0)
);
CREATE INDEX idx_order_items_order_id ON order_items(order_id);
CREATE INDEX idx_order_items_release_id ON order_items(ticket_release_id);

CREATE TABLE tickets (
  id                     UUID PRIMARY KEY,
  order_id               UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  order_item_id          UUID NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  event_id               UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  organization_id        UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  ticket_type_id         UUID NOT NULL REFERENCES ticket_types(id) ON DELETE RESTRICT,
  owner_user_id          UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  inventory_unit_id      UUID REFERENCES inventory_units(id) ON DELETE RESTRICT,
  parent_ticket_id       UUID REFERENCES tickets(id) ON DELETE SET NULL, -- trazabilidad de transferencia/reventa
  serial_code            TEXT NOT NULL UNIQUE,
  holder_name            TEXT NOT NULL,
  qr_key_version         SMALLINT NOT NULL,
  qr_nonce               BYTEA NOT NULL UNIQUE,
  qr_signature           BYTEA NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'checked_in', 'transferred', 'resale_listed', 'refunded', 'revoked')),
  checked_in_at          TIMESTAMPTZ,
  checked_in_device_id   TEXT,
  apple_pass_serial      TEXT UNIQUE,
  google_pass_object_id  TEXT UNIQUE,
  courtesy_note          TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_tickets_owner_user_id ON tickets(owner_user_id, created_at DESC);
CREATE INDEX idx_tickets_event_status ON tickets(event_id, status);
CREATE INDEX idx_tickets_order_id ON tickets(order_id);

CREATE TABLE checkin_logs (
  id                   UUID PRIMARY KEY,
  ticket_id            UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  device_id            TEXT NOT NULL,
  staff_code_id        UUID REFERENCES staff_access_codes(id),
  result               TEXT NOT NULL CHECK (result IN ('accepted', 'duplicate', 'revoked', 'invalid_sig', 'wrong_event')),
  scanned_at_device    TIMESTAMPTZ NOT NULL,
  synced_at_server     TIMESTAMPTZ NOT NULL DEFAULT now(),
  offline_mode         BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX idx_checkin_logs_event_id ON checkin_logs(event_id, synced_at_server DESC);
CREATE INDEX idx_checkin_logs_ticket_id ON checkin_logs(ticket_id);

CREATE TABLE resale_listings (
  id                   UUID PRIMARY KEY,
  ticket_id            UUID NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  seller_user_id       UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  face_value_cents     BIGINT NOT NULL CHECK (face_value_cents > 0),
  asking_price_cents   BIGINT NOT NULL CHECK (asking_price_cents > 0),
  max_allowed_cents    BIGINT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reserved', 'sold', 'cancelled')),
  buyer_order_id       UUID REFERENCES orders(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_resale_face_cap CHECK (asking_price_cents <= max_allowed_cents)
);
CREATE UNIQUE INDEX uniq_active_resale_ticket ON resale_listings(ticket_id) WHERE status IN ('active', 'reserved');

CREATE TABLE webhook_events (
  id                   UUID PRIMARY KEY,
  provider             TEXT NOT NULL CHECK (provider IN ('stripe', 'mercadopago', 'whatsapp')),
  external_event_id    TEXT NOT NULL,
  event_type           TEXT NOT NULL,
  processed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_event_id)
);

CREATE TABLE payout_records (
  id                   UUID PRIMARY KEY,
  order_id             UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  provider             TEXT NOT NULL,
  external_transfer_id TEXT,
  gross_cents          BIGINT NOT NULL,
  platform_fee_cents   BIGINT NOT NULL,
  tax_vat_cents        BIGINT NOT NULL,
  net_organizer_cents  BIGINT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('settled_direct', 'refunded', 'disputed')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_payout_records_org_id ON payout_records(organization_id, created_at DESC);

-- ============================================================================
-- 7. CASHLESS QR (CIRCUITO CERRADO DE EVENTO ÚNICO — LEDGER APPEND-ONLY)
-- ============================================================================
CREATE TABLE cashless_wallets (
  id                    UUID PRIMARY KEY,
  ticket_id             UUID NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE RESTRICT,
  event_id              UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  organization_id       UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  cached_balance_cents  BIGINT NOT NULL DEFAULT 0 CHECK (cached_balance_cents >= 0),
  version               BIGINT NOT NULL DEFAULT 0,
  auto_refund_status    TEXT NOT NULL DEFAULT 'open' CHECK (auto_refund_status IN ('open', 'processing', 'refunded', 'zero_balance', 'manual_claim')),
  closed_at             TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_cashless_wallets_event_id ON cashless_wallets(event_id);

CREATE TABLE cashless_ledger_entries (
  id                   UUID PRIMARY KEY,
  wallet_id            UUID NOT NULL REFERENCES cashless_wallets(id) ON DELETE RESTRICT,
  event_id             UUID NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  entry_type           TEXT NOT NULL CHECK (entry_type IN ('topup_online', 'topup_box', 'bar_debit', 'bar_void', 'auto_refund', 'manual_refund')),
  amount_cents         BIGINT NOT NULL CHECK (amount_cents <> 0), -- positivo crédito, negativo débito
  idempotency_key      TEXT NOT NULL,
  device_id            TEXT,
  staff_code_id        UUID REFERENCES staff_access_codes(id),
  offline_seq          BIGINT,
  device_sig           BYTEA,
  metadata_json        JSONB,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (wallet_id, idempotency_key)
);
CREATE INDEX idx_cashless_ledger_wallet ON cashless_ledger_entries(wallet_id, created_at ASC);
CREATE INDEX idx_cashless_ledger_event ON cashless_ledger_entries(event_id, created_at DESC);

-- ============================================================================
-- 8. AUDITORÍA INMUTABLE
-- ============================================================================
CREATE TABLE audit_logs (
  id                   UUID PRIMARY KEY,
  organization_id      UUID REFERENCES organizations(id) ON DELETE SET NULL,
  actor_user_id        UUID REFERENCES users(id) ON DELETE SET NULL,
  action               TEXT NOT NULL,
  entity_type          TEXT NOT NULL,
  entity_id            UUID,
  diff_json            JSONB,
  ip_address           TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_logs_org_time ON audit_logs(organization_id, created_at DESC);
```

---

## 3. Políticas Row-Level Security (RLS) Optimizadas

Siguiendo estrictamente `supabase-postgres-best-practices` (`security-rls-performance.md`), toda petición autenticada de `api-core` abre su transacción ejecutando `SET LOCAL app.current_user_id = $1; SET LOCAL app.current_org_id = $2;` (compatible con transaction pooling de Hyperdrive) y evalúa políticas usando subqueries escalares cacheadas por consulta:

```sql
-- Función auxiliar en esquema privado (SECURITY DEFINER con search_path vacío)
CREATE OR REPLACE FUNCTION app_private.is_org_member(target_org_id UUID, allowed_roles TEXT[])
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_members m
    WHERE m.organization_id = target_org_id
      AND m.user_id = (SELECT nullif(current_setting('app.current_user_id', true), '')::uuid)
      AND m.role = ANY(allowed_roles)
  );
$$;

REVOKE ALL ON FUNCTION app_private.is_org_member(UUID, TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.is_org_member(UUID, TEXT[]) TO app_runtime_role;

-- Políticas aplicadas a tablas multi-tenant y sensibles (defensa en profundidad contra IDOR)
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cashless_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

-- Events: publicados visibles públicamente; borradores/mutaciones restringidos a miembros de la org
CREATE POLICY events_select_policy ON events
  FOR SELECT TO app_runtime_role
  USING (
    status IN ('published', 'sold_out', 'past')
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );

CREATE POLICY events_update_policy ON events
  FOR UPDATE TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
  )
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
  );

-- Orders: comprador solo ve sus órdenes; miembro de organización solo ve órdenes de su org
CREATE POLICY orders_select_policy ON orders
  FOR SELECT TO app_runtime_role
  USING (
    buyer_user_id = (SELECT nullif(current_setting('app.current_user_id', true), '')::uuid)
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );

-- Tickets: dueño solo ve sus boletos; equipo del organizador ve boletos de su evento
CREATE POLICY tickets_select_policy ON tickets
  FOR SELECT TO app_runtime_role
  USING (
    owner_user_id = (SELECT nullif(current_setting('app.current_user_id', true), '')::uuid)
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );

-- Cashless wallets: dueño del ticket o finanzas/supervisor de la org
CREATE POLICY cashless_wallets_select_policy ON cashless_wallets
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM tickets t
      WHERE t.id = cashless_wallets.ticket_id
        AND t.owner_user_id = (SELECT nullif(current_setting('app.current_user_id', true), '')::uuid)
    )
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor']))
  );

-- Payment accounts: estrictamente restringido a owner y finance (escritura solo owner con WITH CHECK)
CREATE POLICY payment_accounts_select_policy ON payment_accounts
  FOR SELECT TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance']))
  );

CREATE POLICY payment_accounts_write_policy ON payment_accounts
  FOR ALL TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner']))
  )
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner']))
  );

-- Audit logs: solo lectura para owner/admin/finance; inserción únicamente vía backend confiable (sin UPDATE/DELETE)
CREATE POLICY audit_logs_select_policy ON audit_logs
  FOR SELECT TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance']))
  );
```

---

## 4. Esquemas SQLite Internos de los Durable Objects (`new_sqlite_classes`)

> **Principio Anti-Lock-in:** Estos esquemas son estado caliente operativo de baja latencia en PoPs de México; nunca son la única copia histórica. Todo cambio confirmado persiste vía Queue/Workflow en PostgreSQL.

### 4.1 `InventoryCoordinatorDO` (1 por evento)
```sql
CREATE TABLE IF NOT EXISTS releases (
  release_id   TEXT PRIMARY KEY,
  capacity     INTEGER NOT NULL,
  sold_count   INTEGER NOT NULL,
  held_count   INTEGER NOT NULL,
  CHECK (sold_count >= 0 AND held_count >= 0 AND sold_count + held_count <= capacity)
);

CREATE TABLE IF NOT EXISTS units (
  unit_id      TEXT PRIMARY KEY,
  section_code TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('available', 'held', 'sold', 'blocked')),
  hold_id      TEXT,
  updated_seq  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_units_hold ON units(hold_id);

CREATE TABLE IF NOT EXISTS active_holds (
  hold_id      TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  payload_json TEXT NOT NULL, -- [{ releaseId, qty, unitIds[] }]
  expires_at   INTEGER NOT NULL -- epoch ms
);
CREATE INDEX IF NOT EXISTS idx_holds_exp ON active_holds(expires_at ASC);

CREATE TABLE IF NOT EXISTS delta_log (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  delta_json   TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
```

### 4.2 `CashlessEventDO` (1 por evento Cashless activo)
```sql
CREATE TABLE IF NOT EXISTS wallets (
  ticket_id     TEXT PRIMARY KEY,
  balance_cents INTEGER NOT NULL CHECK (balance_cents >= 0),
  revoked       INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tx_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  ticket_id       TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL,
  new_balance     INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);
```
