import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  foreignKey,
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
import {
  events,
  inventoryUnits,
  promoCodes,
  rpLinks,
  staffAccessCodes,
  ticketReleases,
  ticketTypes,
} from "./events";

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey(),
    orderCode: text("order_code").notNull().unique(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    buyerUserId: uuid("buyer_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    buyerName: text("buyer_name").notNull(),
    buyerEmail: citext("buyer_email").notNull(),
    buyerPhoneE164: text("buyer_phone_e164"),
    marketingOptIn: boolean("marketing_opt_in").notNull().default(false),
    customAnswersJson: jsonb("custom_answers_json").$type<Record<string, unknown> | null>(),
    holdToken: uuid("hold_token").unique(),
    status: text("status").notNull(),
    gateway: text("gateway").notNull(),
    paymentMethod: text("payment_method"),
    gatewayIntentId: text("gateway_intent_id").unique(),
    currency: char("currency", { length: 3 }).notNull().default("MXN"),
    // Desglose contable exacto en BIGINT centavos
    ticketSubtotalCents: bigint("ticket_subtotal_cents", { mode: "bigint" }).notNull(),
    discountCents: bigint("discount_cents", { mode: "bigint" }).notNull().default(sql`0`),
    platformFeeCents: bigint("platform_fee_cents", { mode: "bigint" }).notNull().default(sql`0`),
    platformVatCents: bigint("platform_vat_cents", { mode: "bigint" }).notNull().default(sql`0`),
    gatewayFeeCents: bigint("gateway_fee_cents", { mode: "bigint" }).notNull().default(sql`0`),
    gatewayVatCents: bigint("gateway_vat_cents", { mode: "bigint" }).notNull().default(sql`0`),
    buyerTotalCents: bigint("buyer_total_cents", { mode: "bigint" }).notNull(),
    organizerNetCents: bigint("organizer_net_cents", { mode: "bigint" }).notNull(),
    rpLinkId: uuid("rp_link_id").references(() => rpLinks.id, { onDelete: "set null" }),
    promoCodeId: uuid("promo_code_id").references(() => promoCodes.id, { onDelete: "set null" }),
    analyticsEventId: uuid("analytics_event_id").notNull(),
    fbp: text("fbp"),
    fbc: text("fbc"),
    clientIp: text("client_ip"),
    clientUserAgent: text("client_user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_orders_org_event").on(t.organizationId, t.eventId, t.createdAt),
    index("idx_orders_buyer_user_id").on(t.buyerUserId, t.createdAt),
    index("idx_orders_rp_link_id")
      .on(t.rpLinkId)
      .where(sql`${t.rpLinkId} IS NOT NULL`),
    index("idx_orders_promo_code_id")
      .on(t.promoCodeId)
      .where(sql`${t.promoCodeId} IS NOT NULL`),
    index("idx_orders_pending_exp")
      .on(t.expiresAt)
      .where(sql`${t.status} IN ('pending', 'awaiting_spei')`),
    check(
      "chk_order_status",
      sql`${t.status} IN ('pending', 'awaiting_spei', 'paid', 'expired', 'cancelled', 'refunded', 'partially_refunded', 'disputed')`,
    ),
    check("chk_order_gateway", sql`${t.gateway} IN ('stripe_connect', 'mercadopago', 'free', 'box_office')`),
    check(
      "chk_order_payment_method",
      sql`${t.paymentMethod} IS NULL OR ${t.paymentMethod} IN ('card', 'apple_pay', 'google_pay', 'spei', 'mp_wallet', 'oxxo', 'cash', 'free')`,
    ),
    check(
      "chk_order_non_negative_cents",
      sql`${t.ticketSubtotalCents} >= 0 AND ${t.discountCents} >= 0 AND ${t.discountCents} <= ${t.ticketSubtotalCents} AND ${t.platformFeeCents} >= 0 AND ${t.platformVatCents} >= 0 AND ${t.gatewayFeeCents} >= 0 AND ${t.gatewayVatCents} >= 0 AND ${t.buyerTotalCents} >= 0 AND ${t.organizerNetCents} >= 0`,
    ),
    // INVARIANTE FÍSICA CONTABLE (Ratchet S0-002): conservación exacta al centavo en BD
    check(
      "chk_order_money_conservation",
      sql`${t.buyerTotalCents} = ${t.organizerNetCents} + ${t.platformFeeCents} + ${t.platformVatCents} + ${t.gatewayFeeCents} + ${t.gatewayVatCents}`,
    ),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: uuid("id").primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    ticketTypeId: uuid("ticket_type_id")
      .notNull()
      .references(() => ticketTypes.id, { onDelete: "restrict" }),
    ticketReleaseId: uuid("ticket_release_id")
      .notNull()
      .references(() => ticketReleases.id, { onDelete: "restrict" }),
    inventoryUnitId: uuid("inventory_unit_id").references(() => inventoryUnits.id, {
      onDelete: "restrict",
    }),
    quantity: integer("quantity").notNull(),
    unitPriceCents: bigint("unit_price_cents", { mode: "bigint" }).notNull(),
    lineSubtotalCents: bigint("line_subtotal_cents", { mode: "bigint" }).notNull(),
    lineFeeCents: bigint("line_fee_cents", { mode: "bigint" }).notNull().default(sql`0`),
  },
  (t) => [
    index("idx_order_items_order_id").on(t.orderId),
    index("idx_order_items_release_id").on(t.ticketReleaseId),
    index("idx_order_items_type_id").on(t.ticketTypeId),
    index("idx_order_items_unit_id")
      .on(t.inventoryUnitId)
      .where(sql`${t.inventoryUnitId} IS NOT NULL`),
    check("chk_order_item_qty", sql`${t.quantity} > 0`),
    check(
      "chk_order_item_cents",
      sql`${t.unitPriceCents} >= 0 AND ${t.lineSubtotalCents} >= 0 AND ${t.lineFeeCents} >= 0`,
    ),
  ],
);

export const tickets = pgTable(
  "tickets",
  {
    id: uuid("id").primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    orderItemId: uuid("order_item_id")
      .notNull()
      .references(() => orderItems.id, { onDelete: "restrict" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    ticketTypeId: uuid("ticket_type_id")
      .notNull()
      .references(() => ticketTypes.id, { onDelete: "restrict" }),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    inventoryUnitId: uuid("inventory_unit_id").references(() => inventoryUnits.id, {
      onDelete: "restrict",
    }),
    parentTicketId: uuid("parent_ticket_id"),
    serialCode: text("serial_code").notNull().unique(),
    holderName: text("holder_name").notNull(),
    qrKeyVersion: smallint("qr_key_version").notNull(),
    qrNonce: bytea("qr_nonce").notNull().unique(),
    qrSignature: bytea("qr_signature").notNull(),
    status: text("status").notNull().default("valid"),
    checkedInAt: timestamp("checked_in_at", { withTimezone: true }),
    checkedInDeviceId: text("checked_in_device_id"),
    applePassSerial: text("apple_pass_serial").unique(),
    googlePassObjectId: text("google_pass_object_id").unique(),
    courtesyNote: text("courtesy_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.parentTicketId],
      foreignColumns: [t.id],
      name: "fk_tickets_parent_ticket",
    }).onDelete("set null"),
    index("idx_tickets_owner_user_id").on(t.ownerUserId, t.createdAt),
    index("idx_tickets_event_status").on(t.eventId, t.status),
    index("idx_tickets_order_id").on(t.orderId),
    index("idx_tickets_org_id").on(t.organizationId),
    index("idx_tickets_type_id").on(t.ticketTypeId),
    index("idx_tickets_unit_id")
      .on(t.inventoryUnitId)
      .where(sql`${t.inventoryUnitId} IS NOT NULL`),
    index("idx_tickets_parent_id")
      .on(t.parentTicketId)
      .where(sql`${t.parentTicketId} IS NOT NULL`),
    check(
      "chk_ticket_status",
      sql`${t.status} IN ('valid', 'checked_in', 'transferred', 'resale_listed', 'refunded', 'revoked')`,
    ),
    check("chk_ticket_qr_key_version", sql`${t.qrKeyVersion} >= 1`),
  ],
);

export const checkinLogs = pgTable(
  "checkin_logs",
  {
    id: uuid("id").primaryKey(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    deviceId: text("device_id").notNull(),
    staffCodeId: uuid("staff_code_id").references(() => staffAccessCodes.id, {
      onDelete: "set null",
    }),
    result: text("result").notNull(),
    scannedAtDevice: timestamp("scanned_at_device", { withTimezone: true }).notNull(),
    syncedAtServer: timestamp("synced_at_server", { withTimezone: true }).notNull().defaultNow(),
    offlineMode: boolean("offline_mode").notNull().default(false),
  },
  (t) => [
    index("idx_checkin_logs_event_id").on(t.eventId, t.syncedAtServer),
    index("idx_checkin_logs_ticket_id").on(t.ticketId),
    index("idx_checkin_logs_staff_code_id")
      .on(t.staffCodeId)
      .where(sql`${t.staffCodeId} IS NOT NULL`),
    check(
      "chk_checkin_result",
      sql`${t.result} IN ('accepted', 'duplicate', 'revoked', 'invalid_sig', 'wrong_event')`,
    ),
  ],
);

export const resaleListings = pgTable(
  "resale_listings",
  {
    id: uuid("id").primaryKey(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "restrict" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    sellerUserId: uuid("seller_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    faceValueCents: bigint("face_value_cents", { mode: "bigint" }).notNull(),
    askingPriceCents: bigint("asking_price_cents", { mode: "bigint" }).notNull(),
    maxAllowedCents: bigint("max_allowed_cents", { mode: "bigint" }).notNull(),
    status: text("status").notNull().default("active"),
    buyerOrderId: uuid("buyer_order_id").references(() => orders.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("uniq_active_resale_ticket")
      .on(t.ticketId)
      .where(sql`${t.status} IN ('active', 'reserved')`),
    index("idx_resale_event_id").on(t.eventId),
    index("idx_resale_seller_id").on(t.sellerUserId),
    check("chk_resale_prices", sql`${t.faceValueCents} > 0 AND ${t.askingPriceCents} > 0`),
    check("chk_resale_face_cap", sql`${t.askingPriceCents} <= ${t.maxAllowedCents}`),
    check("chk_resale_status", sql`${t.status} IN ('active', 'reserved', 'sold', 'cancelled')`),
  ],
);

export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: uuid("id").primaryKey(),
    provider: text("provider").notNull(),
    externalEventId: text("external_event_id").notNull(),
    eventType: text("event_type").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("uniq_webhook_provider_external").on(t.provider, t.externalEventId),
    check("chk_webhook_provider", sql`${t.provider} IN ('stripe', 'mercadopago', 'whatsapp')`),
  ],
);

export const payoutRecords = pgTable(
  "payout_records",
  {
    id: uuid("id").primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    provider: text("provider").notNull(),
    externalTransferId: text("external_transfer_id"),
    grossCents: bigint("gross_cents", { mode: "bigint" }).notNull(),
    platformFeeCents: bigint("platform_fee_cents", { mode: "bigint" }).notNull(),
    taxVatCents: bigint("tax_vat_cents", { mode: "bigint" }).notNull(),
    netOrganizerCents: bigint("net_organizer_cents", { mode: "bigint" }).notNull(),
    status: text("status").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_payout_records_org_id").on(t.organizationId, t.createdAt),
    index("idx_payout_records_order_id").on(t.orderId),
    check("chk_payout_status", sql`${t.status} IN ('settled_direct', 'refunded', 'disputed')`),
  ],
);

export const cashlessWallets = pgTable(
  "cashless_wallets",
  {
    id: uuid("id").primaryKey(),
    ticketId: uuid("ticket_id")
      .notNull()
      .unique()
      .references(() => tickets.id, { onDelete: "restrict" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    cachedBalanceCents: bigint("cached_balance_cents", { mode: "bigint" }).notNull().default(sql`0`),
    version: bigint("version", { mode: "bigint" }).notNull().default(sql`0`),
    autoRefundStatus: text("auto_refund_status").notNull().default("open"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_cashless_wallets_event_id").on(t.eventId),
    index("idx_cashless_wallets_org_id").on(t.organizationId),
    check("chk_cashless_balance", sql`${t.cachedBalanceCents} >= 0`),
    check(
      "chk_cashless_refund_status",
      sql`${t.autoRefundStatus} IN ('open', 'processing', 'refunded', 'zero_balance', 'manual_claim')`,
    ),
  ],
);

export const cashlessLedgerEntries = pgTable(
  "cashless_ledger_entries",
  {
    id: uuid("id").primaryKey(),
    walletId: uuid("wallet_id")
      .notNull()
      .references(() => cashlessWallets.id, { onDelete: "restrict" }),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "restrict" }),
    entryType: text("entry_type").notNull(),
    amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    deviceId: text("device_id"),
    staffCodeId: uuid("staff_code_id").references(() => staffAccessCodes.id, {
      onDelete: "set null",
    }),
    offlineSeq: bigint("offline_seq", { mode: "bigint" }),
    deviceSig: bytea("device_sig"),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("uniq_cashless_wallet_idempotency").on(t.walletId, t.idempotencyKey),
    index("idx_cashless_ledger_wallet").on(t.walletId, t.createdAt),
    index("idx_cashless_ledger_event").on(t.eventId, t.createdAt),
    index("idx_cashless_ledger_staff_code")
      .on(t.staffCodeId)
      .where(sql`${t.staffCodeId} IS NOT NULL`),
    check(
      "chk_cashless_entry_type",
      sql`${t.entryType} IN ('topup_online', 'topup_box', 'bar_debit', 'bar_void', 'auto_refund', 'manual_refund')`,
    ),
    check("chk_cashless_amount_nonzero", sql`${t.amountCents} <> 0`),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id"),
    diffJson: jsonb("diff_json").$type<Record<string, unknown> | null>(),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_audit_logs_org_time").on(t.organizationId, t.createdAt),
    index("idx_audit_logs_actor")
      .on(t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
  ],
);
