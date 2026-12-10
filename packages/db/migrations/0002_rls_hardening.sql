-- ============================================================================
-- Migration 0002: Hardening Tier Rojo — Integridad Cross-Tenant (AUD3-01),
-- Privilegios a Nivel de Columna (AUD3-02) y Estados Iniciales RLS (AUD3-03)
-- ============================================================================

-- ============================================================================
-- 1. AUD3-01: Restricciones UNIQUE compuestas en tablas padre
--    (destino para FKs compuestas anti-inyección cross-tenant / cross-event)
-- ============================================================================
ALTER TABLE public.venues
  ADD CONSTRAINT uniq_venues_id_org UNIQUE (id, organization_id);
--> statement-breakpoint

ALTER TABLE public.seat_maps
  ADD CONSTRAINT uniq_seat_maps_id_org UNIQUE (id, organization_id);
--> statement-breakpoint

ALTER TABLE public.events
  ADD CONSTRAINT uniq_events_id_org UNIQUE (id, organization_id);
--> statement-breakpoint

ALTER TABLE public.ticket_types
  ADD CONSTRAINT uniq_ticket_types_id_org UNIQUE (id, organization_id);
--> statement-breakpoint

ALTER TABLE public.ticket_types
  ADD CONSTRAINT uniq_ticket_types_id_event UNIQUE (id, event_id);
--> statement-breakpoint

ALTER TABLE public.inventory_units
  ADD CONSTRAINT uniq_inventory_units_id_event UNIQUE (id, event_id);
--> statement-breakpoint

ALTER TABLE public.rp_links
  ADD CONSTRAINT uniq_rp_links_id_event_org UNIQUE (id, event_id, organization_id);
--> statement-breakpoint

ALTER TABLE public.promo_codes
  ADD CONSTRAINT uniq_promo_codes_id_event_org UNIQUE (id, event_id, organization_id);
--> statement-breakpoint

ALTER TABLE public.staff_access_codes
  ADD CONSTRAINT uniq_staff_codes_id_event UNIQUE (id, event_id);
--> statement-breakpoint

ALTER TABLE public.orders
  ADD CONSTRAINT uniq_orders_id_org UNIQUE (id, organization_id);
--> statement-breakpoint

ALTER TABLE public.orders
  ADD CONSTRAINT uniq_orders_id_event UNIQUE (id, event_id);
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT uniq_tickets_id_org UNIQUE (id, organization_id);
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT uniq_tickets_id_event UNIQUE (id, event_id);
--> statement-breakpoint

ALTER TABLE public.cashless_wallets
  ADD CONSTRAINT uniq_cashless_wallets_id_event UNIQUE (id, event_id);
--> statement-breakpoint

-- ============================================================================
-- 2. AUD3-01: Llaves foráneas compuestas (defensa física en PostgreSQL 17/18)
--    Columnas opcionales usan MATCH SIMPLE + ON DELETE SET NULL (col) de PG 15+
-- ============================================================================
ALTER TABLE public.seat_maps
  ADD CONSTRAINT fk_seat_maps_venue_org
  FOREIGN KEY (venue_id, organization_id)
  REFERENCES public.venues (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.events
  ADD CONSTRAINT fk_events_venue_org
  FOREIGN KEY (venue_id, organization_id)
  REFERENCES public.venues (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.events
  ADD CONSTRAINT fk_events_seat_map_org
  FOREIGN KEY (seat_map_id, organization_id)
  REFERENCES public.seat_maps (id, organization_id)
  ON DELETE SET NULL (seat_map_id);
--> statement-breakpoint

ALTER TABLE public.ticket_types
  ADD CONSTRAINT fk_ticket_types_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.ticket_releases
  ADD CONSTRAINT fk_ticket_releases_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.ticket_releases
  ADD CONSTRAINT fk_ticket_releases_type_org
  FOREIGN KEY (ticket_type_id, organization_id)
  REFERENCES public.ticket_types (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.ticket_releases
  ADD CONSTRAINT fk_ticket_releases_type_event
  FOREIGN KEY (ticket_type_id, event_id)
  REFERENCES public.ticket_types (id, event_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.inventory_units
  ADD CONSTRAINT fk_inventory_units_type_event
  FOREIGN KEY (ticket_type_id, event_id)
  REFERENCES public.ticket_types (id, event_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.seat_locks
  ADD CONSTRAINT fk_seat_locks_unit_event
  FOREIGN KEY (inventory_unit_id, event_id)
  REFERENCES public.inventory_units (id, event_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.rp_links
  ADD CONSTRAINT fk_rp_links_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.promo_codes
  ADD CONSTRAINT fk_promo_codes_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.staff_access_codes
  ADD CONSTRAINT fk_staff_codes_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.waitlist_entries
  ADD CONSTRAINT fk_waitlist_type_event
  FOREIGN KEY (ticket_type_id, event_id)
  REFERENCES public.ticket_types (id, event_id)
  ON DELETE CASCADE;
--> statement-breakpoint

ALTER TABLE public.orders
  ADD CONSTRAINT fk_orders_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.orders
  ADD CONSTRAINT fk_orders_rp_link_event_org
  FOREIGN KEY (rp_link_id, event_id, organization_id)
  REFERENCES public.rp_links (id, event_id, organization_id)
  ON DELETE SET NULL (rp_link_id);
--> statement-breakpoint

ALTER TABLE public.orders
  ADD CONSTRAINT fk_orders_promo_code_event_org
  FOREIGN KEY (promo_code_id, event_id, organization_id)
  REFERENCES public.promo_codes (id, event_id, organization_id)
  ON DELETE SET NULL (promo_code_id);
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT fk_tickets_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT fk_tickets_order_org
  FOREIGN KEY (order_id, organization_id)
  REFERENCES public.orders (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT fk_tickets_order_event
  FOREIGN KEY (order_id, event_id)
  REFERENCES public.orders (id, event_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT fk_tickets_type_org
  FOREIGN KEY (ticket_type_id, organization_id)
  REFERENCES public.ticket_types (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT fk_tickets_type_event
  FOREIGN KEY (ticket_type_id, event_id)
  REFERENCES public.ticket_types (id, event_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.tickets
  ADD CONSTRAINT fk_tickets_unit_event
  FOREIGN KEY (inventory_unit_id, event_id)
  REFERENCES public.inventory_units (id, event_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.payout_records
  ADD CONSTRAINT fk_payout_records_order_org
  FOREIGN KEY (order_id, organization_id)
  REFERENCES public.orders (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.resale_listings
  ADD CONSTRAINT fk_resale_listings_ticket_event
  FOREIGN KEY (ticket_id, event_id)
  REFERENCES public.tickets (id, event_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.cashless_wallets
  ADD CONSTRAINT fk_cashless_wallets_event_org
  FOREIGN KEY (event_id, organization_id)
  REFERENCES public.events (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.cashless_wallets
  ADD CONSTRAINT fk_cashless_wallets_ticket_org
  FOREIGN KEY (ticket_id, organization_id)
  REFERENCES public.tickets (id, organization_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.cashless_wallets
  ADD CONSTRAINT fk_cashless_wallets_ticket_event
  FOREIGN KEY (ticket_id, event_id)
  REFERENCES public.tickets (id, event_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.cashless_ledger_entries
  ADD CONSTRAINT fk_cashless_ledger_wallet_event
  FOREIGN KEY (wallet_id, event_id)
  REFERENCES public.cashless_wallets (id, event_id)
  ON DELETE RESTRICT;
--> statement-breakpoint

ALTER TABLE public.cashless_ledger_entries
  ADD CONSTRAINT fk_cashless_ledger_staff_event
  FOREIGN KEY (staff_code_id, event_id)
  REFERENCES public.staff_access_codes (id, event_id)
  ON DELETE SET NULL (staff_code_id);
--> statement-breakpoint

ALTER TABLE public.checkin_logs
  ADD CONSTRAINT fk_checkin_logs_staff_event
  FOREIGN KEY (staff_code_id, event_id)
  REFERENCES public.staff_access_codes (id, event_id)
  ON DELETE SET NULL (staff_code_id);
--> statement-breakpoint

-- ============================================================================
-- 3. AUD3-02: Privilegios estrictos a nivel de columna para `app_runtime_role`
--    Bloquea auto-escalación Trust Tier/KYC, puesta a cero de comisiones de
--    plataforma, sobrescritura de llaves QR, falsificación de email/phone
--    verificado y evasión del tope legal de reventa.
-- ============================================================================

-- organizations: creación exclusiva vía SECURITY DEFINER `app_private.create_organization_with_owner`
-- (impone tier_1, kyc_status = 'none', open_sales_limit_cents = 0).
-- Usa ENABLE sin FORCE para que `create_organization_with_owner` funcione también bajo el propietario
-- no-superuser de AWS RDS (`eventos_rds_admin`), mientras `app_runtime_role` permanece sujeto a RLS + REVOKE INSERT.
REVOKE INSERT, UPDATE ON TABLE public.organizations FROM app_runtime_role;
--> statement-breakpoint
DROP POLICY IF EXISTS organizations_insert_policy ON public.organizations;
--> statement-breakpoint
ALTER TABLE public.organizations NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT UPDATE (
  slug,
  display_name,
  legal_name,
  rfc,
  tax_regime_code,
  bio,
  logo_r2_key,
  instagram_handle,
  website_url,
  support_whatsapp,
  meta_pixel_id,
  meta_capi_token_enc,
  tiktok_pixel_id,
  tiktok_capi_token_enc,
  ga4_measurement_id,
  default_currency,
  settings_json,
  updated_at
) ON TABLE public.organizations TO app_runtime_role;
--> statement-breakpoint

-- events: mantiene INSERT a nivel tabla (Drizzle emite `DEFAULT` en todas las columnas)
-- mientras `events_insert_policy` impone tarifas/defaults canónicos y UPDATE a nivel columna
-- excluye id, organization_id, platform_*_bps, platform_*_fixed_c, qr_private_key_enc,
-- qr_public_key_b64, qr_key_version, trending_score y created_at.
REVOKE UPDATE ON TABLE public.events FROM app_runtime_role;
--> statement-breakpoint
GRANT UPDATE (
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
  allow_mixed_cart,
  max_tickets_per_order,
  waiting_room_enabled,
  waiting_room_threshold,
  cashless_enabled,
  cashless_offline_cap_c,
  published_at,
  updated_at
) ON TABLE public.events TO app_runtime_role;
--> statement-breakpoint

-- users: excluye id, email_verified, phone_verified, is_shadow_guest, created_at
REVOKE UPDATE ON TABLE public.users FROM app_runtime_role;
--> statement-breakpoint
GRANT UPDATE (
  email,
  phone_e164,
  full_name,
  avatar_url,
  locale,
  updated_at
) ON TABLE public.users TO app_runtime_role;
--> statement-breakpoint

-- resale_listings: excluye id, ticket_id, event_id, seller_user_id,
-- face_value_cents, max_allowed_cents, buyer_order_id, created_at
REVOKE UPDATE ON TABLE public.resale_listings FROM app_runtime_role;
--> statement-breakpoint
GRANT UPDATE (
  asking_price_cents,
  status,
  updated_at
) ON TABLE public.resale_listings TO app_runtime_role;
--> statement-breakpoint

-- ============================================================================
-- 4. AUD3-01 & AUD3-03: Funciones auxiliares anti-recursión y políticas RLS
--    (`venues` y `seat_maps` usan ENABLE sin FORCE —igual que `organization_members`—
--    para que estos helpers SECURITY DEFINER nunca disparen recursión `42P17` con
--    `venues_select_policy` / `seat_maps_select_policy` ni en PGlite ni en AWS RDS;
--    `app_runtime_role` nunca es propietario, por lo que RLS sigue 100% activo 29/29).
-- ============================================================================
ALTER TABLE public.venues NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.seat_maps NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_private.venue_belongs_to_org(
  target_venue_id UUID,
  target_org_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app_private.is_org_member(target_org_id, ARRAY['owner','admin'])
    AND EXISTS (
      SELECT 1
      FROM public.venues v
      WHERE v.id = target_venue_id
        AND v.organization_id = target_org_id
    );
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION app_private.seat_map_belongs_to_org(
  target_seat_map_id UUID,
  target_org_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app_private.is_org_member(target_org_id, ARRAY['owner','admin'])
    AND EXISTS (
      SELECT 1
      FROM public.seat_maps sm
      WHERE sm.id = target_seat_map_id
        AND sm.organization_id = target_org_id
    );
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_private.venue_belongs_to_org(UUID, UUID) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.seat_map_belongs_to_org(UUID, UUID) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.venue_belongs_to_org(UUID, UUID) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.seat_map_belongs_to_org(UUID, UUID) TO app_runtime_role;
--> statement-breakpoint

-- events
DROP POLICY IF EXISTS events_insert_policy ON public.events;
--> statement-breakpoint
CREATE POLICY events_insert_policy ON public.events
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND (SELECT app_private.venue_belongs_to_org(venue_id, organization_id))
    AND (
      seat_map_id IS NULL
      OR (SELECT app_private.seat_map_belongs_to_org(seat_map_id, organization_id))
    )
    AND platform_ticket_bps = 500
    AND platform_ticket_fixed_c = 500
    AND platform_table_bps = 300
    AND platform_table_fixed_c = 500
    AND qr_key_version = 1
    AND trending_score = 0
  );
--> statement-breakpoint

DROP POLICY IF EXISTS events_update_policy ON public.events;
--> statement-breakpoint
CREATE POLICY events_update_policy ON public.events
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND (SELECT app_private.venue_belongs_to_org(venue_id, organization_id))
    AND (
      seat_map_id IS NULL
      OR (SELECT app_private.seat_map_belongs_to_org(seat_map_id, organization_id))
    )
  );
--> statement-breakpoint

-- seat_maps
DROP POLICY IF EXISTS seat_maps_insert_policy ON public.seat_maps;
--> statement-breakpoint
CREATE POLICY seat_maps_insert_policy ON public.seat_maps
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND (SELECT app_private.venue_belongs_to_org(venue_id, organization_id))
  );
--> statement-breakpoint

DROP POLICY IF EXISTS seat_maps_update_policy ON public.seat_maps;
--> statement-breakpoint
CREATE POLICY seat_maps_update_policy ON public.seat_maps
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND (SELECT app_private.venue_belongs_to_org(venue_id, organization_id))
  );
--> statement-breakpoint

-- ticket_types
DROP POLICY IF EXISTS ticket_types_insert_policy ON public.ticket_types;
--> statement-breakpoint
CREATE POLICY ticket_types_insert_policy ON public.ticket_types
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = ticket_types.event_id
        AND e.organization_id = ticket_types.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS ticket_types_update_policy ON public.ticket_types;
--> statement-breakpoint
CREATE POLICY ticket_types_update_policy ON public.ticket_types
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = ticket_types.event_id
        AND e.organization_id = ticket_types.organization_id
    )
  );
--> statement-breakpoint

-- ticket_releases
DROP POLICY IF EXISTS ticket_releases_insert_policy ON public.ticket_releases;
--> statement-breakpoint
CREATE POLICY ticket_releases_insert_policy ON public.ticket_releases
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = ticket_releases.event_id
        AND e.organization_id = ticket_releases.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.ticket_types tt
      WHERE tt.id = ticket_releases.ticket_type_id
        AND tt.event_id = ticket_releases.event_id
        AND tt.organization_id = ticket_releases.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS ticket_releases_update_policy ON public.ticket_releases;
--> statement-breakpoint
CREATE POLICY ticket_releases_update_policy ON public.ticket_releases
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = ticket_releases.event_id
        AND e.organization_id = ticket_releases.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.ticket_types tt
      WHERE tt.id = ticket_releases.ticket_type_id
        AND tt.event_id = ticket_releases.event_id
        AND tt.organization_id = ticket_releases.organization_id
    )
  );
--> statement-breakpoint

-- inventory_units
DROP POLICY IF EXISTS inventory_units_write_policy ON public.inventory_units;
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
      SELECT 1
      FROM public.events e
      JOIN public.ticket_types tt
        ON tt.id = inventory_units.ticket_type_id
        AND tt.event_id = e.id
        AND tt.organization_id = e.organization_id
      JOIN public.seat_maps sm
        ON sm.id = inventory_units.seat_map_id
        AND sm.organization_id = e.organization_id
      WHERE e.id = inventory_units.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

-- seat_locks
DROP POLICY IF EXISTS seat_locks_insert_policy ON public.seat_locks;
--> statement-breakpoint
CREATE POLICY seat_locks_insert_policy ON public.seat_locks
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.events e
      JOIN public.inventory_units iu
        ON iu.id = seat_locks.inventory_unit_id
        AND iu.event_id = e.id
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS seat_locks_update_policy ON public.seat_locks;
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
      SELECT 1
      FROM public.events e
      JOIN public.inventory_units iu
        ON iu.id = seat_locks.inventory_unit_id
        AND iu.event_id = e.id
      WHERE e.id = seat_locks.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  );
--> statement-breakpoint

-- rp_links
DROP POLICY IF EXISTS rp_links_insert_policy ON public.rp_links;
--> statement-breakpoint
CREATE POLICY rp_links_insert_policy ON public.rp_links
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = rp_links.event_id
        AND e.organization_id = rp_links.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS rp_links_update_policy ON public.rp_links;
--> statement-breakpoint
CREATE POLICY rp_links_update_policy ON public.rp_links
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = rp_links.event_id
        AND e.organization_id = rp_links.organization_id
    )
  );
--> statement-breakpoint

-- promo_codes
DROP POLICY IF EXISTS promo_codes_insert_policy ON public.promo_codes;
--> statement-breakpoint
CREATE POLICY promo_codes_insert_policy ON public.promo_codes
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = promo_codes.event_id
        AND e.organization_id = promo_codes.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS promo_codes_update_policy ON public.promo_codes;
--> statement-breakpoint
CREATE POLICY promo_codes_update_policy ON public.promo_codes
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = promo_codes.event_id
        AND e.organization_id = promo_codes.organization_id
    )
  );
--> statement-breakpoint

-- staff_access_codes
DROP POLICY IF EXISTS staff_codes_insert_policy ON public.staff_access_codes;
--> statement-breakpoint
CREATE POLICY staff_codes_insert_policy ON public.staff_access_codes
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = staff_access_codes.event_id
        AND e.organization_id = staff_access_codes.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS staff_codes_update_policy ON public.staff_access_codes;
--> statement-breakpoint
CREATE POLICY staff_codes_update_policy ON public.staff_access_codes
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','gate_supervisor']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = staff_access_codes.event_id
        AND e.organization_id = staff_access_codes.organization_id
    )
  );
--> statement-breakpoint

-- waitlist_entries (AUD3-03: impide forjar status='notified', claim_token_hash, notified_at o expires_at)
DROP POLICY IF EXISTS waitlist_insert_policy ON public.waitlist_entries;
--> statement-breakpoint
CREATE POLICY waitlist_insert_policy ON public.waitlist_entries
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    status = 'waiting'
    AND claim_token_hash IS NULL
    AND notified_at IS NULL
    AND expires_at IS NULL
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = waitlist_entries.event_id
        AND e.status IN ('published', 'sold_out')
    )
    AND (
      waitlist_entries.ticket_type_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.ticket_types tt
        WHERE tt.id = waitlist_entries.ticket_type_id
          AND tt.event_id = waitlist_entries.event_id
      )
    )
  );
--> statement-breakpoint

-- orders (AUD3-01 + AUD3-03: bloquea órdenes falsificadas status='paid' o cross-tenant)
DROP POLICY IF EXISTS orders_insert_policy ON public.orders;
--> statement-breakpoint
CREATE POLICY orders_insert_policy ON public.orders
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (
      buyer_user_id = (SELECT app_private.current_user_id())
      AND status IN ('pending', 'awaiting_spei')
      AND paid_at IS NULL
      AND EXISTS (
        SELECT 1 FROM public.events e
        WHERE e.id = orders.event_id
          AND e.organization_id = orders.organization_id
          AND e.status = 'published'
      )
    )
    OR (
      (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance']))
      AND EXISTS (
        SELECT 1 FROM public.events e
        WHERE e.id = orders.event_id
          AND e.organization_id = orders.organization_id
      )
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS orders_update_policy ON public.orders;
--> statement-breakpoint
CREATE POLICY orders_update_policy ON public.orders
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = orders.event_id
        AND e.organization_id = orders.organization_id
    )
  );
--> statement-breakpoint

-- order_items (garantiza que release/type/unit pertenezcan al mismo evento/org de la orden)
DROP POLICY IF EXISTS order_items_insert_policy ON public.order_items;
--> statement-breakpoint
CREATE POLICY order_items_insert_policy ON public.order_items
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.orders o
      JOIN public.ticket_releases tr
        ON tr.id = order_items.ticket_release_id
        AND tr.ticket_type_id = order_items.ticket_type_id
        AND tr.event_id = o.event_id
        AND tr.organization_id = o.organization_id
      WHERE o.id = order_items.order_id
        AND o.status IN ('pending', 'awaiting_spei')
        AND (
          o.buyer_user_id = (SELECT app_private.current_user_id())
          OR (SELECT app_private.is_org_member(o.organization_id, ARRAY['owner','admin','finance']))
        )
        AND (
          order_items.inventory_unit_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.inventory_units iu
            WHERE iu.id = order_items.inventory_unit_id
              AND iu.event_id = o.event_id
              AND iu.ticket_type_id = order_items.ticket_type_id
          )
        )
    )
  );
--> statement-breakpoint

-- tickets
DROP POLICY IF EXISTS tickets_insert_policy ON public.tickets;
--> statement-breakpoint
CREATE POLICY tickets_insert_policy ON public.tickets
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = tickets.event_id
        AND e.organization_id = tickets.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = tickets.order_id
        AND o.event_id = tickets.event_id
        AND o.organization_id = tickets.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.ticket_types tt
      WHERE tt.id = tickets.ticket_type_id
        AND tt.event_id = tickets.event_id
        AND tt.organization_id = tickets.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS tickets_update_policy ON public.tickets;
--> statement-breakpoint
CREATE POLICY tickets_update_policy ON public.tickets
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager','gate_supervisor'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','promoter_manager','gate_supervisor']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = tickets.event_id
        AND e.organization_id = tickets.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = tickets.order_id
        AND o.event_id = tickets.event_id
        AND o.organization_id = tickets.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.ticket_types tt
      WHERE tt.id = tickets.ticket_type_id
        AND tt.event_id = tickets.event_id
        AND tt.organization_id = tickets.organization_id
    )
  );
--> statement-breakpoint

-- resale_listings (RE-AUD-03: enforces authoritative order_items.unit_price_cents face_value,
-- allow_resale = true, active initial state, null buyer_order_id, legal resale cap & strict seller status transitions)
ALTER TABLE public.order_items NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.tickets NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_private.ticket_matches_face_value(
  target_ticket_id UUID,
  claimed_face_value_cents BIGINT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.tickets t
    JOIN public.order_items oi ON oi.id = t.order_item_id
    WHERE t.id = target_ticket_id
      AND t.owner_user_id = (SELECT app_private.current_user_id())
      AND t.status = 'valid'
      AND oi.unit_price_cents > 0
      AND oi.unit_price_cents = claimed_face_value_cents
  );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.ticket_matches_face_value(UUID, BIGINT) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.ticket_matches_face_value(UUID, BIGINT) TO app_runtime_role;
--> statement-breakpoint

DROP POLICY IF EXISTS resale_listings_insert_policy ON public.resale_listings;
--> statement-breakpoint
CREATE POLICY resale_listings_insert_policy ON public.resale_listings
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    seller_user_id = (SELECT app_private.current_user_id())
    AND status = 'active'
    AND buyer_order_id IS NULL
    AND (SELECT app_private.ticket_matches_face_value(resale_listings.ticket_id, resale_listings.face_value_cents))
    AND EXISTS (
      SELECT 1
      FROM public.tickets t
      JOIN public.ticket_types tt ON tt.id = t.ticket_type_id
      WHERE t.id = resale_listings.ticket_id
        AND t.event_id = resale_listings.event_id
        AND t.owner_user_id = (SELECT app_private.current_user_id())
        AND t.status = 'valid'
        AND tt.allow_resale = true
        AND resale_listings.max_allowed_cents <= (resale_listings.face_value_cents * (10000 + tt.resale_cap_bps)) / 10000
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS resale_listings_update_policy ON public.resale_listings;
--> statement-breakpoint
CREATE POLICY resale_listings_update_policy ON public.resale_listings
  FOR UPDATE TO app_runtime_role
  USING (
    (
      seller_user_id = (SELECT app_private.current_user_id())
      AND status = 'active'
    )
    OR EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = resale_listings.event_id
        AND (SELECT app_private.is_org_member(e.organization_id, ARRAY['owner','admin']))
    )
  )
  WITH CHECK (
    (
      seller_user_id = (SELECT app_private.current_user_id())
      AND status IN ('active', 'cancelled')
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

-- payout_records
DROP POLICY IF EXISTS payout_records_insert_policy ON public.payout_records;
--> statement-breakpoint
CREATE POLICY payout_records_insert_policy ON public.payout_records
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance']))
    AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = payout_records.order_id
        AND o.organization_id = payout_records.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS payout_records_update_policy ON public.payout_records;
--> statement-breakpoint
CREATE POLICY payout_records_update_policy ON public.payout_records
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','finance']))
    AND EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = payout_records.order_id
        AND o.organization_id = payout_records.organization_id
    )
  );
--> statement-breakpoint

-- cashless_wallets
DROP POLICY IF EXISTS cashless_wallets_insert_policy ON public.cashless_wallets;
--> statement-breakpoint
CREATE POLICY cashless_wallets_insert_policy ON public.cashless_wallets
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = cashless_wallets.event_id
        AND e.organization_id = cashless_wallets.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.tickets t
      WHERE t.id = cashless_wallets.ticket_id
        AND t.event_id = cashless_wallets.event_id
        AND t.organization_id = cashless_wallets.organization_id
    )
  );
--> statement-breakpoint

DROP POLICY IF EXISTS cashless_wallets_update_policy ON public.cashless_wallets;
--> statement-breakpoint
CREATE POLICY cashless_wallets_update_policy ON public.cashless_wallets
  FOR UPDATE TO app_runtime_role
  USING ((SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor'])))
  WITH CHECK (
    (SELECT app_private.is_org_member(organization_id, ARRAY['owner','admin','finance','gate_supervisor']))
    AND EXISTS (
      SELECT 1 FROM public.events e
      WHERE e.id = cashless_wallets.event_id
        AND e.organization_id = cashless_wallets.organization_id
    )
    AND EXISTS (
      SELECT 1 FROM public.tickets t
      WHERE t.id = cashless_wallets.ticket_id
        AND t.event_id = cashless_wallets.event_id
        AND t.organization_id = cashless_wallets.organization_id
    )
  );
--> statement-breakpoint

-- cashless_ledger_entries
DROP POLICY IF EXISTS cashless_ledger_insert_policy ON public.cashless_ledger_entries;
--> statement-breakpoint
CREATE POLICY cashless_ledger_insert_policy ON public.cashless_ledger_entries
  FOR INSERT TO app_runtime_role
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.cashless_wallets w
      WHERE w.id = cashless_ledger_entries.wallet_id
        AND w.event_id = cashless_ledger_entries.event_id
        AND (SELECT app_private.is_org_member(w.organization_id, ARRAY['owner','admin','finance','gate_supervisor']))
    )
  );
