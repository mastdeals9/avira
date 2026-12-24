DO $$ BEGIN IF (SELECT count(*) FROM public.import_containers WHERE container_ref = 'HM000004/2627 - Para China') <> 1 THEN RAISE EXCEPTION 'Expected exactly one legacy container'; END IF; END $$;
CREATE TEMP TABLE estimate_deploy_pool_baseline ON COMMIT DROP AS SELECT id, public.calculate_container_landed_cost_pool(id) AS pool FROM public.import_containers;
-- 20261224170000_import_container_estimated_costs_and_reclassify_audit.sql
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

  IF NOT COALESCE(v_active, false) OR NOT COALESCE((
    v_role IN ('admin', 'manager', 'accounts')
    OR public.user_has_permission('module.finance', v_uid)
  ), false) THEN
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


-- 20261224190000_complete_estimate_engine_and_settlement.sql
-- =============================================================================
-- AVIRA ERP — Complete Server-Side Estimate Engine, Transactional Settlement,
--             HM000004/2627 Migration & Automatic Restoration
-- Local migration — DO NOT DEPLOY without approval.
--
-- Completes commit b32b1e7e:
--   1. Separates 'forecast' (planning only, excluded from costing/GL) from
--      'accrued_approved' (recognized unsettled remainder included in
--      calculate_container_landed_cost_pool()).
--   2. Unique invoice-to-estimate allocation table
--      (import_cost_estimate_allocations) preventing duplicate settlement.
--   3. Server-side trigger matching container + supplier + cost category with
--      partial/final settlement and automatic restoration on edit, reversal,
--      cancellation, unapproval, or deletion.
--   4. Safely migrates HM000004/2627 Rp 10,589,878.00 without double-counting
--      import_containers.other_import_costs.
-- =============================================================================

-- 1. Ensure base tables from 20261224170000 exist when run independently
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

-- Extend with server-side accounting & matching columns (idempotent)
ALTER TABLE public.import_container_cost_estimates
  ADD COLUMN IF NOT EXISTS supplier_id uuid REFERENCES public.suppliers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cost_category text,
  ADD COLUMN IF NOT EXISTS accounting_status text NOT NULL DEFAULT 'forecast',
  ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS accrual_journal_entry_id uuid REFERENCES public.journal_entries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_migrated_legacy_other boolean NOT NULL DEFAULT false;

ALTER TABLE public.import_container_cost_estimates
  DROP CONSTRAINT IF EXISTS import_container_cost_estimates_accounting_status_check;
ALTER TABLE public.import_container_cost_estimates
  ADD CONSTRAINT import_container_cost_estimates_accounting_status_check
  CHECK (accounting_status IN ('forecast', 'accrued_approved', 'settled', 'cancelled'));

-- 2. Unique invoice-to-estimate allocation table (prevents duplicate settlement)
CREATE TABLE IF NOT EXISTS public.import_cost_estimate_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  estimate_id uuid NOT NULL REFERENCES public.import_container_cost_estimates(id) ON DELETE CASCADE,
  finance_expense_id uuid NOT NULL REFERENCES public.finance_expenses(id) ON DELETE CASCADE,
  allocated_amount numeric(18,2) NOT NULL CHECK (allocated_amount > 0),
  is_active boolean NOT NULL DEFAULT true,
  allocation_status text NOT NULL DEFAULT 'active' CHECK (allocation_status IN ('active', 'restored')),
  restored_reason text,
  restored_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (estimate_id, finance_expense_id)
);

CREATE INDEX IF NOT EXISTS idx_icea_expense ON public.import_cost_estimate_allocations (finance_expense_id);
CREATE INDEX IF NOT EXISTS idx_icea_estimate_active ON public.import_cost_estimate_allocations (estimate_id) WHERE is_active = true;

ALTER TABLE public.import_cost_estimate_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.import_cost_estimate_allocations FROM PUBLIC, anon;
GRANT SELECT ON public.import_cost_estimate_allocations TO authenticated;

DROP POLICY IF EXISTS "icea_finance_admin_read" ON public.import_cost_estimate_allocations;
CREATE POLICY "icea_finance_admin_read" ON public.import_cost_estimate_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
         AND (up.role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', auth.uid()))
    )
  );

-- 3. Integrate approved unsettled accruals into calculate_container_landed_cost_pool()
--    (forecasts excluded; migrated legacy estimate suppresses v_legacy to avoid double-count!)
CREATE OR REPLACE FUNCTION public.calculate_container_landed_cost_pool(p_container_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expenses numeric := 0;
  v_petty    numeric := 0;
  v_accruals numeric := 0;
  v_legacy   numeric := 0;
  v_has_migrated_legacy boolean := false;
BEGIN
  -- 1. Approved capitalizable non-PIB finance_expenses
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      fe.expense_category, fe.amount, fe.ppn_amount, fe.stamp_duty_amount,
      fe.broker_items, fe.pib_bm_amount, fe.include_in_landed_cost,
      fe.approval_status, COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_expenses
  FROM public.finance_expenses fe
  WHERE fe.import_container_id = p_container_id
    AND fe.expense_category <> 'pib_import'
    AND fe.include_in_landed_cost = true
    AND fe.approval_status = 'approved';

  -- 2. Standalone approved capitalizable petty cash (finance_expense_id IS NULL)
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      COALESCE(pct.expense_category, pct.transaction_type),
      pct.amount, 0, 0, NULL, 0,
      pct.include_in_landed_cost, pct.approval_status,
      COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_petty
  FROM public.petty_cash_transactions pct
  WHERE pct.import_container_id = p_container_id
    AND pct.transaction_type = 'expense'
    AND pct.include_in_landed_cost = true
    AND pct.approval_status = 'approved'
    AND pct.finance_expense_id IS NULL;

  -- 3. Approved unsettled accrual estimates ONLY ('forecast' & 'cancelled' excluded!)
  SELECT COALESCE(SUM(GREATEST(0, e.amount - e.settled_amount)), 0),
         COALESCE(BOOL_OR(e.is_migrated_legacy_other), false)
  INTO v_accruals, v_has_migrated_legacy
  FROM public.import_container_cost_estimates e
  WHERE e.container_id = p_container_id
    AND e.accounting_status IN ('accrued_approved', 'settled');

  -- 4. Legacy other_import_costs: ONLY for pre-cutover containers with NO
  --    migrated legacy estimate row (prevents double-counting HM000004/2627!)
  IF NOT v_has_migrated_legacy THEN
    SELECT CASE
             WHEN COALESCE(ic.import_date, ic.created_at::date, CURRENT_DATE) < DATE '2026-11-27'
             THEN COALESCE(ic.other_import_costs, 0)
             ELSE 0
           END
    INTO v_legacy
    FROM public.import_containers ic
    WHERE ic.id = p_container_id;
  END IF;

  RETURN COALESCE(v_expenses, 0) + COALESCE(v_petty, 0) + COALESCE(v_accruals, 0) + COALESCE(v_legacy, 0);
END;
$function$;

-- 4. Server-side transactional settlement + automatic restoration engine
CREATE OR REPLACE FUNCTION private.reconcile_expense_estimate_settlements_internal(
  p_expense_id uuid,
  p_event text DEFAULT 'sync'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_fe public.finance_expenses%ROWTYPE;
  v_found boolean := false;
  v_eligible boolean := false;
  v_incoming numeric(18,2) := 0;
  v_remaining numeric(18,2) := 0;
  v_total_applied numeric(18,2) := 0;
  v_bucket text;
  v_touched uuid[] := '{}'::uuid[];
  v_est record;
  v_apply numeric(18,2);
  v_new_settled numeric(18,2);
  v_est_id uuid;
BEGIN
  IF p_expense_id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('est_settle:' || p_expense_id::text));

  -- Step A: Restore all currently active allocations for this expense first
  SELECT COALESCE(ARRAY_AGG(DISTINCT estimate_id), '{}'::uuid[])
    INTO v_touched
    FROM public.import_cost_estimate_allocations
   WHERE finance_expense_id = p_expense_id AND is_active = true;

  UPDATE public.import_cost_estimate_allocations
     SET is_active = false,
         allocation_status = 'restored',
         restored_reason = COALESCE(NULLIF(btrim(p_event), ''), 'expense_updated'),
         restored_at = now(),
         updated_at = now()
   WHERE finance_expense_id = p_expense_id
     AND is_active = true;

  -- Step B: Check if expense is currently eligible to settle matching estimates
  SELECT * INTO v_fe FROM public.finance_expenses WHERE id = p_expense_id;
  v_found := FOUND;

  IF v_found
     AND p_event <> 'delete'
     AND v_fe.import_container_id IS NOT NULL
     AND v_fe.approval_status = 'approved'
     AND COALESCE(v_fe.include_in_landed_cost, false) = true
     AND lower(replace(COALESCE(v_fe.expense_category, ''), ' ', '_')) <> 'pib_import'
  THEN
    v_eligible := true;
    v_incoming := ROUND(COALESCE(
      public.calculate_expense_landed_cost_amount(
        v_fe.expense_category, v_fe.amount, v_fe.ppn_amount, v_fe.stamp_duty_amount,
        v_fe.broker_items, v_fe.pib_bm_amount, v_fe.include_in_landed_cost,
        v_fe.approval_status, COALESCE(v_fe.expense_date, CURRENT_DATE)
      ), 0
    ), 2);
  END IF;

  -- Step C: Recompute touched estimates after restoration BEFORE re-allocating
  FOREACH v_est_id IN ARRAY v_touched LOOP
    SELECT COALESCE(SUM(allocated_amount), 0) INTO v_new_settled
      FROM public.import_cost_estimate_allocations
     WHERE estimate_id = v_est_id AND is_active = true;
    UPDATE public.import_container_cost_estimates
       SET settled_amount = LEAST(amount, v_new_settled),
           accounting_status = CASE
             WHEN accounting_status IN ('forecast', 'cancelled') THEN accounting_status
             WHEN LEAST(amount, v_new_settled) >= amount THEN 'settled'
             ELSE 'accrued_approved'
           END
     WHERE id = v_est_id;
  END LOOP;

  -- Step D: Transactional FIFO settlement matching container + supplier + category
  IF v_eligible AND v_incoming > 0 THEN
    v_bucket := CASE
      WHEN lower(replace(COALESCE(v_fe.expense_category, ''), ' ', '_')) IN ('import_broker', 'clearing_forwarding')
        THEN 'estimated_broker'
      ELSE 'estimated_other'
    END;
    v_remaining := v_incoming;

    FOR v_est IN
      SELECT e.*
        FROM public.import_container_cost_estimates e
       WHERE e.container_id = v_fe.import_container_id
         AND e.accounting_status = 'accrued_approved'
         AND (e.amount - e.settled_amount) > 0
         -- Supplier match: exact supplier OR open/unspecified supplier
         AND (e.supplier_id IS NULL OR v_fe.supplier_id IS NULL OR e.supplier_id = v_fe.supplier_id)
         -- Cost category match: exact category OR matching estimate bucket
         AND (
           (e.cost_category IS NOT NULL AND lower(replace(e.cost_category, ' ', '_')) = lower(replace(v_fe.expense_category, ' ', '_')))
           OR (e.cost_category IS NULL AND e.entry_type = v_bucket)
           OR (e.entry_type = v_bucket AND lower(replace(COALESCE(e.cost_category, ''), ' ', '_')) IN ('other_import', ''))
         )
       ORDER BY
         -- Prefer exact supplier match, then exact category match, then oldest first
         CASE WHEN e.supplier_id IS NOT NULL AND e.supplier_id = v_fe.supplier_id THEN 0 ELSE 1 END,
         CASE WHEN lower(replace(COALESCE(e.cost_category, ''), ' ', '_')) = lower(replace(v_fe.expense_category, ' ', '_')) THEN 0 ELSE 1 END,
         e.created_at ASC, e.id ASC
       FOR UPDATE
    LOOP
      EXIT WHEN v_remaining <= 0;
      v_apply := LEAST(ROUND(v_est.amount - v_est.settled_amount, 2), v_remaining);
      IF v_apply <= 0 THEN CONTINUE; END IF;

      INSERT INTO public.import_cost_estimate_allocations (
        estimate_id, finance_expense_id, allocated_amount, is_active, allocation_status, restored_reason, restored_at, updated_at
      ) VALUES (
        v_est.id, v_fe.id, v_apply, true, 'active', NULL, NULL, now()
      )
      ON CONFLICT (estimate_id, finance_expense_id) DO UPDATE
        SET allocated_amount = EXCLUDED.allocated_amount,
            is_active = true,
            allocation_status = 'active',
            restored_reason = NULL,
            restored_at = NULL,
            updated_at = now();

      v_remaining := v_remaining - v_apply;
      v_total_applied := v_total_applied + v_apply;
      IF NOT (v_est.id = ANY(v_touched)) THEN
        v_touched := array_append(v_touched, v_est.id);
      END IF;

      SELECT COALESCE(SUM(allocated_amount), 0) INTO v_new_settled
        FROM public.import_cost_estimate_allocations
       WHERE estimate_id = v_est.id AND is_active = true;

      UPDATE public.import_container_cost_estimates
         SET settled_amount = LEAST(amount, v_new_settled),
             settled_expense_id = v_fe.id,
             settled_voucher_number = v_fe.voucher_number,
             settled_at = now(),
             accounting_status = CASE
               WHEN LEAST(amount, v_new_settled) >= amount THEN 'settled'
               ELSE 'accrued_approved'
             END
       WHERE id = v_est.id;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'expense_id', p_expense_id,
    'eligible', v_eligible,
    'amount_settled', v_total_applied,
    'unsettled_remainder', v_remaining,
    'touched_estimates', COALESCE(array_length(v_touched, 1), 0)
  );
END;
$function$;

REVOKE ALL ON FUNCTION private.reconcile_expense_estimate_settlements_internal(uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_reconcile_expense_estimate_settlements()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM private.reconcile_expense_estimate_settlements_internal(OLD.id, 'delete');
    RETURN OLD;
  END IF;
  PERFORM private.reconcile_expense_estimate_settlements_internal(
    NEW.id,
    CASE
      WHEN NEW.approval_status IN ('rejected', 'cancelled') THEN 'cancelled'
      WHEN NEW.approval_status <> 'approved' THEN 'unapproved'
      ELSE 'approved_or_edit'
    END
  );
  RETURN NEW;
END;
$function$;

-- Prefixed 'aa_' so settlement runs BEFORE trigger_recalc_batches_on_expense!
-- DELETE runs BEFORE DELETE so ON DELETE CASCADE does not remove allocations
-- before we recompute settled_amount on touched estimates.
DROP TRIGGER IF EXISTS aa_reconcile_expense_estimate_settlements ON public.finance_expenses;
CREATE TRIGGER aa_reconcile_expense_estimate_settlements
  AFTER INSERT OR UPDATE ON public.finance_expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_reconcile_expense_estimate_settlements();

DROP TRIGGER IF EXISTS aa_reconcile_expense_estimate_settlements_del ON public.finance_expenses;
CREATE TRIGGER aa_reconcile_expense_estimate_settlements_del
  BEFORE DELETE ON public.finance_expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_reconcile_expense_estimate_settlements();

-- 5. Safely migrate HM000004/2627 existing Rp 10,589,878.00 estimate
--    WITHOUT double-counting import_containers.other_import_costs!
INSERT INTO public.import_container_cost_estimates (
  container_id, entry_type, cost_category, label, amount, settled_amount,
  accounting_status, is_migrated_legacy_other, notes
)
SELECT
  ic.id,
  'estimated_other',
  'other_import',
  'Migrated legacy Other Import Costs (HM000004/2627)',
  ic.other_import_costs,
  0,
  'accrued_approved',
  true,
  'Migrated from import_containers.other_import_costs without double-counting. Suppressed from v_legacy in calculate_container_landed_cost_pool().'
FROM public.import_containers ic
WHERE ic.id = (SELECT id FROM public.import_containers WHERE container_ref = 'HM000004/2627 - Para China')
  AND COALESCE(ic.other_import_costs, 0) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.import_container_cost_estimates existing
     WHERE existing.container_id = ic.id
       AND existing.is_migrated_legacy_other = true
  );


-- 20261224200000_accrual_gl_and_server_only_estimate_rpcs.sql
-- =============================================================================
-- AVIRA ERP — Accrual Accounting GL (1130 / 2120), HM000004/2627 Broker
--             Classification, Other Import Costs Sync & Server-Only RPCs
-- Local migration — DO NOT DEPLOY without approval.
--
-- Requirements:
--   1. Preserve Other Import Costs and sync edits to migrated legacy estimate
--      without duplication or silently ignoring edits.
--   2. Classify HM000004/2627 Rp 10,589,878 as estimated_broker / import_broker.
--      Do NOT post historical accrual journal automatically.
--   3. Proper accrual accounting (DR 1130 Inventory / CR 2120 Accrued Expenses)
--      for approved incurred import costs; forecasts remain excluded from GL/pool
--      and available for sales pricing.
--   4. Secure server-side RPCs for create/approve/cancel; automatic settlement
--      & restoration journals keep GL 1130, GL 2120, and container pool exact.
-- =============================================================================

-- 1. Reclassify HM000004/2627 migrated estimate as broker estimate (NO historical JE)
UPDATE public.import_container_cost_estimates
   SET entry_type = 'estimated_broker',
       cost_category = 'import_broker',
       label = 'Migrated legacy broker estimate (HM000004/2627)'
 WHERE container_id = (SELECT id FROM public.import_containers WHERE container_ref = 'HM000004/2627 - Para China')
   AND is_migrated_legacy_other = true;

-- 2. Sync import_containers.other_import_costs edits to migrated legacy estimate
--    (prevents silently ignoring edits while maintaining zero duplication)
CREATE OR REPLACE FUNCTION public.trg_sync_migrated_legacy_other_estimate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_est public.import_container_cost_estimates%ROWTYPE;
BEGIN
  IF COALESCE(NEW.other_import_costs, 0) = COALESCE(OLD.other_import_costs, 0) THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_est
    FROM public.import_container_cost_estimates
   WHERE container_id = NEW.id
     AND is_migrated_legacy_other = true
   ORDER BY created_at ASC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    IF COALESCE(NEW.other_import_costs, 0) < v_est.settled_amount THEN
      RAISE EXCEPTION 'Cannot reduce Other Import Costs below already settled amount (%).', v_est.settled_amount
        USING ERRCODE = '22023';
    END IF;
    UPDATE public.import_container_cost_estimates
       SET amount = COALESCE(NEW.other_import_costs, 0),
           accounting_status = CASE
             WHEN accounting_status = 'cancelled' THEN 'cancelled'
             WHEN v_est.settled_amount >= COALESCE(NEW.other_import_costs, 0) AND COALESCE(NEW.other_import_costs, 0) > 0 THEN 'settled'
             ELSE 'accrued_approved'
           END
     WHERE id = v_est.id;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_sync_migrated_legacy_other_estimate ON public.import_containers;
CREATE TRIGGER trg_sync_migrated_legacy_other_estimate
  AFTER UPDATE OF other_import_costs ON public.import_containers
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_sync_migrated_legacy_other_estimate();

-- 3. Internal helper to post balanced accrual / release / restoration journals
CREATE OR REPLACE FUNCTION private.post_import_accrual_journal_internal(
  p_estimate_id uuid,
  p_entry_date date,
  p_source_module text,
  p_reference_number text,
  p_description text,
  p_amount numeric,
  p_is_accrual_increase boolean,
  p_actor uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_amt numeric(18,2) := ROUND(COALESCE(p_amount, 0), 2);
  v_inv_acct uuid;
  v_acc_acct uuid;
  v_period_id uuid;
  v_period_status text;
  v_eff_date date := COALESCE(p_entry_date, CURRENT_DATE);
  v_je_id uuid;
  v_je_number text;
BEGIN
  IF v_amt <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
  SELECT id INTO v_acc_acct FROM public.chart_of_accounts WHERE code = '2120' LIMIT 1;
  IF v_inv_acct IS NULL OR v_acc_acct IS NULL THEN
    RAISE EXCEPTION 'Required GL accounts 1130 (Inventory) and 2120 (Accrued Expenses) must exist.';
  END IF;

  SELECT ap.id, ap.status INTO v_period_id, v_period_status
    FROM public.accounting_periods ap
   WHERE ap.start_date <= v_eff_date AND ap.end_date >= v_eff_date
   ORDER BY ap.start_date DESC LIMIT 1;

  IF v_period_id IS NULL OR v_period_status <> 'open' THEN
    v_eff_date := CURRENT_DATE;
    SELECT ap.id INTO v_period_id
      FROM public.accounting_periods ap
     WHERE ap.status = 'open' AND ap.start_date <= v_eff_date AND ap.end_date >= v_eff_date
     ORDER BY ap.start_date DESC LIMIT 1;
    IF v_period_id IS NULL THEN
      RAISE EXCEPTION 'No open accounting period available for import cost accrual journal (%).', p_reference_number
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_je_number := public.next_journal_entry_number();
  INSERT INTO public.journal_entries (
    entry_number, entry_date, period_id, source_module, reference_id, reference_number,
    description, total_debit, total_credit, is_posted, posted_by, created_by
  ) VALUES (
    v_je_number, v_eff_date, v_period_id, p_source_module, p_estimate_id, p_reference_number,
    p_description, v_amt, v_amt, true, p_actor, p_actor
  ) RETURNING id INTO v_je_id;

  IF p_is_accrual_increase THEN
    -- DR 1130 Inventory / CR 2120 Accrued Expenses
    INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
    VALUES
      (v_je_id, 1, v_inv_acct, p_description, v_amt, 0),
      (v_je_id, 2, v_acc_acct, p_description, 0, v_amt);
  ELSE
    -- Release/Reversal: DR 2120 Accrued Expenses / CR 1130 Inventory
    INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
    VALUES
      (v_je_id, 1, v_acc_acct, p_description, v_amt, 0),
      (v_je_id, 2, v_inv_acct, p_description, 0, v_amt);
  END IF;

  RETURN v_je_id;
END;
$function$;

REVOKE ALL ON FUNCTION private.post_import_accrual_journal_internal(uuid, date, text, text, text, numeric, boolean, uuid) FROM PUBLIC, anon, authenticated;

-- 4. Server-side RPC: create forecast estimate (no GL impact until approved)
CREATE OR REPLACE FUNCTION public.create_import_cost_estimate(
  p_container_id uuid,
  p_entry_type text,
  p_label text,
  p_amount numeric,
  p_supplier_id uuid DEFAULT NULL,
  p_cost_category text DEFAULT NULL,
  p_notes text DEFAULT NULL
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
  v_row public.import_container_cost_estimates%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(is_active, false), role INTO v_active, v_role FROM public.user_profiles WHERE id = v_uid;
  IF NOT COALESCE(v_active, false) OR NOT COALESCE((v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)), false) THEN
    RAISE EXCEPTION 'Only authorized active Finance users can create import cost estimates.' USING ERRCODE = '42501';
  END IF;
  IF p_entry_type NOT IN ('estimated_broker', 'estimated_other', 'actual_other') THEN
    RAISE EXCEPTION 'Invalid entry_type: %', p_entry_type USING ERRCODE = '22023';
  END IF;
  IF COALESCE(btrim(p_label), '') = '' OR COALESCE(p_amount, 0) <= 0 THEN
    RAISE EXCEPTION 'Description and positive amount are required.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.import_container_cost_estimates (
    container_id, supplier_id, entry_type, cost_category, label, amount,
    settled_amount, accounting_status, notes, created_by
  ) VALUES (
    p_container_id,
    p_supplier_id,
    p_entry_type,
    COALESCE(NULLIF(lower(btrim(p_cost_category)), ''),
      CASE WHEN p_entry_type = 'estimated_broker' THEN 'import_broker' ELSE 'other_import' END),
    btrim(p_label),
    ROUND(p_amount, 2),
    0,
    'forecast',
    NULLIF(btrim(COALESCE(p_notes, '')), ''),
    v_uid
  ) RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$function$;

-- 5. Server-side RPC: approve incurred import cost estimate -> posts DR 1130 / CR 2120
CREATE OR REPLACE FUNCTION public.approve_import_cost_estimate_accrual(
  p_estimate_id uuid,
  p_accrual_date date DEFAULT CURRENT_DATE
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
  v_est public.import_container_cost_estimates%ROWTYPE;
  v_je_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(is_active, false), role INTO v_active, v_role FROM public.user_profiles WHERE id = v_uid;
  IF NOT COALESCE(v_active, false) OR NOT COALESCE((v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)), false) THEN
    RAISE EXCEPTION 'Only authorized active Finance users can approve accrual estimates.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_est FROM public.import_container_cost_estimates WHERE id = p_estimate_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Estimate % not found.', p_estimate_id USING ERRCODE = 'P0002';
  END IF;
  IF v_est.accounting_status <> 'forecast' THEN
    RAISE EXCEPTION 'Only forecast estimates can be approved as accruals (current status: %).', v_est.accounting_status
      USING ERRCODE = 'P0001';
  END IF;

  v_je_id := private.post_import_accrual_journal_internal(
    v_est.id,
    COALESCE(p_accrual_date, CURRENT_DATE),
    'import_cost_accrual',
    'EST-ACCR-' || v_est.id::text,
    'Import cost accrual: ' || v_est.label,
    v_est.amount,
    true,
    v_uid
  );

  UPDATE public.import_container_cost_estimates
     SET accounting_status = 'accrued_approved',
         approved_by = v_uid,
         approved_at = now(),
         accrual_journal_entry_id = v_je_id
   WHERE id = v_est.id;

  RETURN jsonb_build_object(
    'ok', true,
    'estimate_id', v_est.id,
    'accounting_status', 'accrued_approved',
    'accrual_journal_entry_id', v_je_id,
    'amount', v_est.amount
  );
END;
$function$;

-- 6. Server-side RPC: cancel unsettled estimate / reverse accrual JE (DR 2120 / CR 1130)
CREATE OR REPLACE FUNCTION public.cancel_import_cost_estimate_accrual(
  p_estimate_id uuid,
  p_reason text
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
  v_est public.import_container_cost_estimates%ROWTYPE;
  v_rem numeric(18,2);
  v_je_id uuid;
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(is_active, false), role INTO v_active, v_role FROM public.user_profiles WHERE id = v_uid;
  IF NOT COALESCE(v_active, false) OR NOT COALESCE((v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)), false) THEN
    RAISE EXCEPTION 'Only authorized active Finance users can cancel import cost estimates.' USING ERRCODE = '42501';
  END IF;
  IF v_reason = '' THEN
    RAISE EXCEPTION 'Cancellation reason is required.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_est FROM public.import_container_cost_estimates WHERE id = p_estimate_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Estimate % not found.', p_estimate_id USING ERRCODE = 'P0002';
  END IF;
  IF v_est.accounting_status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', true, 'already_cancelled', true, 'estimate_id', v_est.id);
  END IF;
  IF v_est.settled_amount > 0 THEN
    RAISE EXCEPTION 'Cannot cancel estimate with settled invoices (%). Restore settlements first.', v_est.settled_amount
      USING ERRCODE = 'P0001';
  END IF;

  v_rem := ROUND(GREATEST(0, v_est.amount - v_est.settled_amount), 2);
  IF v_est.accrual_journal_entry_id IS NOT NULL AND v_rem > 0 THEN
    v_je_id := private.post_import_accrual_journal_internal(
      v_est.id,
      CURRENT_DATE,
      'import_cost_accrual_reversal',
      'EST-CANCEL-' || v_est.id::text,
      'Cancel import cost accrual (' || v_reason || '): ' || v_est.label,
      v_rem,
      false,
      v_uid
    );
  END IF;

  UPDATE public.import_container_cost_estimates
     SET accounting_status = 'cancelled',
         notes = COALESCE(notes || E'\n', '') || 'Cancelled: ' || v_reason
   WHERE id = v_est.id;

  RETURN jsonb_build_object(
    'ok', true,
    'estimate_id', v_est.id,
    'accounting_status', 'cancelled',
    'reversal_journal_entry_id', v_je_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_import_cost_estimate(uuid, text, text, numeric, uuid, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.approve_import_cost_estimate_accrual(uuid, date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_import_cost_estimate_accrual(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_import_cost_estimate(uuid, text, text, numeric, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.approve_import_cost_estimate_accrual(uuid, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_import_cost_estimate_accrual(uuid, text) TO authenticated;

-- 7. Upgrade settlement engine to post matching accrual release/restoration GL
--    (DR 2120 / CR 1130 on settlement; DR 1130 / CR 2120 on restoration)
--    ONLY when the estimate has an accrual_journal_entry_id (never for historical HM000004/2627!)
CREATE OR REPLACE FUNCTION private.reconcile_expense_estimate_settlements_internal(
  p_expense_id uuid,
  p_event text DEFAULT 'sync'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_fe public.finance_expenses%ROWTYPE;
  v_found boolean := false;
  v_eligible boolean := false;
  v_incoming numeric(18,2) := 0;
  v_remaining numeric(18,2) := 0;
  v_total_applied numeric(18,2) := 0;
  v_bucket text;
  v_touched uuid[] := '{}'::uuid[];
  v_est record;
  v_alloc record;
  v_apply numeric(18,2);
  v_new_settled numeric(18,2);
  v_est_id uuid;
  v_actor uuid := auth.uid();
  v_seq int := 1;
BEGIN
  IF p_expense_id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('est_settle:' || p_expense_id::text));

  -- Step A: Restore prior active allocations + reverse their accrual release JEs
  FOR v_alloc IN
    SELECT a.id, a.estimate_id, a.allocated_amount, e.accrual_journal_entry_id, e.label
      FROM public.import_cost_estimate_allocations a
      JOIN public.import_container_cost_estimates e ON e.id = a.estimate_id
     WHERE a.finance_expense_id = p_expense_id AND a.is_active = true
  LOOP
    IF NOT (v_alloc.estimate_id = ANY(v_touched)) THEN
      v_touched := array_append(v_touched, v_alloc.estimate_id);
    END IF;
    UPDATE public.import_cost_estimate_allocations
       SET is_active = false,
           allocation_status = 'restored',
           restored_reason = COALESCE(NULLIF(btrim(p_event), ''), 'expense_updated'),
           restored_at = now(),
           updated_at = now()
     WHERE id = v_alloc.id;

    IF v_alloc.accrual_journal_entry_id IS NOT NULL THEN
      PERFORM private.post_import_accrual_journal_internal(
        v_alloc.estimate_id,
        CURRENT_DATE,
        'import_cost_accrual_restoration',
        'EST-REST-' || p_expense_id::text || '-' || v_seq,
        'Restore import cost accrual (' || COALESCE(p_event, 'update') || '): ' || v_alloc.label,
        v_alloc.allocated_amount,
        true, -- DR 1130 / CR 2120
        COALESCE(v_actor, (SELECT created_by FROM public.import_container_cost_estimates WHERE id = v_alloc.estimate_id))
      );
      v_seq := v_seq + 1;
    END IF;
  END LOOP;

  -- Step B: Recompute touched estimates after restoration
  FOREACH v_est_id IN ARRAY v_touched LOOP
    SELECT COALESCE(SUM(allocated_amount), 0) INTO v_new_settled
      FROM public.import_cost_estimate_allocations
     WHERE estimate_id = v_est_id AND is_active = true;
    UPDATE public.import_container_cost_estimates
       SET settled_amount = LEAST(amount, v_new_settled),
           accounting_status = CASE
             WHEN accounting_status IN ('forecast', 'cancelled') THEN accounting_status
             WHEN LEAST(amount, v_new_settled) >= amount THEN 'settled'
             ELSE 'accrued_approved'
           END
     WHERE id = v_est_id;
  END LOOP;

  -- Step C: Check eligibility for settlement
  SELECT * INTO v_fe FROM public.finance_expenses WHERE id = p_expense_id;
  v_found := FOUND;
  IF v_found
     AND p_event <> 'delete'
     AND v_fe.import_container_id IS NOT NULL
     AND v_fe.approval_status = 'approved'
     AND COALESCE(v_fe.include_in_landed_cost, false) = true
     AND lower(replace(COALESCE(v_fe.expense_category, ''), ' ', '_')) <> 'pib_import'
  THEN
    v_eligible := true;
    v_incoming := ROUND(COALESCE(
      public.calculate_expense_landed_cost_amount(
        v_fe.expense_category, v_fe.amount, v_fe.ppn_amount, v_fe.stamp_duty_amount,
        v_fe.broker_items, v_fe.pib_bm_amount, v_fe.include_in_landed_cost,
        v_fe.approval_status, COALESCE(v_fe.expense_date, CURRENT_DATE)
      ), 0
    ), 2);
  END IF;

  -- Step D: Match container + supplier + cost category & release accrual GL
  IF v_eligible AND v_incoming > 0 THEN
    v_bucket := CASE
      WHEN lower(replace(COALESCE(v_fe.expense_category, ''), ' ', '_')) IN ('import_broker', 'clearing_forwarding')
        THEN 'estimated_broker'
      ELSE 'estimated_other'
    END;
    v_remaining := v_incoming;

    FOR v_est IN
      SELECT e.*
        FROM public.import_container_cost_estimates e
       WHERE e.container_id = v_fe.import_container_id
         AND e.accounting_status = 'accrued_approved'
         AND (e.amount - e.settled_amount) > 0
         AND (e.supplier_id IS NULL OR v_fe.supplier_id IS NULL OR e.supplier_id = v_fe.supplier_id)
         AND (
           (e.cost_category IS NOT NULL AND lower(replace(e.cost_category, ' ', '_')) = lower(replace(v_fe.expense_category, ' ', '_')))
           OR (e.cost_category IS NULL AND e.entry_type = v_bucket)
           OR (e.entry_type = v_bucket AND lower(replace(COALESCE(e.cost_category, ''), ' ', '_')) IN ('other_import', ''))
         )
       ORDER BY
         CASE WHEN e.supplier_id IS NOT NULL AND e.supplier_id = v_fe.supplier_id THEN 0 ELSE 1 END,
         CASE WHEN lower(replace(COALESCE(e.cost_category, ''), ' ', '_')) = lower(replace(v_fe.expense_category, ' ', '_')) THEN 0 ELSE 1 END,
         e.created_at ASC, e.id ASC
       FOR UPDATE
    LOOP
      EXIT WHEN v_remaining <= 0;
      v_apply := LEAST(ROUND(v_est.amount - v_est.settled_amount, 2), v_remaining);
      IF v_apply <= 0 THEN CONTINUE; END IF;

      INSERT INTO public.import_cost_estimate_allocations (
        estimate_id, finance_expense_id, allocated_amount, is_active, allocation_status, restored_reason, restored_at, updated_at
      ) VALUES (
        v_est.id, v_fe.id, v_apply, true, 'active', NULL, NULL, now()
      )
      ON CONFLICT (estimate_id, finance_expense_id) DO UPDATE
        SET allocated_amount = EXCLUDED.allocated_amount,
            is_active = true,
            allocation_status = 'active',
            restored_reason = NULL,
            restored_at = NULL,
            updated_at = now();

      IF v_est.accrual_journal_entry_id IS NOT NULL THEN
        PERFORM private.post_import_accrual_journal_internal(
          v_est.id,
          COALESCE(v_fe.expense_date, CURRENT_DATE),
          'import_cost_accrual_settlement',
          'EST-SET-' || v_fe.id::text || '-' || v_seq,
          'Settle import cost accrual via ' || COALESCE(v_fe.voucher_number, v_fe.id::text) || ': ' || v_est.label,
          v_apply,
          false, -- DR 2120 Accrued Expenses / CR 1130 Inventory
          COALESCE(v_actor, v_fe.created_by)
        );
        v_seq := v_seq + 1;
      END IF;

      v_remaining := v_remaining - v_apply;
      v_total_applied := v_total_applied + v_apply;
      IF NOT (v_est.id = ANY(v_touched)) THEN
        v_touched := array_append(v_touched, v_est.id);
      END IF;

      SELECT COALESCE(SUM(allocated_amount), 0) INTO v_new_settled
        FROM public.import_cost_estimate_allocations
       WHERE estimate_id = v_est.id AND is_active = true;

      UPDATE public.import_container_cost_estimates
         SET settled_amount = LEAST(amount, v_new_settled),
             settled_expense_id = v_fe.id,
             settled_voucher_number = v_fe.voucher_number,
             settled_at = now(),
             accounting_status = CASE
               WHEN LEAST(amount, v_new_settled) >= amount THEN 'settled'
               ELSE 'accrued_approved'
             END
       WHERE id = v_est.id;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'expense_id', p_expense_id,
    'eligible', v_eligible,
    'amount_settled', v_total_applied,
    'unsettled_remainder', v_remaining,
    'touched_estimates', COALESCE(array_length(v_touched, 1), 0)
  );
END;
$function$;

-- 8. Block direct authenticated INSERT/UPDATE/DELETE on import_container_cost_estimates
--    (all mutations MUST go through the secure transactional RPCs!)
DROP POLICY IF EXISTS "icce_finance_admin_all" ON public.import_container_cost_estimates;
DROP POLICY IF EXISTS "icce_finance_admin_read" ON public.import_container_cost_estimates;
CREATE POLICY "icce_finance_admin_read" ON public.import_container_cost_estimates
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
         AND (up.role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', auth.uid()))
    )
  );
REVOKE INSERT, UPDATE, DELETE ON public.import_container_cost_estimates FROM authenticated;


-- 20261224210000_estimate_final_close_recalc_and_explicit_match.sql
-- =============================================================================
-- AVIRA ERP — Estimate Final-Below-Estimate Release, Automatic Batch/FIFO/COGS
--             Recalc, Cancelled-Legacy Guard & Explicit Estimate Matching
-- Local migration — DO NOT DEPLOY without approval.
-- =============================================================================

ALTER TABLE public.import_container_cost_estimates
  ADD COLUMN IF NOT EXISTS released_unused_amount numeric(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closed_reason text,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz;

ALTER TABLE public.finance_expenses
  ADD COLUMN IF NOT EXISTS target_estimate_id uuid REFERENCES public.import_container_cost_estimates(id) ON DELETE SET NULL;

-- 1. Fix calculate_container_landed_cost_pool(): cancelled legacy estimates
--    MUST NEVER fall back to import_containers.other_import_costs!
CREATE OR REPLACE FUNCTION public.calculate_container_landed_cost_pool(p_container_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expenses numeric := 0;
  v_petty    numeric := 0;
  v_accruals numeric := 0;
  v_legacy   numeric := 0;
  v_has_migrated_legacy boolean := false;
BEGIN
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      fe.expense_category, fe.amount, fe.ppn_amount, fe.stamp_duty_amount,
      fe.broker_items, fe.pib_bm_amount, fe.include_in_landed_cost,
      fe.approval_status, COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_expenses
  FROM public.finance_expenses fe
  WHERE fe.import_container_id = p_container_id
    AND fe.expense_category <> 'pib_import'
    AND fe.include_in_landed_cost = true
    AND fe.approval_status = 'approved';

  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      COALESCE(pct.expense_category, pct.transaction_type),
      pct.amount, 0, 0, NULL, 0,
      pct.include_in_landed_cost, pct.approval_status,
      COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_petty
  FROM public.petty_cash_transactions pct
  WHERE pct.import_container_id = p_container_id
    AND pct.transaction_type = 'expense'
    AND pct.include_in_landed_cost = true
    AND pct.approval_status = 'approved'
    AND pct.finance_expense_id IS NULL;

  -- Check existence of ANY migrated legacy estimate regardless of status
  -- so cancelling it NEVER re-introduces import_containers.other_import_costs!
  SELECT EXISTS (
    SELECT 1 FROM public.import_container_cost_estimates e
     WHERE e.container_id = p_container_id
       AND e.is_migrated_legacy_other = true
  ) INTO v_has_migrated_legacy;

  -- Only unsettled remainder of active accrued_approved estimates enters pool
  -- ('forecast', 'cancelled', and closed 'settled' unused remainders excluded!)
  SELECT COALESCE(SUM(GREATEST(0, e.amount - e.settled_amount - COALESCE(e.released_unused_amount, 0))), 0)
  INTO v_accruals
  FROM public.import_container_cost_estimates e
  WHERE e.container_id = p_container_id
    AND e.accounting_status = 'accrued_approved';

  IF NOT v_has_migrated_legacy THEN
    SELECT CASE
             WHEN COALESCE(ic.import_date, ic.created_at::date, CURRENT_DATE) < DATE '2026-11-27'
             THEN COALESCE(ic.other_import_costs, 0)
             ELSE 0
           END
    INTO v_legacy
    FROM public.import_containers ic
    WHERE ic.id = p_container_id;
  END IF;

  RETURN COALESCE(v_expenses, 0) + COALESCE(v_petty, 0) + COALESCE(v_accruals, 0) + COALESCE(v_legacy, 0);
END;
$function$;

-- 2. Internal helper: recalculate container batches, inventory & FIFO COGS
CREATE OR REPLACE FUNCTION private.recalculate_container_batches_for_estimate_internal(
  p_container_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_batch_id uuid;
  v_count integer := 0;
BEGIN
  IF p_container_id IS NULL THEN
    RETURN 0;
  END IF;
  IF current_setting('app.in_est_batch_recalc', true) = 'on' THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.in_est_batch_recalc', 'on', true);

  FOR v_batch_id IN
    SELECT DISTINCT b.id
      FROM public.batches b
     WHERE b.import_container_id = p_container_id
  LOOP
    PERFORM public.recalculate_batch_landed_cost(v_batch_id);
    v_count := v_count + 1;
  END LOOP;

  PERFORM set_config('app.in_est_batch_recalc', 'off', true);
  RETURN v_count;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_est_batch_recalc', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION private.recalculate_container_batches_for_estimate_internal(uuid) FROM PUBLIC, anon, authenticated;

-- Automatically trigger batch/FIFO/COGS recalculation on estimate state changes
CREATE OR REPLACE FUNCTION public.trg_recalc_container_on_estimate_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_cid uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_cid := OLD.container_id;
  ELSE
    v_cid := NEW.container_id;
    IF TG_OP = 'UPDATE'
       AND NEW.accounting_status = OLD.accounting_status
       AND NEW.amount = OLD.amount
       AND NEW.settled_amount = OLD.settled_amount
       AND COALESCE(NEW.released_unused_amount, 0) = COALESCE(OLD.released_unused_amount, 0) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF v_cid IS NOT NULL THEN
    PERFORM private.recalculate_container_batches_for_estimate_internal(v_cid);
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$function$;

DROP TRIGGER IF EXISTS trg_recalc_container_on_estimate_change ON public.import_container_cost_estimates;
CREATE TRIGGER trg_recalc_container_on_estimate_change
  AFTER INSERT OR UPDATE OR DELETE ON public.import_container_cost_estimates
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_recalc_container_on_estimate_change();

-- 3. Close final invoice BELOW estimate & release unused accrual (DR 2120 / CR 1130)
CREATE OR REPLACE FUNCTION public.close_final_import_cost_estimate(
  p_estimate_id uuid,
  p_reason text DEFAULT 'Final invoice received below estimate'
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
  v_est public.import_container_cost_estimates%ROWTYPE;
  v_unused numeric(18,2);
  v_je_id uuid;
  v_reason text := COALESCE(NULLIF(btrim(p_reason), ''), 'Final invoice received below estimate');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(is_active, false), role INTO v_active, v_role FROM public.user_profiles WHERE id = v_uid;
  IF NOT COALESCE(v_active, false) OR NOT COALESCE((v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)), false) THEN
    RAISE EXCEPTION 'Only authorized active Finance users can close import cost estimates.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_est FROM public.import_container_cost_estimates WHERE id = p_estimate_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Estimate % not found.', p_estimate_id USING ERRCODE = 'P0002';
  END IF;
  IF v_est.accounting_status <> 'accrued_approved' THEN
    RAISE EXCEPTION 'Only accrued_approved estimates can be closed as final (current: %).', v_est.accounting_status
      USING ERRCODE = 'P0001';
  END IF;

  v_unused := ROUND(GREATEST(0, v_est.amount - v_est.settled_amount - COALESCE(v_est.released_unused_amount, 0)), 2);
  IF v_est.accrual_journal_entry_id IS NOT NULL AND v_unused > 0 THEN
    v_je_id := private.post_import_accrual_journal_internal(
      v_est.id,
      CURRENT_DATE,
      'import_cost_accrual_final_release',
      'EST-FINAL-' || v_est.id::text,
      'Release unused accrual (' || v_reason || '): ' || v_est.label,
      v_unused,
      false, -- DR 2120 Accrued Expenses / CR 1130 Inventory
      v_uid
    );
  END IF;

  UPDATE public.import_container_cost_estimates
     SET accounting_status = 'settled',
         released_unused_amount = COALESCE(released_unused_amount, 0) + v_unused,
         closed_reason = v_reason,
         closed_at = now()
   WHERE id = v_est.id;

  RETURN jsonb_build_object(
    'ok', true,
    'estimate_id', v_est.id,
    'accounting_status', 'settled',
    'settled_amount', v_est.settled_amount,
    'released_unused_amount', v_unused,
    'release_journal_entry_id', v_je_id
  );
END;
$function$;

-- 4. Explicit estimate matching RPC for ambiguous multi-estimate containers
CREATE OR REPLACE FUNCTION public.settle_expense_against_estimate_explicit(
  p_expense_id uuid,
  p_estimate_id uuid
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
  v_fe public.finance_expenses%ROWTYPE;
  v_est public.import_container_cost_estimates%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(is_active, false), role INTO v_active, v_role FROM public.user_profiles WHERE id = v_uid;
  IF NOT COALESCE(v_active, false) OR NOT COALESCE((v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)), false) THEN
    RAISE EXCEPTION 'Only authorized active Finance users can explicitly match expense settlements.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_fe FROM public.finance_expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense % not found.', p_expense_id USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_est FROM public.import_container_cost_estimates WHERE id = p_estimate_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Estimate % not found.', p_estimate_id USING ERRCODE = 'P0002';
  END IF;
  IF v_fe.import_container_id IS NULL OR v_fe.import_container_id <> v_est.container_id THEN
    RAISE EXCEPTION 'Expense and estimate must belong to the same import container.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.finance_expenses
     SET target_estimate_id = p_estimate_id
   WHERE id = p_expense_id;

  RETURN jsonb_build_object(
    'ok', true,
    'expense_id', p_expense_id,
    'target_estimate_id', p_estimate_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.close_final_import_cost_estimate(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.settle_expense_against_estimate_explicit(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.close_final_import_cost_estimate(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.settle_expense_against_estimate_explicit(uuid, uuid) TO authenticated;

-- 5. Honor explicit target_estimate_id when set (never settle unrelated estimates!)
CREATE OR REPLACE FUNCTION private.reconcile_expense_estimate_settlements_internal(
  p_expense_id uuid,
  p_event text DEFAULT 'sync'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_fe public.finance_expenses%ROWTYPE;
  v_found boolean := false;
  v_eligible boolean := false;
  v_incoming numeric(18,2) := 0;
  v_remaining numeric(18,2) := 0;
  v_total_applied numeric(18,2) := 0;
  v_bucket text;
  v_touched uuid[] := '{}'::uuid[];
  v_est record;
  v_alloc record;
  v_apply numeric(18,2);
  v_new_settled numeric(18,2);
  v_est_id uuid;
  v_actor uuid := auth.uid();
  v_seq int := 1;
BEGIN
  IF p_expense_id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('est_settle:' || p_expense_id::text));

  FOR v_alloc IN
    SELECT a.id, a.estimate_id, a.allocated_amount, e.accrual_journal_entry_id, e.label
      FROM public.import_cost_estimate_allocations a
      JOIN public.import_container_cost_estimates e ON e.id = a.estimate_id
     WHERE a.finance_expense_id = p_expense_id AND a.is_active = true
  LOOP
    IF NOT (v_alloc.estimate_id = ANY(v_touched)) THEN
      v_touched := array_append(v_touched, v_alloc.estimate_id);
    END IF;
    UPDATE public.import_cost_estimate_allocations
       SET is_active = false,
           allocation_status = 'restored',
           restored_reason = COALESCE(NULLIF(btrim(p_event), ''), 'expense_updated'),
           restored_at = now(),
           updated_at = now()
     WHERE id = v_alloc.id;

    IF v_alloc.accrual_journal_entry_id IS NOT NULL THEN
      PERFORM private.post_import_accrual_journal_internal(
        v_alloc.estimate_id,
        CURRENT_DATE,
        'import_cost_accrual_restoration',
        'EST-REST-' || p_expense_id::text || '-' || v_seq,
        'Restore import cost accrual (' || COALESCE(p_event, 'update') || '): ' || v_alloc.label,
        v_alloc.allocated_amount,
        true,
        COALESCE(v_actor, (SELECT created_by FROM public.import_container_cost_estimates WHERE id = v_alloc.estimate_id))
      );
      v_seq := v_seq + 1;
    END IF;
  END LOOP;

  FOREACH v_est_id IN ARRAY v_touched LOOP
    SELECT COALESCE(SUM(allocated_amount), 0) INTO v_new_settled
      FROM public.import_cost_estimate_allocations
     WHERE estimate_id = v_est_id AND is_active = true;
    UPDATE public.import_container_cost_estimates
       SET settled_amount = LEAST(amount, v_new_settled),
           accounting_status = CASE
             WHEN accounting_status IN ('forecast', 'cancelled') THEN accounting_status
             WHEN LEAST(amount, v_new_settled) + COALESCE(released_unused_amount, 0) >= amount THEN 'settled'
             ELSE 'accrued_approved'
           END
     WHERE id = v_est_id;
  END LOOP;

  SELECT * INTO v_fe FROM public.finance_expenses WHERE id = p_expense_id;
  v_found := FOUND;
  IF v_found
     AND p_event <> 'delete'
     AND v_fe.import_container_id IS NOT NULL
     AND v_fe.approval_status = 'approved'
     AND COALESCE(v_fe.include_in_landed_cost, false) = true
     AND lower(replace(COALESCE(v_fe.expense_category, ''), ' ', '_')) <> 'pib_import'
  THEN
    v_eligible := true;
    v_incoming := ROUND(COALESCE(
      public.calculate_expense_landed_cost_amount(
        v_fe.expense_category, v_fe.amount, v_fe.ppn_amount, v_fe.stamp_duty_amount,
        v_fe.broker_items, v_fe.pib_bm_amount, v_fe.include_in_landed_cost,
        v_fe.approval_status, COALESCE(v_fe.expense_date, CURRENT_DATE)
      ), 0
    ), 2);
  END IF;

  IF v_eligible AND v_incoming > 0 THEN
    v_bucket := CASE
      WHEN lower(replace(COALESCE(v_fe.expense_category, ''), ' ', '_')) IN ('import_broker', 'clearing_forwarding')
        THEN 'estimated_broker'
      ELSE 'estimated_other'
    END;
    v_remaining := v_incoming;

    FOR v_est IN
      SELECT e.*
        FROM public.import_container_cost_estimates e
       WHERE e.container_id = v_fe.import_container_id
         AND e.accounting_status = 'accrued_approved'
         AND (e.amount - e.settled_amount - COALESCE(e.released_unused_amount, 0)) > 0
         AND (
           (v_fe.target_estimate_id IS NOT NULL AND e.id = v_fe.target_estimate_id)
           OR (
             v_fe.target_estimate_id IS NULL
             AND (e.supplier_id IS NULL OR v_fe.supplier_id IS NULL OR e.supplier_id = v_fe.supplier_id)
             AND (
               (e.cost_category IS NOT NULL AND lower(replace(e.cost_category, ' ', '_')) = lower(replace(v_fe.expense_category, ' ', '_')))
               OR (e.cost_category IS NULL AND e.entry_type = v_bucket)
               OR (e.entry_type = v_bucket AND lower(replace(COALESCE(e.cost_category, ''), ' ', '_')) IN ('other_import', ''))
             )
           )
         )
       ORDER BY
         CASE WHEN e.supplier_id IS NOT NULL AND e.supplier_id = v_fe.supplier_id THEN 0 ELSE 1 END,
         CASE WHEN lower(replace(COALESCE(e.cost_category, ''), ' ', '_')) = lower(replace(v_fe.expense_category, ' ', '_')) THEN 0 ELSE 1 END,
         e.created_at ASC, e.id ASC
       FOR UPDATE
    LOOP
      EXIT WHEN v_remaining <= 0;
      v_apply := LEAST(ROUND(v_est.amount - v_est.settled_amount - COALESCE(v_est.released_unused_amount, 0), 2), v_remaining);
      IF v_apply <= 0 THEN CONTINUE; END IF;

      INSERT INTO public.import_cost_estimate_allocations (
        estimate_id, finance_expense_id, allocated_amount, is_active, allocation_status, restored_reason, restored_at, updated_at
      ) VALUES (
        v_est.id, v_fe.id, v_apply, true, 'active', NULL, NULL, now()
      )
      ON CONFLICT (estimate_id, finance_expense_id) DO UPDATE
        SET allocated_amount = EXCLUDED.allocated_amount,
            is_active = true,
            allocation_status = 'active',
            restored_reason = NULL,
            restored_at = NULL,
            updated_at = now();

      IF v_est.accrual_journal_entry_id IS NOT NULL THEN
        PERFORM private.post_import_accrual_journal_internal(
          v_est.id,
          COALESCE(v_fe.expense_date, CURRENT_DATE),
          'import_cost_accrual_settlement',
          'EST-SET-' || v_fe.id::text || '-' || v_seq,
          'Settle import cost accrual via ' || COALESCE(v_fe.voucher_number, v_fe.id::text) || ': ' || v_est.label,
          v_apply,
          false,
          COALESCE(v_actor, v_fe.created_by)
        );
        v_seq := v_seq + 1;
      END IF;

      v_remaining := v_remaining - v_apply;
      v_total_applied := v_total_applied + v_apply;
      IF NOT (v_est.id = ANY(v_touched)) THEN
        v_touched := array_append(v_touched, v_est.id);
      END IF;

      SELECT COALESCE(SUM(allocated_amount), 0) INTO v_new_settled
        FROM public.import_cost_estimate_allocations
       WHERE estimate_id = v_est.id AND is_active = true;

      UPDATE public.import_container_cost_estimates
         SET settled_amount = LEAST(amount, v_new_settled),
             settled_expense_id = v_fe.id,
             settled_voucher_number = v_fe.voucher_number,
             settled_at = now(),
             accounting_status = CASE
               WHEN LEAST(amount, v_new_settled) + COALESCE(released_unused_amount, 0) >= amount THEN 'settled'
               ELSE 'accrued_approved'
             END
       WHERE id = v_est.id;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'expense_id', p_expense_id,
    'eligible', v_eligible,
    'amount_settled', v_total_applied,
    'unsettled_remainder', v_remaining,
    'touched_estimates', COALESCE(array_length(v_touched, 1), 0)
  );
END;
$function$;

DO $$ DECLARE n integer; BEGIN SELECT count(*) INTO n FROM estimate_deploy_pool_baseline b WHERE b.pool IS DISTINCT FROM public.calculate_container_landed_cost_pool(b.id); IF n > 0 THEN RAISE EXCEPTION 'Unexpected historical pool change on % containers; deployment rolled back', n; END IF; END $$;