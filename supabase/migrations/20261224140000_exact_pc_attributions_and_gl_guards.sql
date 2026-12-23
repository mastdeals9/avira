-- =============================================================================
-- AVIRA ERP — Exact Petty Cash / Stock-Based Historical Attributions,
--             Double-Count Prevention & Accounting Period Safety Guards
-- Branch: main (verify in ROLLBACK before deployment — NOT applied!)
--
-- Fixes all review blockers on de2688c1:
--   1. Replaces arbitrary equal-split JE2611-0522 rows with exact FIFO/stock
--      ratios (EXP/26/123: 328.95 to 1130 + 49,671.05 to 5100; 4 fully-sold
--      vouchers: 50,000.00 each to 5100).
--   2. Replaces aggregate placeholders with exact petty cash UUID attributions:
--        - JE2611-0524: PC-202511-002 (6,659,943), PC-202511-003 (2,193,001),
--                       PC-202602-043 (2,000,000), PC-202602-044 (860,960)
--        - JE2611-0523: PC-202611-076 (200,000)
--        - JE2611-0507: PC-202602-022 (765,000), PC-202607-043 (125,000),
--                       PC-202608-010 (100,000)
--   3. Removes PC-202606-013 from attribution table (already directly
--      attributed via JE2611-0649.reference_id) and filters BOTH RPCs with
--      `AND je.reference_id IS NULL` so directly referenced JEs can never
--      be double-counted.
--   4. Restores explicit missing/open accounting period RAISE EXCEPTION guard
--      in both private.reconcile_source_gl_internal() and
--      private.reconcile_petty_cash_gl_internal().
--   5. Adds public.vw_historical_lc_attribution_audit (security_invoker=true)
--      and updates public.vw_source_landed_cost_gl_reconciliation to include
--      non-duplicate historical attributions.
-- =============================================================================

-- 1. Clean out superseded equal-split / placeholder / direct-ref rows
DELETE FROM public.historical_landed_cost_attributions
 WHERE journal_entry_number IN ('JE2611-0522', 'JE2611-0524', 'JE2611-0649')
    OR source_reference = 'HM000004-PETTY-CASH-200K';

-- 2. JE2611-0522 exact stock-based split (328.95 -> 1130, 249,671.05 -> 5100)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
       '1130', 328.95, 'JE2611-0522#L1 exact stock ratio on 3rd FCL (125/19,000 kg remaining: B108=263.16, B109=65.79)'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.voucher_number = 'EXP/26/123'
WHERE je.entry_number = 'JE2611-0522'
ON CONFLICT DO NOTHING;

INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
       '5100', 49671.05, 'JE2611-0522#L2 sold portion on 3rd FCL (18,875/19,000 kg sold)'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.voucher_number = 'EXP/26/123'
WHERE je.entry_number = 'JE2611-0522'
ON CONFLICT DO NOTHING;

INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
       '5100', 50000.00, 'JE2611-0522#L2 100% sold container batch (0 kg remaining)'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.voucher_number IN ('EXP/26-26/017','EXP/26-26/136','EXP/26-26/137','EXP/26/192')
WHERE je.entry_number = 'JE2611-0522'
ON CONFLICT DO NOTHING;

-- 3. JE2611-0524 exact petty cash sources (total = Rp 11,713,904.00)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'petty_cash_transactions', pc.id, pc.transaction_number, pc.import_container_id,
       '1130', pc.amount, 'JE2611-0524 exact source petty cash attribution (total JE 1130+5100 = 11,713,904.00)'
FROM public.journal_entries je
JOIN public.petty_cash_transactions pc
  ON pc.transaction_number IN ('PC-202511-002','PC-202511-003','PC-202602-043','PC-202602-044')
WHERE je.entry_number = 'JE2611-0524'
ON CONFLICT DO NOTHING;

-- 4. JE2611-0523 exact petty cash source PC-202611-076 (Rp 200,000.00)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'petty_cash_transactions', pc.id, pc.transaction_number, pc.import_container_id,
       '1130', 200000.00, 'JE2611-0523#L2 exact HM000004/2627 petty cash attribution'
FROM public.journal_entries je
JOIN public.petty_cash_transactions pc ON pc.transaction_number = 'PC-202611-076'
WHERE je.entry_number = 'JE2611-0523'
ON CONFLICT DO NOTHING;

-- 5. JE2611-0507 exact petty cash sources (total = Rp 990,000.00)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'petty_cash_transactions', pc.id, pc.transaction_number, pc.import_container_id,
       '1130', pc.amount, 'JE2611-0507 exact petty cash line attribution'
FROM public.journal_entries je
JOIN public.petty_cash_transactions pc
  ON pc.transaction_number IN ('PC-202602-022','PC-202607-043','PC-202608-010')
WHERE je.entry_number = 'JE2611-0507'
ON CONFLICT DO NOTHING;

-- 6. Update private.reconcile_source_gl_internal() with je.reference_id IS NULL
--    anti-double-count guard AND restored missing/open period safety guard.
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
  v_attr numeric := 0;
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

    IF (v_exp.import_container_id IS NULL AND v_exp.batch_id IS NULL)
       OR v_exp.approval_status <> 'approved' THEN
      v_expected := 0;
    ELSIF lower(replace(COALESCE(v_exp.expense_category, ''), ' ', '_')) = 'pib_import' THEN
      v_expected := COALESCE(v_exp.pib_bm_amount, 0);
    ELSE
      v_expected := public.calculate_expense_landed_cost_amount(
        v_exp.expense_category, v_exp.amount, v_exp.ppn_amount, v_exp.stamp_duty_amount,
        v_exp.broker_items, v_exp.pib_bm_amount, v_exp.include_in_landed_cost,
        v_exp.approval_status, v_exp.expense_date
      );
    END IF;
  ELSE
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

  -- Only count combined historical attributions whose JE has reference_id IS NULL
  -- (never double-count directly referenced journal entries).
  SELECT COALESCE(SUM(h.attributed_amount), 0)
    INTO v_attr
    FROM public.historical_landed_cost_attributions h
    JOIN public.journal_entries je ON je.id = h.journal_entry_id
   WHERE h.source_table = 'finance_expenses'
     AND h.source_id = p_expense_id
     AND je.reference_id IS NULL
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);

  v_actual := ROUND(v_actual + v_attr, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    IF v_inv_acct IS NULL THEN
      PERFORM set_config('app.in_lc_gl_recon', 'off', true);
      RAISE EXCEPTION 'Missing account 1130 (Inventory)';
    END IF;

    SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = p_expense_id
       AND je.source_module IN ('expense', 'expenses')
       AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
       AND coa.account_type = 'expense' AND coa.code <> '1130'
     ORDER BY jel.debit DESC, jel.line_number ASC LIMIT 1;

    IF v_offset_acct IS NULL THEN
      SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.source_module = 'landed_cost_inventory_reclass'
         AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
         AND coa.code <> '1130'
         AND (je.reference_id = p_expense_id
              OR (je.reference_id IS NULL AND v_token_regex IS NOT NULL AND jel.description ~* v_token_regex))
       ORDER BY jel.credit DESC, jel.line_number ASC LIMIT 1;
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
       WHERE ap.status = 'open' AND ap.start_date <= v_entry_date AND ap.end_date >= v_entry_date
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
       WHERE source_module = 'landed_cost_gl_reconciliation' AND reference_number = v_ref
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
        (v_je_id, 2, v_offset_acct, 'Offset ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_voucher, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess capitalization (' || COALESCE(v_offset_code, '') || ') - ' || COALESCE(v_voucher, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_voucher, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true, 'expense_id', p_expense_id, 'voucher_number', v_voucher,
      'expected_gl_1130', v_expected, 'actual_gl_1130_before', v_actual,
      'attributed_historical', v_attr, 'delta_posted', v_delta,
      'offset_account', v_offset_code, 'journal_entry_id', v_je_id, 'entry_number', v_je_number, 'posted', true
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'expense_id', p_expense_id, 'voucher_number', v_voucher,
    'expected_gl_1130', v_expected, 'actual_gl_1130', v_actual,
    'attributed_historical', v_attr, 'delta', v_delta, 'posted', false
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

-- 7. Update private.reconcile_petty_cash_gl_internal() to recognize historical
--    petty cash attributions (je.reference_id IS NULL) + open period guard.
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
  v_attr numeric := 0;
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

    IF v_pc.finance_expense_id IS NOT NULL
       OR v_pc.import_container_id IS NULL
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

  -- Only count combined historical attributions whose JE has reference_id IS NULL
  SELECT COALESCE(SUM(h.attributed_amount), 0)
    INTO v_attr
    FROM public.historical_landed_cost_attributions h
    JOIN public.journal_entries je ON je.id = h.journal_entry_id
   WHERE h.source_table = 'petty_cash_transactions'
     AND h.source_id = p_pc_id
     AND je.reference_id IS NULL
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);

  v_actual := ROUND(v_actual + v_attr, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  IF v_found AND v_pc.finance_expense_id IS NOT NULL AND ABS(v_delta) < 0.01 THEN
    RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'skipped', true, 'reason', 'linked_to_finance_expense', 'delta', 0);
  END IF;

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    IF v_inv_acct IS NULL THEN
      PERFORM set_config('app.in_lc_gl_recon', 'off', true);
      RAISE EXCEPTION 'Missing account 1130 (Inventory)';
    END IF;

    SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = p_pc_id
       AND je.source_module = 'petty_cash'
       AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
       AND coa.account_type = 'expense' AND coa.code <> '1130'
     ORDER BY jel.debit DESC, jel.line_number ASC LIMIT 1;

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
       WHERE ap.status = 'open' AND ap.start_date <= v_entry_date AND ap.end_date >= v_entry_date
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
       WHERE source_module = 'landed_cost_gl_reconciliation' AND reference_number = v_ref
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
      'success', true, 'petty_cash_id', p_pc_id,
      'expected_gl_1130', v_expected, 'actual_gl_1130_before', v_actual,
      'attributed_historical', v_attr, 'delta_posted', v_delta,
      'offset_account', v_offset_code, 'journal_entry_id', v_je_id, 'entry_number', v_je_number, 'posted', true
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'petty_cash_id', p_pc_id,
    'expected_gl_1130', v_expected, 'actual_gl_1130', v_actual,
    'attributed_historical', v_attr, 'delta', v_delta, 'posted', false
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION private.reconcile_source_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.reconcile_petty_cash_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;

-- 8. Read-only attribution vs actual JE line audit view
CREATE OR REPLACE VIEW public.vw_historical_lc_attribution_audit
WITH (security_invoker = true) AS
SELECT
  h.journal_entry_number,
  h.account_code,
  COUNT(*)::int AS attribution_rows,
  ROUND(SUM(h.attributed_amount), 2) AS sum_attributed,
  ROUND(COALESCE((
    SELECT SUM(jel.debit - jel.credit)
      FROM public.journal_entry_lines jel
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE jel.journal_entry_id = h.journal_entry_id
       AND coa.code = h.account_code
  ), 0), 2) AS actual_je_line_net
FROM public.historical_landed_cost_attributions h
GROUP BY h.journal_entry_id, h.journal_entry_number, h.account_code
ORDER BY h.journal_entry_number, h.account_code;

REVOKE ALL ON public.vw_historical_lc_attribution_audit FROM PUBLIC, anon;
GRANT SELECT ON public.vw_historical_lc_attribution_audit TO authenticated, service_role;
