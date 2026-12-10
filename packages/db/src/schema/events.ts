import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, citext } from "./custom-types";
import { users } from "./identity";
import { organizations } from "./organizations";

export const venues = pgTable(
  "venues",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    citySlug: text("city_slug").notNull(),
    cityLabel: text("city_label").notNull(),
    stateLabel: text("state_label"),
    countryCode: char("country_code", { length: 2 }).notNull().default("MX"),
    addressLine: text("address_line").notNull(),
    postalCode: text("postal_code"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    googleMapsUrl: text("google_maps_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_venues_org_id").on(t.organizationId),
    index("idx_venues_city_slug").on(t.citySlug),
    check("chk_venue_name", sql`char_length(${t.name}) BETWEEN 2 AND 120`),
  ],
);

export const seatMaps = pgTable(
  "seat_maps",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    venueId: uuid("venue_id")
      .notNull()
      .references(() => venues.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: integer("version").notNull().default(1),
    canvasWidth: integer("canvas_width").notNull(),
    canvasHeight: integer("canvas_height").notNull(),
    backgroundR2Key: text("background_r2_key"),
    sectionsJson: jsonb("sections_json").$type<unknown[]>().notNull().default([]),
    totalUnits: integer("total_units").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_seat_maps_org_id").on(t.organizationId),
    index("idx_seat_maps_venue_id").on(t.venueId),
    check("chk_seat_map_width", sql`${t.canvasWidth} > 0`),
    check("chk_seat_map_height", sql`${t.canvasHeight} > 0`),
    check("chk_seat_map_total_units", sql`${t.totalUnits} >= 0`),
  ],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    venueId: uuid("venue_id")
      .notNull()
      .references(() => venues.id, { onDelete: "restrict" }),
    seatMapId: uuid("seat_map_id").references(() => seatMaps.id, { onDelete: "set null" }),
    slug: citext("slug").notNull().unique(),
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    descriptionMd: text("description_md"),
    categorySlug: text("category_slug").notNull(),
    citySlug: text("city_slug").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    timezone: text("timezone").notNull().default("America/Mexico_City"),
    ageRestriction: text("age_restriction"),
    flyerR2Key: text("flyer_r2_key"),
    themeAccentLch: text("theme_accent_lch"),
    lineupJson: jsonb("lineup_json").$type<unknown[]>().notNull().default([]),
    customFormSchemaJson: jsonb("custom_form_schema_json").$type<Record<string, unknown> | null>(),
    status: text("status").notNull().default("draft"),
    isUnlisted: boolean("is_unlisted").notNull().default(false),
    currency: char("currency", { length: 3 }).notNull().default("MXN"),
    feeBearer: text("fee_bearer").notNull().default("buyer"),
    feeSplitBuyerBps: integer("fee_split_buyer_bps").notNull().default(10_000),
    platformTicketBps: integer("platform_ticket_bps").notNull().default(500),
    platformTicketFixedCents: bigint("platform_ticket_fixed_c", { mode: "bigint" })
      .notNull()
      .default(sql`500`),
    platformTableBps: integer("platform_table_bps").notNull().default(300),
    platformTableFixedCents: bigint("platform_table_fixed_c", { mode: "bigint" })
      .notNull()
      .default(sql`500`),
    allowMixedCart: boolean("allow_mixed_cart").notNull().default(true),
    maxTicketsPerOrder: smallint("max_tickets_per_order").notNull().default(8),
    waitingRoomEnabled: boolean("waiting_room_enabled").notNull().default(false),
    waitingRoomThreshold: integer("waiting_room_threshold").notNull().default(500),
    cashlessEnabled: boolean("cashless_enabled").notNull().default(false),
    cashlessOfflineCapCents: bigint("cashless_offline_cap_c", { mode: "bigint" })
      .notNull()
      .default(sql`30000`),
    qrKeyVersion: smallint("qr_key_version").notNull().default(1),
    qrPublicKeyB64: text("qr_public_key_b64").notNull(),
    qrPrivateKeyEnc: bytea("qr_private_key_enc").notNull(),
    trendingScore: doublePrecision("trending_score").notNull().default(0),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_events_org_id").on(t.organizationId),
    index("idx_events_venue_id").on(t.venueId),
    index("idx_events_seat_map_id")
      .on(t.seatMapId)
      .where(sql`${t.seatMapId} IS NOT NULL`),
    index("idx_events_public_feed")
      .on(t.citySlug, t.categorySlug, t.startsAt)
      .where(sql`${t.status} IN ('published', 'sold_out') AND ${t.isUnlisted} = FALSE`),
    index("idx_events_trending")
      .on(t.trendingScore, t.startsAt)
      .where(sql`${t.status} = 'published' AND ${t.isUnlisted} = FALSE`),
    check(
      "chk_event_slug",
      sql`${t.slug} ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(${t.slug}) BETWEEN 3 AND 80`,
    ),
    check("chk_event_title", sql`char_length(${t.title}) BETWEEN 3 AND 160`),
    check(
      "chk_event_category",
      sql`${t.categorySlug} IN ('musica', 'comedia', 'networking', 'teatro', 'congresos', 'festivales', 'experiencias')`,
    ),
    check("chk_event_status", sql`${t.status} IN ('draft', 'published', 'sold_out', 'cancelled', 'past')`),
    check("chk_event_fee_bearer", sql`${t.feeBearer} IN ('buyer', 'organizer', 'split')`),
    check("chk_event_split_bps", sql`${t.feeSplitBuyerBps} BETWEEN 0 AND 10000`),
    check("chk_event_ticket_bps", sql`${t.platformTicketBps} BETWEEN 0 AND 2500`),
    check("chk_event_ticket_fixed", sql`${t.platformTicketFixedCents} >= 0`),
    check("chk_event_table_bps", sql`${t.platformTableBps} BETWEEN 0 AND 2500`),
    check("chk_event_table_fixed", sql`${t.platformTableFixedCents} >= 0`),
    check("chk_event_max_per_order", sql`${t.maxTicketsPerOrder} BETWEEN 1 AND 50`),
    check("chk_event_cashless_cap", sql`${t.cashlessOfflineCapCents} >= 0`),
    check("chk_event_qr_key_version", sql`${t.qrKeyVersion} >= 1`),
    check("chk_event_dates", sql`${t.endsAt} > ${t.startsAt}`),
  ],
);

export const ticketTypes = pgTable(
  "ticket_types",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    seatsPerUnit: smallint("seats_per_unit").notNull().default(1),
    sortOrder: smallint("sort_order").notNull().default(0),
    allowTransfer: boolean("allow_transfer").notNull().default(true),
    allowResale: boolean("allow_resale").notNull().default(false),
    resaleCapBps: integer("resale_cap_bps").notNull().default(1000),
    isHidden: boolean("is_hidden").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_ticket_types_event_id").on(t.eventId),
    index("idx_ticket_types_org_id").on(t.organizationId),
    check("chk_ticket_type_kind", sql`${t.kind} IN ('general', 'seated', 'table', 'cortesia', 'addon')`),
    check("chk_ticket_type_name", sql`char_length(${t.name}) BETWEEN 1 AND 120`),
    check("chk_ticket_type_seats", sql`${t.seatsPerUnit} BETWEEN 1 AND 30`),
    check("chk_ticket_type_resale_cap", sql`${t.resaleCapBps} BETWEEN 0 AND 2000`),
  ],
);

export const ticketReleases = pgTable(
  "ticket_releases",
  {
    id: uuid("id").primaryKey(),
    ticketTypeId: uuid("ticket_type_id")
      .notNull()
      .references(() => ticketTypes.id, { onDelete: "cascade" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    priceCents: bigint("price_cents", { mode: "bigint" }).notNull(),
    capacity: integer("capacity").notNull(),
    soldCount: integer("sold_count").notNull().default(0),
    heldCount: integer("held_count").notNull().default(0),
    minPerOrder: smallint("min_per_order").notNull().default(1),
    maxPerOrder: smallint("max_per_order").notNull().default(8),
    ticketsPerPurchase: smallint("tickets_per_purchase").notNull().default(1),
    sortOrder: smallint("sort_order").notNull().default(0),
    autoAdvance: boolean("auto_advance").notNull().default(true),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_ticket_releases_event_id").on(t.eventId),
    index("idx_ticket_releases_type_id").on(t.ticketTypeId),
    index("idx_ticket_releases_org_id").on(t.organizationId),
    check("chk_release_name", sql`char_length(${t.name}) BETWEEN 1 AND 120`),
    check("chk_release_price", sql`${t.priceCents} >= 0`),
    check("chk_release_capacity", sql`${t.capacity} >= 0`),
    check("chk_release_min_max", sql`${t.minPerOrder} >= 1 AND ${t.maxPerOrder} >= ${t.minPerOrder}`),
    check("chk_release_tpp", sql`${t.ticketsPerPurchase} BETWEEN 1 AND 10`),
    check("chk_release_status", sql`${t.status} IN ('scheduled', 'active', 'paused', 'sold_out', 'ended')`),
    check(
      "chk_release_window",
      sql`${t.startsAt} IS NULL OR ${t.endsAt} IS NULL OR ${t.endsAt} > ${t.startsAt}`,
    ),
    // INVARIANTE FÍSICA CERO SOBREVENTA
    check(
      "chk_release_inventory",
      sql`${t.soldCount} >= 0 AND ${t.heldCount} >= 0 AND (${t.soldCount} + ${t.heldCount}) <= ${t.capacity}`,
    ),
  ],
);

export const inventoryUnits = pgTable(
  "inventory_units",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    ticketTypeId: uuid("ticket_type_id")
      .notNull()
      .references(() => ticketTypes.id, { onDelete: "cascade" }),
    seatMapId: uuid("seat_map_id")
      .notNull()
      .references(() => seatMaps.id, { onDelete: "cascade" }),
    unitKind: text("unit_kind").notNull(),
    sectionCode: text("section_code").notNull(),
    rowLabel: text("row_label"),
    unitLabel: text("unit_label").notNull(),
    posX: doublePrecision("pos_x").notNull(),
    posY: doublePrecision("pos_y").notNull(),
    geometryJson: jsonb("geometry_json").$type<Record<string, unknown> | null>(),
    status: text("status").notNull().default("available"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // NULLS NOT DISTINCT (PG 15+) impide duplicar mesas VIP donde row_label IS NULL
    unique("uniq_inventory_unit_location")
      .on(t.eventId, t.sectionCode, t.rowLabel, t.unitLabel)
      .nullsNotDistinct(),
    index("idx_inventory_units_event_status").on(t.eventId, t.status),
    index("idx_inventory_units_type_id").on(t.ticketTypeId),
    index("idx_inventory_units_seat_map_id").on(t.seatMapId),
    check("chk_inventory_unit_kind", sql`${t.unitKind} IN ('seat', 'table')`),
    check("chk_inventory_unit_status", sql`${t.status} IN ('available', 'held', 'sold', 'blocked')`),
  ],
);

export const seatLocks = pgTable(
  "seat_locks",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    inventoryUnitId: uuid("inventory_unit_id")
      .notNull()
      .references(() => inventoryUnits.id, { onDelete: "cascade" }),
    holdToken: uuid("hold_token").notNull(),
    sessionId: text("session_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // INVARIANTE FÍSICA: imposible que 2 holds activos tomen la misma localidad/mesa
    uniqueIndex("uniq_active_seat_lock")
      .on(t.inventoryUnitId)
      .where(sql`${t.releasedAt} IS NULL`),
    index("idx_seat_locks_hold_token").on(t.holdToken),
    index("idx_seat_locks_event_id").on(t.eventId),
  ],
);

export const rpLinks = pgTable(
  "rp_links",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    rpUserId: uuid("rp_user_id").references(() => users.id, { onDelete: "set null" }),
    code: citext("code").notNull().unique(),
    displayName: text("display_name").notNull(),
    commissionBps: integer("commission_bps").notNull().default(0),
    commissionFixedCents: bigint("commission_fixed_c", { mode: "bigint" }).notNull().default(sql`0`),
    courtesyQuota: integer("courtesy_quota").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_rp_links_event_id").on(t.eventId),
    index("idx_rp_links_org_id").on(t.organizationId),
    index("idx_rp_links_rp_user_id")
      .on(t.rpUserId)
      .where(sql`${t.rpUserId} IS NOT NULL`),
    check("chk_rp_code", sql`${t.code} ~ '^[a-z0-9_-]{3,40}$'`),
    check("chk_rp_commission_bps", sql`${t.commissionBps} BETWEEN 0 AND 5000`),
    check("chk_rp_commission_fixed", sql`${t.commissionFixedCents} >= 0`),
    check("chk_rp_courtesy_quota", sql`${t.courtesyQuota} >= 0`),
  ],
);

export const promoCodes = pgTable(
  "promo_codes",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    code: citext("code").notNull(),
    discountType: text("discount_type").notNull(),
    discountValue: bigint("discount_value", { mode: "bigint" }).notNull(),
    appliesToTypeIds: uuid("applies_to_type_ids").array(),
    maxRedemptions: integer("max_redemptions"),
    redemptionCount: integer("redemption_count").notNull().default(0),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("uniq_promo_codes_event_code").on(t.eventId, t.code),
    index("idx_promo_codes_event_id").on(t.eventId),
    index("idx_promo_codes_org_id").on(t.organizationId),
    check("chk_promo_discount_type", sql`${t.discountType} IN ('percent_bps', 'fixed_cents', 'unlock_only')`),
    check("chk_promo_discount_val", sql`${t.discountValue} >= 0`),
    check(
      "chk_promo_redemptions",
      sql`${t.redemptionCount} >= 0 AND (${t.maxRedemptions} IS NULL OR (${t.maxRedemptions} > 0 AND ${t.redemptionCount} <= ${t.maxRedemptions}))`,
    ),
    check(
      "chk_promo_window",
      sql`${t.startsAt} IS NULL OR ${t.endsAt} IS NULL OR ${t.endsAt} > ${t.startsAt}`,
    ),
  ],
);

export const waitlistEntries = pgTable(
  "waitlist_entries",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    ticketTypeId: uuid("ticket_type_id").references(() => ticketTypes.id, { onDelete: "cascade" }),
    email: citext("email").notNull(),
    phoneE164: text("phone_e164"),
    desiredQty: smallint("desired_qty").notNull().default(1),
    status: text("status").notNull().default("waiting"),
    claimTokenHash: text("claim_token_hash"),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_waitlist_fifo")
      .on(t.eventId, t.status, t.createdAt)
      .where(sql`${t.status} = 'waiting'`),
    index("idx_waitlist_type_id")
      .on(t.ticketTypeId)
      .where(sql`${t.ticketTypeId} IS NOT NULL`),
    check("chk_waitlist_qty", sql`${t.desiredQty} BETWEEN 1 AND 8`),
    check("chk_waitlist_status", sql`${t.status} IN ('waiting', 'notified', 'converted', 'expired')`),
  ],
);

export const staffAccessCodes = pgTable(
  "staff_access_codes",
  {
    id: uuid("id").primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull().unique(),
    label: text("label").notNull(),
    scope: text("scope").notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_staff_codes_event_id").on(t.eventId),
    index("idx_staff_codes_org_id").on(t.organizationId),
    index("idx_staff_codes_created_by").on(t.createdBy),
    check("chk_staff_scope", sql`${t.scope} IN ('door_only', 'bar_cashless', 'box_office')`),
    check("chk_staff_validity_window", sql`${t.validUntil} > ${t.validFrom}`),
  ],
);
