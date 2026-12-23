-- =============================================================================
-- AVIRA ERP — Permanent Source-Based Landed-Cost Capitalization Reconciliation
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- 1. Provides read-only audit view public.vw_source_landed_cost_gl_reconciliation
--    comparing every approved container-linked finance_expenses voucher against
--    its primary expense JE(s) and any landed_cost_inventory_reclass /
--    landed_cost_gl_reconciliation JEs touching GL 1130.
-- 2. Provides idempotent RPC public.reconcile_source_landed_cost_capitalization
--    so future cost edits can reconcile GL 1130 vs 5300 Freight In alongside
--    FIFO recalculation without ever creating duplicate capitalization journals.
-- =============================================================================

CREATE OR REPLACE VIEW public.vw_source_landed_cost_gl_reconciliation AS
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
)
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
  COALESCE(ej.primary_1130, 0)::numeric(18,2) AS primary_1130,
  ej.primary_je_numbers,
  COALESCE((
    SELECT SUM(rl.amt_1130)
      FROM reclass_lines rl
     WHERE rl.description ILIKE '%' || fe.voucher_number || '%'
  ), 0)::numeric(18,2) AS reclass_1130,
  COALESCE(rj.recon_1130, 0)::numeric(18,2) AS recon_1130,
  (COALESCE(ej.primary_1130, 0)
    + COALESCE((
        SELECT SUM(rl.amt_1130)
          FROM reclass_lines rl
         WHERE rl.description ILIKE '%' || fe.voucher_number || '%'
      ), 0)
    + COALESCE(rj.recon_1130, 0))::numeric(18,2) AS total_gl_1130,
  (COALESCE(ej.primary_1130, 0) > 0 AND EXISTS (
    SELECT 1 FROM reclass_lines rl
     WHERE rl.description ILIKE '%' || fe.voucher_number || '%'
       AND rl.amt_1130 > 0
  )) AS has_duplicate_reclass,
  (fe.import_container_id IS NOT NULL
    AND fe.approval_status = 'approved'
    AND COALESCE(fe.include_in_landed_cost, true) = true
    AND fe.expense_category <> 'bpom_ski_fees'
    AND (COALESCE(ej.primary_1130, 0)
      + COALESCE((
          SELECT SUM(rl.amt_1130)
            FROM reclass_lines rl
           WHERE rl.description ILIKE '%' || fe.voucher_number || '%'
        ), 0)
      + COALESCE(rj.recon_1130, 0)) = 0) AS is_missing_gl_cap
FROM public.finance_expenses fe
LEFT JOIN public.import_containers ic ON ic.id = fe.import_container_id
LEFT JOIN exp_je ej ON ej.expense_id = fe.id
LEFT JOIN recon_je rj ON rj.expense_id = fe.id
WHERE fe.import_container_id IS NOT NULL
   OR COALESCE(ej.primary_1130, 0) <> 0
   OR COALESCE(rj.recon_1130, 0) <> 0;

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
  v_item jsonb;
  v_item_amt numeric;
  v_item_dpp numeric;
  v_item_ppn numeric;
  v_inv_acct uuid;
  v_freight_acct uuid;
  v_period_id uuid;
  v_period_status text;
  v_entry_date date;
  v_je_id uuid;
  v_je_number text;
  v_base_ref text;
  v_ref text;
  v_counter integer := 2;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('reconcile_lc_gl:' || p_expense_id::text));

  SELECT * INTO v_exp FROM public.finance_expenses WHERE id = p_expense_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Expense voucher not found');
  END IF;

  -- Compute expected landed-cost GL 1130 capitalization from authoritative source voucher
  IF v_exp.approval_status = 'approved'
     AND v_exp.import_container_id IS NOT NULL
     AND (v_exp.expense_category = 'pib_import' OR COALESCE(v_exp.include_in_landed_cost, true) = true) THEN
    IF v_exp.expense_category = 'pib_import' THEN
      v_expected := COALESCE(v_exp.pib_bm_amount, 0);
    ELSIF v_exp.expense_category = 'import_broker' THEN
      v_expected := GREATEST(COALESCE(v_exp.amount, 0) - COALESCE(v_exp.ppn_amount, 0), 0);
      IF v_exp.broker_items IS NOT NULL AND jsonb_typeof(v_exp.broker_items) = 'array' THEN
        FOR v_item IN SELECT * FROM jsonb_array_elements(v_exp.broker_items) LOOP
          v_item_amt := COALESCE((v_item->>'amount')::numeric, 0);
          v_item_dpp := COALESCE((v_item->>'dpp_amount')::numeric, 0);
          v_item_ppn := COALESCE((v_item->>'ppn_amount')::numeric, 0);
          -- Use commercial net-of-PPN amount (not DPP Nilai Lain tax base)
          v_expected := v_expected + GREATEST(v_item_amt - v_item_ppn, 0);
        END LOOP;
      END IF;
    ELSE
      v_expected := COALESCE(v_exp.amount, 0);
    END IF;
  END IF;
  v_expected := ROUND(v_expected, 2);

  -- Sum all active posted GL 1130 postings attributable to this source voucher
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
       OR (je.source_module IN ('landed_cost_inventory_reclass', 'petty_cash_landed_cost_reclass')
           AND jel.description ILIKE '%' || v_exp.voucher_number || '%')
     );
  v_actual := ROUND(v_actual, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    SELECT id INTO v_freight_acct FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1;
    IF v_inv_acct IS NULL OR v_freight_acct IS NULL THEN
      RAISE EXCEPTION 'Missing account 1130 (Inventory) or 5300 (Freight In)';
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
        RAISE EXCEPTION 'No open accounting period for landed-cost GL reconciliation of %', v_exp.voucher_number
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_base_ref := v_exp.voucher_number || '-LC-GL-RECON';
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
      'Source-based landed-cost GL reconciliation: ' || v_exp.voucher_number,
      ABS(v_delta), ABS(v_delta), true, COALESCE(auth.uid(), v_exp.created_by), COALESCE(auth.uid(), v_exp.created_by)
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize landed cost delta - ' || v_exp.voucher_number, v_delta, 0),
        (v_je_id, 2, v_freight_acct, 'Offset freight/landed cost - ' || v_exp.voucher_number, 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_freight_acct, 'Reverse excess landed cost capitalization - ' || v_exp.voucher_number, ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || v_exp.voucher_number, 0, ABS(v_delta));
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'expense_id', p_expense_id,
      'voucher_number', v_exp.voucher_number,
      'expected_gl_1130', v_expected,
      'actual_gl_1130_before', v_actual,
      'delta_posted', v_delta,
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
END;
$function$;

REVOKE ALL ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;
