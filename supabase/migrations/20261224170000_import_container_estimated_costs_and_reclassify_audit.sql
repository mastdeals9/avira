-- =============================================================================
-- AVIRA ERP — Estimated Import Container Costs & Controlled Reclassification
-- Local migration — DO NOT DEPLOY without approval.
--
-- Adds:
--   1. public.import_container_cost_estimates (separate entries for
--      estimated_broker, estimated_other, actual_other — preserves
--      import_containers.other_import_costs and PIB duty separation).
--   2. public.cost_classification_audit_log (audit trail for controlled
--      individual reclassification of operational petty cash costs such as
--      PC-202611-074 — Rp17,000 — Pay Coolie Drink).
--   3. public.reclassify_import_petty_cash_cost(...) RPC (active Finance/Admin
--      only, blocks linked finance_expense duplicates, does NOT globally
--      enable staff_welfare capitalization).
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.import_container_cost_estimates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  container_id uuid NOT NULL REFERENCES public.import_containers(id) ON DELETE CASCADE,
  entry_type text NOT NULL CHECK (entry_type IN ('estimated_broker', 'estimated_other', 'actual_other')),
  label text NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  settled_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (settled_amount >= 0),
  settled_expense_id uuid REFERENCES public.finance_expenses(id) ON DELETE SET NULL,
  settled_voucher_number text,
  notes text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT import_container_cost_estimates_settled_lte_amt CHECK (settled_amount <= amount)
);

CREATE TABLE IF NOT EXISTS public.cost_classification_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_table text NOT NULL CHECK (source_table IN ('petty_cash_transactions', 'finance_expenses')),
  source_id uuid NOT NULL,
  source_reference text,
  import_container_id uuid REFERENCES public.import_containers(id) ON DELETE SET NULL,
  previous_category text,
  new_category text NOT NULL,
  previous_include_in_landed_cost boolean,
  new_include_in_landed_cost boolean NOT NULL,
  reason text NOT NULL,
  reclassified_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reclassified_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.import_container_cost_estimates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cost_classification_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.import_container_cost_estimates FROM PUBLIC, anon;
REVOKE ALL ON public.cost_classification_audit_log FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.import_container_cost_estimates TO authenticated;
GRANT SELECT ON public.cost_classification_audit_log TO authenticated;

DROP POLICY IF EXISTS "icce_finance_admin_all" ON public.import_container_cost_estimates;
CREATE POLICY "icce_finance_admin_all" ON public.import_container_cost_estimates
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
         AND (up.role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', auth.uid()))
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
         AND (up.role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', auth.uid()))
    )
  );

DROP POLICY IF EXISTS "ccal_finance_admin_read" ON public.cost_classification_audit_log;
CREATE POLICY "ccal_finance_admin_read" ON public.cost_classification_audit_log
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
         AND (up.role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', auth.uid()))
    )
  );

-- Controlled individual petty cash reclassification RPC
CREATE OR REPLACE FUNCTION public.reclassify_import_petty_cash_cost(
  p_petty_cash_id uuid,
  p_new_category text,
  p_reason text,
  p_include_in_landed_cost boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_active boolean := false;
  v_role text;
  v_pc public.petty_cash_transactions%ROWTYPE;
  v_new_cat text := lower(btrim(COALESCE(p_new_category, '')));
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(is_active, false), role INTO v_active, v_role
    FROM public.user_profiles WHERE id = v_uid;

  IF NOT v_active OR NOT (
    v_role IN ('admin', 'manager', 'accounts')
    OR public.user_has_permission('module.finance', v_uid)
  ) THEN
    RAISE EXCEPTION 'Only authorized active Finance users can reclassify import costs.' USING ERRCODE = '42501';
  END IF;

  IF v_reason = '' THEN
    RAISE EXCEPTION 'A reclassification reason is required for the audit trail.' USING ERRCODE = '22023';
  END IF;

  IF v_new_cat NOT IN (
    'loading_import', 'container_handling', 'clearing_forwarding',
    'port_charges', 'transport_import', 'other_import'
  ) THEN
    RAISE EXCEPTION 'Category "%" is not eligible for import landed-cost reclassification.', v_new_cat
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_petty_cash_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Petty cash transaction % not found.', p_petty_cash_id USING ERRCODE = 'P0002';
  END IF;

  IF v_pc.import_container_id IS NULL THEN
    RAISE EXCEPTION 'Only petty cash linked to an import container can be reclassified here.' USING ERRCODE = '22023';
  END IF;

  -- Prevent duplicate posting between petty cash and a linked finance expense
  IF v_pc.finance_expense_id IS NOT NULL THEN
    RAISE EXCEPTION 'Duplicate guard: petty cash % is already linked to a finance expense. Reclassify via the parent expense instead.',
      v_pc.transaction_number USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.cost_classification_audit_log (
    source_table, source_id, source_reference, import_container_id,
    previous_category, new_category,
    previous_include_in_landed_cost, new_include_in_landed_cost,
    reason, reclassified_by
  ) VALUES (
    'petty_cash_transactions', v_pc.id, v_pc.transaction_number, v_pc.import_container_id,
    v_pc.expense_category, v_new_cat,
    v_pc.include_in_landed_cost, COALESCE(p_include_in_landed_cost, true),
    v_reason, v_uid
  );

  UPDATE public.petty_cash_transactions
     SET expense_category = v_new_cat,
         include_in_landed_cost = COALESCE(p_include_in_landed_cost, true)
   WHERE id = v_pc.id;

  RETURN jsonb_build_object(
    'ok', true,
    'petty_cash_id', v_pc.id,
    'transaction_number', v_pc.transaction_number,
    'previous_category', v_pc.expense_category,
    'new_category', v_new_cat,
    'include_in_landed_cost', COALESCE(p_include_in_landed_cost, true)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.reclassify_import_petty_cash_cost(uuid, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reclassify_import_petty_cash_cost(uuid, text, text, boolean) TO authenticated;
