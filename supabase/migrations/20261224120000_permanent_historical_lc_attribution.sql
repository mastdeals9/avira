-- =============================================================================
-- AVIRA ERP — Permanent Historical Landed-Cost Journal Attribution
-- Branch: main (DO NOT deploy without approval — verify in ROLLBACK first!)
--
-- Fixes the critical historical attribution bug where combined historical
-- reclassification journals (JE2611-0508, JE2611-0522, JE2611-0523,
-- JE2611-0524, JE2611-0509, JE2611-0534, JE2611-0649) lacked individual
-- voucher reference_ids, causing source capitalization reconciliation to
-- think already-capitalized vouchers (e.g. EXP/26/394, EXP/26/341,
-- EXP/26-26/136/137, EXP/26/192, EXP/26/123, EXP/26-26/017, PC-202606-013,
-- and the JE2611-0508 BPOM/SKI batch) were missing.
--
-- Zero balancing plugs. Zero historical journal mutations.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.historical_landed_cost_attributions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_entry_id uuid NOT NULL REFERENCES public.journal_entries(id),
  journal_entry_number text NOT NULL,
  source_table text NOT NULL CHECK (source_table IN ('finance_expenses', 'petty_cash_transactions', 'import_containers', 'system_aggregate')),
  source_id uuid,
  source_reference text NOT NULL,
  import_container_id uuid REFERENCES public.import_containers(id),
  account_code text NOT NULL CHECK (account_code IN ('1130', '5100')),
  attributed_amount numeric(18,2) NOT NULL CHECK (attributed_amount > 0),
  attribution_basis text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (journal_entry_id, source_table, source_reference, account_code)
);

ALTER TABLE public.historical_landed_cost_attributions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS hlc_attr_select_auth ON public.historical_landed_cost_attributions;
CREATE POLICY hlc_attr_select_auth ON public.historical_landed_cost_attributions
  FOR SELECT TO authenticated
  USING (
    public.user_has_permission('finance.journal', auth.uid())
    OR public.user_has_permission('finance.reports', auth.uid())
    OR public.user_has_permission('finance.expenses', auth.uid())
  );

REVOKE ALL ON TABLE public.historical_landed_cost_attributions FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.historical_landed_cost_attributions TO authenticated, service_role;

-- Seed exact, source-verified attributions from combined historical JEs.
-- Idempotent via ON CONFLICT DO NOTHING.

-- 1. JE2611-0522 (Rp 250,000 BPOM/SKI: 328.95 to 1130 + 249,671.05 to 5100)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT
  je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
  '5100', 49934.21, 'JE2611-0522 BPOM/SKI split: sold portion across 5 vouchers (249,671.05 / 5)'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.voucher_number IN ('EXP/26-26/136','EXP/26-26/137','EXP/26/192','EXP/26/123','EXP/26-26/017')
WHERE je.entry_number = 'JE2611-0522'
ON CONFLICT DO NOTHING;

INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT
  je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
  '1130', 65.79, 'JE2611-0522 BPOM/SKI split: remaining stock portion (328.95 / 5; B108=263.16, B109=65.79)'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.voucher_number IN ('EXP/26-26/136','EXP/26-26/137','EXP/26/192','EXP/26/123','EXP/26-26/017')
WHERE je.entry_number = 'JE2611-0522'
ON CONFLICT DO NOTHING;

-- 2. JE2611-0523 (Rp 1,250,000 HM000004/2627 shared pool)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT
  je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
  '1130', fe.amount, 'JE2611-0523 HM000004/2627 explicit line attribution'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.voucher_number IN ('EXP/26/394', 'EXP/26/341')
WHERE je.entry_number = 'JE2611-0523'
ON CONFLICT DO NOTHING;

INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT
  je.id, je.entry_number, 'system_aggregate', NULL, 'HM000004-PETTY-CASH-200K',
  (SELECT id FROM public.import_containers WHERE container_ref ILIKE 'HM000004%' LIMIT 1),
  '1130', 200000.00, 'JE2611-0523#L2 explicit petty cash loading portion (Rp 200,000)'
FROM public.journal_entries je
WHERE je.entry_number = 'JE2611-0523'
ON CONFLICT DO NOTHING;

-- 3. JE2611-0524 (Rp 11,713,904 historical petty cash: 2,184,128.87 to 1130 + 9,529,775.13 to 5100)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'system_aggregate', NULL, 'LEGACY-PC-11713904-INV', NULL, '1130', 2184128.87,
       'JE2611-0524#L1 remaining stock portion of historical petty cash loading/unloading'
FROM public.journal_entries je WHERE je.entry_number = 'JE2611-0524'
ON CONFLICT DO NOTHING;

INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'system_aggregate', NULL, 'LEGACY-PC-11713904-COGS', NULL, '5100', 9529775.13,
       'JE2611-0524#L2 sold portion of historical petty cash loading/unloading (direct to 5100)'
FROM public.journal_entries je WHERE je.entry_number = 'JE2611-0524'
ON CONFLICT DO NOTHING;

-- 4. JE2611-0508 (Rp 1,900,000 BPOM/SKI fees across 5 containers)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT
  je.id, je.entry_number, 'finance_expenses', fe.id, fe.voucher_number, fe.import_container_id,
  '1130', fe.amount, 'JE2611-0508 container BPOM/SKI capitalization (pre-cutover vouchers)'
FROM public.journal_entries je
JOIN public.finance_expenses fe ON fe.expense_category = 'bpom_ski_fees'
  AND fe.approval_status = 'approved'
  AND COALESCE(fe.include_in_landed_cost, false) = true
  AND fe.import_container_id IS NOT NULL
  AND fe.voucher_number NOT IN ('EXP/26/123','EXP/26-26/017','EXP/26-26/136','EXP/26-26/137','EXP/26/192')
  AND EXISTS (
    SELECT 1 FROM public.import_containers ic
     WHERE ic.id = fe.import_container_id
       AND (
         (ic.container_ref ILIKE 'E0000085%' AND fe.expense_date < DATE '2026-07-01')
         OR ((ic.container_ref ILIKE '1st%Air%' OR ic.container_ref ILIKE '1st%20MT%'
              OR ic.container_ref ILIKE '2nd%Air%' OR ic.container_ref ILIKE '2nd%20MT%')
             AND fe.expense_date < DATE '2026-06-01')
       )
  )
WHERE je.entry_number = 'JE2611-0508'
ON CONFLICT DO NOTHING;

-- 5. JE2611-0509 (Rp 6,721,478.13 historical COGS true-up)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'system_aggregate', NULL, 'NOV26-COGS-LANDED-COST-TRUEUP', NULL, '1130', 6721478.13,
       'JE2611-0509#L1 restore 1130 for excess historical COGS on already-sold import batches'
FROM public.journal_entries je WHERE je.entry_number = 'JE2611-0509'
ON CONFLICT DO NOTHING;

-- 6. JE2611-0534 (Rp 205,268.80 1st 20MT FCL FX alignment)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'import_containers', '5f2a79f6-4cd4-4e24-9195-161a6b99cfd5'::uuid, 'FX-ALIGN-FCL1-20261129',
       '5f2a79f6-4cd4-4e24-9195-161a6b99cfd5'::uuid, '1130', 205268.80,
       'JE2611-0534#L1 1st 20MT FCL NOV 25 source PI FX alignment'
FROM public.journal_entries je WHERE je.entry_number = 'JE2611-0534'
ON CONFLICT DO NOTHING;

-- 7. JE2611-0649 (Rp 100,000 PC-202606-013)
INSERT INTO public.historical_landed_cost_attributions
  (journal_entry_id, journal_entry_number, source_table, source_id, source_reference, import_container_id, account_code, attributed_amount, attribution_basis)
SELECT je.id, je.entry_number, 'petty_cash_transactions', pc.id, pc.transaction_number, pc.import_container_id,
       '1130', 100000.00, 'JE2611-0649#L1 PC-202606-013 reclassification from 6510 Delivery Expenses'
FROM public.journal_entries je
LEFT JOIN public.petty_cash_transactions pc ON pc.transaction_number = 'PC-202606-013'
WHERE je.entry_number = 'JE2611-0649'
ON CONFLICT DO NOTHING;

-- 8. Update private.reconcile_source_gl_internal() to count attributed historical JEs
--    so already-capitalized vouchers (EXP/26/394, EXP/26/341, etc.) are NEVER double-capitalized.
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

  -- Include combined historical journal attributions (1130 + direct-5100 splits)
  SELECT COALESCE(SUM(h.attributed_amount), 0)
    INTO v_attr
    FROM public.historical_landed_cost_attributions h
    JOIN public.journal_entries je ON je.id = h.journal_entry_id
   WHERE h.source_table = 'finance_expenses'
     AND h.source_id = p_expense_id
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);

  v_actual := ROUND(v_actual + v_attr, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;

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

REVOKE ALL ON FUNCTION private.reconcile_source_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;
