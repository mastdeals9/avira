-- =============================================================================
-- AVIRA ERP — Exact JE2611-0524 Per-Source / Per-Account Attribution Split,
--             Per-Journal/Per-Account Validation & View Integration
-- Branch: main (verify in ROLLBACK before deployment — NOT applied!)
--
-- Fixes remaining review items on b5b73891:
--   1. Splits JE2611-0524 across individual petty cash sources AND exact
--      accounts: 1130 = Rp 2,184,128.87 | 5100 = Rp 9,529,775.13
--      (PC-202602-044 / 2nd Air shipment has 0 remaining stock -> 100% 5100;
--       remaining 3 containers split proportionally to live stock value ratio).
--   2. Enforces per-journal, per-account attribution validation on
--      JE2611-0508, JE2611-0509, JE2611-0522, JE2611-0523, JE2611-0524, JE2611-0534.
--   3. Updates public.vw_source_landed_cost_gl_reconciliation (security_invoker)
--      to include non-duplicate historical_landed_cost_attributions.
-- =============================================================================

-- 1. Replace JE2611-0524 1130-only rows with exact per-source / per-account split
DELETE FROM public.historical_landed_cost_attributions
 WHERE journal_entry_number = 'JE2611-0524';

INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'petty_cash_transactions', pc.id, pc.transaction_number, pc.import_container_id,
       v.acct, v.amt, v.basis
FROM public.journal_entries je
JOIN (VALUES
  ('PC-202511-002', '1130',  884424.94::numeric(18,2), 'JE2611-0524#L1 remaining stock share (1st 20MT FCL NOV 25, proportional to stock value)'),
  ('PC-202511-002', '5100', 5775518.06::numeric(18,2), 'JE2611-0524#L2 sold COGS share (1st 20MT FCL NOV 25)'),
  ('PC-202511-003', '1130',  514782.43::numeric(18,2), 'JE2611-0524#L1 remaining stock share (1st Air Shipment, proportional to stock value)'),
  ('PC-202511-003', '5100', 1678218.57::numeric(18,2), 'JE2611-0524#L2 sold COGS share (1st Air Shipment)'),
  ('PC-202602-043', '1130',  784921.50::numeric(18,2), 'JE2611-0524#L1 remaining stock share (2nd FCL 20MT FEB26, proportional to stock value)'),
  ('PC-202602-043', '5100', 1215078.50::numeric(18,2), 'JE2611-0524#L2 sold COGS share (2nd FCL 20MT FEB26)'),
  ('PC-202602-044', '5100',  860960.00::numeric(18,2), 'JE2611-0524#L2 100% sold container (2nd Air shipment, 0 remaining stock)')
) AS v(tx_num, acct, amt, basis) ON true
JOIN public.petty_cash_transactions pc ON pc.transaction_number = v.tx_num
WHERE je.entry_number = 'JE2611-0524'
ON CONFLICT DO NOTHING;

-- 2. Enforce exact per-journal, per-account totals (except partial-line JE2611-0507)
DO $$
DECLARE
  v_bad record;
BEGIN
  FOR v_bad IN
    SELECT h.journal_entry_number, h.account_code,
           ROUND(SUM(h.attributed_amount), 2) AS sum_attr,
           ROUND(COALESCE((
             SELECT SUM(jel.debit - jel.credit)
               FROM public.journal_entry_lines jel
               JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
              WHERE jel.journal_entry_id = h.journal_entry_id
                AND coa.code = h.account_code
           ), 0), 2) AS actual_net
      FROM public.historical_landed_cost_attributions h
     WHERE h.journal_entry_number IN ('JE2611-0508','JE2611-0509','JE2611-0522','JE2611-0523','JE2611-0524','JE2611-0534')
     GROUP BY h.journal_entry_id, h.journal_entry_number, h.account_code
    HAVING ABS(ROUND(SUM(h.attributed_amount), 2) - ROUND(COALESCE((
             SELECT SUM(jel.debit - jel.credit)
               FROM public.journal_entry_lines jel
               JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
              WHERE jel.journal_entry_id = h.journal_entry_id
                AND coa.code = h.account_code
           ), 0), 2)) >= 0.01
  LOOP
    RAISE EXCEPTION 'Historical attribution mismatch for % account %: attributed % vs actual JE line %',
      v_bad.journal_entry_number, v_bad.account_code, v_bad.sum_attr, v_bad.actual_net;
  END LOOP;
END;
$$;

-- 3. Update audit view with explicit match flag
DROP VIEW IF EXISTS public.vw_historical_lc_attribution_audit;
CREATE VIEW public.vw_historical_lc_attribution_audit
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
  ), 0), 2) AS actual_je_line_net,
  (h.journal_entry_number = 'JE2611-0507'
    OR ABS(ROUND(SUM(h.attributed_amount), 2) - ROUND(COALESCE((
      SELECT SUM(jel.debit - jel.credit)
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
       WHERE jel.journal_entry_id = h.journal_entry_id
         AND coa.code = h.account_code
    ), 0), 2)) < 0.01) AS is_exact_match
FROM public.historical_landed_cost_attributions h
GROUP BY h.journal_entry_id, h.journal_entry_number, h.account_code
ORDER BY h.journal_entry_number, h.account_code;

REVOKE ALL ON public.vw_historical_lc_attribution_audit FROM PUBLIC, anon;
GRANT SELECT ON public.vw_historical_lc_attribution_audit TO authenticated, service_role;

-- 4. Actually update vw_source_landed_cost_gl_reconciliation to recognize
--    non-duplicate historical_landed_cost_attributions (je.reference_id IS NULL).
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
attr_hist AS (
  SELECT
    h.source_id AS expense_id,
    COALESCE(SUM(h.attributed_amount), 0)::numeric(18,2) AS attributed_historical
  FROM public.historical_landed_cost_attributions h
  JOIN public.journal_entries je ON je.id = h.journal_entry_id
  WHERE h.source_table = 'finance_expenses'
    AND je.reference_id IS NULL
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY h.source_id
),
reclass_lines AS (
  SELECT
    je.reference_id,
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
      WHEN (fe.import_container_id IS NULL AND fe.batch_id IS NULL) OR fe.approval_status <> 'approved' THEN 0
      WHEN lower(replace(COALESCE(fe.expense_category, ''), ' ', '_')) = 'pib_import'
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
    COALESCE(rj.recon_1130, 0)::numeric(18,2) AS recon_1130,
    COALESCE(ah.attributed_historical, 0)::numeric(18,2) AS attributed_historical
  FROM public.finance_expenses fe
  LEFT JOIN public.import_containers ic ON ic.id = fe.import_container_id
  LEFT JOIN exp_je ej ON ej.expense_id = fe.id
  LEFT JOIN recon_je rj ON rj.expense_id = fe.id
  LEFT JOIN attr_hist ah ON ah.expense_id = fe.id
  WHERE fe.import_container_id IS NOT NULL
     OR fe.batch_id IS NOT NULL
     OR COALESCE(ej.primary_1130, 0) <> 0
     OR COALESCE(rj.recon_1130, 0) <> 0
     OR COALESCE(ah.attributed_historical, 0) <> 0
)
SELECT
  m.*,
  (m.primary_1130 + m.reclass_1130 + m.recon_1130 + m.attributed_historical)::numeric(18,2) AS total_gl_1130,
  (m.expected_gl_1130 - (m.primary_1130 + m.reclass_1130 + m.recon_1130 + m.attributed_historical))::numeric(18,2) AS variance_expected_minus_gl,
  (m.primary_1130 > 0 AND m.reclass_1130 > 0) AS has_duplicate_reclass,
  (m.import_container_id IS NOT NULL
    AND m.approval_status = 'approved'
    AND m.expected_gl_1130 > 0
    AND (m.primary_1130 + m.reclass_1130 + m.recon_1130 + m.attributed_historical) = 0) AS is_missing_gl_cap
FROM matched m;

REVOKE ALL ON public.vw_source_landed_cost_gl_reconciliation FROM PUBLIC, anon;
GRANT SELECT ON public.vw_source_landed_cost_gl_reconciliation TO authenticated, service_role;

-- 5. Fix delete-reversal idempotency: when a deleted source has reference_id IS NULL
--    on its landed_cost_gl_reconciliation JE, still match it by v_base_ref so
--    re-running reconcile_*_gl_internal() never posts a duplicate reversal.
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
  v_base_ref := COALESCE(v_voucher, p_expense_id::text) || '-LC-GL-RECON';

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
       OR (je.reference_id IS NULL
           AND je.source_module = 'landed_cost_gl_reconciliation'
           AND (je.reference_number = v_base_ref
                OR (starts_with(je.reference_number, v_base_ref || '-')
                    AND substr(je.reference_number, length(v_base_ref) + 2) ~ '^[0-9]+$')))
       OR (je.source_module = 'landed_cost_inventory_reclass'
           AND (je.reference_id = p_expense_id
                OR (je.reference_id IS NULL AND v_token_regex IS NOT NULL AND jel.description ~* v_token_regex)))
     );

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
  v_base_ref := COALESCE(v_tx_num, p_pc_id::text) || '-LC-GL-RECON';

  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
    INTO v_actual
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
   WHERE je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND (
       (je.reference_id = p_pc_id AND je.source_module IN ('petty_cash', 'petty_cash_landed_cost_reclass', 'landed_cost_gl_reconciliation'))
       OR (je.reference_id IS NULL
           AND je.source_module = 'landed_cost_gl_reconciliation'
           AND (je.reference_number = v_base_ref
                OR (starts_with(je.reference_number, v_base_ref || '-')
                    AND substr(je.reference_number, length(v_base_ref) + 2) ~ '^[0-9]+$')))
     );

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
