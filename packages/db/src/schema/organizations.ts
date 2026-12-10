import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, citext } from "./custom-types";
import { users } from "./identity";

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey(),
    slug: citext("slug").notNull().unique(),
    displayName: text("display_name").notNull(),
    legalName: text("legal_name"),
    rfc: text("rfc"),
    taxRegimeCode: text("tax_regime_code"),
    bio: text("bio"),
    logoR2Key: text("logo_r2_key"),
    instagramHandle: text("instagram_handle"),
    websiteUrl: text("website_url"),
    supportWhatsapp: text("support_whatsapp"),
    trustTier: text("trust_tier").notNull().default("tier_1"),
    kycStatus: text("kyc_status").notNull().default("none"),
    kycProviderRef: text("kyc_provider_ref"),
    openSalesLimitCents: bigint("open_sales_limit_cents", { mode: "bigint" }).notNull().default(sql`0`),
    metaPixelId: text("meta_pixel_id"),
    metaCapiTokenEnc: bytea("meta_capi_token_enc"),
    tiktokPixelId: text("tiktok_pixel_id"),
    tiktokCapiTokenEnc: bytea("tiktok_capi_token_enc"),
    ga4MeasurementId: text("ga4_measurement_id"),
    defaultCurrency: char("default_currency", { length: 3 }).notNull().default("MXN"),
    settingsJson: jsonb("settings_json").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "chk_org_slug",
      sql`${t.slug} ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(${t.slug}) BETWEEN 3 AND 64`,
    ),
    check("chk_org_display_name", sql`char_length(${t.displayName}) BETWEEN 2 AND 100`),
    check(
      "chk_org_rfc",
      sql`${t.rfc} IS NULL OR ${t.rfc} ~ '^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$'`,
    ),
    check("chk_org_bio", sql`${t.bio} IS NULL OR char_length(${t.bio}) <= 500`),
    check("chk_org_trust_tier", sql`${t.trustTier} IN ('tier_1', 'tier_2', 'tier_3', 'suspended')`),
    check("chk_org_kyc_status", sql`${t.kycStatus} IN ('none', 'pending', 'verified', 'rejected')`),
    check("chk_org_open_sales_limit", sql`${t.openSalesLimitCents} >= 0`),
  ],
);

export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("uniq_org_members_org_user").on(t.organizationId, t.userId),
    index("idx_org_members_user_id").on(t.userId),
    index("idx_org_members_org_id").on(t.organizationId),
    index("idx_org_members_invited_by")
      .on(t.invitedBy)
      .where(sql`${t.invitedBy} IS NOT NULL`),
    check(
      "chk_org_member_role",
      sql`${t.role} IN ('owner', 'admin', 'finance', 'promoter_manager', 'gate_supervisor')`,
    ),
  ],
);

export const paymentAccounts = pgTable(
  "payment_accounts",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    externalAccountId: text("external_account_id").notNull(),
    oauthTokensEnc: bytea("oauth_tokens_enc"),
    chargesEnabled: boolean("charges_enabled").notNull().default(false),
    payoutsEnabled: boolean("payouts_enabled").notNull().default(false),
    speiEnabled: boolean("spei_enabled").notNull().default(false),
    country: char("country", { length: 2 }).notNull().default("MX"),
    defaultCurrency: char("default_currency", { length: 3 }).notNull().default("MXN"),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown>>().notNull().default({}),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("uniq_payment_accounts_org_provider").on(t.organizationId, t.provider),
    index("idx_payment_accounts_org_id").on(t.organizationId),
    check("chk_payment_account_provider", sql`${t.provider} IN ('stripe_connect', 'mercadopago')`),
  ],
);

export const customDomains = pgTable(
  "custom_domains",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    hostname: citext("hostname").notNull().unique(),
    cfCustomHostId: text("cf_custom_host_id").unique(),
    sslStatus: text("ssl_status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_custom_domains_org_id").on(t.organizationId),
    check("chk_custom_domain_ssl", sql`${t.sslStatus} IN ('pending', 'active', 'failed')`),
  ],
);
