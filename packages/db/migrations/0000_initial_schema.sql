CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS app_private;
--> statement-breakpoint
CREATE TABLE "auth_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"account_id" text NOT NULL,
	"access_token_enc" "bytea",
	"refresh_token_enc" "bytea",
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_auth_accounts_provider_account" UNIQUE("provider_id","account_id"),
	CONSTRAINT "chk_auth_accounts_provider" CHECK ("auth_accounts"."provider_id" IN ('google', 'apple', 'email_otp', 'whatsapp_otp'))
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "passkeys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" "bytea" NOT NULL,
	"public_key" "bytea" NOT NULL,
	"counter" bigint DEFAULT 0 NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean DEFAULT false NOT NULL,
	"transports" text[],
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "passkeys_credential_id_unique" UNIQUE("credential_id"),
	CONSTRAINT "chk_passkeys_counter" CHECK ("passkeys"."counter" >= 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" "citext",
	"email_verified" boolean DEFAULT false NOT NULL,
	"phone_e164" text,
	"phone_verified" boolean DEFAULT false NOT NULL,
	"full_name" text NOT NULL,
	"avatar_url" text,
	"is_shadow_guest" boolean DEFAULT false NOT NULL,
	"locale" text DEFAULT 'es-MX' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_phone_e164_unique" UNIQUE("phone_e164"),
	CONSTRAINT "chk_user_contact" CHECK ("users"."email" IS NOT NULL OR "users"."phone_e164" IS NOT NULL),
	CONSTRAINT "chk_user_phone_e164" CHECK ("users"."phone_e164" IS NULL OR "users"."phone_e164" ~ '^\+[1-9][0-9]{7,14}$'),
	CONSTRAINT "chk_user_full_name_len" CHECK (char_length("users"."full_name") BETWEEN 1 AND 120)
);
--> statement-breakpoint
CREATE TABLE "custom_domains" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"hostname" "citext" NOT NULL,
	"cf_custom_host_id" text,
	"ssl_status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_domains_hostname_unique" UNIQUE("hostname"),
	CONSTRAINT "custom_domains_cf_custom_host_id_unique" UNIQUE("cf_custom_host_id"),
	CONSTRAINT "chk_custom_domain_ssl" CHECK ("custom_domains"."ssl_status" IN ('pending', 'active', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "organization_members" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"invited_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_org_members_org_user" UNIQUE("organization_id","user_id"),
	CONSTRAINT "chk_org_member_role" CHECK ("organization_members"."role" IN ('owner', 'admin', 'finance', 'promoter_manager', 'gate_supervisor'))
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" "citext" NOT NULL,
	"display_name" text NOT NULL,
	"legal_name" text,
	"rfc" text,
	"tax_regime_code" text,
	"bio" text,
	"logo_r2_key" text,
	"instagram_handle" text,
	"website_url" text,
	"support_whatsapp" text,
	"trust_tier" text DEFAULT 'tier_1' NOT NULL,
	"kyc_status" text DEFAULT 'none' NOT NULL,
	"kyc_provider_ref" text,
	"open_sales_limit_cents" bigint DEFAULT 0 NOT NULL,
	"meta_pixel_id" text,
	"meta_capi_token_enc" "bytea",
	"tiktok_pixel_id" text,
	"tiktok_capi_token_enc" "bytea",
	"ga4_measurement_id" text,
	"default_currency" char(3) DEFAULT 'MXN' NOT NULL,
	"settings_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug"),
	CONSTRAINT "chk_org_slug" CHECK ("organizations"."slug" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length("organizations"."slug") BETWEEN 3 AND 64),
	CONSTRAINT "chk_org_display_name" CHECK (char_length("organizations"."display_name") BETWEEN 2 AND 100),
	CONSTRAINT "chk_org_rfc" CHECK ("organizations"."rfc" IS NULL OR "organizations"."rfc" ~ '^[A-ZÑ&]{3,4}[0-9]{6}[A-Z0-9]{3}$'),
	CONSTRAINT "chk_org_bio" CHECK ("organizations"."bio" IS NULL OR char_length("organizations"."bio") <= 500),
	CONSTRAINT "chk_org_trust_tier" CHECK ("organizations"."trust_tier" IN ('tier_1', 'tier_2', 'tier_3', 'suspended')),
	CONSTRAINT "chk_org_kyc_status" CHECK ("organizations"."kyc_status" IN ('none', 'pending', 'verified', 'rejected')),
	CONSTRAINT "chk_org_open_sales_limit" CHECK ("organizations"."open_sales_limit_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "payment_accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_account_id" text NOT NULL,
	"oauth_tokens_enc" "bytea",
	"charges_enabled" boolean DEFAULT false NOT NULL,
	"payouts_enabled" boolean DEFAULT false NOT NULL,
	"spei_enabled" boolean DEFAULT false NOT NULL,
	"country" char(2) DEFAULT 'MX' NOT NULL,
	"default_currency" char(3) DEFAULT 'MXN' NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_payment_accounts_org_provider" UNIQUE("organization_id","provider"),
	CONSTRAINT "chk_payment_account_provider" CHECK ("payment_accounts"."provider" IN ('stripe_connect', 'mercadopago'))
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"venue_id" uuid NOT NULL,
	"seat_map_id" uuid,
	"slug" "citext" NOT NULL,
	"title" text NOT NULL,
	"subtitle" text,
	"description_md" text,
	"category_slug" text NOT NULL,
	"city_slug" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"timezone" text DEFAULT 'America/Mexico_City' NOT NULL,
	"age_restriction" text,
	"flyer_r2_key" text,
	"theme_accent_lch" text,
	"lineup_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"custom_form_schema_json" jsonb,
	"status" text DEFAULT 'draft' NOT NULL,
	"is_unlisted" boolean DEFAULT false NOT NULL,
	"currency" char(3) DEFAULT 'MXN' NOT NULL,
	"fee_bearer" text DEFAULT 'buyer' NOT NULL,
	"fee_split_buyer_bps" integer DEFAULT 10000 NOT NULL,
	"platform_ticket_bps" integer DEFAULT 500 NOT NULL,
	"platform_ticket_fixed_c" bigint DEFAULT 500 NOT NULL,
	"platform_table_bps" integer DEFAULT 300 NOT NULL,
	"platform_table_fixed_c" bigint DEFAULT 500 NOT NULL,
	"allow_mixed_cart" boolean DEFAULT true NOT NULL,
	"max_tickets_per_order" smallint DEFAULT 8 NOT NULL,
	"waiting_room_enabled" boolean DEFAULT false NOT NULL,
	"waiting_room_threshold" integer DEFAULT 500 NOT NULL,
	"cashless_enabled" boolean DEFAULT false NOT NULL,
	"cashless_offline_cap_c" bigint DEFAULT 30000 NOT NULL,
	"qr_key_version" smallint DEFAULT 1 NOT NULL,
	"qr_public_key_b64" text NOT NULL,
	"qr_private_key_enc" "bytea" NOT NULL,
	"trending_score" double precision DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_slug_unique" UNIQUE("slug"),
	CONSTRAINT "chk_event_slug" CHECK ("events"."slug" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length("events"."slug") BETWEEN 3 AND 80),
	CONSTRAINT "chk_event_title" CHECK (char_length("events"."title") BETWEEN 3 AND 160),
	CONSTRAINT "chk_event_category" CHECK ("events"."category_slug" IN ('musica', 'comedia', 'networking', 'teatro', 'congresos', 'festivales', 'experiencias')),
	CONSTRAINT "chk_event_status" CHECK ("events"."status" IN ('draft', 'published', 'sold_out', 'cancelled', 'past')),
	CONSTRAINT "chk_event_fee_bearer" CHECK ("events"."fee_bearer" IN ('buyer', 'organizer', 'split')),
	CONSTRAINT "chk_event_split_bps" CHECK ("events"."fee_split_buyer_bps" BETWEEN 0 AND 10000),
	CONSTRAINT "chk_event_ticket_bps" CHECK ("events"."platform_ticket_bps" BETWEEN 0 AND 2500),
	CONSTRAINT "chk_event_ticket_fixed" CHECK ("events"."platform_ticket_fixed_c" >= 0),
	CONSTRAINT "chk_event_table_bps" CHECK ("events"."platform_table_bps" BETWEEN 0 AND 2500),
	CONSTRAINT "chk_event_table_fixed" CHECK ("events"."platform_table_fixed_c" >= 0),
	CONSTRAINT "chk_event_max_per_order" CHECK ("events"."max_tickets_per_order" BETWEEN 1 AND 50),
	CONSTRAINT "chk_event_cashless_cap" CHECK ("events"."cashless_offline_cap_c" >= 0),
	CONSTRAINT "chk_event_qr_key_version" CHECK ("events"."qr_key_version" >= 1),
	CONSTRAINT "chk_event_dates" CHECK ("events"."ends_at" > "events"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "inventory_units" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"ticket_type_id" uuid NOT NULL,
	"seat_map_id" uuid NOT NULL,
	"unit_kind" text NOT NULL,
	"section_code" text NOT NULL,
	"row_label" text,
	"unit_label" text NOT NULL,
	"pos_x" double precision NOT NULL,
	"pos_y" double precision NOT NULL,
	"geometry_json" jsonb,
	"status" text DEFAULT 'available' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_inventory_unit_location" UNIQUE NULLS NOT DISTINCT("event_id","section_code","row_label","unit_label"),
	CONSTRAINT "chk_inventory_unit_kind" CHECK ("inventory_units"."unit_kind" IN ('seat', 'table')),
	CONSTRAINT "chk_inventory_unit_status" CHECK ("inventory_units"."status" IN ('available', 'held', 'sold', 'blocked'))
);
--> statement-breakpoint
CREATE TABLE "promo_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"code" "citext" NOT NULL,
	"discount_type" text NOT NULL,
	"discount_value" bigint NOT NULL,
	"applies_to_type_ids" uuid[],
	"max_redemptions" integer,
	"redemption_count" integer DEFAULT 0 NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_promo_codes_event_code" UNIQUE("event_id","code"),
	CONSTRAINT "chk_promo_discount_type" CHECK ("promo_codes"."discount_type" IN ('percent_bps', 'fixed_cents', 'unlock_only')),
	CONSTRAINT "chk_promo_discount_val" CHECK ("promo_codes"."discount_value" >= 0),
	CONSTRAINT "chk_promo_redemptions" CHECK ("promo_codes"."redemption_count" >= 0 AND ("promo_codes"."max_redemptions" IS NULL OR ("promo_codes"."max_redemptions" > 0 AND "promo_codes"."redemption_count" <= "promo_codes"."max_redemptions"))),
	CONSTRAINT "chk_promo_window" CHECK ("promo_codes"."starts_at" IS NULL OR "promo_codes"."ends_at" IS NULL OR "promo_codes"."ends_at" > "promo_codes"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "rp_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"rp_user_id" uuid,
	"code" "citext" NOT NULL,
	"display_name" text NOT NULL,
	"commission_bps" integer DEFAULT 0 NOT NULL,
	"commission_fixed_c" bigint DEFAULT 0 NOT NULL,
	"courtesy_quota" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rp_links_code_unique" UNIQUE("code"),
	CONSTRAINT "chk_rp_code" CHECK ("rp_links"."code" ~ '^[a-z0-9_-]{3,40}$'),
	CONSTRAINT "chk_rp_commission_bps" CHECK ("rp_links"."commission_bps" BETWEEN 0 AND 5000),
	CONSTRAINT "chk_rp_commission_fixed" CHECK ("rp_links"."commission_fixed_c" >= 0),
	CONSTRAINT "chk_rp_courtesy_quota" CHECK ("rp_links"."courtesy_quota" >= 0)
);
--> statement-breakpoint
CREATE TABLE "seat_locks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"inventory_unit_id" uuid NOT NULL,
	"hold_token" uuid NOT NULL,
	"session_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seat_maps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"venue_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"canvas_width" integer NOT NULL,
	"canvas_height" integer NOT NULL,
	"background_r2_key" text,
	"sections_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"total_units" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_seat_map_width" CHECK ("seat_maps"."canvas_width" > 0),
	CONSTRAINT "chk_seat_map_height" CHECK ("seat_maps"."canvas_height" > 0),
	CONSTRAINT "chk_seat_map_total_units" CHECK ("seat_maps"."total_units" >= 0)
);
--> statement-breakpoint
CREATE TABLE "staff_access_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"label" text NOT NULL,
	"scope" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_access_codes_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "chk_staff_scope" CHECK ("staff_access_codes"."scope" IN ('door_only', 'bar_cashless', 'box_office')),
	CONSTRAINT "chk_staff_validity_window" CHECK ("staff_access_codes"."valid_until" > "staff_access_codes"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "ticket_releases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_type_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"price_cents" bigint NOT NULL,
	"capacity" integer NOT NULL,
	"sold_count" integer DEFAULT 0 NOT NULL,
	"held_count" integer DEFAULT 0 NOT NULL,
	"min_per_order" smallint DEFAULT 1 NOT NULL,
	"max_per_order" smallint DEFAULT 8 NOT NULL,
	"tickets_per_purchase" smallint DEFAULT 1 NOT NULL,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	"auto_advance" boolean DEFAULT true NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_release_name" CHECK (char_length("ticket_releases"."name") BETWEEN 1 AND 120),
	CONSTRAINT "chk_release_price" CHECK ("ticket_releases"."price_cents" >= 0),
	CONSTRAINT "chk_release_capacity" CHECK ("ticket_releases"."capacity" >= 0),
	CONSTRAINT "chk_release_min_max" CHECK ("ticket_releases"."min_per_order" >= 1 AND "ticket_releases"."max_per_order" >= "ticket_releases"."min_per_order"),
	CONSTRAINT "chk_release_tpp" CHECK ("ticket_releases"."tickets_per_purchase" BETWEEN 1 AND 10),
	CONSTRAINT "chk_release_status" CHECK ("ticket_releases"."status" IN ('scheduled', 'active', 'paused', 'sold_out', 'ended')),
	CONSTRAINT "chk_release_window" CHECK ("ticket_releases"."starts_at" IS NULL OR "ticket_releases"."ends_at" IS NULL OR "ticket_releases"."ends_at" > "ticket_releases"."starts_at"),
	CONSTRAINT "chk_release_inventory" CHECK ("ticket_releases"."sold_count" >= 0 AND "ticket_releases"."held_count" >= 0 AND ("ticket_releases"."sold_count" + "ticket_releases"."held_count") <= "ticket_releases"."capacity")
);
--> statement-breakpoint
CREATE TABLE "ticket_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"seats_per_unit" smallint DEFAULT 1 NOT NULL,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	"allow_transfer" boolean DEFAULT true NOT NULL,
	"allow_resale" boolean DEFAULT false NOT NULL,
	"resale_cap_bps" integer DEFAULT 1000 NOT NULL,
	"is_hidden" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_ticket_type_kind" CHECK ("ticket_types"."kind" IN ('general', 'seated', 'table', 'cortesia', 'addon')),
	CONSTRAINT "chk_ticket_type_name" CHECK (char_length("ticket_types"."name") BETWEEN 1 AND 120),
	CONSTRAINT "chk_ticket_type_seats" CHECK ("ticket_types"."seats_per_unit" BETWEEN 1 AND 30),
	CONSTRAINT "chk_ticket_type_resale_cap" CHECK ("ticket_types"."resale_cap_bps" BETWEEN 0 AND 2000)
);
--> statement-breakpoint
CREATE TABLE "venues" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"city_slug" text NOT NULL,
	"city_label" text NOT NULL,
	"state_label" text,
	"country_code" char(2) DEFAULT 'MX' NOT NULL,
	"address_line" text NOT NULL,
	"postal_code" text,
	"latitude" double precision,
	"longitude" double precision,
	"google_maps_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_venue_name" CHECK (char_length("venues"."name") BETWEEN 2 AND 120)
);
--> statement-breakpoint
CREATE TABLE "waitlist_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"ticket_type_id" uuid,
	"email" "citext" NOT NULL,
	"phone_e164" text,
	"desired_qty" smallint DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"claim_token_hash" text,
	"notified_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_waitlist_qty" CHECK ("waitlist_entries"."desired_qty" BETWEEN 1 AND 8),
	CONSTRAINT "chk_waitlist_status" CHECK ("waitlist_entries"."status" IN ('waiting', 'notified', 'converted', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid,
	"actor_user_id" uuid,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid,
	"diff_json" jsonb,
	"ip_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cashless_ledger_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"wallet_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"entry_type" text NOT NULL,
	"amount_cents" bigint NOT NULL,
	"idempotency_key" text NOT NULL,
	"device_id" text,
	"staff_code_id" uuid,
	"offline_seq" bigint,
	"device_sig" "bytea",
	"metadata_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_cashless_wallet_idempotency" UNIQUE("wallet_id","idempotency_key"),
	CONSTRAINT "chk_cashless_entry_type" CHECK ("cashless_ledger_entries"."entry_type" IN ('topup_online', 'topup_box', 'bar_debit', 'bar_void', 'auto_refund', 'manual_refund')),
	CONSTRAINT "chk_cashless_amount_nonzero" CHECK ("cashless_ledger_entries"."amount_cents" <> 0)
);
--> statement-breakpoint
CREATE TABLE "cashless_wallets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"cached_balance_cents" bigint DEFAULT 0 NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"auto_refund_status" text DEFAULT 'open' NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cashless_wallets_ticket_id_unique" UNIQUE("ticket_id"),
	CONSTRAINT "chk_cashless_balance" CHECK ("cashless_wallets"."cached_balance_cents" >= 0),
	CONSTRAINT "chk_cashless_refund_status" CHECK ("cashless_wallets"."auto_refund_status" IN ('open', 'processing', 'refunded', 'zero_balance', 'manual_claim'))
);
--> statement-breakpoint
CREATE TABLE "checkin_logs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"device_id" text NOT NULL,
	"staff_code_id" uuid,
	"result" text NOT NULL,
	"scanned_at_device" timestamp with time zone NOT NULL,
	"synced_at_server" timestamp with time zone DEFAULT now() NOT NULL,
	"offline_mode" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chk_checkin_result" CHECK ("checkin_logs"."result" IN ('accepted', 'duplicate', 'revoked', 'invalid_sig', 'wrong_event'))
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"ticket_type_id" uuid NOT NULL,
	"ticket_release_id" uuid NOT NULL,
	"inventory_unit_id" uuid,
	"quantity" integer NOT NULL,
	"unit_price_cents" bigint NOT NULL,
	"line_subtotal_cents" bigint NOT NULL,
	"line_fee_cents" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "chk_order_item_qty" CHECK ("order_items"."quantity" > 0),
	CONSTRAINT "chk_order_item_cents" CHECK ("order_items"."unit_price_cents" >= 0 AND "order_items"."line_subtotal_cents" >= 0 AND "order_items"."line_fee_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_code" text NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"buyer_user_id" uuid NOT NULL,
	"buyer_name" text NOT NULL,
	"buyer_email" "citext" NOT NULL,
	"buyer_phone_e164" text,
	"marketing_opt_in" boolean DEFAULT false NOT NULL,
	"custom_answers_json" jsonb,
	"hold_token" uuid,
	"status" text NOT NULL,
	"gateway" text NOT NULL,
	"payment_method" text,
	"gateway_intent_id" text,
	"currency" char(3) DEFAULT 'MXN' NOT NULL,
	"ticket_subtotal_cents" bigint NOT NULL,
	"discount_cents" bigint DEFAULT 0 NOT NULL,
	"platform_fee_cents" bigint DEFAULT 0 NOT NULL,
	"platform_vat_cents" bigint DEFAULT 0 NOT NULL,
	"gateway_fee_cents" bigint DEFAULT 0 NOT NULL,
	"gateway_vat_cents" bigint DEFAULT 0 NOT NULL,
	"buyer_total_cents" bigint NOT NULL,
	"organizer_net_cents" bigint NOT NULL,
	"rp_link_id" uuid,
	"promo_code_id" uuid,
	"analytics_event_id" uuid NOT NULL,
	"fbp" text,
	"fbc" text,
	"client_ip" text,
	"client_user_agent" text,
	"expires_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_order_code_unique" UNIQUE("order_code"),
	CONSTRAINT "orders_hold_token_unique" UNIQUE("hold_token"),
	CONSTRAINT "orders_gateway_intent_id_unique" UNIQUE("gateway_intent_id"),
	CONSTRAINT "chk_order_status" CHECK ("orders"."status" IN ('pending', 'awaiting_spei', 'paid', 'expired', 'cancelled', 'refunded', 'partially_refunded', 'disputed')),
	CONSTRAINT "chk_order_gateway" CHECK ("orders"."gateway" IN ('stripe_connect', 'mercadopago', 'free', 'box_office')),
	CONSTRAINT "chk_order_payment_method" CHECK ("orders"."payment_method" IS NULL OR "orders"."payment_method" IN ('card', 'apple_pay', 'google_pay', 'spei', 'mp_wallet', 'oxxo', 'cash', 'free')),
	CONSTRAINT "chk_order_non_negative_cents" CHECK ("orders"."ticket_subtotal_cents" >= 0 AND "orders"."discount_cents" >= 0 AND "orders"."discount_cents" <= "orders"."ticket_subtotal_cents" AND "orders"."platform_fee_cents" >= 0 AND "orders"."platform_vat_cents" >= 0 AND "orders"."gateway_fee_cents" >= 0 AND "orders"."gateway_vat_cents" >= 0 AND "orders"."buyer_total_cents" >= 0 AND "orders"."organizer_net_cents" >= 0),
	CONSTRAINT "chk_order_money_conservation" CHECK ("orders"."buyer_total_cents" = "orders"."organizer_net_cents" + "orders"."platform_fee_cents" + "orders"."platform_vat_cents" + "orders"."gateway_fee_cents" + "orders"."gateway_vat_cents")
);
--> statement-breakpoint
CREATE TABLE "payout_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_transfer_id" text,
	"gross_cents" bigint NOT NULL,
	"platform_fee_cents" bigint NOT NULL,
	"tax_vat_cents" bigint NOT NULL,
	"net_organizer_cents" bigint NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_payout_status" CHECK ("payout_records"."status" IN ('settled_direct', 'refunded', 'disputed'))
);
--> statement-breakpoint
CREATE TABLE "resale_listings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ticket_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"seller_user_id" uuid NOT NULL,
	"face_value_cents" bigint NOT NULL,
	"asking_price_cents" bigint NOT NULL,
	"max_allowed_cents" bigint NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"buyer_order_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_resale_prices" CHECK ("resale_listings"."face_value_cents" > 0 AND "resale_listings"."asking_price_cents" > 0),
	CONSTRAINT "chk_resale_face_cap" CHECK ("resale_listings"."asking_price_cents" <= "resale_listings"."max_allowed_cents"),
	CONSTRAINT "chk_resale_status" CHECK ("resale_listings"."status" IN ('active', 'reserved', 'sold', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"ticket_type_id" uuid NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"inventory_unit_id" uuid,
	"parent_ticket_id" uuid,
	"serial_code" text NOT NULL,
	"holder_name" text NOT NULL,
	"qr_key_version" smallint NOT NULL,
	"qr_nonce" "bytea" NOT NULL,
	"qr_signature" "bytea" NOT NULL,
	"status" text DEFAULT 'valid' NOT NULL,
	"checked_in_at" timestamp with time zone,
	"checked_in_device_id" text,
	"apple_pass_serial" text,
	"google_pass_object_id" text,
	"courtesy_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tickets_serial_code_unique" UNIQUE("serial_code"),
	CONSTRAINT "tickets_qr_nonce_unique" UNIQUE("qr_nonce"),
	CONSTRAINT "tickets_apple_pass_serial_unique" UNIQUE("apple_pass_serial"),
	CONSTRAINT "tickets_google_pass_object_id_unique" UNIQUE("google_pass_object_id"),
	CONSTRAINT "chk_ticket_status" CHECK ("tickets"."status" IN ('valid', 'checked_in', 'transferred', 'resale_listed', 'refunded', 'revoked')),
	CONSTRAINT "chk_ticket_qr_key_version" CHECK ("tickets"."qr_key_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"external_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_webhook_provider_external" UNIQUE("provider","external_event_id"),
	CONSTRAINT "chk_webhook_provider" CHECK ("webhook_events"."provider" IN ('stripe', 'mercadopago', 'whatsapp'))
);
--> statement-breakpoint
ALTER TABLE "auth_accounts" ADD CONSTRAINT "auth_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkeys" ADD CONSTRAINT "passkeys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_domains" ADD CONSTRAINT "custom_domains_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_members" ADD CONSTRAINT "organization_members_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_accounts" ADD CONSTRAINT "payment_accounts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_venue_id_venues_id_fk" FOREIGN KEY ("venue_id") REFERENCES "public"."venues"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_seat_map_id_seat_maps_id_fk" FOREIGN KEY ("seat_map_id") REFERENCES "public"."seat_maps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_units" ADD CONSTRAINT "inventory_units_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_units" ADD CONSTRAINT "inventory_units_ticket_type_id_ticket_types_id_fk" FOREIGN KEY ("ticket_type_id") REFERENCES "public"."ticket_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_units" ADD CONSTRAINT "inventory_units_seat_map_id_seat_maps_id_fk" FOREIGN KEY ("seat_map_id") REFERENCES "public"."seat_maps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promo_codes" ADD CONSTRAINT "promo_codes_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promo_codes" ADD CONSTRAINT "promo_codes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rp_links" ADD CONSTRAINT "rp_links_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rp_links" ADD CONSTRAINT "rp_links_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rp_links" ADD CONSTRAINT "rp_links_rp_user_id_users_id_fk" FOREIGN KEY ("rp_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_locks" ADD CONSTRAINT "seat_locks_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_locks" ADD CONSTRAINT "seat_locks_inventory_unit_id_inventory_units_id_fk" FOREIGN KEY ("inventory_unit_id") REFERENCES "public"."inventory_units"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_maps" ADD CONSTRAINT "seat_maps_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_maps" ADD CONSTRAINT "seat_maps_venue_id_venues_id_fk" FOREIGN KEY ("venue_id") REFERENCES "public"."venues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_access_codes" ADD CONSTRAINT "staff_access_codes_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_access_codes" ADD CONSTRAINT "staff_access_codes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staff_access_codes" ADD CONSTRAINT "staff_access_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_releases" ADD CONSTRAINT "ticket_releases_ticket_type_id_ticket_types_id_fk" FOREIGN KEY ("ticket_type_id") REFERENCES "public"."ticket_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_releases" ADD CONSTRAINT "ticket_releases_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_releases" ADD CONSTRAINT "ticket_releases_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_types" ADD CONSTRAINT "ticket_types_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_types" ADD CONSTRAINT "ticket_types_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "venues" ADD CONSTRAINT "venues_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_ticket_type_id_ticket_types_id_fk" FOREIGN KEY ("ticket_type_id") REFERENCES "public"."ticket_types"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashless_ledger_entries" ADD CONSTRAINT "cashless_ledger_entries_wallet_id_cashless_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."cashless_wallets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashless_ledger_entries" ADD CONSTRAINT "cashless_ledger_entries_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashless_ledger_entries" ADD CONSTRAINT "cashless_ledger_entries_staff_code_id_staff_access_codes_id_fk" FOREIGN KEY ("staff_code_id") REFERENCES "public"."staff_access_codes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashless_wallets" ADD CONSTRAINT "cashless_wallets_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashless_wallets" ADD CONSTRAINT "cashless_wallets_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cashless_wallets" ADD CONSTRAINT "cashless_wallets_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_logs" ADD CONSTRAINT "checkin_logs_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_logs" ADD CONSTRAINT "checkin_logs_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_logs" ADD CONSTRAINT "checkin_logs_staff_code_id_staff_access_codes_id_fk" FOREIGN KEY ("staff_code_id") REFERENCES "public"."staff_access_codes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_ticket_type_id_ticket_types_id_fk" FOREIGN KEY ("ticket_type_id") REFERENCES "public"."ticket_types"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_ticket_release_id_ticket_releases_id_fk" FOREIGN KEY ("ticket_release_id") REFERENCES "public"."ticket_releases"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_inventory_unit_id_inventory_units_id_fk" FOREIGN KEY ("inventory_unit_id") REFERENCES "public"."inventory_units"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_buyer_user_id_users_id_fk" FOREIGN KEY ("buyer_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_rp_link_id_rp_links_id_fk" FOREIGN KEY ("rp_link_id") REFERENCES "public"."rp_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_promo_code_id_promo_codes_id_fk" FOREIGN KEY ("promo_code_id") REFERENCES "public"."promo_codes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_records" ADD CONSTRAINT "payout_records_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_records" ADD CONSTRAINT "payout_records_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resale_listings" ADD CONSTRAINT "resale_listings_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resale_listings" ADD CONSTRAINT "resale_listings_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resale_listings" ADD CONSTRAINT "resale_listings_seller_user_id_users_id_fk" FOREIGN KEY ("seller_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resale_listings" ADD CONSTRAINT "resale_listings_buyer_order_id_orders_id_fk" FOREIGN KEY ("buyer_order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_ticket_type_id_ticket_types_id_fk" FOREIGN KEY ("ticket_type_id") REFERENCES "public"."ticket_types"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_inventory_unit_id_inventory_units_id_fk" FOREIGN KEY ("inventory_unit_id") REFERENCES "public"."inventory_units"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "fk_tickets_parent_ticket" FOREIGN KEY ("parent_ticket_id") REFERENCES "public"."tickets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_auth_accounts_user_id" ON "auth_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_auth_sessions_user_id" ON "auth_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_auth_sessions_active" ON "auth_sessions" USING btree ("expires_at") WHERE "auth_sessions"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_passkeys_user_id" ON "passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_custom_domains_org_id" ON "custom_domains" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_org_members_user_id" ON "organization_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_org_members_org_id" ON "organization_members" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_org_members_invited_by" ON "organization_members" USING btree ("invited_by") WHERE "organization_members"."invited_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_payment_accounts_org_id" ON "payment_accounts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_events_org_id" ON "events" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_events_venue_id" ON "events" USING btree ("venue_id");--> statement-breakpoint
CREATE INDEX "idx_events_seat_map_id" ON "events" USING btree ("seat_map_id") WHERE "events"."seat_map_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_events_public_feed" ON "events" USING btree ("city_slug","category_slug","starts_at") WHERE "events"."status" IN ('published', 'sold_out') AND "events"."is_unlisted" = FALSE;--> statement-breakpoint
CREATE INDEX "idx_events_trending" ON "events" USING btree ("trending_score","starts_at") WHERE "events"."status" = 'published' AND "events"."is_unlisted" = FALSE;--> statement-breakpoint
CREATE INDEX "idx_inventory_units_event_status" ON "inventory_units" USING btree ("event_id","status");--> statement-breakpoint
CREATE INDEX "idx_inventory_units_type_id" ON "inventory_units" USING btree ("ticket_type_id");--> statement-breakpoint
CREATE INDEX "idx_inventory_units_seat_map_id" ON "inventory_units" USING btree ("seat_map_id");--> statement-breakpoint
CREATE INDEX "idx_promo_codes_event_id" ON "promo_codes" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_promo_codes_org_id" ON "promo_codes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_rp_links_event_id" ON "rp_links" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_rp_links_org_id" ON "rp_links" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_rp_links_rp_user_id" ON "rp_links" USING btree ("rp_user_id") WHERE "rp_links"."rp_user_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_active_seat_lock" ON "seat_locks" USING btree ("inventory_unit_id") WHERE "seat_locks"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_seat_locks_hold_token" ON "seat_locks" USING btree ("hold_token");--> statement-breakpoint
CREATE INDEX "idx_seat_locks_event_id" ON "seat_locks" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_seat_maps_org_id" ON "seat_maps" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_seat_maps_venue_id" ON "seat_maps" USING btree ("venue_id");--> statement-breakpoint
CREATE INDEX "idx_staff_codes_event_id" ON "staff_access_codes" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_staff_codes_org_id" ON "staff_access_codes" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_staff_codes_created_by" ON "staff_access_codes" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "idx_ticket_releases_event_id" ON "ticket_releases" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_ticket_releases_type_id" ON "ticket_releases" USING btree ("ticket_type_id");--> statement-breakpoint
CREATE INDEX "idx_ticket_releases_org_id" ON "ticket_releases" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_ticket_types_event_id" ON "ticket_types" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_ticket_types_org_id" ON "ticket_types" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_venues_org_id" ON "venues" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_venues_city_slug" ON "venues" USING btree ("city_slug");--> statement-breakpoint
CREATE INDEX "idx_waitlist_fifo" ON "waitlist_entries" USING btree ("event_id","status","created_at") WHERE "waitlist_entries"."status" = 'waiting';--> statement-breakpoint
CREATE INDEX "idx_waitlist_type_id" ON "waitlist_entries" USING btree ("ticket_type_id") WHERE "waitlist_entries"."ticket_type_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_audit_logs_org_time" ON "audit_logs" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_actor" ON "audit_logs" USING btree ("actor_user_id") WHERE "audit_logs"."actor_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_cashless_ledger_wallet" ON "cashless_ledger_entries" USING btree ("wallet_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_cashless_ledger_event" ON "cashless_ledger_entries" USING btree ("event_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_cashless_ledger_staff_code" ON "cashless_ledger_entries" USING btree ("staff_code_id") WHERE "cashless_ledger_entries"."staff_code_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_cashless_wallets_event_id" ON "cashless_wallets" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_cashless_wallets_org_id" ON "cashless_wallets" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_checkin_logs_event_id" ON "checkin_logs" USING btree ("event_id","synced_at_server");--> statement-breakpoint
CREATE INDEX "idx_checkin_logs_ticket_id" ON "checkin_logs" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "idx_checkin_logs_staff_code_id" ON "checkin_logs" USING btree ("staff_code_id") WHERE "checkin_logs"."staff_code_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_order_items_order_id" ON "order_items" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "idx_order_items_release_id" ON "order_items" USING btree ("ticket_release_id");--> statement-breakpoint
CREATE INDEX "idx_order_items_type_id" ON "order_items" USING btree ("ticket_type_id");--> statement-breakpoint
CREATE INDEX "idx_order_items_unit_id" ON "order_items" USING btree ("inventory_unit_id") WHERE "order_items"."inventory_unit_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_orders_org_event" ON "orders" USING btree ("organization_id","event_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_orders_buyer_user_id" ON "orders" USING btree ("buyer_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_orders_rp_link_id" ON "orders" USING btree ("rp_link_id") WHERE "orders"."rp_link_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_orders_promo_code_id" ON "orders" USING btree ("promo_code_id") WHERE "orders"."promo_code_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_orders_pending_exp" ON "orders" USING btree ("expires_at") WHERE "orders"."status" IN ('pending', 'awaiting_spei');--> statement-breakpoint
CREATE INDEX "idx_payout_records_org_id" ON "payout_records" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_payout_records_order_id" ON "payout_records" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_active_resale_ticket" ON "resale_listings" USING btree ("ticket_id") WHERE "resale_listings"."status" IN ('active', 'reserved');--> statement-breakpoint
CREATE INDEX "idx_resale_event_id" ON "resale_listings" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_resale_seller_id" ON "resale_listings" USING btree ("seller_user_id");--> statement-breakpoint
CREATE INDEX "idx_tickets_owner_user_id" ON "tickets" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_tickets_event_status" ON "tickets" USING btree ("event_id","status");--> statement-breakpoint
CREATE INDEX "idx_tickets_order_id" ON "tickets" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "idx_tickets_org_id" ON "tickets" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_tickets_type_id" ON "tickets" USING btree ("ticket_type_id");--> statement-breakpoint
CREATE INDEX "idx_tickets_unit_id" ON "tickets" USING btree ("inventory_unit_id") WHERE "tickets"."inventory_unit_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_tickets_parent_id" ON "tickets" USING btree ("parent_ticket_id") WHERE "tickets"."parent_ticket_id" IS NOT NULL;