-- ============================================================================
-- AVIRA ERP — CONSOLIDATED READ-ONLY PRODUCTION HISTORICAL VERIFICATION SCRIPT
-- Project: dkrtsqienlhpouohmfki (PT Shubham Anzen Pharma Jaya)
-- Strictly READ-ONLY SELECT statements. Zero writes, zero DDL, zero side effects.
-- ============================================================================

-- 1. PPh 22 Advance Tax (COA 1155) & Payable (COA 2137)
-- Expected: 1155 net_debit = 179,791,222.00 | 2137 net_debit = 0.00
SELECT '1_PPH22_COA_BALANCES' AS check_name,
       a.code,
       a.name,
       ROUND(COALESCE(SUM(jel.debit), 0) - COALESCE(SUM(jel.credit), 0), 2) AS net_debit
FROM public.chart_of_accounts a
LEFT JOIN public.journal_entry_lines jel ON jel.account_id = a.id
LEFT JOIN public.journal_entries je ON je.id = jel.journal_entry_id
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

-- 3. Prepaid Import PPh 22 Advance Tax Report
-- Expected: count = 9, total = 179,791,222.00
SELECT '3_PPH22_ADVANCE_REPORT' AS check_name,
       COUNT(*) AS cnt,
       ROUND(COALESCE(SUM(pph22_amount), 0), 2) AS total_pph22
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

-- 7. Container E0000085/2627 Landed Cost Pool
-- Expected: linked capitalizable expense pool = Rp 66,658,805.00
SELECT '7_CONTAINER_E0000085_POOL' AS check_name,
       ic.container_ref,
       COUNT(fe.id) AS expense_count,
       ROUND(COALESCE(SUM(fe.amount), 0), 2) AS raw_expense_sum
FROM public.import_containers ic
LEFT JOIN public.finance_expenses fe
       ON fe.import_container_id = ic.id
      AND fe.include_in_landed_cost = true
      AND fe.approval_status = 'approved'
WHERE ic.container_ref = 'E0000085/2627'
GROUP BY ic.container_ref;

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
-- Expected: diff_products = 0
WITH phys AS (
  SELECT product_id, SUM(current_stock) AS phys_qty
  FROM public.batches
  GROUP BY product_id
),
led AS (
  SELECT product_id, SUM(current_balance) AS led_qty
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
