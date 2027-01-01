-- ============================================================================
-- AVIRA ERP — CONSOLIDATED READ-ONLY VERIFICATION PACKAGE FOR 10 CLI-403 TESTS
-- Project: dkrtsqienlhpouohmfki (Strictly READ-ONLY SELECT statements. Zero writes.)
-- Run directly in Supabase SQL Editor / MCP alongside:
--   scripts/verify-production-historical-invariants.sql
-- ============================================================================

-- [1] batch-stock-movements-ledger & dynamic-landed-cost-reconciliation
-- PASS: diff_products = 0 AND unbalanced_jes = 0
WITH phys AS (SELECT product_id, SUM(current_stock) AS phys_qty FROM public.batches GROUP BY product_id),
     led  AS (SELECT product_id, SUM(quantity) AS led_qty FROM public.inventory_operational_physical_ledger GROUP BY product_id)
SELECT '1_INVENTORY_AND_GL_PARITY' AS check_name,
       (SELECT COUNT(*) FILTER (WHERE ABS(COALESCE(p.phys_qty,0) - COALESCE(l.led_qty,0)) > 0.001)
          FROM phys p FULL OUTER JOIN led l ON l.product_id = p.product_id) AS diff_products,
       (SELECT COUNT(*) FROM public.journal_entries
         WHERE is_posted AND NOT COALESCE(is_reversed,false) AND NOT COALESCE(is_cancelled,false)
           AND ABS(total_debit - total_credit) > 0.01) AS unbalanced_jes;

-- [2] final-accounting-reconciliation-regression & supplier-payable-party-ledger-regression
-- PASS: tb_diff = 0.00
SELECT '2_GLOBAL_TB_AND_AP_2110' AS check_name,
       ROUND(COALESCE(SUM(jel.debit - jel.credit), 0), 2) AS tb_diff,
       ROUND(COALESCE(SUM(jel.credit - jel.debit) FILTER (WHERE coa.code = '2110'), 0), 2) AS ap_2110_net_credit,
       ROUND(COALESCE(SUM(jel.debit - jel.credit) FILTER (WHERE coa.code = '1120'), 0), 2) AS ar_1120_net_debit,
       ROUND(COALESCE(SUM(jel.debit - jel.credit) FILTER (WHERE coa.code = '1130'), 0), 2) AS inv_1130_net_debit
FROM public.journal_entries je
JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
WHERE je.is_posted = true
  AND NOT COALESCE(je.is_reversed, false)
  AND NOT COALESCE(je.is_cancelled, false);

-- [3] landed-cost-stabilization (container vs separate PIB duty & FIFO layers)
-- PASS: E0000085/2627 layer_landed_cost_sum ~ 65,093,748.01 (separate from PIB duty)
SELECT '3_LANDED_COST_E0000085' AS check_name,
       ic.container_ref,
       ROUND(COALESCE(SUM(l.landed_cost_amount), 0), 2) AS layer_landed_cost_sum,
       ROUND(COALESCE((SELECT SUM(fe.pib_bm_amount) FROM public.finance_expenses fe
                        WHERE fe.import_container_id = ic.id AND fe.expense_category = 'pib_import'
                          AND fe.approval_status = 'approved'), 0), 2) AS pib_duty_separate
FROM public.import_containers ic
LEFT JOIN public.purchase_batch_cost_layers l ON l.import_container_id = ic.id
WHERE ic.container_ref ILIKE '%E0000085/2627%'
   OR ic.notes ILIKE '%E0000085/2627%'
   OR EXISTS (SELECT 1 FROM public.purchase_invoices pi
               WHERE pi.id = ANY(COALESCE(ic.purchase_invoice_ids, ARRAY[]::uuid[]))
                 AND pi.invoice_number ILIKE '%E0000085/2627%')
GROUP BY ic.id, ic.container_ref;

-- [4] pph22-import-classification-regression (post-20270101171445)
-- PASS: 2026-08 = 1,441,500 (out 0), 2026-11 = 553,000 (out 18,000), 2026-12 = 408,863 (out 250,863)
SELECT '4_PPH_POST_20270101171445' AS check_name,
       fiscal_year, period_month, tax_type,
       ROUND(pph_total, 2) AS pph_total,
       ROUND(paid_amount, 2) AS paid_amount,
       ROUND(outstanding_amount, 2) AS outstanding_amount,
       ROUND(overpaid_amount, 2) AS overpaid_amount
FROM public.vw_canonical_tax_period_amounts
WHERE tax_type = 'PPh_Unifikasi'
  AND fiscal_year = 2026
  AND period_month IN (1, 3, 5, 8, 9, 11, 12)
ORDER BY period_month;

-- [5] director-related-party & loan-accounting-workflow-regression
-- PASS: zero unbalanced loan/director journals
SELECT '5_DIRECTOR_AND_LOAN_JES' AS check_name,
       COUNT(*) AS je_count,
       ROUND(COALESCE(SUM(ABS(total_debit - total_credit)), 0), 2) AS imbalance_sum
FROM public.journal_entries
WHERE is_posted = true
  AND NOT COALESCE(is_reversed, false)
  AND NOT COALESCE(is_cancelled, false)
  AND source_module IN ('loan', 'loans', 'loan_transactions', 'director_loan', 'related_party');

-- [6] receipt-voucher-cancellation-and-reallocation-regression
-- PASS: unposted receipt vouchers have zero active allocations
SELECT '6_UNPOSTED_RV_ALLOCS' AS check_name,
       COUNT(*) AS bad_alloc_count
FROM public.voucher_allocations va
JOIN public.receipt_vouchers rv ON rv.id = va.receipt_voucher_id
WHERE NOT COALESCE(rv.is_posted, false)
  AND COALESCE(va.status, 'active') = 'active';

-- [7] sales-order-commercial-fx-integrity-regression
-- PASS: zero active foreign-currency SOs missing valid positive commercial_usd_to_idr_rate
SELECT '7_FX_SO_INTEGRITY' AS check_name,
       COUNT(*) AS missing_fx_so_count
FROM public.sales_orders
WHERE COALESCE(currency, 'IDR') <> 'IDR'
  AND status NOT IN ('cancelled', 'rejected')
  AND COALESCE(commercial_usd_to_idr_rate, 0) <= 0;
