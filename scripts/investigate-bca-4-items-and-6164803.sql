-- ============================================================================
-- AVIRA ERP — TARGETED READ-ONLY BCA 111101 CLOSURE INVESTIGATION
-- Strictly READ-ONLY SELECT statements. Zero writes, zero artificial balancing.
-- Covers:
--   1. Rp    767,520 BPJS payment linked to JE2612-0136
--   2. Rp  5,354,000 vs Rp 5,345,000 (Rp 9,000 diff) expense on 2026-12-15
--   3. Rp     50,000 unmatched government tax payment on 2026-12-15
--   4. Rp 48,364,920 unmatched customer receipt on 2026-12-28
--   5. Full Rp 6,164,803.50 confirmed-statement vs GL 111101 bridge
-- ============================================================================

-- 1. JE2612-0136 & Rp 767,520 BPJS statement line
SELECT '1_JE2612_0136' AS item,
       je.entry_number, je.entry_date, je.source_module, je.description,
       je.is_posted, je.is_reversed, je.is_cancelled,
       coa.code AS coa_code, jel.debit, jel.credit
FROM public.journal_entries je
JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
WHERE je.entry_number = 'JE2612-0136'
ORDER BY jel.line_number;

SELECT '1B_BSL_767520' AS item,
       bsl.id, bsl.transaction_date, bsl.reference, bsl.description,
       bsl.matching_status, bsl.reconciliation_status,
       bsl.debit_amount, bsl.matched_entry_id, bsl.matched_expense_id,
       bsa.document_type, bsa.document_id, bsa.allocation_amount
FROM public.bank_statement_lines bsl
LEFT JOIN public.bank_statement_allocations bsa ON bsa.bank_statement_line_id = bsl.id
WHERE bsl.transaction_date = '2026-12-11'
  AND ABS(COALESCE(bsl.debit_amount, 0) - 767520) < 1;

-- 2. Rp 5,354,000 vs Rp 5,345,000 (Rp 9,000 diff) on 2026-12-15
SELECT '2_EXPENSE_5354000' AS item,
       bsl.transaction_date, bsl.reference, bsl.description,
       bsl.debit_amount, bsa.document_type, bsa.allocation_amount,
       fe.voucher_number, fe.amount, fe.ppn_amount, fe.pph_amount,
       fe.stamp_duty_amount, fe.bank_charges_amount, fe.paid_amount
FROM public.bank_statement_lines bsl
LEFT JOIN public.bank_statement_allocations bsa ON bsa.bank_statement_line_id = bsl.id
LEFT JOIN public.finance_expenses fe ON fe.id = COALESCE(bsl.matched_expense_id, CASE WHEN bsa.document_type = 'expense' THEN bsa.document_id END)
WHERE bsl.transaction_date = '2026-12-15'
  AND ABS(COALESCE(bsl.debit_amount, 0) - 5354000) < 1;

-- 3. Candidate matches for Rp 50,000 government tax payment (Dec 2026)
SELECT '3_CANDIDATES_50000_TAX' AS item,
       'tax_payments' AS src, tp.payment_date::text AS dt, tp.tax_type AS ref,
       tp.amount, tp.status
FROM public.tax_payments tp
WHERE ABS(COALESCE(tp.amount, 0) - 50000) < 10
  AND tp.payment_date BETWEEN '2026-11-15' AND '2026-12-31'
UNION ALL
SELECT '3_CANDIDATES_50000_JE', 'journal_entries', je.entry_date::text, je.entry_number,
       je.total_debit, je.source_module
FROM public.journal_entries je
WHERE ABS(COALESCE(je.total_debit, 0) - 50000) < 10
  AND je.entry_date BETWEEN '2026-11-15' AND '2026-12-31';

-- 4. Candidate matches for Rp 48,364,920 customer receipt (Dec 2026)
SELECT '4_CANDIDATES_48364920_RV' AS item,
       rv.voucher_number, rv.voucher_date, rv.amount, rv.settlement_amount, rv.is_posted
FROM public.receipt_vouchers rv
WHERE (ABS(COALESCE(rv.amount, 0) - 48364920) < 100
       OR ABS(COALESCE(rv.settlement_amount, 0) - 48364920) < 100)
  AND rv.voucher_date BETWEEN '2026-12-01' AND '2026-12-31';

SELECT '4B_CANDIDATES_48364920_SI' AS item,
       si.invoice_number, si.invoice_date, si.total_amount, si.payment_status
FROM public.sales_invoices si
WHERE ABS(COALESCE(si.total_amount, 0) - 48364920) < 100;

-- 5. GL 111101 net movement by source_module vs bank statement totals (explains Rp 6,164,803.50)
SELECT '5_GL_111101_BY_SOURCE' AS item,
       je.source_module,
       COUNT(DISTINCT je.id) AS je_count,
       ROUND(SUM(jel.debit), 2) AS sum_debit,
       ROUND(SUM(jel.credit), 2) AS sum_credit,
       ROUND(SUM(jel.debit - jel.credit), 2) AS net_effect
FROM public.journal_entries je
JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
WHERE coa.code = '111101'
  AND je.is_posted = true
  AND NOT COALESCE(je.is_reversed, false)
  AND NOT COALESCE(je.is_cancelled, false)
GROUP BY je.source_module
ORDER BY je.source_module;

-- 6. Active GL 111101 journals NOT linked to any bank_statement_allocations row
SELECT '6_GL_111101_UNLINKED_JES' AS item,
       je.entry_date, je.entry_number, je.source_module,
       LEFT(COALESCE(je.description, ''), 70) AS description,
       ROUND(SUM(jel.debit - jel.credit), 2) AS gl_net_111101
FROM public.journal_entries je
JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
WHERE coa.code = '111101'
  AND je.is_posted = true
  AND NOT COALESCE(je.is_reversed, false)
  AND NOT COALESCE(je.is_cancelled, false)
  AND NOT EXISTS (
    SELECT 1 FROM public.bank_statement_allocations bsa
    WHERE bsa.journal_entry_id = je.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.bank_statement_lines bsl
    WHERE bsl.matched_entry_id = je.id
  )
GROUP BY je.id, je.entry_date, je.entry_number, je.source_module, je.description
ORDER BY je.entry_date, je.entry_number;
