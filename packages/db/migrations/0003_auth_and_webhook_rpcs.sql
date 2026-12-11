-- ============================================================================
-- Migration 0003: Narrow SECURITY DEFINER RPCs for Auth Bootstrap, Shadow
-- Reconciliation, and Idempotent Webhook Processing (PostgreSQL 17/18).
-- Preserves 29/29 RLS enabled (`app_runtime_role` has NOBYPASSRLS and never
-- gains raw table scan privileges on users, auth_sessions, passkeys, or
-- webhook_events).
-- ============================================================================

ALTER TABLE public.users NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.auth_sessions NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.passkeys NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.webhook_events NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.orders NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.rp_links NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.events NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.organizations NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- 1. Upsert user account by exact email (never downgrades verified status or converts verified user to shadow guest)
CREATE OR REPLACE FUNCTION app_private.upsert_user_account(
  p_id UUID,
  p_email TEXT,
  p_full_name TEXT,
  p_email_verified BOOLEAN DEFAULT false,
  p_is_shadow_guest BOOLEAN DEFAULT false,
  p_phone_e164 TEXT DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  email TEXT,
  full_name TEXT,
  email_verified BOOLEAN,
  phone_e164 TEXT,
  is_shadow_guest BOOLEAN,
  locale TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email TEXT;
  v_name TEXT;
  v_email_verified BOOLEAN;
  v_is_shadow BOOLEAN;
  v_existing public.users%ROWTYPE;
BEGIN
  v_email := lower(trim(COALESCE(p_email, '')));
  v_name := trim(COALESCE(p_full_name, ''));
  v_email_verified := COALESCE(p_email_verified, false);
  v_is_shadow := COALESCE(p_is_shadow_guest, false);
  IF v_email = '' OR position('@' IN v_email) < 2 THEN
    RAISE EXCEPTION 'Invalid email address for user account'
      USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) < 1 OR char_length(v_name) > 120 THEN
    RAISE EXCEPTION 'Invalid full_name length'
      USING ERRCODE = '22023';
  END IF;
  -- RE-AUD-1: Prevent inconsistent verified+shadow state
  IF v_is_shadow AND v_email_verified THEN
    RAISE EXCEPTION 'Shadow guest account cannot be marked email_verified'
      USING ERRCODE = '22023';
  END IF;
  -- HIGH-3 & RE-AUD-1: Never create, promote, or mutate a non-shadow user without verified email (NULL-safe)
  IF NOT v_is_shadow AND NOT v_email_verified THEN
    RAISE EXCEPTION 'Verified email required to create or promote non-shadow user account'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.users u
  WHERE u.email = v_email::public.citext
  LIMIT 1;

  IF FOUND THEN
    IF v_is_shadow THEN
      -- HIGH-3 & RE-AUD-1: Any unauthenticated shadow-guest collision (whether existing row is
      -- a verified user OR another shadow guest) leaves the DB row untouched and never discloses
      -- existing full_name, phone_e164, email_verified, or registered-vs-shadow state.
      RETURN QUERY
        SELECT
          v_existing.id,
          v_existing.email::text,
          v_name,
          false,
          NULL::text,
          true,
          v_existing.locale,
          v_existing.created_at,
          v_existing.updated_at;
      RETURN;
    END IF;

    UPDATE public.users u
    SET
      full_name = CASE WHEN u.is_shadow_guest AND v_email_verified THEN v_name ELSE u.full_name END,
      email_verified = (u.email_verified OR v_email_verified),
      is_shadow_guest = CASE WHEN v_email_verified THEN false ELSE u.is_shadow_guest END,
      phone_e164 = CASE WHEN v_email_verified THEN COALESCE(u.phone_e164, p_phone_e164) ELSE u.phone_e164 END,
      updated_at = clock_timestamp()
    WHERE u.id = v_existing.id
    RETURNING
      u.id,
      u.email::text,
      u.full_name,
      u.email_verified,
      u.phone_e164,
      u.is_shadow_guest,
      u.locale,
      u.created_at,
      u.updated_at
    INTO
      id, email, full_name, email_verified, phone_e164, is_shadow_guest, locale, created_at, updated_at;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO public.users (
    id, email, email_verified, phone_e164, full_name, is_shadow_guest
  ) VALUES (
    p_id, v_email::public.citext, v_email_verified, p_phone_e164, v_name, v_is_shadow
  )
  RETURNING
    public.users.id,
    public.users.email::text,
    public.users.full_name,
    public.users.email_verified,
    public.users.phone_e164,
    public.users.is_shadow_guest,
    public.users.locale,
    public.users.created_at,
    public.users.updated_at
  INTO
    id, email, full_name, email_verified, phone_e164, is_shadow_guest, locale, created_at, updated_at;
  RETURN NEXT;
END;
$$;
--> statement-breakpoint

-- 2. Resolve active session strictly by exact SHA-256 token hash
CREATE OR REPLACE FUNCTION app_private.resolve_session_by_token_hash(
  p_token_hash TEXT,
  p_now TIMESTAMPTZ
)
RETURNS TABLE (
  session_id UUID,
  user_id UUID,
  email TEXT,
  full_name TEXT,
  email_verified BOOLEAN,
  is_shadow_guest BOOLEAN,
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_token_hash IS NULL OR char_length(p_token_hash) < 32 THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT
      s.id AS session_id,
      u.id AS user_id,
      u.email::text AS email,
      u.full_name,
      u.email_verified,
      u.is_shadow_guest,
      s.expires_at
    FROM public.auth_sessions s
    JOIN public.users u ON u.id = s.user_id
    WHERE s.token_hash = p_token_hash
      AND s.revoked_at IS NULL
      AND s.expires_at > p_now
    LIMIT 1;
END;
$$;
--> statement-breakpoint

-- 3. Resolve passkey strictly by exact credential_id bytes
CREATE OR REPLACE FUNCTION app_private.lookup_passkey_by_credential_id(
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
  transports TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_credential_id IS NULL OR octet_length(p_credential_id) < 16 THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT
      pk.id,
      pk.user_id,
      pk.credential_id,
      pk.public_key,
      pk.counter,
      pk.device_type,
      pk.backed_up,
      pk.transports
    FROM public.passkeys pk
    WHERE pk.credential_id = p_credential_id
    LIMIT 1;
END;
$$;
--> statement-breakpoint

-- 4. Atomic shadow guest reconciliation (strictly scoped to caller's verified user_id + matching email)
CREATE OR REPLACE FUNCTION app_private.reconcile_shadow_guest(
  p_email TEXT,
  p_verified_user_id UUID
)
RETURNS TABLE (
  moved_orders INTEGER,
  moved_tickets INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_email TEXT;
  v_verified_ok BOOLEAN;
  v_moved_orders INTEGER := 0;
  v_moved_tickets INTEGER := 0;
  v_shadow_ids UUID[];
BEGIN
  v_caller_id := nullif(current_setting('app.current_user_id', true), '')::uuid;
  IF v_caller_id IS NULL OR v_caller_id <> p_verified_user_id THEN
    RAISE EXCEPTION 'Shadow guest reconciliation requires matching authenticated user context'
      USING ERRCODE = '42501';
  END IF;

  v_email := lower(trim(COALESCE(p_email, '')));
  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = p_verified_user_id
      AND u.email_verified = true
      AND u.is_shadow_guest = false
      AND u.email = v_email::public.citext
  ) INTO v_verified_ok;

  IF NOT v_verified_ok THEN
    RAISE EXCEPTION 'Target user must be a verified non-shadow user matching email'
      USING ERRCODE = '42501';
  END IF;

  SELECT array_agg(u.id) INTO v_shadow_ids
  FROM public.users u
  WHERE u.email = v_email::public.citext
    AND u.is_shadow_guest = true
    AND u.email_verified = false
    AND u.id <> p_verified_user_id;

  IF v_shadow_ids IS NOT NULL AND array_length(v_shadow_ids, 1) > 0 THEN
    UPDATE public.orders
    SET buyer_user_id = p_verified_user_id, updated_at = clock_timestamp()
    WHERE buyer_user_id = ANY(v_shadow_ids);
    GET DIAGNOSTICS v_moved_orders = ROW_COUNT;

    UPDATE public.tickets
    SET owner_user_id = p_verified_user_id, updated_at = clock_timestamp()
    WHERE owner_user_id = ANY(v_shadow_ids);
    GET DIAGNOSTICS v_moved_tickets = ROW_COUNT;
  END IF;

  moved_orders := v_moved_orders;
  moved_tickets := v_moved_tickets;
  RETURN NEXT;
END;
$$;
--> statement-breakpoint

-- 5. Exactly-once idempotent webhook event claim (Stripe / Mercado Pago / WhatsApp)
CREATE OR REPLACE FUNCTION app_private.claim_webhook_event(
  p_id UUID,
  p_provider TEXT,
  p_external_event_id TEXT,
  p_event_type TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inserted_id UUID;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('stripe', 'mercadopago', 'whatsapp') THEN
    RAISE EXCEPTION 'Unsupported webhook provider: %', COALESCE(p_provider, '<null>')
      USING ERRCODE = '22023';
  END IF;
  IF p_event_type IS NULL OR char_length(trim(p_event_type)) < 2 THEN
    RAISE EXCEPTION 'Invalid webhook event_type'
      USING ERRCODE = '22023';
  END IF;
  IF p_external_event_id IS NULL OR char_length(trim(p_external_event_id)) < 3 THEN
    RAISE EXCEPTION 'Invalid external_event_id'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.webhook_events (id, provider, external_event_id, event_type)
  VALUES (p_id, p_provider, trim(p_external_event_id), trim(p_event_type))
  ON CONFLICT (provider, external_event_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  RETURN v_inserted_id IS NOT NULL;
END;
$$;
--> statement-breakpoint

-- 6. Narrow webhook settlement transition: pending/awaiting_spei -> paid (enforces provider->gateway match, settlement event_type & non-empty intent id)
CREATE OR REPLACE FUNCTION app_private.mark_order_paid_from_webhook(
  p_order_id UUID,
  p_provider TEXT,
  p_external_event_id TEXT,
  p_gateway_intent_id TEXT,
  p_paid_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated_id UUID;
  v_expected_gateway TEXT;
  v_intent_id TEXT;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('stripe', 'mercadopago') THEN
    RAISE EXCEPTION 'Unsupported settlement provider: %', COALESCE(p_provider, '<null>')
      USING ERRCODE = '22023';
  END IF;
  v_intent_id := trim(COALESCE(p_gateway_intent_id, ''));
  IF char_length(v_intent_id) < 3 THEN
    RAISE EXCEPTION 'Non-empty gateway_intent_id required for webhook settlement'
      USING ERRCODE = '22023';
  END IF;
  v_expected_gateway := CASE p_provider WHEN 'stripe' THEN 'stripe_connect' ELSE 'mercadopago' END;

  IF NOT EXISTS (
    SELECT 1
    FROM public.webhook_events w
    WHERE w.provider = p_provider
      AND w.external_event_id = trim(COALESCE(p_external_event_id, ''))
      AND w.event_type IN (
        'payment_intent.succeeded',
        'checkout.session.completed',
        'payment.updated',
        'payment.approved',
        'order.paid'
      )
  ) THEN
    RAISE EXCEPTION 'Paid settlement webhook event must be claimed before settling order'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.orders
  SET
    status = 'paid',
    gateway_intent_id = COALESCE(gateway_intent_id, v_intent_id),
    paid_at = COALESCE(paid_at, p_paid_at),
    updated_at = p_paid_at
  WHERE id = p_order_id
    AND gateway = v_expected_gateway
    AND status IN ('pending', 'awaiting_spei')
    AND (gateway_intent_id IS NULL OR gateway_intent_id = v_intent_id)
  RETURNING id INTO v_updated_id;

  RETURN v_updated_id IS NOT NULL;
END;
$$;
--> statement-breakpoint

-- 6b. HIGH-4: Single atomic claim + settle RPC (prevents split-transaction stuck orders & replay minting)
CREATE OR REPLACE FUNCTION app_private.claim_and_settle_order_webhook(
  p_webhook_id UUID,
  p_provider TEXT,
  p_external_event_id TEXT,
  p_event_type TEXT,
  p_order_id UUID,
  p_gateway_intent_id TEXT,
  p_paid_at TIMESTAMPTZ
)
RETURNS TABLE (
  newly_claimed BOOLEAN,
  settled BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inserted_id UUID;
  v_updated_id UUID;
  v_expected_gateway TEXT;
  v_intent_id TEXT;
  v_event_type TEXT;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('stripe', 'mercadopago') THEN
    RAISE EXCEPTION 'Unsupported settlement provider: %', COALESCE(p_provider, '<null>')
      USING ERRCODE = '22023';
  END IF;
  v_event_type := trim(COALESCE(p_event_type, ''));
  IF v_event_type = '' OR v_event_type NOT IN (
    'payment_intent.succeeded',
    'checkout.session.completed',
    'payment.updated',
    'payment.approved',
    'order.paid'
  ) THEN
    RAISE EXCEPTION 'Event type % is not an authorized settlement event', v_event_type
      USING ERRCODE = '42501';
  END IF;
  v_intent_id := trim(COALESCE(p_gateway_intent_id, ''));
  IF char_length(v_intent_id) < 3 THEN
    RAISE EXCEPTION 'Non-empty gateway_intent_id required'
      USING ERRCODE = '22023';
  END IF;
  IF p_external_event_id IS NULL OR char_length(trim(p_external_event_id)) < 3 THEN
    RAISE EXCEPTION 'Invalid external_event_id'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.webhook_events (id, provider, external_event_id, event_type)
  VALUES (p_webhook_id, p_provider, trim(p_external_event_id), v_event_type)
  ON CONFLICT (provider, external_event_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NULL THEN
    newly_claimed := false;
    settled := false;
    RETURN NEXT;
    RETURN;
  END IF;

  v_expected_gateway := CASE p_provider WHEN 'stripe' THEN 'stripe_connect' ELSE 'mercadopago' END;
  UPDATE public.orders
  SET
    status = 'paid',
    gateway_intent_id = COALESCE(gateway_intent_id, v_intent_id),
    paid_at = COALESCE(paid_at, p_paid_at),
    updated_at = p_paid_at
  WHERE id = p_order_id
    AND gateway = v_expected_gateway
    AND status IN ('pending', 'awaiting_spei')
    AND (gateway_intent_id IS NULL OR gateway_intent_id = v_intent_id)
  RETURNING id INTO v_updated_id;

  newly_claimed := true;
  settled := (v_updated_id IS NOT NULL);
  RETURN NEXT;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_private.claim_and_settle_order_webhook(UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.claim_and_settle_order_webhook(UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ) TO app_runtime_role;
--> statement-breakpoint

REVOKE ALL ON FUNCTION app_private.upsert_user_account(UUID, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.resolve_session_by_token_hash(TEXT, TIMESTAMPTZ) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.lookup_passkey_by_credential_id(BYTEA) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.reconcile_shadow_guest(TEXT, UUID) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.claim_webhook_event(UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.mark_order_paid_from_webhook(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION app_private.upsert_user_account(UUID, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.resolve_session_by_token_hash(TEXT, TIMESTAMPTZ) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.lookup_passkey_by_credential_id(BYTEA) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.reconcile_shadow_guest(TEXT, UUID) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.claim_webhook_event(UUID, TEXT, TEXT, TEXT) TO app_runtime_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.mark_order_paid_from_webhook(UUID, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO app_runtime_role;
--> statement-breakpoint

-- 7. Public RP code resolution (returns ONLY attribution target, NEVER commission_bps or fixed payouts)
CREATE OR REPLACE FUNCTION app_private.resolve_public_rp_code(p_code TEXT)
RETURNS TABLE (
  id UUID,
  event_id UUID,
  organization_id UUID,
  code TEXT,
  display_name TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_code TEXT;
BEGIN
  v_code := lower(trim(COALESCE(p_code, '')));
  IF char_length(v_code) < 3 THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT r.id, r.event_id, r.organization_id, r.code::text, r.display_name
    FROM public.rp_links r
    JOIN public.events e ON e.id = r.event_id
    JOIN public.organizations o ON o.id = r.organization_id
    WHERE r.code = v_code::public.citext
      AND r.is_active = true
      AND o.trust_tier <> 'suspended'
      AND e.status IN ('published', 'sold_out')
    LIMIT 1;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.resolve_public_rp_code(TEXT) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.resolve_public_rp_code(TEXT) TO app_runtime_role;
