-- ============================================================================
-- AVIRA ERP — CONSOLIDATED READ-ONLY PRODUCTION HISTORICAL VERIFICATION SCRIPT
-- Project: dkrtsqienlhpouohmfki (PT Shubham Anzen Pharma Jaya)
-- Strictly READ-ONLY SELECT statements. Zero writes, zero DDL, zero side effects.
-- ============================================================================

-- 1. PPh 22 Advance Tax (COA 1155) & Payable (COA 2137) — active posted journals only
-- Expected: through 2026-08-31: 1155 = 179,791,222.00 | 2137 = 0.00
--           all-time current:   1155 = 278,846,322.00 | 2137 = 0.00
SELECT '1_PPH22_COA_BALANCES' AS check_name,
       a.code,
       a.name,
       ROUND(COALESCE(SUM(jel.debit - jel.credit) FILTER (
         WHERE je.id IS NOT NULL AND je.entry_date <= '2026-08-31'
       ), 0), 2) AS net_debit_aug_cutoff,
       ROUND(COALESCE(SUM(jel.debit - jel.credit) FILTER (
         WHERE je.id IS NOT NULL
       ), 0), 2) AS net_debit_current
FROM public.chart_of_accounts a
LEFT JOIN public.journal_entry_lines jel ON jel.account_id = a.id
LEFT JOIN public.journal_entries je
       ON je.id = jel.journal_entry_id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
WHERE a.code IN ('1155', '2137')
GROUP BY a.code, a.name
ORDER BY a.code;

-- 2. Outstanding PPh 22 (must be 0 rows / 0.00)
-- Expected: count = 0, total = 0.00
SELECT '2_OUTSTANDING_PPH22' AS check_name,
       COUNT(*) AS cnt,
       ROUND(COALESCE(SUM(outstanding_amount), 0), 2) AS total_outstanding
FROM public.vw_outstanding_tax
WHERE tax_type = 'PPh22';

-- 3. Prepaid Import PPh 22 Advance Tax Report — with explicit dated cutoff
-- Expected: through 2026-08-31: 9 records = Rp 179,791,222.00
--           all-time current:   12 records = Rp 278,846,322.00
SELECT '3_PPH22_ADVANCE_REPORT' AS check_name,
       COUNT(*) FILTER (WHERE expense_date <= '2026-08-31') AS cnt_aug_cutoff,
       ROUND(COALESCE(SUM(pph22_amount) FILTER (WHERE expense_date <= '2026-08-31'), 0), 2) AS total_aug_cutoff,
       COUNT(*) AS cnt_current,
       ROUND(COALESCE(SUM(pph22_amount), 0), 2) AS total_current
FROM public.vw_pph22_advance_tax_report;

-- 4. PPh_Unifikasi Withholding Totals (2026 Feb, Jun, Aug)
-- Expected: Feb = 456,500.00 | Jun = 260,000.00 | Aug = 1,844,566.00
SELECT '4_PPH_UNIFIKASI_2026' AS check_name,
       period_month,
       ROUND(pph_total, 2) AS pph_total,
       ROUND(paid_amount, 2) AS paid_amount,
       ROUND(outstanding_amount, 2) AS outstanding_amount
FROM public.vw_canonical_tax_period_amounts
WHERE tax_type = 'PPh_Unifikasi'
  AND fiscal_year = 2026
  AND period_month IN (2, 6, 8)
ORDER BY period_month;

-- 5. Target Journal Entries JE2611-0490 & JE2611-0489 (FATMAWATI Rp 500,000)
-- Expected: both posted, unreversed; JE2611-0489 has matched allocation Rp 500,000
SELECT '5_JE_TARGETS' AS check_name,
       je.entry_number,
       je.entry_date,
       je.is_posted,
       je.is_reversed,
       je.is_cancelled,
       ROUND(je.total_debit, 2) AS total_debit,
       ROUND(COALESCE(SUM(bsa.allocation_amount), 0), 2) AS allocated_amount
FROM public.journal_entries je
LEFT JOIN public.bank_statement_allocations bsa
       ON bsa.journal_entry_id = je.id
WHERE je.entry_number IN ('JE2611-0490', 'JE2611-0489')
GROUP BY je.entry_number, je.entry_date, je.is_posted, je.is_reversed, je.is_cancelled, je.total_debit
ORDER BY je.entry_number;

-- 6. Historical Expense Vouchers (EXP/26/287, EXP/26/365, EXP/26/403, EXP/26/457)
SELECT '6_HISTORICAL_EXPENSES' AS check_name,
       voucher_number,
       expense_date,
       expense_category,
       ROUND(amount, 2) AS amount,
       ROUND(COALESCE(paid_amount, 0), 2) AS paid_amount,
       payment_method,
       approval_status,
       linked_sales_invoice_id IS NOT NULL AS has_header_si,
       delivery_challan_id IS NOT NULL AS has_header_dc
FROM public.finance_expenses
WHERE voucher_number IN ('EXP/26/287', 'EXP/26/365', 'EXP/26/403', 'EXP/26/457')
ORDER BY voucher_number;

-- 7. Container E0000085/2627 Landed Cost Pool (no bl_number; separate PIB duty & FIFO layers)
-- Independently verified: reconciled operational pool = Rp 65,093,748;
-- actual purchase_batch_cost_layers.landed_cost_amount = Rp 65,093,748.01.
SELECT '7_CONTAINER_E0000085_POOL' AS check_name,
       ic.container_ref,
       COUNT(DISTINCT fe.id) FILTER (WHERE fe.expense_category <> 'pib_import') AS operational_expense_count,
       ROUND(COALESCE(SUM(fe.amount) FILTER (WHERE fe.expense_category <> 'pib_import'), 0), 2) AS operational_raw_sum,
       ROUND(COALESCE(SUM(fe.pib_bm_amount) FILTER (WHERE fe.expense_category = 'pib_import'), 0), 2) AS pib_duty_separate,
       ROUND(COALESCE((
         SELECT SUM(COALESCE(l.landed_cost_amount, 0))
         FROM public.purchase_batch_cost_layers l
         WHERE l.import_container_id = ic.id
       ), 0), 2) AS layer_landed_cost_sum
FROM public.import_containers ic
LEFT JOIN public.finance_expenses fe
       ON fe.import_container_id = ic.id
      AND fe.approval_status = 'approved'
WHERE ic.container_ref ILIKE '%E0000085/2627%'
   OR ic.notes ILIKE '%E0000085/2627%'
   OR EXISTS (
     SELECT 1 FROM public.purchase_invoices pi
     WHERE pi.id = ANY(COALESCE(ic.purchase_invoice_ids, ARRAY[]::uuid[]))
       AND pi.invoice_number ILIKE '%E0000085/2627%'
   )
GROUP BY ic.id, ic.container_ref;

-- 8. Global Trial Balance Balance Check (active posted, unreversed, uncancelled)
-- Expected: diff = 0.00
SELECT '8_GLOBAL_TRIAL_BALANCE' AS check_name,
       COUNT(DISTINCT je.id) AS journal_count,
       ROUND(COALESCE(SUM(jel.debit), 0), 2) AS total_debit,
       ROUND(COALESCE(SUM(jel.credit), 0), 2) AS total_credit,
       ROUND(COALESCE(SUM(jel.debit) - SUM(jel.credit), 0), 2) AS diff
FROM public.journal_entries je
JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
WHERE je.is_posted = true
  AND NOT COALESCE(je.is_reversed, false)
  AND NOT COALESCE(je.is_cancelled, false);

-- 9. Global Physical Stock vs Operational Ledger Discrepancy Count
-- Expected: diff_products = 0 (production independently verified = 0)
WITH phys AS (
  SELECT product_id, SUM(current_stock) AS phys_qty
  FROM public.batches
  GROUP BY product_id
),
led AS (
  SELECT product_id, SUM(quantity) AS led_qty
  FROM public.inventory_operational_physical_ledger
  GROUP BY product_id
)
SELECT '9_INVENTORY_PARITY' AS check_name,
       COUNT(*) FILTER (WHERE ABS(COALESCE(p.phys_qty, 0) - COALESCE(l.led_qty, 0)) > 0.001) AS diff_products
FROM phys p
FULL OUTER JOIN led l ON l.product_id = p.product_id;

-- 10. Specific Historical Sales Invoices & Receipt Voucher Presence
SELECT '10_HISTORICAL_DOCS' AS check_name,
       invoice_number,
       invoice_date,
       document_status,
       ROUND(total_amount, 2) AS total_amount,
       payment_status
FROM public.sales_invoices
WHERE invoice_number IN ('SAPJ-26-013', 'SAPJ-26-061', 'SAPJ-26-054', 'SAPJ-26-065', 'SAPJ-26-068', 'SAPJ-26-069', 'SAPJ-26-073')
ORDER BY invoice_number;


-- 11. ITEM 2 — August 2026 PPh Consolidated / PPh21 / PPh23 / PPh_Unifikasi & Payments
-- Expected: PPh21 = 1,129,500 (paid), PPh23 = 312,000 (paid), Consolidated = 1,441,500, Outstanding = 0
SELECT '11_AUG_2026_PPH_PERIODS' AS check_name,
       tax_type, status, filing_status,
       ROUND(pph_total, 2) AS pph_total,
       ROUND(paid_amount, 2) AS paid_amount,
       ROUND(outstanding_amount, 2) AS outstanding_amount
FROM public.vw_canonical_tax_period_amounts
WHERE fiscal_year = 2026 AND period_month = 8 AND tax_type <> 'PPN'
ORDER BY tax_type;

-- 12. ITEM 2 — Misallocated / Cross-Period PPh Rows (allocations AND header-only expenses)
-- Includes expense-header period assignments even when no allocation row exists.
SELECT '12_PPH_MISALLOCATED_ROWS' AS check_name,
       fe.voucher_number,
       fe.expense_date,
       tc.tax_type AS expense_tax_type,
       COALESCE(tp_alloc.tax_type, tp_hdr.tax_type) AS assigned_tax_type,
       COALESCE(tp_alloc.fiscal_year, tp_hdr.fiscal_year) AS assigned_year,
       COALESCE(tp_alloc.period_month, tp_hdr.period_month) AS assigned_month,
       CASE WHEN fepa.id IS NOT NULL THEN 'allocation_row' ELSE 'expense_header_only' END AS assignment_source,
       ROUND(COALESCE(fepa.recognized_pph_amount, fe.pph_amount), 2) AS pph_amount,
       COALESCE(fepa.is_reversed, false) AS is_reversed
FROM public.finance_expenses fe
LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
LEFT JOIN public.finance_expense_pph_allocations fepa
       ON fepa.expense_id = fe.id AND NOT COALESCE(fepa.is_reversed, false)
LEFT JOIN public.tax_periods tp_alloc ON tp_alloc.id = fepa.tax_period_id
LEFT JOIN public.tax_periods tp_hdr ON tp_hdr.id = fe.pph_tax_period_id
WHERE fe.approval_status = 'approved'
  AND COALESCE(fe.pph_amount, 0) > 0
  AND (
    fe.voucher_number IN ('EXP/26/222', 'EXP/26/179', 'EXP/26/180')
    OR tc.tax_type IS DISTINCT FROM COALESCE(tp_alloc.tax_type, tp_hdr.tax_type)
    OR EXTRACT(YEAR FROM fe.expense_date)::int IS DISTINCT FROM COALESCE(tp_alloc.fiscal_year, tp_hdr.fiscal_year)
    OR EXTRACT(MONTH FROM fe.expense_date)::int IS DISTINCT FROM COALESCE(tp_alloc.period_month, tp_hdr.period_month)
  )
ORDER BY fe.voucher_number, assignment_source;

-- 13. August 2026 PPh Tax Payments & Bank Reconciliation Status
SELECT '13_AUG_2026_TAX_PAYMENTS' AS check_name,
       tp.tax_type, tp.fiscal_year, tp.period_month,
       tpay.status, ROUND(tpay.amount, 2) AS amount, tpay.payment_date
FROM public.tax_payments tpay
JOIN public.tax_periods tp ON tp.id = tpay.tax_period_id
WHERE tp.fiscal_year = 2026 AND tp.period_month = 8 AND tp.tax_type <> 'PPN'
ORDER BY tp.tax_type, tpay.payment_date;

-- 14. Additional Historical Expense Vouchers (BPJS, DPP Nilai Lain, Utility, Broker, Unpost/Lifecycle)
SELECT '14_MORE_HISTORICAL_EXPENSES' AS check_name,
       voucher_number, expense_date, expense_category,
       ROUND(amount, 2) AS amount,
       ROUND(COALESCE(ppn_amount, 0), 2) AS ppn_amount,
       ROUND(COALESCE(pph_amount, 0), 2) AS pph_amount,
       ROUND(COALESCE(paid_amount, 0), 2) AS paid_amount,
       approval_status,
       supplier_id IS NOT NULL AS has_supplier
FROM public.finance_expenses
WHERE voucher_number IN (
  'EXP/26/023', 'EXP/26/024', 'EXP/26/097', 'EXP/26/098',
  'EXP/26/139', 'EXP/26/140', 'EXP/26/168', 'EXP/26/221',
  'EXP/26/251', 'EXP/26/314', 'EXP/26/317', 'EXP/26/318',
  'EXP/26/363', 'EXP/26/366', 'EXP/26/399', 'EXP/26/415', 'EXP/26/416'
)
ORDER BY voucher_number;

-- 15. Additional Historical Journal Entries
SELECT '15_MORE_HISTORICAL_JES' AS check_name,
       entry_number, entry_date, source_module,
       is_posted, is_reversed, is_cancelled,
       ROUND(total_debit, 2) AS total_debit,
       ROUND(total_credit, 2) AS total_credit
FROM public.journal_entries
WHERE entry_number IN (
  'JE2610-0181', 'JE2611-0363', 'JE2611-0512',
  'JE2611-0520', 'JE2611-0522', 'JE2611-0524', 'JE2611-0649'
)
ORDER BY entry_number;

-- 16. Additional Import Containers & Purchase Invoice References
-- Uses import_containers.purchase_invoice_ids (no purchase_invoices.import_container_id column)
-- plus purchase_invoice_receiving_allocations for batch linkage.
SELECT '16_HISTORICAL_PI_AND_CONTAINERS' AS check_name,
       pi.invoice_number AS purchase_invoice_ref,
       ic.container_ref AS container_ref,
       COUNT(DISTINCT pira.batch_id) AS receiving_batch_count,
       ROUND(COALESCE((
         SELECT SUM(COALESCE(fe.amount, 0))
         FROM public.finance_expenses fe
         WHERE fe.import_container_id = ic.id
           AND fe.approval_status = 'approved'
           AND fe.expense_category <> 'pib_import'
       ), 0), 2) AS operational_expense_sum
FROM public.purchase_invoices pi
LEFT JOIN public.import_containers ic
       ON pi.id = ANY(COALESCE(ic.purchase_invoice_ids, ARRAY[]::uuid[]))
LEFT JOIN public.purchase_invoice_receiving_allocations pira
       ON pira.purchase_invoice_id = pi.id
WHERE pi.invoice_number IN (
  'E0000041/2627', 'E0000085/2627', 'E0000167/2627',
  'E0000274/2526', 'E0000311/2526', 'E0000333/2526'
)
GROUP BY pi.invoice_number, ic.id, ic.container_ref
ORDER BY pi.invoice_number;

-- 17. Additional Historical Sales Invoices (SAPJ-26-016, SAPJ-26-023)
SELECT '17_MORE_HISTORICAL_INVOICES' AS check_name,
       invoice_number, invoice_date, document_status,
       ROUND(total_amount, 2) AS total_amount, payment_status
FROM public.sales_invoices
WHERE invoice_number IN ('SAPJ-26-016', 'SAPJ-26-023')
ORDER BY invoice_number;

-- 18. COA 1150 (PPN Input) & 2120 (PPN Output) & 111101 (BCA IDR) Balances
SELECT '18_KEY_CONTROL_BALANCES' AS check_name,
       a.code, a.name,
       ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS net_debit
FROM public.chart_of_accounts a
JOIN public.journal_entry_lines jel ON jel.account_id = a.id
JOIN public.journal_entries je ON je.id = jel.journal_entry_id
WHERE je.is_posted = true
  AND NOT COALESCE(je.is_reversed, false)
  AND NOT COALESCE(je.is_cancelled, false)
  AND a.code IN ('1102', '111101', '1120', '1130', '1150', '1155', '2110', '2120', '2137', '5100')
GROUP BY a.code, a.name
ORDER BY a.code;


-- 19. BCA 111101 Statement vs GL / Effective Ledger Reconciliation Breakdown (READ-ONLY)
-- Independently verified bridge:
--   GL & effective ledger:              Rp 370,901,576.61
--   Raw statement movements:            Rp 413,051,693.11 (diff = Rp 42,150,116.50)
--   Unmatched net statement movements:  Rp  48,314,920.00
--   Confirmed movements vs GL diff:     Rp   6,164,803.50 (48,314,920.00 - 42,150,116.50)
-- Zero artificial balancing entries.
WITH bca_lines AS (
  SELECT bsl.matching_status,
         COALESCE(bsl.credit_amount, 0) - COALESCE(bsl.debit_amount, 0) AS net_amt
  FROM public.bank_statement_lines bsl
  JOIN public.bank_accounts ba ON ba.id = bsl.bank_account_id
  JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
  WHERE coa.code = '111101'
),
bca_gl AS (
  SELECT ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS gl_balance
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '111101'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
)
SELECT '19_BCA_111101_RECON_SUMMARY' AS check_name,
       b.matching_status,
       COUNT(*) AS line_count,
       ROUND(COALESCE(SUM(b.net_amt), 0), 2) AS net_movement,
       (SELECT gl_balance FROM bca_gl) AS gl_balance_ref
FROM bca_lines b
GROUP BY b.matching_status
ORDER BY b.matching_status;


-- 20. BCA 111101 Transaction-Level Unmatched & Variance Diagnostic (READ-ONLY)
-- Lists every unmatched line (target total Rp 48,314,920.00 net) and any matched
-- lines whose allocated total differs from statement amount (target Rp 6,164,803.50 diff).
SELECT '20_BCA_111101_UNMATCHED_AND_DIFF' AS check_name,
       bsl.transaction_date,
       bsl.reference,
       LEFT(COALESCE(bsl.description, ''), 80) AS description,
       bsl.matching_status,
       bsl.reconciliation_status,
       ROUND(COALESCE(bsl.debit_amount, 0), 2) AS debit_amount,
       ROUND(COALESCE(bsl.credit_amount, 0), 2) AS credit_amount,
       ROUND(COALESCE(bsl.credit_amount, 0) - COALESCE(bsl.debit_amount, 0), 2) AS net_stmt_amt,
       ROUND(COALESCE(SUM(bsa.allocation_amount), 0), 2) AS allocated_total
FROM public.bank_statement_lines bsl
JOIN public.bank_accounts ba ON ba.id = bsl.bank_account_id
JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
LEFT JOIN public.bank_statement_allocations bsa ON bsa.bank_statement_line_id = bsl.id
WHERE coa.code = '111101'
GROUP BY bsl.id, bsl.transaction_date, bsl.reference, bsl.description,
         bsl.matching_status, bsl.reconciliation_status, bsl.debit_amount, bsl.credit_amount
HAVING bsl.matching_status NOT IN ('matched', 'confirmed')
    OR ABS(ABS(COALESCE(bsl.credit_amount, 0) - COALESCE(bsl.debit_amount, 0)) - COALESCE(SUM(bsa.allocation_amount), 0)) > 0.01
ORDER BY bsl.transaction_date, bsl.reference;

-- 21. BCA 111101 Targeted Investigation of the 4 Confirmed Exceptions (READ-ONLY)
--   * 2026-12-11 debit  Rp    767,520 (confirmed, alloc = 0)
--   * 2026-12-15 debit  Rp  5,354,000 (allocated Rp 5,345,000 -> diff Rp 9,000)
--   * 2026-12-15 debit  Rp     50,000 (unmatched)
--   * 2026-12-28 credit Rp 48,364,920 (unmatched)
SELECT '21_BCA_4_EXCEPTIONS' AS check_name,
       bsl.transaction_date,
       bsl.reference,
       LEFT(COALESCE(bsl.description, ''), 80) AS description,
       bsl.matching_status,
       bsl.reconciliation_status,
       ROUND(COALESCE(bsl.debit_amount, 0), 2) AS debit_amount,
       ROUND(COALESCE(bsl.credit_amount, 0), 2) AS credit_amount,
       bsa.document_type,
       ROUND(COALESCE(bsa.allocation_amount, 0), 2) AS allocation_amount,
       je.entry_number,
       je.is_posted,
       je.is_reversed,
       je.is_cancelled
FROM public.bank_statement_lines bsl
JOIN public.bank_accounts ba ON ba.id = bsl.bank_account_id
JOIN public.chart_of_accounts coa ON coa.id = ba.coa_id
LEFT JOIN public.bank_statement_allocations bsa ON bsa.bank_statement_line_id = bsl.id
LEFT JOIN public.journal_entries je ON je.id = COALESCE(bsa.journal_entry_id, bsl.matched_entry_id)
WHERE coa.code = '111101'
  AND (
    (bsl.transaction_date = '2026-12-11' AND ABS(COALESCE(bsl.debit_amount, 0) - 767520) < 1)
    OR (bsl.transaction_date = '2026-12-15' AND (ABS(COALESCE(bsl.debit_amount, 0) - 5354000) < 1 OR ABS(COALESCE(bsl.debit_amount, 0) - 50000) < 1))
    OR (bsl.transaction_date = '2026-12-28' AND ABS(COALESCE(bsl.credit_amount, 0) - 48364920) < 1)
  )
ORDER BY bsl.transaction_date, bsl.debit_amount, bsl.credit_amount;
