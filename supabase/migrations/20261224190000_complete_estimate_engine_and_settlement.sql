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
WHERE ic.id = '672bfb26-b64e-4ee0-a5b6-a2cee71659b2'::uuid
  AND COALESCE(ic.other_import_costs, 0) > 0
  AND NOT EXISTS (
    SELECT 1 FROM public.import_container_cost_estimates existing
     WHERE existing.container_id = ic.id
       AND existing.is_migrated_legacy_other = true
  );
