import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { bytea, citext } from "./custom-types";

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey(),
    email: citext("email").unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    phoneE164: text("phone_e164").unique(),
    phoneVerified: boolean("phone_verified").notNull().default(false),
    fullName: text("full_name").notNull(),
    avatarUrl: text("avatar_url"),
    isShadowGuest: boolean("is_shadow_guest").notNull().default(false),
    locale: text("locale").notNull().default("es-MX"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("chk_user_contact", sql`${t.email} IS NOT NULL OR ${t.phoneE164} IS NOT NULL`),
    check(
      "chk_user_phone_e164",
      sql`${t.phoneE164} IS NULL OR ${t.phoneE164} ~ '^\\+[1-9][0-9]{7,14}$'`,
    ),
    check("chk_user_full_name_len", sql`char_length(${t.fullName}) BETWEEN 1 AND 120`),
  ],
);

export const authSessions = pgTable(
  "auth_sessions",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_auth_sessions_user_id").on(t.userId),
    index("idx_auth_sessions_active")
      .on(t.expiresAt)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

export const authAccounts = pgTable(
  "auth_accounts",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    accountId: text("account_id").notNull(),
    accessTokenEnc: bytea("access_token_enc"),
    refreshTokenEnc: bytea("refresh_token_enc"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("uniq_auth_accounts_provider_account").on(t.providerId, t.accountId),
    index("idx_auth_accounts_user_id").on(t.userId),
    check(
      "chk_auth_accounts_provider",
      sql`${t.providerId} IN ('google', 'apple', 'email_otp', 'whatsapp_otp')`,
    ),
  ],
);

export const passkeys = pgTable(
  "passkeys",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialId: bytea("credential_id").notNull().unique(),
    publicKey: bytea("public_key").notNull(),
    counter: bigint("counter", { mode: "bigint" }).notNull().default(sql`0`),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull().default(false),
    transports: text("transports").array(),
    name: text("name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_passkeys_user_id").on(t.userId),
    check("chk_passkeys_counter", sql`${t.counter} >= 0`),
  ],
);
