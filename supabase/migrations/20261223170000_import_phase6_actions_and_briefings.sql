-- =============================================================================
-- Phase 6 — Pending Actions, Consolidated Follow-Ups & Management Intelligence
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
-- =============================================================================

-- 1. Unified Pending Actions (optionally linked to existing public.tasks)
CREATE TABLE IF NOT EXISTS public.import_pending_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  shipment_item_id uuid REFERENCES public.import_shipment_items(id) ON DELETE SET NULL,
  requirement_id uuid REFERENCES public.import_shipment_requirements(id) ON DELETE SET NULL,
  linked_task_id uuid REFERENCES public.tasks(id) ON DELETE SET NULL,
  action_key text,
  action_type text NOT NULL CHECK (
    action_type IN ('missing_document', 'document_correction', 'approval_needed', 'ski_action', 'original_dispatch', 'customs_action', 'receiving_action', 'exception_followup', 'other')
  ),
  title text NOT NULL,
  description text,
  internal_owner_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  external_party_id uuid REFERENCES public.import_shipment_parties(id) ON DELETE SET NULL,
  blocking_milestone text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  due_date date,
  expected_response_date date,
  is_date_explicit boolean NOT NULL DEFAULT false,
  last_followup_at timestamptz,
  escalation_level integer NOT NULL DEFAULT 0 CHECK (escalation_level BETWEEN 0 AND 3),
  status text NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'in_progress', 'awaiting_partner', 'receipt_pending_verification', 'completed', 'cancelled', 'reopened')
  ),
  source_evidence_ref text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Prevent duplicate open actions for repeated follow-up emails
CREATE UNIQUE INDEX IF NOT EXISTS idx_ipa_dedup_open
  ON public.import_pending_actions (shipment_id, action_key)
  WHERE action_key IS NOT NULL AND status IN ('open', 'in_progress', 'awaiting_partner', 'reopened');

CREATE INDEX IF NOT EXISTS idx_ipa_due_status ON public.import_pending_actions (status, due_date);

-- 2. Consolidated Follow-Up Drafts (draft-and-review default; auto-send disabled)
CREATE TABLE IF NOT EXISTS public.import_followup_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  recipient_party_id uuid REFERENCES public.import_shipment_parties(id) ON DELETE SET NULL,
  recipient_email text NOT NULL,
  organization_name text,
  action_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  subject text NOT NULL,
  body_text text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved_to_send', 'sent', 'cancelled')),
  reminder_interval_hours integer NOT NULL DEFAULT 48,
  quiet_hours_tz text NOT NULL DEFAULT 'Asia/Jakarta',
  outbox_id uuid REFERENCES public.import_email_outbox(id) ON DELETE SET NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Daily Management Briefing Snapshots (auto-send disabled until activated)
CREATE TABLE IF NOT EXISTS public.import_daily_briefings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  briefing_date date NOT NULL UNIQUE,
  timezone text NOT NULL DEFAULT 'Asia/Jakarta',
  summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  auto_send_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Full action history
CREATE TABLE IF NOT EXISTS public.import_action_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action_id uuid NOT NULL REFERENCES public.import_pending_actions(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  old_status text,
  new_status text,
  note text,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 5. Deny-by-default RLS
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_pending_actions',
    'import_followup_drafts',
    'import_daily_briefings',
    'import_action_history'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "import_p6_view_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_p6_view_%s" ON public.%I FOR SELECT TO authenticated USING (public.user_has_permission(''import_control.view'') OR public.user_has_permission(''import_control.manage_shipments'') OR public.user_has_permission(''module.import-control-tower''))',
      t, t
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS "import_p6_write_actions" ON public.import_pending_actions;
CREATE POLICY "import_p6_write_actions" ON public.import_pending_actions FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_shipments') OR public.user_has_permission('import_control.verify_documents') OR public.user_has_permission('import_control.manage_ski'))
  WITH CHECK (public.user_has_permission('import_control.manage_shipments') OR public.user_has_permission('import_control.verify_documents') OR public.user_has_permission('import_control.manage_ski'));

DROP POLICY IF EXISTS "import_p6_write_drafts" ON public.import_followup_drafts;
CREATE POLICY "import_p6_write_drafts" ON public.import_followup_drafts FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.communicate') OR public.user_has_permission('import_control.manage_shipments'))
  WITH CHECK (public.user_has_permission('import_control.communicate') OR public.user_has_permission('import_control.manage_shipments'));
