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
  IF NOT v_active OR NOT (v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)) THEN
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
  IF NOT v_active OR NOT (v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)) THEN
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
