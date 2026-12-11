-- Master Financial System Completion:
-- 1. Part 2F: Unified bank matching resolution across matched_entry_id, matched_expense_id, matched_payment_id, and bank_statement_allocations
-- 2. Part 4/5/9: Fix finance_expenses unpaid formula and enrich get_accounting_subledger_reconciliation with AR 1120, Tax 1150/1155/2131, P&L, and Balance Sheet
-- 3. Part 6: Align 1st 20MT FCL NOV 25 (9 FX-divergent layers) to source PI FX (E0000220=16743, E0000221=17167.20) with current-period 1130/5100 inventory delta

-- ============================================================================
-- 1. Part 2F: Unified bank statement match resolution helper
-- ============================================================================
CREATE OR REPLACE FUNCTION public.resolve_bank_line_matched_entries(p_bank_line_id uuid)
RETURNS TABLE(journal_entry_id uuid, source text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT DISTINCT x.journal_entry_id, x.source
  FROM (
    SELECT bsa.journal_entry_id, 'bank_statement_allocations'::text AS source
    FROM public.bank_statement_allocations bsa
    WHERE bsa.bank_statement_line_id = p_bank_line_id
      AND bsa.journal_entry_id IS NOT NULL

    UNION ALL

    SELECT bsl.matched_entry_id, 'matched_entry_id'::text AS source
    FROM public.bank_statement_lines bsl
    WHERE bsl.id = p_bank_line_id
      AND bsl.matched_entry_id IS NOT NULL

    UNION ALL

    SELECT je.id AS journal_entry_id, 'matched_expense_id'::text AS source
    FROM public.bank_statement_lines bsl
    JOIN public.journal_entries je
      ON je.source_module IN ('expense_payment', 'expense', 'expenses')
     AND je.reference_id = bsl.matched_expense_id
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
    WHERE bsl.id = p_bank_line_id
      AND bsl.matched_expense_id IS NOT NULL

    UNION ALL

    SELECT pv.journal_entry_id, 'matched_payment_id'::text AS source
    FROM public.bank_statement_lines bsl
    JOIN public.payment_vouchers pv ON pv.id = bsl.matched_payment_id
    WHERE bsl.id = p_bank_line_id
      AND bsl.matched_payment_id IS NOT NULL
      AND pv.journal_entry_id IS NOT NULL

    UNION ALL

    SELECT rv.journal_entry_id, 'matched_receipt_id'::text AS source
    FROM public.bank_statement_lines bsl
    JOIN public.receipt_vouchers rv ON rv.id = bsl.matched_receipt_id
    WHERE bsl.id = p_bank_line_id
      AND bsl.matched_receipt_id IS NOT NULL
      AND rv.journal_entry_id IS NOT NULL

    UNION ALL

    SELECT ft.journal_entry_id, 'matched_fund_transfer_id'::text AS source
    FROM public.bank_statement_lines bsl
    JOIN public.fund_transfers ft ON ft.id = bsl.matched_fund_transfer_id
    WHERE bsl.id = p_bank_line_id
      AND bsl.matched_fund_transfer_id IS NOT NULL
      AND ft.journal_entry_id IS NOT NULL
  ) x;
$$;

-- Backfill matched_entry_id ONLY for single-allocation confirmed lines where matched_entry_id is NULL
WITH single_alloc AS (
  SELECT bsa.bank_statement_line_id,
         MIN(bsa.journal_entry_id::text)::uuid AS je_id
  FROM public.bank_statement_allocations bsa
  JOIN public.bank_statement_lines bsl ON bsl.id = bsa.bank_statement_line_id
  WHERE bsl.matching_status = 'confirmed'
    AND bsl.matched_entry_id IS NULL
    AND bsa.journal_entry_id IS NOT NULL
  GROUP BY bsa.bank_statement_line_id
  HAVING COUNT(*) = 1
)
UPDATE public.bank_statement_lines bsl
SET matched_entry_id = sa.je_id
FROM single_alloc sa
WHERE bsl.id = sa.bank_statement_line_id
  AND bsl.matched_entry_id IS NULL;

-- ============================================================================
-- 2. Part 6: Align 1st 20MT FCL NOV 25 (9 FX-divergent layers) to source PI FX
-- ============================================================================
DO $$
DECLARE
  v_fcl1_id uuid := '5f2a79f6-4cd4-4e24-9195-161a6b99cfd5';
  v_inv_delta numeric := 0;
  v_je_id uuid;
  v_period_id uuid;
  v_coa_1130 uuid;
  v_coa_5100 uuid;
  v_entry_num text;
  v_maker_id uuid := '87d975a9-2a46-49a5-9014-f244d1140aba';
BEGIN
  SELECT COALESCE(ROUND(SUM(
    ((pbcl.quantity * pbcl.transaction_unit_cost * pi.exchange_rate) - (pbcl.quantity * pbcl.transaction_unit_cost * pbcl.exchange_rate))
    * (b.current_stock / NULLIF(pbcl.quantity, 0))
  ), 2), 0)
  INTO v_inv_delta
  FROM public.purchase_batch_cost_layers pbcl
  JOIN public.batches b ON b.id = pbcl.batch_id
  JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
  WHERE pbcl.import_container_id = v_fcl1_id
    AND pbcl.exchange_rate IS DISTINCT FROM pi.exchange_rate;

  IF ABS(v_inv_delta) > 0.01 THEN
    -- Update the 9 FX-divergent cost layers to exact PI exchange rate
    UPDATE public.purchase_batch_cost_layers pbcl
    SET exchange_rate = pi.exchange_rate,
        functional_unit_cost = ROUND(pbcl.transaction_unit_cost * pi.exchange_rate, 2),
        functional_total_cost = ROUND(pbcl.quantity * pbcl.transaction_unit_cost * pi.exchange_rate, 2),
        final_functional_unit_cost = ROUND(
          (pbcl.quantity * pbcl.transaction_unit_cost * pi.exchange_rate + COALESCE(pbcl.landed_cost_amount, 0))
          / NULLIF(pbcl.quantity, 0),
          8
        )
    FROM public.purchase_invoices pi
    WHERE pi.id = pbcl.purchase_invoice_id
      AND pbcl.import_container_id = v_fcl1_id
      AND pbcl.exchange_rate IS DISTINCT FROM pi.exchange_rate;

    -- Sync batches.cost_per_unit to updated final_functional_unit_cost
    UPDATE public.batches b
    SET cost_per_unit = ROUND(pbcl.final_functional_unit_cost, 2)
    FROM public.purchase_batch_cost_layers pbcl
    WHERE pbcl.batch_id = b.id
      AND pbcl.import_container_id = v_fcl1_id
      AND b.cost_per_unit IS DISTINCT FROM ROUND(pbcl.final_functional_unit_cost, 2);

    -- Post balanced current-period 1130 / 5100 adjustment if not already posted
    IF NOT EXISTS (
      SELECT 1 FROM public.journal_entries
      WHERE reference_number = 'FX-ALIGN-FCL1-20261129'
        AND is_posted = true
        AND NOT COALESCE(is_reversed, false)
    ) THEN
      SELECT id INTO v_coa_1130 FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
      SELECT id INTO v_coa_5100 FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1;
      SELECT id INTO v_period_id FROM public.accounting_periods
       WHERE DATE '2026-11-29' BETWEEN start_date AND end_date
       ORDER BY start_date DESC LIMIT 1;
      v_entry_num := public.next_journal_entry_number();

      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, is_reversed,
        posted_by, posted_at, created_by, transaction_currency, functional_currency, exchange_rate, amounts_are_functional
      ) VALUES (
        v_entry_num, DATE '2026-11-28', v_period_id, 'landed_cost_inventory_reclass', v_fcl1_id, 'FX-ALIGN-FCL1-20261129',
        '1st 20MT FCL NOV 25 source PI FX alignment (E0000220=16743, E0000221=17167.20) inventory delta',
        ABS(v_inv_delta), ABS(v_inv_delta), true, false,
        v_maker_id, now(), v_maker_id, 'IDR', 'IDR', 1, true
      ) RETURNING id INTO v_je_id;

      IF v_inv_delta > 0 THEN
        INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit, transaction_currency, transaction_debit, transaction_credit, functional_currency, exchange_rate)
        VALUES
          (v_je_id, 1, v_coa_1130, '1st 20MT FCL inventory FX alignment', v_inv_delta, 0, 'IDR', v_inv_delta, 0, 'IDR', 1),
          (v_je_id, 2, v_coa_5100, '1st 20MT FCL COGS true-up offset for inventory FX alignment', 0, v_inv_delta, 'IDR', 0, v_inv_delta, 'IDR', 1);
      ELSE
        INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit, transaction_currency, transaction_debit, transaction_credit, functional_currency, exchange_rate)
        VALUES
          (v_je_id, 1, v_coa_5100, '1st 20MT FCL COGS true-up offset for inventory FX alignment', ABS(v_inv_delta), 0, 'IDR', ABS(v_inv_delta), 0, 'IDR', 1),
          (v_je_id, 2, v_coa_1130, '1st 20MT FCL inventory FX alignment', 0, ABS(v_inv_delta), 'IDR', 0, ABS(v_inv_delta), 'IDR', 1);
      END IF;
    END IF;
  END IF;
END $$;

-- ============================================================================
-- 3. Part 4/5/9: Enrich get_accounting_subledger_reconciliation
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_accounting_subledger_reconciliation(p_as_of_date date DEFAULT CURRENT_DATE)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
WITH posted_lines AS (
  SELECT coa.code,
         coa.account_type,
         jel.debit,
         jel.credit
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date
),
tb AS (
  SELECT ROUND(COALESCE(SUM(debit), 0), 2) AS total_debit,
         ROUND(COALESCE(SUM(credit), 0), 2) AS total_credit
  FROM posted_lines
),
inv AS (
  SELECT * FROM public.get_inventory_valuation_as_of(p_as_of_date)
),
ap AS (
  SELECT ROUND(COALESCE((SELECT SUM(credit - debit) FROM posted_lines WHERE code = '2110'), 0), 2) AS gl_2110,
         ROUND(COALESCE((
           SELECT SUM(GREATEST((pi.total_amount - COALESCE(pi.paid_amount, 0)) * COALESCE(pi.exchange_rate, 1), 0))
           FROM public.purchase_invoices pi
           WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void')
             AND pi.invoice_date <= p_as_of_date
         ), 0), 2) AS pi_unpaid_idr,
         ROUND(COALESCE((
           SELECT SUM(GREATEST(COALESCE(NULLIF(fe.settlement_amount, 0), fe.amount - COALESCE(fe.pph_amount, 0)) - COALESCE(fe.paid_amount, 0), 0))
           FROM public.finance_expenses fe
           WHERE fe.approval_status IN ('approved', 'paid')
             AND fe.expense_date <= p_as_of_date
         ), 0), 2) AS exp_unpaid_idr
),
ar AS (
  SELECT ROUND(COALESCE((SELECT SUM(debit - credit) FROM posted_lines WHERE code = '1120'), 0), 2) AS gl_1120,
         ROUND(COALESCE((
           SELECT SUM(GREATEST(si.total_amount - COALESCE(si.paid_amount, 0), 0))
           FROM public.sales_invoices si
           WHERE COALESCE(si.payment_status, '') <> 'cancelled'
             AND si.invoice_date <= p_as_of_date
         ), 0), 2) AS si_open_ar
),
pc AS (
  SELECT ROUND(COALESCE((SELECT SUM(debit - credit) FROM posted_lines WHERE code = '1102'), 0), 2) AS gl_1102,
         ROUND(COALESCE((
           SELECT SUM(pcb.current_balance)
           FROM public.petty_cash_books pcb
           WHERE pcb.is_active = true
         ), 0), 2) AS book_balance
),
tax AS (
  SELECT ROUND(COALESCE((SELECT SUM(debit - credit) FROM posted_lines WHERE code = '1150'), 0), 2) AS gl_1150_ppn_input,
         ROUND(COALESCE((SELECT SUM(debit - credit) FROM posted_lines WHERE code = '1155'), 0), 2) AS gl_1155_pph22_import,
         ROUND(COALESCE((SELECT SUM(credit - debit) FROM posted_lines WHERE code = '2131'), 0), 2) AS gl_2131_pph23_payable
),
pnl AS (
  SELECT ROUND(COALESCE(SUM(CASE WHEN code LIKE '4%' THEN credit - debit ELSE 0 END), 0), 2) AS revenue,
         ROUND(COALESCE(SUM(CASE WHEN code LIKE '5%' THEN debit - credit ELSE 0 END), 0), 2) AS cogs,
         ROUND(COALESCE(SUM(CASE WHEN code LIKE '6%' OR code LIKE '7%' THEN debit - credit ELSE 0 END), 0), 2) AS opex_and_other
  FROM posted_lines
),
bs AS (
  SELECT ROUND(COALESCE(SUM(CASE WHEN code LIKE '1%' THEN debit - credit ELSE 0 END), 0), 2) AS assets,
         ROUND(COALESCE(SUM(CASE WHEN code LIKE '2%' THEN credit - debit ELSE 0 END), 0), 2) AS liabilities,
         ROUND(COALESCE(SUM(CASE WHEN code LIKE '3%' THEN credit - debit ELSE 0 END), 0), 2) AS equity_posted
  FROM posted_lines
),
banks AS (
  SELECT jsonb_agg(
    jsonb_build_object(
      'bank_name', ba.bank_name,
      'account_number', ba.account_number,
      'gl_code', coa.code,
      'subledger_balance', ROUND(COALESCE(ba.current_balance, 0), 2),
      'gl_balance', ROUND(COALESCE((
        SELECT SUM(jel.debit - jel.credit)
        FROM public.journal_entry_lines jel
        JOIN public.journal_entries je ON je.id = jel.journal_entry_id
        WHERE jel.account_id = ba.coa_id
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date <= p_as_of_date
      ), 0), 2)
    ) ORDER BY coa.code
  ) AS accounts,
  (
    SELECT jsonb_object_agg(COALESCE(matching_status, 'unknown'), cnt)
    FROM (
      SELECT matching_status, COUNT(*)::int AS cnt
      FROM public.bank_statement_lines
      GROUP BY matching_status
    ) s
  ) AS statement_line_counts
  FROM public.bank_accounts ba
  JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
)
SELECT jsonb_build_object(
  'as_of_date', p_as_of_date,
  'trial_balance', jsonb_build_object(
    'total_debit', (SELECT total_debit FROM tb),
    'total_credit', (SELECT total_credit FROM tb),
    'difference', ROUND((SELECT total_debit FROM tb) - (SELECT total_credit FROM tb), 2)
  ),
  'inventory_1130', (SELECT to_jsonb(inv) FROM inv),
  'accounts_payable_2110', (SELECT to_jsonb(ap) FROM ap),
  'accounts_receivable_1120', jsonb_build_object(
    'gl_1120', (SELECT gl_1120 FROM ar),
    'si_open_ar', (SELECT si_open_ar FROM ar),
    'difference', ROUND((SELECT gl_1120 FROM ar) - (SELECT si_open_ar FROM ar), 2)
  ),
  'petty_cash_1102', (SELECT to_jsonb(pc) FROM pc),
  'tax_accounts', (SELECT to_jsonb(tax) FROM tax),
  'profit_and_loss', jsonb_build_object(
    'revenue', (SELECT revenue FROM pnl),
    'cogs', (SELECT cogs FROM pnl),
    'gross_profit', ROUND((SELECT revenue - cogs FROM pnl), 2),
    'opex_and_other', (SELECT opex_and_other FROM pnl),
    'net_income', ROUND((SELECT revenue - cogs - opex_and_other FROM pnl), 2)
  ),
  'balance_sheet', jsonb_build_object(
    'assets', (SELECT assets FROM bs),
    'liabilities', (SELECT liabilities FROM bs),
    'equity_posted', (SELECT equity_posted FROM bs),
    'current_earnings', ROUND((SELECT revenue - cogs - opex_and_other FROM pnl), 2),
    'total_equity', ROUND((SELECT equity_posted FROM bs) + (SELECT revenue - cogs - opex_and_other FROM pnl), 2),
    'difference', ROUND((SELECT assets FROM bs) - ((SELECT liabilities FROM bs) + (SELECT equity_posted FROM bs) + (SELECT revenue - cogs - opex_and_other FROM pnl)), 2)
  ),
  'bank_accounts', (SELECT to_jsonb(banks) FROM banks)
);
$$;
