-- =============================================================================
-- AVIRA ERP — Harden Auto GL Capitalization Auth & Complete Lifecycle Coverage
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Fixes all review items on 2f8d507e:
--   1. Removes SECURITY DEFINER current_user bypass and spoofable GUC bypass.
--      Uses actual signature user_has_permission(p_permission_key, p_user_id)
--      with existing ERP finance keys ('action.finance.vouchers.post',
--      'action.finance.expenses.edit'), which enforce user_profiles.is_active.
--   2. Isolates internal trigger execution in private.* (revoked from PUBLIC,
--      anon, authenticated).
--   3. Reconciles GL 1130 on:
--        - Source expense / petty cash DELETE
--        - Direct batch-linked expenses without a container
--        - Standalone petty cash subsequently linked to a finance_expense
--          (reverses standalone PC capitalization to prevent double counting)
--        - Unlinking that petty cash from the finance_expense again
--   4. Fires post-posting reconciliation trigger on public.journal_entries
--      so reconciliation always runs after primary JE posting completes.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS private;

-- 1. Internal expense GL capitalization reconciliation (trigger-only)
CREATE OR REPLACE FUNCTION private.reconcile_source_gl_internal(
  p_expense_id uuid,
  p_post_adjustments boolean DEFAULT false,
  p_deleted_voucher text DEFAULT NULL,
  p_deleted_date date DEFAULT NULL,
  p_deleted_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%ROWTYPE;
  v_found boolean := false;
  v_voucher text;
  v_eff_date date;
  v_actor uuid;
  v_expected numeric := 0;
  v_actual numeric := 0;
  v_delta numeric := 0;
  v_inv_acct uuid;
  v_offset_acct uuid;
  v_offset_code text;
  v_period_id uuid;
  v_period_status text;
  v_entry_date date;
  v_je_id uuid;
  v_je_number text;
  v_base_ref text;
  v_ref text;
  v_counter integer := 2;
  v_token_regex text;
BEGIN
  IF current_setting('app.in_lc_gl_recon', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 're-entrant');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reconcile_lc_gl:' || p_expense_id::text));

  SELECT * INTO v_exp FROM public.finance_expenses WHERE id = p_expense_id;
  v_found := FOUND;

  IF v_found THEN
    v_voucher := v_exp.voucher_number;
    v_eff_date := v_exp.expense_date;
    v_actor := COALESCE(auth.uid(), v_exp.created_by);

    -- Direct container OR direct batch-linked expense
    IF (v_exp.import_container_id IS NULL AND v_exp.batch_id IS NULL)
       OR v_exp.approval_status <> 'approved' THEN
      v_expected := 0;
    ELSIF lower(replace(COALESCE(v_exp.expense_category, ''), ' ', '_')) = 'pib_import' THEN
      v_expected := COALESCE(v_exp.pib_bm_amount, 0);
    ELSE
      v_expected := public.calculate_expense_landed_cost_amount(
        v_exp.expense_category,
        v_exp.amount,
        v_exp.ppn_amount,
        v_exp.stamp_duty_amount,
        v_exp.broker_items,
        v_exp.pib_bm_amount,
        v_exp.include_in_landed_cost,
        v_exp.approval_status,
        v_exp.expense_date
      );
    END IF;
  ELSE
    -- Deleted source expense: expected GL 1130 capitalization is 0
    v_voucher := COALESCE(p_deleted_voucher, p_expense_id::text);
    v_eff_date := COALESCE(p_deleted_date, CURRENT_DATE);
    v_actor := COALESCE(auth.uid(), p_deleted_by);
    v_expected := 0;
  END IF;
  v_expected := ROUND(COALESCE(v_expected, 0), 2);

  IF v_voucher IS NOT NULL AND v_voucher <> '' THEN
    v_token_regex := '(^|[^A-Za-z0-9/_-])'
      || regexp_replace(v_voucher, '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
      || '($|[^A-Za-z0-9/_-])';
  END IF;

  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
    INTO v_actual
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
   WHERE je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND (
       (je.reference_id = p_expense_id AND je.source_module IN ('expense', 'expenses', 'landed_cost_gl_reconciliation'))
       OR (je.source_module = 'landed_cost_inventory_reclass'
           AND (je.reference_id = p_expense_id
                OR (je.reference_id IS NULL AND v_token_regex IS NOT NULL AND jel.description ~* v_token_regex)))
     );
  v_actual := ROUND(v_actual, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    IF v_inv_acct IS NULL THEN
      PERFORM set_config('app.in_lc_gl_recon', 'off', true);
      RAISE EXCEPTION 'Missing account 1130 (Inventory)';
    END IF;

    -- Resolve original expense/reclass offset account
    SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = p_expense_id
       AND je.source_module IN ('expense', 'expenses')
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND coa.account_type = 'expense'
       AND coa.code <> '1130'
     ORDER BY jel.debit DESC, jel.line_number ASC
     LIMIT 1;

    IF v_offset_acct IS NULL THEN
      SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.source_module = 'landed_cost_inventory_reclass'
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false)
         AND coa.code <> '1130'
         AND (je.reference_id = p_expense_id
              OR (je.reference_id IS NULL AND v_token_regex IS NOT NULL AND jel.description ~* v_token_regex))
       ORDER BY jel.credit DESC, jel.line_number ASC
       LIMIT 1;
    END IF;

    IF v_offset_acct IS NULL THEN
      SELECT id, code INTO v_offset_acct, v_offset_code FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1;
    END IF;

    SELECT ap.id, ap.status INTO v_period_id, v_period_status
      FROM public.accounting_periods ap
     WHERE ap.start_date <= v_eff_date AND ap.end_date >= v_eff_date
     ORDER BY ap.start_date DESC LIMIT 1;

    IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
      v_entry_date := v_eff_date;
    ELSE
      v_entry_date := CURRENT_DATE;
      SELECT ap.id INTO v_period_id
        FROM public.accounting_periods ap
       WHERE ap.status = 'open'
         AND ap.start_date <= v_entry_date
         AND ap.end_date >= v_entry_date
       ORDER BY ap.start_date DESC LIMIT 1;
      IF v_period_id IS NULL THEN
        PERFORM set_config('app.in_lc_gl_recon', 'off', true);
        RAISE EXCEPTION 'No open accounting period for landed-cost GL reconciliation of %', v_voucher
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_base_ref := COALESCE(v_voucher, p_expense_id::text) || '-LC-GL-RECON';
    v_ref := v_base_ref;
    WHILE EXISTS (
      SELECT 1 FROM public.journal_entries
       WHERE source_module = 'landed_cost_gl_reconciliation'
         AND reference_number = v_ref
    ) LOOP
      v_ref := v_base_ref || '-' || v_counter;
      v_counter := v_counter + 1;
    END LOOP;

    v_je_number := public.next_journal_entry_number();
    INSERT INTO public.journal_entries (
      entry_number, entry_date, period_id, source_module, reference_id, reference_number,
      description, total_debit, total_credit, is_posted, posted_by, created_by
    ) VALUES (
      v_je_number, v_entry_date, v_period_id, 'landed_cost_gl_reconciliation',
      CASE WHEN v_found THEN p_expense_id ELSE NULL END, v_ref,
      'Source-based landed-cost GL reconciliation: ' || COALESCE(v_voucher, p_expense_id::text),
      ABS(v_delta), ABS(v_delta), true, v_actor, v_actor
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize landed cost delta - ' || COALESCE(v_voucher, ''), v_delta, 0),
        (v_je_id, 2, v_offset_acct, 'Offset account ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_voucher, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess capitalization (' || COALESCE(v_offset_code, '') || ') - ' || COALESCE(v_voucher, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_voucher, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true,
      'expense_id', p_expense_id,
      'voucher_number', v_voucher,
      'expected_gl_1130', v_expected,
      'actual_gl_1130_before', v_actual,
      'delta_posted', v_delta,
      'offset_account', v_offset_code,
      'journal_entry_id', v_je_id,
      'entry_number', v_je_number,
      'posted', true
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'expense_id', p_expense_id,
    'voucher_number', v_voucher,
    'expected_gl_1130', v_expected,
    'actual_gl_1130', v_actual,
    'delta', v_delta,
    'posted', false
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION private.reconcile_source_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;

-- 2. Internal petty cash GL capitalization reconciliation (trigger-only)
CREATE OR REPLACE FUNCTION private.reconcile_petty_cash_gl_internal(
  p_pc_id uuid,
  p_post_adjustments boolean DEFAULT false,
  p_deleted_number text DEFAULT NULL,
  p_deleted_date date DEFAULT NULL,
  p_deleted_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_pc public.petty_cash_transactions%ROWTYPE;
  v_found boolean := false;
  v_tx_num text;
  v_eff_date date;
  v_actor uuid;
  v_expected numeric := 0;
  v_actual numeric := 0;
  v_delta numeric := 0;
  v_inv_acct uuid;
  v_offset_acct uuid;
  v_offset_code text;
  v_period_id uuid;
  v_period_status text;
  v_entry_date date;
  v_je_id uuid;
  v_je_number text;
  v_base_ref text;
  v_ref text;
  v_counter integer := 2;
BEGIN
  IF current_setting('app.in_lc_gl_recon', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 're-entrant');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reconcile_pc_lc_gl:' || p_pc_id::text));

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_pc_id;
  v_found := FOUND;

  IF v_found THEN
    v_tx_num := v_pc.transaction_number;
    v_eff_date := v_pc.transaction_date;
    v_actor := COALESCE(auth.uid(), v_pc.created_by);

    -- Linked to a finance_expense: expected standalone GL 1130 is 0 (reverses prior standalone cap if newly linked!)
    IF v_pc.finance_expense_id IS NOT NULL THEN
      v_expected := 0;
    ELSIF v_pc.import_container_id IS NULL
       OR v_pc.approval_status <> 'approved'
       OR COALESCE(v_pc.transaction_type, 'expense') <> 'expense' THEN
      v_expected := 0;
    ELSE
      v_expected := public.calculate_expense_landed_cost_amount(
        v_pc.expense_category, v_pc.amount, 0, 0, NULL, 0,
        v_pc.include_in_landed_cost, v_pc.approval_status, v_pc.transaction_date
      );
    END IF;
  ELSE
    -- Deleted petty cash row: expected GL 1130 capitalization is 0
    v_tx_num := COALESCE(p_deleted_number, p_pc_id::text);
    v_eff_date := COALESCE(p_deleted_date, CURRENT_DATE);
    v_actor := COALESCE(auth.uid(), p_deleted_by);
    v_expected := 0;
  END IF;
  v_expected := ROUND(COALESCE(v_expected, 0), 2);

  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
    INTO v_actual
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
   WHERE je.reference_id = p_pc_id
     AND je.source_module IN ('petty_cash', 'petty_cash_landed_cost_reclass', 'landed_cost_gl_reconciliation')
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);
  v_actual := ROUND(v_actual, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  -- If linked and no standalone GL 1130 exists to reverse, report cleanly as skipped
  IF v_found AND v_pc.finance_expense_id IS NOT NULL AND ABS(v_delta) < 0.01 THEN
    RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'skipped', true, 'reason', 'linked_to_finance_expense', 'delta', 0);
  END IF;

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = p_pc_id
       AND je.source_module = 'petty_cash'
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND coa.account_type = 'expense'
       AND coa.code <> '1130'
     ORDER BY jel.debit DESC, jel.line_number ASC
     LIMIT 1;

    IF v_offset_acct IS NULL THEN
      SELECT id, code INTO v_offset_acct, v_offset_code FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1;
    END IF;

    SELECT ap.id, ap.status INTO v_period_id, v_period_status
      FROM public.accounting_periods ap
     WHERE ap.start_date <= v_eff_date AND ap.end_date >= v_eff_date
     ORDER BY ap.start_date DESC LIMIT 1;

    IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
      v_entry_date := v_eff_date;
    ELSE
      v_entry_date := CURRENT_DATE;
      SELECT ap.id INTO v_period_id
        FROM public.accounting_periods ap
       WHERE ap.status = 'open'
         AND ap.start_date <= v_entry_date
         AND ap.end_date >= v_entry_date
       ORDER BY ap.start_date DESC LIMIT 1;
      IF v_period_id IS NULL THEN
        PERFORM set_config('app.in_lc_gl_recon', 'off', true);
        RAISE EXCEPTION 'No open accounting period for petty cash GL reconciliation of %', v_tx_num
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_base_ref := COALESCE(v_tx_num, p_pc_id::text) || '-LC-GL-RECON';
    v_ref := v_base_ref;
    WHILE EXISTS (
      SELECT 1 FROM public.journal_entries
       WHERE source_module = 'landed_cost_gl_reconciliation'
         AND reference_number = v_ref
    ) LOOP
      v_ref := v_base_ref || '-' || v_counter;
      v_counter := v_counter + 1;
    END LOOP;

    v_je_number := public.next_journal_entry_number();
    INSERT INTO public.journal_entries (
      entry_number, entry_date, period_id, source_module, reference_id, reference_number,
      description, total_debit, total_credit, is_posted, posted_by, created_by
    ) VALUES (
      v_je_number, v_entry_date, v_period_id, 'landed_cost_gl_reconciliation',
      CASE WHEN v_found THEN p_pc_id ELSE NULL END, v_ref,
      'Petty cash landed-cost GL reconciliation: ' || COALESCE(v_tx_num, p_pc_id::text),
      ABS(v_delta), ABS(v_delta), true, v_actor, v_actor
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize petty cash landed cost - ' || COALESCE(v_tx_num, ''), v_delta, 0),
        (v_je_id, 2, v_offset_acct, 'Offset ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_tx_num, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess petty cash capitalization - ' || COALESCE(v_tx_num, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_tx_num, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true,
      'petty_cash_id', p_pc_id,
      'expected_gl_1130', v_expected,
      'actual_gl_1130_before', v_actual,
      'delta_posted', v_delta,
      'offset_account', v_offset_code,
      'journal_entry_id', v_je_id,
      'entry_number', v_je_number,
      'posted', true
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'expected_gl_1130', v_expected, 'actual_gl_1130', v_actual, 'delta', v_delta, 'posted', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION private.reconcile_petty_cash_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;

-- 3. Public RPCs: strict authorization (NO current_user bypass, NO GUC bypass)
CREATE OR REPLACE FUNCTION public.reconcile_source_landed_cost_capitalization(
  p_expense_id uuid,
  p_post_adjustments boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
    END IF;
    IF p_post_adjustments AND NOT (
      public.user_has_permission('action.finance.vouchers.post', auth.uid())
      OR public.user_has_permission('action.finance.expenses.edit', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance posting permission required to reconcile GL capitalization'
        USING ERRCODE = '42501';
    END IF;
    IF NOT p_post_adjustments AND NOT (
      public.user_has_permission('finance.expenses', auth.uid())
      OR public.user_has_permission('finance.journal', auth.uid())
      OR public.user_has_permission('action.finance.expenses.view', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance view permission required'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN private.reconcile_source_gl_internal(p_expense_id, p_post_adjustments);
END;
$function$;

CREATE OR REPLACE FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(
  p_pc_id uuid,
  p_post_adjustments boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
    END IF;
    IF p_post_adjustments AND NOT (
      public.user_has_permission('action.finance.vouchers.post', auth.uid())
      OR public.user_has_permission('action.finance.expenses.edit', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance posting permission required to reconcile petty cash capitalization'
        USING ERRCODE = '42501';
    END IF;
    IF NOT p_post_adjustments AND NOT (
      public.user_has_permission('finance.petty_cash', auth.uid())
      OR public.user_has_permission('finance.journal', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: petty cash view permission required'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN private.reconcile_petty_cash_gl_internal(p_pc_id, p_post_adjustments);
END;
$function$;

REVOKE ALL ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;

-- 4. Trigger integration calling private.* (covers INSERT, UPDATE, DELETE,
--    direct batch-linked expenses, and PC linking/unlinking)
CREATE OR REPLACE FUNCTION public.trigger_recalc_batches_on_expense_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_relevant_change boolean := false;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.approval_status <> 'approved' THEN
      RETURN NEW;
    END IF;
    v_relevant_change := (NEW.import_container_id IS NOT NULL OR NEW.batch_id IS NOT NULL);
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.approval_status <> 'approved' THEN
      RETURN OLD;
    END IF;
    v_relevant_change := (OLD.import_container_id IS NOT NULL OR OLD.batch_id IS NOT NULL);
  ELSE
    v_relevant_change := (
      NEW.import_container_id IS DISTINCT FROM OLD.import_container_id
      OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
      OR NEW.expense_category IS DISTINCT FROM OLD.expense_category
      OR NEW.amount IS DISTINCT FROM OLD.amount
      OR NEW.ppn_amount IS DISTINCT FROM OLD.ppn_amount
      OR NEW.stamp_duty_amount IS DISTINCT FROM OLD.stamp_duty_amount
      OR NEW.broker_items IS DISTINCT FROM OLD.broker_items
      OR NEW.pib_bm_amount IS DISTINCT FROM OLD.pib_bm_amount
      OR NEW.include_in_landed_cost IS DISTINCT FROM OLD.include_in_landed_cost
      OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
      OR NEW.expense_date IS DISTINCT FROM OLD.expense_date
    );
  END IF;

  IF NOT v_relevant_change THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(NEW.import_container_id);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.import_container_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.import_container_id IS DISTINCT FROM NEW.import_container_id) THEN
    PERFORM public.reallocate_container_costs(OLD.import_container_id);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.batch_id IS NOT NULL THEN
    PERFORM public.recalculate_batch_landed_cost(NEW.batch_id);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.batch_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.batch_id IS DISTINCT FROM NEW.batch_id) THEN
    PERFORM public.recalculate_batch_landed_cost(OLD.batch_id);
  END IF;

  -- Internal GL capitalization sync (including DELETE and direct batch-linked)
  IF TG_OP = 'DELETE' THEN
    PERFORM private.reconcile_source_gl_internal(OLD.id, true, OLD.voucher_number, OLD.expense_date, OLD.created_by);
  ELSIF EXISTS (
    SELECT 1 FROM public.journal_entries je
     WHERE je.reference_id = NEW.id
       AND je.source_module IN ('expense', 'expenses', 'landed_cost_gl_reconciliation')
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
  ) THEN
    PERFORM private.reconcile_source_gl_internal(NEW.id, true);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

CREATE OR REPLACE FUNCTION public.trigger_recalc_batches_on_petty_cash_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_relevant_change boolean := false;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.approval_status <> 'approved' THEN
      RETURN NEW;
    END IF;
    v_relevant_change := (NEW.import_container_id IS NOT NULL);
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.approval_status <> 'approved' THEN
      RETURN OLD;
    END IF;
    v_relevant_change := (OLD.import_container_id IS NOT NULL);
  ELSE
    v_relevant_change := (
      NEW.import_container_id IS DISTINCT FROM OLD.import_container_id
      OR NEW.expense_category IS DISTINCT FROM OLD.expense_category
      OR NEW.transaction_type IS DISTINCT FROM OLD.transaction_type
      OR NEW.amount IS DISTINCT FROM OLD.amount
      OR NEW.include_in_landed_cost IS DISTINCT FROM OLD.include_in_landed_cost
      OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
      OR NEW.transaction_date IS DISTINCT FROM OLD.transaction_date
      OR NEW.finance_expense_id IS DISTINCT FROM OLD.finance_expense_id
    );
  END IF;

  IF NOT v_relevant_change THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(NEW.import_container_id);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.import_container_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.import_container_id IS DISTINCT FROM NEW.import_container_id) THEN
    PERFORM public.reallocate_container_costs(OLD.import_container_id);
  END IF;

  -- Internal GL sync covers DELETE, newly linked (reverses standalone cap),
  -- unlinked (re-capitalizes standalone), and standalone approved rows.
  IF TG_OP = 'DELETE' THEN
    PERFORM private.reconcile_petty_cash_gl_internal(OLD.id, true, OLD.transaction_number, OLD.transaction_date, OLD.created_by);
  ELSE
    PERFORM private.reconcile_petty_cash_gl_internal(NEW.id, true);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

-- 5. Post-primary-JE trigger so reconciliation always runs AFTER primary JE posting
CREATE OR REPLACE FUNCTION private.trg_reconcile_lc_after_je_post()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF current_setting('app.in_lc_gl_recon', true) = 'on'
     OR current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.is_posted = true
     AND NOT COALESCE(NEW.is_reversed, false)
     AND NOT COALESCE(NEW.is_cancelled, false)
     AND NEW.reference_id IS NOT NULL THEN
    IF NEW.source_module IN ('expense', 'expenses') THEN
      PERFORM private.reconcile_source_gl_internal(NEW.reference_id, true);
    ELSIF NEW.source_module = 'petty_cash' THEN
      PERFORM private.reconcile_petty_cash_gl_internal(NEW.reference_id, true);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.trg_reconcile_lc_after_je_post() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reconcile_lc_after_je_post ON public.journal_entries;
CREATE TRIGGER trg_reconcile_lc_after_je_post
  AFTER INSERT OR UPDATE OF is_posted, is_reversed, is_cancelled ON public.journal_entries
  FOR EACH ROW
  WHEN (NEW.source_module IN ('expense', 'expenses', 'petty_cash'))
  EXECUTE FUNCTION private.trg_reconcile_lc_after_je_post();
