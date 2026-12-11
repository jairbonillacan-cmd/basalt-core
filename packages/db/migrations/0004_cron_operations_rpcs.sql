-- ============================================================================
-- Migration 0004: Narrow SECURITY DEFINER RPCs for Webhook Fulfillment Ticket
-- Issuance, Paid Order Items Lookup, Webhook Dispute/Refund Revocation,
-- Free Order Settlement, Passkey Counter Sync, SPEI Expiration Cron, and
-- Nightly Reconciliation Metrics (PostgreSQL 17/18).
-- Preserves 29/29 RLS enabled (`app_runtime_role` has NOBYPASSRLS and never
-- receives raw cross-tenant table access).
-- ============================================================================

ALTER TABLE public.tickets NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.order_items NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ticket_releases NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.events NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.organizations NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- 1. Idempotently issue one Ed25519 ticket strictly for a PAID order + matching order_item
--    Physically enforces quantity cap (cannot mint more tickets than paid order_items.quantity),
--    exact inventory_unit_id binding (MEDIUM-3), and exact Ed25519 nonce (8B) / signature (64B) byte lengths.
CREATE OR REPLACE FUNCTION app_private.issue_ticket_for_paid_order(
  p_id UUID,
  p_order_id UUID,
  p_order_item_id UUID,
  p_event_id UUID,
  p_organization_id UUID,
  p_ticket_type_id UUID,
  p_owner_user_id UUID,
  p_serial_code TEXT,
  p_holder_name TEXT,
  p_qr_key_version SMALLINT,
  p_qr_nonce BYTEA,
  p_qr_signature BYTEA,
  p_inventory_unit_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_item public.order_items%ROWTYPE;
  v_existing_count INTEGER;
  v_serial TEXT;
  v_holder TEXT;
  v_inserted INTEGER;
BEGIN
  v_serial := trim(COALESCE(p_serial_code, ''));
  v_holder := trim(COALESCE(p_holder_name, ''));

  IF p_id IS NULL OR p_order_id IS NULL OR p_order_item_id IS NULL OR p_event_id IS NULL
     OR p_organization_id IS NULL OR p_ticket_type_id IS NULL OR p_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'Required UUID parameter missing for ticket issuance'
      USING ERRCODE = '22023';
  END IF;
  IF v_serial = '' OR char_length(v_serial) > 64 OR v_holder = '' OR char_length(v_holder) > 120 THEN
    RAISE EXCEPTION 'Invalid serial_code or holder_name'
      USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_qr_key_version, 0) < 1 THEN
    RAISE EXCEPTION 'qr_key_version must be >= 1'
      USING ERRCODE = '22023';
  END IF;
  IF p_qr_nonce IS NULL OR octet_length(p_qr_nonce) <> 8 THEN
    RAISE EXCEPTION 'qr_nonce must be exactly 8 bytes'
      USING ERRCODE = '22023';
  END IF;
  IF p_qr_signature IS NULL OR octet_length(p_qr_signature) <> 64 THEN
    RAISE EXCEPTION 'qr_signature must be exactly 64 bytes'
      USING ERRCODE = '22023';
  END IF;

  -- Lock order row to serialize concurrent issuance against the same paid order
  SELECT * INTO v_order
  FROM public.orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND OR v_order.status <> 'paid' THEN
    RAISE EXCEPTION 'Order must exist and be in paid status before issuing tickets'
      USING ERRCODE = '42501';
  END IF;
  IF v_order.organization_id <> p_organization_id
     OR v_order.event_id <> p_event_id
     OR v_order.buyer_user_id <> p_owner_user_id THEN
    RAISE EXCEPTION 'Ticket issuance scope mismatch against paid order'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_item
  FROM public.order_items oi
  WHERE oi.id = p_order_item_id
    AND oi.order_id = p_order_id
  LIMIT 1;

  IF NOT FOUND OR v_item.ticket_type_id <> p_ticket_type_id THEN
    RAISE EXCEPTION 'order_item_id does not match order or ticket_type_id'
      USING ERRCODE = '42501';
  END IF;
  -- MEDIUM-3: Bind inventory_unit_id strictly to paid order_item
  IF p_inventory_unit_id IS DISTINCT FROM v_item.inventory_unit_id THEN
    RAISE EXCEPTION 'inventory_unit_id does not match paid order_item'
      USING ERRCODE = '42501';
  END IF;

  -- Idempotent replay check on exact ticket ID
  IF EXISTS (SELECT 1 FROM public.tickets t WHERE t.id = p_id) THEN
    RETURN false;
  END IF;

  -- Physical anti-over-issuance cap per paid order_item
  SELECT count(*)::integer INTO v_existing_count
  FROM public.tickets t
  WHERE t.order_id = p_order_id
    AND t.order_item_id = p_order_item_id
    AND t.parent_ticket_id IS NULL;

  IF v_existing_count >= v_item.quantity THEN
    RAISE EXCEPTION 'Paid order_item ticket quantity cap reached'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.tickets (
    id,
    order_id,
    order_item_id,
    event_id,
    organization_id,
    ticket_type_id,
    owner_user_id,
    inventory_unit_id,
    serial_code,
    holder_name,
    qr_key_version,
    qr_nonce,
    qr_signature,
    status
  ) VALUES (
    p_id,
    p_order_id,
    p_order_item_id,
    p_event_id,
    p_organization_id,
    p_ticket_type_id,
    p_owner_user_id,
    p_inventory_unit_id,
    v_serial,
    v_holder,
    p_qr_key_version,
    p_qr_nonce,
    p_qr_signature,
    'valid'
  )
  ON CONFLICT (id) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  RETURN v_inserted > 0;
END;
$$;
--> statement-breakpoint

-- 1b. HIGH-5: Zero-PII lookup of paid order_items so any cold isolate can resolve order_item_id for ticket issuance
CREATE OR REPLACE FUNCTION app_private.get_paid_order_items_for_fulfillment(
  p_order_id UUID
)
RETURNS TABLE (
  order_item_id UUID,
  ticket_type_id UUID,
  ticket_release_id UUID,
  inventory_unit_id UUID,
  quantity INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_order_id IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT oi.id, oi.ticket_type_id, oi.ticket_release_id, oi.inventory_unit_id, oi.quantity
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    WHERE o.id = p_order_id
      AND o.status = 'paid';
END;
$$;
--> statement-breakpoint

-- 2. HIGH-4: Atomically verify revocable order (FOR UPDATE), claim dispute/refund webhook, and revoke tickets
--    NULL-safe allowlists, strict event_type <-> target_status binding, and zero webhook_events poisoning on out-of-order / wrong-gateway calls.
CREATE OR REPLACE FUNCTION app_private.revoke_order_tickets_from_webhook(
  p_webhook_id UUID,
  p_provider TEXT,
  p_external_event_id TEXT,
  p_event_type TEXT,
  p_order_id UUID,
  p_target_status TEXT,
  p_occurred_at TIMESTAMPTZ
)
RETURNS TABLE (
  newly_claimed BOOLEAN,
  order_updated BOOLEAN,
  revoked_tickets_count INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_claimed BOOLEAN;
  v_expected_gateway TEXT;
  v_ticket_status TEXT;
  v_event_type TEXT;
  v_tickets_updated INTEGER;
BEGIN
  IF p_webhook_id IS NULL OR p_order_id IS NULL OR p_occurred_at IS NULL THEN
    RAISE EXCEPTION 'Missing required parameter for webhook revocation'
      USING ERRCODE = '22023';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('stripe', 'mercadopago') THEN
    RAISE EXCEPTION 'Invalid payment webhook provider: %', COALESCE(p_provider, '<null>')
      USING ERRCODE = '22023';
  END IF;
  IF p_target_status IS NULL OR p_target_status NOT IN ('disputed', 'refunded') THEN
    RAISE EXCEPTION 'Invalid target revocation status: %', COALESCE(p_target_status, '<null>')
      USING ERRCODE = '22023';
  END IF;
  IF p_external_event_id IS NULL OR char_length(trim(p_external_event_id)) < 3 THEN
    RAISE EXCEPTION 'Invalid external_event_id'
      USING ERRCODE = '22023';
  END IF;

  v_event_type := trim(COALESCE(p_event_type, ''));
  IF (p_target_status = 'disputed' AND v_event_type NOT IN ('charge.dispute.created', 'payment.charged_back', 'order.disputed'))
     OR (p_target_status = 'refunded' AND v_event_type NOT IN ('charge.refunded', 'payment.refunded', 'order.refunded')) THEN
    RAISE EXCEPTION 'Webhook event_type not authorized for target revocation status'
      USING ERRCODE = '42501';
  END IF;

  v_expected_gateway := CASE WHEN p_provider = 'stripe' THEN 'stripe_connect' ELSE 'mercadopago' END;
  v_ticket_status := CASE WHEN p_target_status = 'disputed' THEN 'revoked' ELSE 'refunded' END;

  -- Lock target order BEFORE claiming webhook_events to prevent out-of-order / wrong-gateway claim poisoning
  SELECT * INTO v_order
  FROM public.orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_order.gateway <> v_expected_gateway
     OR v_order.status NOT IN ('paid', 'partially_refunded', 'disputed') THEN
    RETURN QUERY SELECT false, false, 0;
    RETURN;
  END IF;

  v_claimed := app_private.claim_webhook_event(
    p_webhook_id,
    p_provider,
    p_external_event_id,
    v_event_type
  );

  IF NOT v_claimed THEN
    RETURN QUERY SELECT false, false, 0;
    RETURN;
  END IF;

  UPDATE public.orders o
  SET
    status = p_target_status,
    updated_at = p_occurred_at
  WHERE o.id = p_order_id;

  UPDATE public.tickets t
  SET
    status = v_ticket_status,
    updated_at = p_occurred_at
  WHERE t.order_id = p_order_id
    AND t.status IN ('valid', 'resale_listed', 'checked_in');

  GET DIAGNOSTICS v_tickets_updated = ROW_COUNT;

  RETURN QUERY SELECT true, true, v_tickets_updated;
END;
$$;
--> statement-breakpoint

-- 3. LOW-1: Bounded batch Cron (*/5 * * * *) with FOR UPDATE SKIP LOCKED
CREATE OR REPLACE FUNCTION app_private.expire_overdue_spei_orders(
  p_now TIMESTAMPTZ,
  p_batch_limit INTEGER DEFAULT 500
)
RETURNS TABLE (
  expired_count INTEGER,
  expired_order_ids UUID[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit INTEGER;
  v_ids UUID[];
BEGIN
  IF p_now IS NULL THEN
    RAISE EXCEPTION 'p_now TIMESTAMPTZ is required'
      USING ERRCODE = '22023';
  END IF;
  v_limit := GREATEST(1, LEAST(COALESCE(p_batch_limit, 500), 2000));

  WITH candidate AS (
    SELECT o.id
    FROM public.orders o
    WHERE o.status = 'awaiting_spei'
      AND o.expires_at IS NOT NULL
      AND o.expires_at <= p_now
    ORDER BY o.expires_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ),
  expired AS (
    UPDATE public.orders o
    SET
      status = 'expired',
      updated_at = p_now
    FROM candidate c
    WHERE o.id = c.id
    RETURNING o.id
  )
  SELECT COALESCE(array_agg(e.id), ARRAY[]::uuid[]) INTO v_ids
  FROM expired e;

  RETURN QUERY SELECT COALESCE(array_length(v_ids, 1), 0), v_ids;
END;
$$;
--> statement-breakpoint

-- 4. Cron (0 10 * * *): zero-PII aggregate reconciliation metrics for the 24h window ending at p_now
CREATE OR REPLACE FUNCTION app_private.collect_reconciliation_metrics(
  p_now TIMESTAMPTZ
)
RETURNS TABLE (
  window_start TIMESTAMPTZ,
  window_end TIMESTAMPTZ,
  paid_orders_24h INTEGER,
  paid_gross_cents_24h BIGINT,
  awaiting_spei_open INTEGER,
  expired_orders_24h INTEGER,
  refunded_orders_24h INTEGER,
  disputed_orders_24h INTEGER,
  valid_tickets_total INTEGER,
  revoked_tickets_total INTEGER,
  webhook_events_24h INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_start TIMESTAMPTZ;
BEGIN
  IF p_now IS NULL THEN
    RAISE EXCEPTION 'p_now TIMESTAMPTZ is required'
      USING ERRCODE = '22023';
  END IF;
  v_start := p_now - INTERVAL '24 hours';

  RETURN QUERY
    SELECT
      v_start,
      p_now,
      (SELECT count(*)::integer FROM public.orders o WHERE o.status = 'paid' AND o.paid_at >= v_start AND o.paid_at <= p_now),
      (SELECT COALESCE(sum(o.buyer_total_cents), 0)::bigint FROM public.orders o WHERE o.status = 'paid' AND o.paid_at >= v_start AND o.paid_at <= p_now),
      (SELECT count(*)::integer FROM public.orders o WHERE o.status = 'awaiting_spei'),
      (SELECT count(*)::integer FROM public.orders o WHERE o.status = 'expired' AND o.updated_at >= v_start AND o.updated_at <= p_now),
      (SELECT count(*)::integer FROM public.orders o WHERE o.status = 'refunded' AND o.updated_at >= v_start AND o.updated_at <= p_now),
      (SELECT count(*)::integer FROM public.orders o WHERE o.status = 'disputed' AND o.updated_at >= v_start AND o.updated_at <= p_now),
      (SELECT count(*)::integer FROM public.tickets t WHERE t.status = 'valid'),
      (SELECT count(*)::integer FROM public.tickets t WHERE t.status IN ('revoked', 'refunded')),
      (SELECT count(*)::integer FROM public.webhook_events w WHERE w.processed_at >= v_start AND w.processed_at <= p_now);
END;
$$;
--> statement-breakpoint

-- 5. HIGH-1: Settle strictly $0 MXN free orders with FOR UPDATE lock (blocks concurrent INSERT into order_items)
--    and fail-closed LEFT JOIN verification of every release & order_item line.
CREATE OR REPLACE FUNCTION app_private.settle_free_order(
  p_order_id UUID,
  p_paid_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_item_count INTEGER;
BEGIN
  IF p_order_id IS NULL OR p_paid_at IS NULL THEN
    RAISE EXCEPTION 'p_order_id and p_paid_at are required'
      USING ERRCODE = '22023';
  END IF;

  -- Lock order row FOR UPDATE to serialize against concurrent INSERT INTO public.order_items
  SELECT * INTO v_order
  FROM public.orders o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_order.status <> 'pending'
     OR v_order.gateway <> 'free'
     OR v_order.buyer_total_cents <> 0
     OR v_order.ticket_subtotal_cents <> 0
     OR v_order.discount_cents <> 0
     OR v_order.organizer_net_cents <> 0 THEN
    RETURN false;
  END IF;

  SELECT count(*)::integer INTO v_item_count
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  IF v_item_count < 1 THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.order_items oi
    LEFT JOIN public.ticket_releases tr ON tr.id = oi.ticket_release_id
    WHERE oi.order_id = p_order_id
      AND (
        tr.id IS NULL
        OR tr.price_cents <> 0
        OR oi.unit_price_cents <> 0
        OR oi.line_subtotal_cents <> 0
        OR oi.line_fee_cents <> 0
      )
  ) THEN
    RAISE EXCEPTION 'Cannot settle order containing paid or mismatched ticket releases as free'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.orders o
  SET
    status = 'paid',
    paid_at = p_paid_at,
    updated_at = p_paid_at
  WHERE o.id = p_order_id;

  RETURN true;
END;
$$;
--> statement-breakpoint

-- 6. MEDIUM-2: Monotonic Passkey signCount update across Worker isolates (anti-cloning)
CREATE OR REPLACE FUNCTION app_private.update_passkey_counter(
  p_credential_id BYTEA,
  p_next_counter BIGINT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated INTEGER;
BEGIN
  IF p_credential_id IS NULL OR octet_length(p_credential_id) < 8 OR p_next_counter IS NULL OR p_next_counter < 0 THEN
    RAISE EXCEPTION 'Invalid passkey counter update parameters'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.passkeys p
  SET counter = p_next_counter
  WHERE p.credential_id = p_credential_id
    AND (p_next_counter > p.counter OR (p_next_counter = 0 AND p.counter = 0));

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;
--> statement-breakpoint

-- 6b. MEDIUM-2: Cold-isolate Passkey + owner user lookup by exact credential_id (zero raw table scan)
CREATE OR REPLACE FUNCTION app_private.lookup_passkey_with_user(
  p_credential_id BYTEA
)
RETURNS TABLE (
  id UUID,
  user_id UUID,
  credential_id BYTEA,
  public_key BYTEA,
  counter BIGINT,
  device_type TEXT,
  backed_up BOOLEAN,
  transports TEXT[],
  user_email TEXT,
  user_full_name TEXT,
  user_email_verified BOOLEAN,
  user_is_shadow_guest BOOLEAN,
  user_locale TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_credential_id IS NULL OR octet_length(p_credential_id) < 8 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT
      p.id,
      p.user_id,
      p.credential_id,
      p.public_key,
      p.counter,
      p.device_type,
      p.backed_up,
      p.transports,
      u.email::text,
      u.full_name,
      u.email_verified,
      u.is_shadow_guest,
      u.locale,
      p.created_at
    FROM public.passkeys p
    JOIN public.users u ON u.id = p.user_id
    WHERE p.credential_id = p_credential_id
    LIMIT 1;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_private.issue_ticket_for_paid_order(UUID, UUID, UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, SMALLINT, BYTEA, BYTEA, UUID) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.get_paid_order_items_for_fulfillment(UUID) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.revoke_order_tickets_from_webhook(UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.expire_overdue_spei_orders(TIMESTAMPTZ, INTEGER) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.collect_reconciliation_metrics(TIMESTAMPTZ) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.settle_free_order(UUID, TIMESTAMPTZ) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.update_passkey_counter(BYTEA, BIGINT) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.lookup_passkey_with_user(BYTEA) FROM PUBLIC;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION app_private.issue_ticket_for_paid_order(UUID, UUID, UUID, UUID, UUID, UUID, UUID, TEXT, TEXT, SMALLINT, BYTEA, BYTEA, UUID) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.get_paid_order_items_for_fulfillment(UUID) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.revoke_order_tickets_from_webhook(UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.expire_overdue_spei_orders(TIMESTAMPTZ, INTEGER) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.collect_reconciliation_metrics(TIMESTAMPTZ) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.settle_free_order(UUID, TIMESTAMPTZ) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.update_passkey_counter(BYTEA, BIGINT) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.lookup_passkey_with_user(BYTEA) TO app_runtime_role;
