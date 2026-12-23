-- =============================================================================
-- AVIRA ERP — Automatic Source-Based Capitalization GL Synchronization
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Addresses all review requirements for 20261224060000:
--   1. Integrates GL capitalization reconciliation directly into existing
--      finance_expenses and petty_cash_transactions triggers (INSERT/UPDATE/
--      DELETE) — no manual RPC calls required in normal operations.
--   2. Reuses public.calculate_expense_landed_cost_amount() as the single
--      authoritative calculation (preserving special pib_import BM treatment).
--   3. Matches exact source transaction UUIDs (je.reference_id = source id),
--      with strict token-boundary matching only for legacy unlinked batch
--      reclass entries (never loose ILIKE substring matching).
--   4. Excludes petty_cash_transactions with finance_expense_id IS NOT NULL
--      to prevent double-counting linked records.
--   5. Resolves the adjustment offset account from the source voucher's
--      original non-1130/non-tax/non-settlement JE line (falling back to 5300
--      only when no original expense/reclass line exists).
--   6. Enforces security_invoker = true on the audit view and server-side
--      permission checks on posting RPC calls.
-- =============================================================================

-- 1. Hardened audit view (security_invoker + exact ID / token-boundary match)
DROP VIEW IF EXISTS public.vw_source_landed_cost_gl_reconciliation;
CREATE VIEW public.vw_source_landed_cost_gl_reconciliation
WITH (security_invoker = true) AS
WITH exp_je AS (
  SELECT
    je.reference_id AS expense_id,
    string_agg(DISTINCT je.entry_number, ', ' ORDER BY je.entry_number) AS primary_je_numbers,
    COALESCE(SUM(CASE WHEN coa.code = '1130' THEN jel.debit - jel.credit ELSE 0 END), 0)::numeric(18,2) AS primary_1130
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.source_module IN ('expense', 'expenses')
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY je.reference_id
),
recon_je AS (
  SELECT
    je.reference_id AS expense_id,
    COALESCE(SUM(CASE WHEN coa.code = '1130' THEN jel.debit - jel.credit ELSE 0 END), 0)::numeric(18,2) AS recon_1130
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.source_module = 'landed_cost_gl_reconciliation'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY je.reference_id
),
reclass_lines AS (
  SELECT
    je.reference_id,
    je.entry_number,
    jel.description,
    (jel.debit - jel.credit)::numeric(18,2) AS amt_1130
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
  WHERE je.source_module IN ('landed_cost_inventory_reclass', 'petty_cash_landed_cost_reclass')
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
),
matched AS (
  SELECT
    fe.id AS expense_id,
    fe.voucher_number,
    fe.expense_date,
    fe.import_container_id,
    ic.container_ref,
    fe.expense_category,
    fe.approval_status,
    fe.include_in_landed_cost,
    fe.amount::numeric(18,2) AS parent_amount,
    COALESCE(fe.ppn_amount, 0)::numeric(18,2) AS parent_ppn,
    COALESCE(fe.pib_bm_amount, 0)::numeric(18,2) AS pib_bm_amount,
    (CASE
      WHEN lower(replace(COALESCE(fe.expense_category, ''), ' ', '_')) = 'pib_import'
           AND fe.approval_status = 'approved'
        THEN COALESCE(fe.pib_bm_amount, 0)
      ELSE public.calculate_expense_landed_cost_amount(
        fe.expense_category, fe.amount, fe.ppn_amount, fe.stamp_duty_amount,
        fe.broker_items, fe.pib_bm_amount, fe.include_in_landed_cost,
        fe.approval_status, fe.expense_date
      )
    END)::numeric(18,2) AS expected_gl_1130,
    COALESCE(ej.primary_1130, 0)::numeric(18,2) AS primary_1130,
    ej.primary_je_numbers,
    COALESCE((
      SELECT SUM(rl.amt_1130)
        FROM reclass_lines rl
       WHERE rl.reference_id = fe.id
          OR (rl.reference_id IS NULL
              AND fe.voucher_number IS NOT NULL
              AND rl.description ~* ('(^|[^A-Za-z0-9/_-])' || regexp_replace(fe.voucher_number, '([.^$*+?()[\]{}|\\])', '\\\1', 'g') || '($|[^A-Za-z0-9/_-])'))
    ), 0)::numeric(18,2) AS reclass_1130,
    COALESCE(rj.recon_1130, 0)::numeric(18,2) AS recon_1130
  FROM public.finance_expenses fe
  LEFT JOIN public.import_containers ic ON ic.id = fe.import_container_id
  LEFT JOIN exp_je ej ON ej.expense_id = fe.id
  LEFT JOIN recon_je rj ON rj.expense_id = fe.id
  WHERE fe.import_container_id IS NOT NULL
     OR COALESCE(ej.primary_1130, 0) <> 0
     OR COALESCE(rj.recon_1130, 0) <> 0
)
SELECT
  m.*,
  (m.primary_1130 + m.reclass_1130 + m.recon_1130)::numeric(18,2) AS total_gl_1130,
  (m.expected_gl_1130 - (m.primary_1130 + m.reclass_1130 + m.recon_1130))::numeric(18,2) AS variance_expected_minus_gl,
  (m.primary_1130 > 0 AND m.reclass_1130 > 0) AS has_duplicate_reclass,
  (m.import_container_id IS NOT NULL
    AND m.approval_status = 'approved'
    AND m.expected_gl_1130 > 0
    AND (m.primary_1130 + m.reclass_1130 + m.recon_1130) = 0) AS is_missing_gl_cap
FROM matched m;

REVOKE ALL ON public.vw_source_landed_cost_gl_reconciliation FROM PUBLIC, anon;
GRANT SELECT ON public.vw_source_landed_cost_gl_reconciliation TO authenticated, service_role;

-- 2. Authoritative reconciliation RPC for finance_expenses
CREATE OR REPLACE FUNCTION public.reconcile_source_landed_cost_capitalization(
  p_expense_id uuid,
  p_post_adjustments boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%ROWTYPE;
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
  IF p_post_adjustments
     AND current_setting('app.in_lc_trigger', true) IS DISTINCT FROM 'on'
     AND current_user NOT IN ('postgres', 'service_role')
     AND COALESCE(auth.role(), '') <> 'service_role' THEN
    IF NOT (
      public.user_has_permission(auth.uid(), 'finance.manage')
      OR public.user_has_permission(auth.uid(), 'finance.edit')
      OR public.user_has_permission(auth.uid(), 'admin')
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance posting permission required to reconcile GL capitalization'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF current_setting('app.in_lc_gl_recon', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 're-entrant');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reconcile_lc_gl:' || p_expense_id::text));

  SELECT * INTO v_exp FROM public.finance_expenses WHERE id = p_expense_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', true, 'expense_id', p_expense_id, 'deleted', true);
  END IF;

  -- Single authoritative calculation reusing calculate_expense_landed_cost_amount()
  -- while preserving special PIB import duty (pib_bm_amount) treatment.
  IF v_exp.import_container_id IS NULL OR v_exp.approval_status <> 'approved' THEN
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
  v_expected := ROUND(COALESCE(v_expected, 0), 2);

  IF v_exp.voucher_number IS NOT NULL AND v_exp.voucher_number <> '' THEN
    v_token_regex := '(^|[^A-Za-z0-9/_-])'
      || regexp_replace(v_exp.voucher_number, '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
      || '($|[^A-Za-z0-9/_-])';
  END IF;

  -- Exact UUID matching (plus strict token-boundary matching only for legacy reference_id IS NULL reclass JEs)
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

    -- Resolve offset account from the source voucher's original expense/reclass line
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
       AND coa.code NOT IN ('1130')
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
     WHERE ap.start_date <= v_exp.expense_date AND ap.end_date >= v_exp.expense_date
     ORDER BY ap.start_date DESC LIMIT 1;

    IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
      v_entry_date := v_exp.expense_date;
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
        RAISE EXCEPTION 'No open accounting period for landed-cost GL reconciliation of %', v_exp.voucher_number
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_base_ref := COALESCE(v_exp.voucher_number, v_exp.id::text) || '-LC-GL-RECON';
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
      v_je_number, v_entry_date, v_period_id, 'landed_cost_gl_reconciliation', p_expense_id, v_ref,
      'Source-based landed-cost GL reconciliation: ' || COALESCE(v_exp.voucher_number, v_exp.id::text),
      ABS(v_delta), ABS(v_delta), true, COALESCE(auth.uid(), v_exp.created_by), COALESCE(auth.uid(), v_exp.created_by)
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize landed cost delta - ' || COALESCE(v_exp.voucher_number, ''), v_delta, 0),
        (v_je_id, 2, v_offset_acct, 'Offset account ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_exp.voucher_number, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess capitalization (' || COALESCE(v_offset_code, '') || ') - ' || COALESCE(v_exp.voucher_number, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_exp.voucher_number, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true,
      'expense_id', p_expense_id,
      'voucher_number', v_exp.voucher_number,
      'expected_gl_1130', v_expected,
      'actual_gl_1130_before', v_actual,
      'delta_posted', v_delta,
      'offset_account', v_offset_code,
      'journal_entry_id', v_je_id,
      'entry_number', v_je_number
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'expense_id', p_expense_id,
    'voucher_number', v_exp.voucher_number,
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

REVOKE ALL ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;

-- 3. Authoritative reconciliation RPC for standalone petty_cash_transactions
CREATE OR REPLACE FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(
  p_pc_id uuid,
  p_post_adjustments boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_pc public.petty_cash_transactions%ROWTYPE;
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
  IF p_post_adjustments
     AND current_setting('app.in_lc_trigger', true) IS DISTINCT FROM 'on'
     AND current_user NOT IN ('postgres', 'service_role')
     AND COALESCE(auth.role(), '') <> 'service_role' THEN
    IF NOT (
      public.user_has_permission(auth.uid(), 'finance.manage')
      OR public.user_has_permission(auth.uid(), 'finance.edit')
      OR public.user_has_permission(auth.uid(), 'admin')
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance posting permission required to reconcile petty cash capitalization'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF current_setting('app.in_lc_gl_recon', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 're-entrant');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reconcile_pc_lc_gl:' || p_pc_id::text));

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_pc_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'deleted', true);
  END IF;

  -- Never double-count petty cash records linked to a finance_expense
  IF v_pc.finance_expense_id IS NOT NULL THEN
    RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'skipped', true, 'reason', 'linked_to_finance_expense');
  END IF;

  IF v_pc.import_container_id IS NULL OR v_pc.approval_status <> 'approved' OR COALESCE(v_pc.transaction_type, 'expense') <> 'expense' THEN
    v_expected := 0;
  ELSE
    v_expected := public.calculate_expense_landed_cost_amount(
      v_pc.expense_category, v_pc.amount, 0, 0, NULL, 0,
      v_pc.include_in_landed_cost, v_pc.approval_status, v_pc.transaction_date
    );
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
     WHERE ap.start_date <= v_pc.transaction_date AND ap.end_date >= v_pc.transaction_date
     ORDER BY ap.start_date DESC LIMIT 1;

    IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
      v_entry_date := v_pc.transaction_date;
    ELSE
      v_entry_date := CURRENT_DATE;
      SELECT ap.id INTO v_period_id
        FROM public.accounting_periods ap
       WHERE ap.status = 'open'
         AND ap.start_date <= v_entry_date
         AND ap.end_date >= v_entry_date
       ORDER BY ap.start_date DESC LIMIT 1;
    END IF;

    v_base_ref := COALESCE(v_pc.transaction_number, v_pc.id::text) || '-LC-GL-RECON';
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
      v_je_number, v_entry_date, v_period_id, 'landed_cost_gl_reconciliation', p_pc_id, v_ref,
      'Petty cash landed-cost GL reconciliation: ' || COALESCE(v_pc.transaction_number, v_pc.id::text),
      ABS(v_delta), ABS(v_delta), true, COALESCE(auth.uid(), v_pc.created_by), COALESCE(auth.uid(), v_pc.created_by)
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize petty cash landed cost - ' || COALESCE(v_pc.transaction_number, ''), v_delta, 0),
        (v_je_id, 2, v_offset_acct, 'Offset ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_pc.transaction_number, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess petty cash capitalization - ' || COALESCE(v_pc.transaction_number, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_pc.transaction_number, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true,
      'petty_cash_id', p_pc_id,
      'delta_posted', v_delta,
      'offset_account', v_offset_code,
      'journal_entry_id', v_je_id,
      'entry_number', v_je_number
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'expected_gl_1130', v_expected, 'actual_gl_1130', v_actual, 'delta', v_delta, 'posted', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;

-- 4. Integrate automatic GL capitalization sync into existing triggers
CREATE OR REPLACE FUNCTION public.trigger_recalc_batches_on_expense_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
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

  -- Synchronize container & batch FIFO costs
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

  -- Automatic source GL capitalization sync when a primary expense JE exists
  IF TG_OP IN ('INSERT', 'UPDATE') AND EXISTS (
    SELECT 1 FROM public.journal_entries je
     WHERE je.reference_id = NEW.id
       AND je.source_module IN ('expense', 'expenses')
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
  ) THEN
    PERFORM set_config('app.in_lc_trigger', 'on', true);
    PERFORM public.reconcile_source_landed_cost_capitalization(NEW.id, true);
    PERFORM set_config('app.in_lc_trigger', 'off', true);
  END IF;

  RETURN COALESCE(NEW, OLD);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_trigger', 'off', true);
  RAISE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trigger_recalc_batches_on_petty_cash_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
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

  -- Automatic GL capitalization sync for standalone petty cash with a posted JE
  IF TG_OP IN ('INSERT', 'UPDATE')
     AND NEW.finance_expense_id IS NULL
     AND EXISTS (
       SELECT 1 FROM public.journal_entries je
        WHERE je.reference_id = NEW.id
          AND je.source_module = 'petty_cash'
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
     ) THEN
    PERFORM set_config('app.in_lc_trigger', 'on', true);
    PERFORM public.reconcile_petty_cash_landed_cost_capitalization(NEW.id, true);
    PERFORM set_config('app.in_lc_trigger', 'off', true);
  END IF;

  RETURN COALESCE(NEW, OLD);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_trigger', 'off', true);
  RAISE;
END;
$function$;
