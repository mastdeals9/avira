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
 WHERE container_id = '672bfb26-b64e-4ee0-a5b6-a2cee71659b2'::uuid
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
  IF NOT v_active OR NOT (v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)) THEN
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
  IF NOT v_active OR NOT (v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)) THEN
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
  IF NOT v_active OR NOT (v_role IN ('admin', 'manager', 'accounts') OR public.user_has_permission('module.finance', v_uid)) THEN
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
