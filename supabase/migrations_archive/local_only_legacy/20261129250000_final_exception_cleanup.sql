-- Final Financial Exception Cleanup:
-- Exclude cancelled sales invoices (document_status = 'cancelled', e.g. SAPJ-26-072 whose JE2610-0187 is reversed)
-- from si_open_ar in get_accounting_subledger_reconciliation without creating any GL entry.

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
             AND COALESCE(si.document_status, 'active') <> 'cancelled'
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
