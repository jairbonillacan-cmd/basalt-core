-- ============================================================================
-- Migration 0005: Allow `finance` role to revoke tickets under RLS when
-- refunding/voiding Box Office or Studio orders (`NEW-HIGH-1`).
-- Preserves cross-table org-scope integrity on events, orders, and ticket_types
-- and preserves 29/29 RLS enabled with NOBYPASSRLS on `app_runtime_role`.
-- ============================================================================

DROP POLICY IF EXISTS tickets_update_policy ON public.tickets;
--> statement-breakpoint
CREATE POLICY tickets_update_policy ON public.tickets
  FOR UPDATE TO app_runtime_role
  USING (
    (SELECT app_private.is_org_member(
      organization_id,
      ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']
    ))
  )
  WITH CHECK (
    (SELECT app_private.is_org_member(
      organization_id,
      ARRAY['owner','admin','finance','promoter_manager','gate_supervisor']
    ))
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
