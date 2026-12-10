-- ============================================================================
-- Migration 0001: Roles de mínimo privilegio, funciones privadas y RLS 29/29 tablas (PG 17/18)
-- Cumple ADR-003, ADR-006, security-and-compliance.md y supabase-postgres-best-practices
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime_role') THEN
    CREATE ROLE app_runtime_role NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
--> statement-breakpoint

REVOKE ALL ON SCHEMA app_private FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public, app_private TO app_runtime_role;
--> statement-breakpoint

-- Privilegios mínimos explícitos por tabla (sin superuser, sin TRUNCATE/TRIGGER)
-- Nota: `webhook_events` queda fuera de `app_runtime_role` (solo backend interno privilegiado)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.users,
  public.auth_sessions,
  public.auth_accounts,
  public.passkeys,
  public.organization_members,
  public.payment_accounts,
  public.custom_domains,
  public.venues,
  public.seat_maps,
  public.ticket_types,
  public.ticket_releases,
  public.inventory_units,
  public.seat_locks,
  public.rp_links,
  public.promo_codes,
  public.waitlist_entries,
  public.staff_access_codes,
  public.order_items,
  public.resale_listings
TO app_runtime_role;
--> statement-breakpoint

-- Column-level SELECT en `organizations` y `events`: excluye secretos cifrados y credenciales KYC/fiscales
-- (`qr_private_key_enc`, `meta_capi_token_enc`, `tiktok_capi_token_enc`, `rfc`, `kyc_provider_ref`)
GRANT INSERT, UPDATE, DELETE ON TABLE
  public.organizations,
  public.events
TO app_runtime_role;
--> statement-breakpoint
GRANT SELECT (
  id,
  slug,
  display_name,
  legal_name,
  tax_regime_code,
  bio,
  logo_r2_key,
  instagram_handle,
  website_url,
  support_whatsapp,
  trust_tier,
  kyc_status,
  open_sales_limit_cents,
  meta_pixel_id,
  tiktok_pixel_id,
  ga4_measurement_id,
  default_currency,
  settings_json,
  created_at,
  updated_at
) ON TABLE public.organizations TO app_runtime_role;
--> statement-breakpoint
GRANT SELECT (
  id,
  organization_id,
  venue_id,
  seat_map_id,
  slug,
  title,
  subtitle,
  description_md,
  category_slug,
  city_slug,
  starts_at,
  ends_at,
  timezone,
  age_restriction,
  flyer_r2_key,
  theme_accent_lch,
  lineup_json,
  custom_form_schema_json,
  status,
  is_unlisted,
  currency,
  fee_bearer,
  fee_split_buyer_bps,
  platform_ticket_bps,
  platform_ticket_fixed_c,
  platform_table_bps,
  platform_table_fixed_c,
  allow_mixed_cart,
  max_tickets_per_order,
  waiting_room_enabled,
  waiting_room_threshold,
  cashless_enabled,
  cashless_offline_cap_c,
  qr_key_version,
  qr_public_key_b64,
  trending_score,
  published_at,
  created_at,
  updated_at
) ON TABLE public.events TO app_runtime_role;
--> statement-breakpoint

-- Tablas contables y de emisión: prohibido DELETE físico
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.orders,
  public.tickets,
  public.payout_records,
  public.cashless_wallets
TO app_runtime_role;
--> statement-breakpoint

-- Tablas append-only inmutables: estrictamente SELECT + INSERT (prohibido UPDATE y DELETE)
GRANT SELECT, INSERT ON TABLE
  public.audit_logs,
  public.cashless_ledger_entries,
  public.checkin_logs
TO app_runtime_role;
--> statement-breakpoint

-- ============================================================================
-- Funciones auxiliares de contexto RLS en esquema privado
-- ============================================================================
CREATE OR REPLACE FUNCTION app_private.current_user_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT nullif(current_setting('app.current_user_id', true), '')::uuid;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_private.current_org_id()
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT nullif(current_setting('app.current_org_id', true), '')::uuid;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_private.is_org_member(target_org_id UUID, allowed_roles TEXT[])
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_members m
    WHERE m.organization_id = target_org_id
      AND m.user_id = (SELECT nullif(current_setting('app.current_user_id', true), '')::uuid)
      AND m.role = ANY(allowed_roles)
      AND (
        nullif(current_setting('app.current_org_id', true), '') IS NULL
        OR target_org_id = (SELECT nullif(current_setting('app.current_org_id', true), '')::uuid)
      )
  );
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_private.create_organization_with_owner(
  new_org_id UUID,
  org_slug TEXT,
  org_display_name TEXT,
  new_member_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id UUID;
  v_org_scope UUID;
BEGIN
  v_user_id := nullif(current_setting('app.current_user_id', true), '')::uuid;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated user required to create organization'
      USING ERRCODE = '42501';
  END IF;

  v_org_scope := nullif(current_setting('app.current_org_id', true), '')::uuid;
  IF v_org_scope IS NOT NULL AND v_org_scope <> new_org_id THEN
    RAISE EXCEPTION 'Organization creation outside active org scope is forbidden'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.organizations (id, slug, display_name)
  VALUES (new_org_id, org_slug, org_display_name);

  INSERT INTO public.organization_members (id, organization_id, user_id, role)
  VALUES (new_member_id, new_org_id, v_user_id, 'owner');

  RETURN new_org_id;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_private.current_user_id() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.current_org_id() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.is_org_member(UUID, TEXT[]) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.create_organization_with_owner(UUID, TEXT, TEXT, UUID) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.current_user_id() TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.current_org_id() TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.is_org_member(UUID, TEXT[]) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.create_organization_with_owner(UUID, TEXT, TEXT, UUID) TO app_runtime_role;
--> statement-breakpoint

-- ============================================================================
-- Habilitar RLS en 29/29 tablas del esquema `public` (defensa en profundidad total)
-- (`organization_members` usa ENABLE sin FORCE para evitar recursión en is_org_member)
-- ============================================================================
ALTER TABLE public.organization_members ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.users FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.auth_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.auth_sessions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.auth_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.auth_accounts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.passkeys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.passkeys FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payment_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payment_accounts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.custom_domains ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.custom_domains FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.venues ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.venues FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.seat_maps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.seat_maps FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ticket_types ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ticket_types FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ticket_releases ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ticket_releases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.inventory_units ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.inventory_units FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.seat_locks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.seat_locks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.rp_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.rp_links FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.promo_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.promo_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.waitlist_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.waitlist_entries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.staff_access_codes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.staff_access_codes FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.tickets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.checkin_logs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.checkin_logs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.resale_listings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.resale_listings FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.webhook_events FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payout_records ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.payout_records FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.cashless_wallets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.cashless_wallets FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.cashless_ledger_entries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.cashless_ledger_entries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- ============================================================================
-- Políticas RLS (TO app_runtime_role + SELECT cacheado + USING & WITH CHECK)
-- ============================================================================

-- 1. Identidad personal (users, auth_sessions, auth_accounts, passkeys)
CREATE POLICY users_select_self_policy ON public.users
  FOR SELECT TO app_runtime_role
  USING (id = (SELECT app_private.current_user_id()));
--> statement-breakpoint
CREATE POLICY users_update_self_policy ON public.users
  FOR UPDATE TO app_runtime_role
  USING (id = (SELECT app_private.current_user_id()))
  WITH CHECK (id = (SELECT app_private.current_user_id()));
--> statement-breakpoint

CREATE POLICY auth_sessions_self_policy ON public.auth_sessions
  FOR ALL TO app_runtime_role
  USING (user_id = (SELECT app_private.current_user_id()))
  WITH CHECK (user_id = (SELECT app_private.current_user_id()));
--> statement-breakpoint

CREATE POLICY auth_accounts_self_policy ON public.auth_accounts
  FOR ALL TO app_runtime_role
  USING (user_id = (SELECT app_private.current_user_id()))
  WITH CHECK (user_id = (SELECT app_private.current_user_id()));
--> statement-breakpoint

CREATE POLICY passkeys_self_policy ON public.passkeys
  FOR ALL TO app_runtime_role
  USING (user_id = (SELECT app_private.current_user_id()))
  WITH CHECK (user_id = (SELECT app_private.current_user_id()));
--> statement-breakpoint

-- 2. organizations y organization_members
CREATE POLICY organizations_select_policy ON public.organizations
  FOR SELECT TO app_runtime_role
  USING (
    trust_tier <> 'suspended'
    OR (SELECT app_private.is_org_member(id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY organizations_insert_policy ON public.organizations
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.current_user_id()) IS NOT NULL);
--> statement-breakpoint
CREATE POLICY organizations_update_policy ON public.organizations
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(id, ARRAY['owner','admin'])))
  WITH CHECK ((SELECT app_private.is_org_member(id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY organizations_delete_policy ON public.organizations
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(id, ARRAY['owner'])));
--> statement-breakpoint

CREATE POLICY org_members_select_policy ON public.organization_members
  FOR SELECT TO app_runtime_role
  USING (
    user_id = (SELECT app_private.current_user_id())
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY org_members_insert_policy ON public.organization_members
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint
CREATE POLICY org_members_update_policy ON public.organization_members
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint
CREATE POLICY org_members_delete_policy ON public.organization_members
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint

-- 3. events
CREATE POLICY events_select_policy ON public.events
  FOR SELECT TO app_runtime_role
  USING (
    status IN ('published', 'sold_out', 'past')
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY events_insert_policy ON public.events
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY events_update_policy ON public.events
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY events_delete_policy ON public.events
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint

-- 4. venues y seat_maps
CREATE POLICY venues_select_policy ON public.venues
  FOR SELECT TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.venue_id = venues.id AND e.status IN ('published', 'sold_out', 'past')
    )
  );
--> statement-breakpoint
CREATE POLICY venues_insert_policy ON public.venues
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY venues_update_policy ON public.venues
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY venues_delete_policy ON public.venues
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint

CREATE POLICY seat_maps_select_policy ON public.seat_maps
  FOR SELECT TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.seat_map_id = seat_maps.id AND e.status IN ('published', 'sold_out', 'past')
    )
  );
--> statement-breakpoint
CREATE POLICY seat_maps_insert_policy ON public.seat_maps
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY seat_maps_update_policy ON public.seat_maps
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY seat_maps_delete_policy ON public.seat_maps
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint

-- 5. ticket_types, ticket_releases, inventory_units y seat_locks
CREATE POLICY ticket_types_select_policy ON public.ticket_types
  FOR SELECT TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = ticket_types.event_id AND e.status IN ('published', 'sold_out', 'past')
    )
  );
--> statement-breakpoint
CREATE POLICY ticket_types_insert_policy ON public.ticket_types
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY ticket_types_update_policy ON public.ticket_types
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY ticket_types_delete_policy ON public.ticket_types
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint

CREATE POLICY ticket_releases_select_policy ON public.ticket_releases
  FOR SELECT TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = ticket_releases.event_id AND e.status IN ('published', 'sold_out', 'past')
    )
  );
--> statement-breakpoint
CREATE POLICY ticket_releases_insert_policy ON public.ticket_releases
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY ticket_releases_update_policy ON public.ticket_releases
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint
CREATE POLICY ticket_releases_delete_policy ON public.ticket_releases
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])));
--> statement-breakpoint

CREATE POLICY inventory_units_select_policy ON public.inventory_units
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = inventory_units.event_id
        AND (
          e.status IN ('published', 'sold_out', 'past')
          OR (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
        )
    )
  );
--> statement-breakpoint
CREATE POLICY inventory_units_write_policy ON public.inventory_units
  FOR ALL TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = inventory_units.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = inventory_units.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

-- seat_locks: nunca exponer hold_token/session_id a anónimos ni a otras organizaciones;
-- gate_supervisor solo lectura, escritura/eliminación exclusiva de owner/admin
CREATE POLICY seat_locks_select_policy ON public.seat_locks
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin','gate_supervisor']))
    )
  );
--> statement-breakpoint
CREATE POLICY seat_locks_insert_policy ON public.seat_locks
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint
CREATE POLICY seat_locks_update_policy ON public.seat_locks
  FOR UPDATE TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint
CREATE POLICY seat_locks_delete_policy ON public.seat_locks
  FOR DELETE TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

-- 6. rp_links, promo_codes, waitlist_entries y staff_access_codes
CREATE POLICY rp_links_select_policy ON public.rp_links
  FOR SELECT TO app_runtime_role
  USING (
    rp_user_id = (SELECT app_private.current_user_id())
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY rp_links_insert_policy ON public.rp_links
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint
CREATE POLICY rp_links_update_policy ON public.rp_links
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint
CREATE POLICY rp_links_delete_policy ON public.rp_links
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint

CREATE POLICY promo_codes_select_policy ON public.promo_codes
  FOR SELECT TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor'])));
--> statement-breakpoint
CREATE POLICY promo_codes_insert_policy ON public.promo_codes
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint
CREATE POLICY promo_codes_update_policy ON public.promo_codes
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint
CREATE POLICY promo_codes_delete_policy ON public.promo_codes
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint

-- waitlist_entries: contiene PII (email/phone) y claim_token_hash; lectura solo miembros de la org
CREATE POLICY waitlist_select_policy ON public.waitlist_entries
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = waitlist_entries.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin','finance','promoter_manager']))
    )
  );
--> statement-breakpoint
CREATE POLICY waitlist_insert_policy ON public.waitlist_entries
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = waitlist_entries.event_id
        AND e.status IN ('published', 'sold_out')
    )
  );
--> statement-breakpoint
CREATE POLICY waitlist_update_policy ON public.waitlist_entries
  FOR UPDATE TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = waitlist_entries.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = waitlist_entries.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint
CREATE POLICY waitlist_delete_policy ON public.waitlist_entries
  FOR DELETE TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = waitlist_entries.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

CREATE POLICY staff_codes_select_policy ON public.staff_access_codes
  FOR SELECT TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor'])));
--> statement-breakpoint
CREATE POLICY staff_codes_insert_policy ON public.staff_access_codes
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor'])));
--> statement-breakpoint
CREATE POLICY staff_codes_update_policy ON public.staff_access_codes
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor'])));
--> statement-breakpoint
CREATE POLICY staff_codes_delete_policy ON public.staff_access_codes
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor'])));
--> statement-breakpoint

-- 7. orders, order_items, tickets, checkin_logs y resale_listings
CREATE POLICY orders_select_policy ON public.orders
  FOR SELECT TO app_runtime_role
  USING (
    buyer_user_id = (SELECT app_private.current_user_id())
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY orders_insert_policy ON public.orders
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    buyer_user_id = (SELECT app_private.current_user_id())
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance']))
  );
--> statement-breakpoint
CREATE POLICY orders_update_policy ON public.orders
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance'])));
--> statement-breakpoint

CREATE POLICY order_items_select_policy ON public.order_items
  FOR SELECT TO app_runtime_role
  USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_items.order_id));
--> statement-breakpoint
CREATE POLICY order_items_insert_policy ON public.order_items
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_items.order_id
        AND o.status IN ('pending', 'awaiting_spei')
        AND (
          o.buyer_user_id = (SELECT app_private.current_user_id())
          OR (SELECT app_private.is_org_member(o.organization_id, ARRAY['owner','admin','finance']))
        )
    )
  );
--> statement-breakpoint

CREATE POLICY tickets_select_policy ON public.tickets
  FOR SELECT TO app_runtime_role
  USING (
    owner_user_id = (SELECT app_private.current_user_id())
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY tickets_insert_policy ON public.tickets
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])));
--> statement-breakpoint
CREATE POLICY tickets_update_policy ON public.tickets
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager','gate_supervisor'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager','gate_supervisor'])));
--> statement-breakpoint

CREATE POLICY checkin_logs_select_policy ON public.checkin_logs
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = checkin_logs.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
    )
  );
--> statement-breakpoint
CREATE POLICY checkin_logs_insert_policy ON public.checkin_logs
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = checkin_logs.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin','gate_supervisor']))
    )
  );
--> statement-breakpoint

CREATE POLICY resale_listings_select_policy ON public.resale_listings
  FOR SELECT TO app_runtime_role
  USING (
    status = 'active'
    OR seller_user_id = (SELECT app_private.current_user_id())
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = resale_listings.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin','finance']))
    )
  );
--> statement-breakpoint
CREATE POLICY resale_listings_insert_policy ON public.resale_listings
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    seller_user_id = (SELECT app_private.current_user_id())
    AND EXISTS (
      SELECT 1 FROM public.tickets t
      WHERE t.id = resale_listings.ticket_id
        AND t.event_id = resale_listings.event_id
        AND t.owner_user_id = (SELECT app_private.current_user_id())
        AND t.status = 'valid'
    )
  );
--> statement-breakpoint
CREATE POLICY resale_listings_update_policy ON public.resale_listings
  FOR UPDATE TO app_runtime_role
  USING (
    seller_user_id = (SELECT app_private.current_user_id())
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = resale_listings.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  )
  WITH CHECK (
    (
      seller_user_id = (SELECT app_private.current_user_id())
      AND EXISTS (
        SELECT 1 FROM public.tickets t
        WHERE t.id = resale_listings.ticket_id
          AND t.event_id = resale_listings.event_id
          AND t.owner_user_id = (SELECT app_private.current_user_id())
      )
    )
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = resale_listings.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

-- 8. payment_accounts, custom_domains y payout_records
CREATE POLICY payment_accounts_select_policy ON public.payment_accounts
  FOR SELECT TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance'])));
--> statement-breakpoint
CREATE POLICY payment_accounts_insert_policy ON public.payment_accounts
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint
CREATE POLICY payment_accounts_update_policy ON public.payment_accounts
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint
CREATE POLICY payment_accounts_delete_policy ON public.payment_accounts
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint

CREATE POLICY custom_domains_select_policy ON public.custom_domains
  FOR SELECT TO app_runtime_role
  USING (
    ssl_status = 'active'
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance']))
  );
--> statement-breakpoint
CREATE POLICY custom_domains_insert_policy ON public.custom_domains
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint
CREATE POLICY custom_domains_update_policy ON public.custom_domains
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint
CREATE POLICY custom_domains_delete_policy ON public.custom_domains
  FOR DELETE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner'])));
--> statement-breakpoint

CREATE POLICY payout_records_select_policy ON public.payout_records
  FOR SELECT TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance'])));
--> statement-breakpoint
CREATE POLICY payout_records_insert_policy ON public.payout_records
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance'])));
--> statement-breakpoint
CREATE POLICY payout_records_update_policy ON public.payout_records
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance'])));
--> statement-breakpoint

-- 9. cashless_wallets, cashless_ledger_entries y audit_logs
CREATE POLICY cashless_wallets_select_policy ON public.cashless_wallets
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.tickets t
      WHERE t.id = cashless_wallets.ticket_id
        AND t.owner_user_id = (SELECT app_private.current_user_id())
    )
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor']))
  );
--> statement-breakpoint
CREATE POLICY cashless_wallets_insert_policy ON public.cashless_wallets
  FOR INSERT TO app_runtime_role
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor'])));
--> statement-breakpoint
CREATE POLICY cashless_wallets_update_policy ON public.cashless_wallets
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor'])))
  WITH CHECK ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor'])));
--> statement-breakpoint

CREATE POLICY cashless_ledger_select_policy ON public.cashless_ledger_entries
  FOR SELECT TO app_runtime_role
  USING (
    EXISTS (
      SELECT 1 FROM public.cashless_wallets w
      WHERE w.id = cashless_ledger_entries.wallet_id
    )
  );
--> statement-breakpoint
CREATE POLICY cashless_ledger_insert_policy ON public.cashless_ledger_entries
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.cashless_wallets w
      WHERE w.id = cashless_ledger_entries.wallet_id
        AND (SELECT app_private.is_org_member(w.organization_id, ARRAY['owner','admin','finance','gate_supervisor']))
    )
  );
--> statement-breakpoint

CREATE POLICY audit_logs_select_policy ON public.audit_logs
  FOR SELECT TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance'])));
--> statement-breakpoint
CREATE POLICY audit_logs_insert_policy ON public.audit_logs
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (organization_id IS NULL AND actor_user_id = (SELECT app_private.current_user_id()))
    OR (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']))
  );
