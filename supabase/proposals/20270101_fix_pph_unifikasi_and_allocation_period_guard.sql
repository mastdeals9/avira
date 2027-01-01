-- ============================================================================
-- REDESIGNED PROPOSAL (UNAPPLIED — PENDING INDEPENDENT READ-ONLY PROD VERIFICATION)
-- File: supabase/proposals/20270101_fix_pph_unifikasi_and_allocation_period_guard.sql
--
-- Root cause of previous draft's discrepancies:
--   * Old draft recomputed PPh_Unifikasi by summing raw allocations across
--     sibling periods, which:
--       (a) dropped cross-period items included in filed August (EXP/26/179 & 180
--           = 2 x 50,000 = 100,000 -> Aug showed 1,341,500 vs 1,441,500), and
--       (b) pulled already-filed / misassigned rows into open November
--           (Nov showed 898,438 vs 553,000).
--
-- Redesigned rule (zero double-counting, strict snapshot immutability):
--   1. Individual tax types (PPh21, PPh22, PPh23, PPh4(2)):
--      - If filed/paid/closed/filed_at IS NOT NULL/actual_paid > 0.01 -> immutable tp.pph_total.
--      - Otherwise (open/draft) -> active deduplicated source total (alloc_pph + unalloc_pph + pv_pph + missing_source).
--   2. Consolidated PPh_Unifikasi:
--      - If PPh_Unifikasi itself is filed/paid/closed/filed_at IS NOT NULL/actual_paid > 0.01 -> immutable tp.pph_total.
--      - Otherwise -> SUM of sibling individual period resolved_pph_total values
--        in the same (fiscal_year, period_month) (PPh21, PPh22, PPh23, PPh4(2)),
--        plus any unattached PPh_Unifikasi-only sources NOT already claimed by a sibling.
--   3. Cross-period / cross-type safety:
--      - Locked (filed/paid/closed) sibling snapshots are NEVER mutated or recalculated.
--      - Paid amount on open PPh_Unifikasi reflects sibling payments without duplicating
--        payments when PPh_Unifikasi holds its own direct payment rows.
--
-- Zero historical data mutations. Safe to test in BEGIN ... ROLLBACK.
-- ============================================================================

BEGIN;

CREATE OR REPLACE VIEW public.vw_canonical_tax_period_amounts
WITH (security_invoker = true) AS
WITH active_pph_expenses AS (
  SELECT fe.id,
         fe.pph_amount,
         fe.pph_code_id,
         fe.pph_tax_period_id,
         fe.paid_amount,
         tc.tax_type AS code_tax_type
    FROM public.finance_expenses fe
    LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
   WHERE fe.approval_status = 'approved'
     AND fe.pph_amount > 0
     AND COALESCE(fe.expense_category, '') NOT IN ('pib_import', 'pph_import')
     AND EXISTS (
       SELECT 1 FROM public.effective_expense_posting_state eps
        WHERE eps.expense_id = fe.id
          AND eps.effective_posting_state IN ('ACTIVE', 'REPLACED')
     )
),
pay_agg AS (
  SELECT tax_period_id,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('posted', 'reconciled')), 0) AS actual_paid,
         COUNT(*) FILTER (WHERE status = 'reconciled') AS reconciled_payments_count,
         COUNT(*) FILTER (WHERE status IN ('draft', 'posted')) AS unreconciled_payments_count
    FROM public.tax_payments
   GROUP BY tax_period_id
),
locked_periods AS (
  SELECT tp.id,
         (tp.filing_status = 'filed'
          OR tp.status IN ('paid', 'filed', 'closed')
          OR tp.filed_at IS NOT NULL
          OR COALESCE(pa.actual_paid, 0) > 0.01) AS is_locked
    FROM public.tax_periods tp
    LEFT JOIN pay_agg pa ON pa.tax_period_id = tp.id
),
alloc_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(fepa.recognized_pph_amount) AS total
    FROM public.tax_periods tp
    JOIN public.finance_expense_pph_allocations fepa ON fepa.tax_period_id = tp.id
    JOIN active_pph_expenses fe ON fe.id = fepa.expense_id
   WHERE tp.tax_type <> 'PPN'
     AND NOT COALESCE(fepa.is_reversed, false)
     AND (tp.tax_type = 'PPh_Unifikasi' OR fe.code_tax_type = tp.tax_type)
   GROUP BY tp.id
),
unalloc_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(fe.pph_amount) AS total
    FROM public.tax_periods tp
    JOIN active_pph_expenses fe ON fe.pph_tax_period_id = tp.id
   WHERE tp.tax_type <> 'PPN'
     AND COALESCE(fe.paid_amount, 0) > 0.01
     AND (tp.tax_type = 'PPh_Unifikasi' OR fe.code_tax_type = tp.tax_type)
     AND NOT EXISTS (
       SELECT 1 FROM public.finance_expense_pph_allocations fepa
        WHERE fepa.expense_id = fe.id
          AND NOT COALESCE(fepa.is_reversed, false)
     )
   GROUP BY tp.id
),
pv_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(pv.pph_amount) AS total
    FROM public.tax_periods tp
    JOIN public.payment_vouchers pv ON pv.tax_period_id = tp.id
    LEFT JOIN public.tax_codes tc ON tc.id = pv.pph_code_id
   WHERE tp.tax_type <> 'PPN'
     AND COALESCE(pv.is_posted, false)
     AND pv.pph_amount > 0
     AND (tp.tax_type = 'PPh_Unifikasi' OR tc.tax_type = tp.tax_type)
   GROUP BY tp.id
),
tp_missing_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(tpay.amount) AS total
    FROM public.tax_periods tp
    JOIN public.tax_payments tpay ON tpay.tax_period_id = tp.id
   WHERE tp.tax_type <> 'PPN'
     AND tpay.historical_source_status = 'missing_source_verified'
     AND (tp.tax_type = 'PPh_Unifikasi' OR tpay.tax_type = tp.tax_type)
   GROUP BY tp.id
),
faktur_agg AS (
  SELECT tax_period_id,
         COUNT(*) AS missing_faktur_count
    FROM public.sales_invoices
   WHERE COALESCE(faktur_pajak_number, ''::character varying)::text = ''::text
     AND tax_amount > 0::numeric
   GROUP BY tax_period_id
),
base_amounts AS (
  SELECT tp.*,
         COALESCE(lp.is_locked, false) AS is_locked,
         COALESCE(pa.actual_paid, 0::numeric) AS actual_paid,
         CASE
           WHEN tp.tax_type = 'PPN' THEN 0::numeric(18,2)
           WHEN COALESCE(lp.is_locked, false) THEN tp.pph_total
           ELSE (COALESCE(ap.total, 0) + COALESCE(up.total, 0) + COALESCE(pvp.total, 0) + COALESCE(tmp.total, 0))::numeric(18,2)
         END AS own_resolved_pph_total,
         COALESCE(pa.reconciled_payments_count, 0) AS reconciled_payments_count,
         COALESCE(pa.unreconciled_payments_count, 0) AS unreconciled_payments_count,
         COALESCE(fa.missing_faktur_count, 0) AS missing_faktur_count
    FROM public.tax_periods tp
    LEFT JOIN locked_periods lp ON lp.id = tp.id
    LEFT JOIN alloc_pph ap ON ap.tax_period_id = tp.id
    LEFT JOIN unalloc_pph up ON up.tax_period_id = tp.id
    LEFT JOIN pv_pph pvp ON pvp.tax_period_id = tp.id
    LEFT JOIN tp_missing_pph tmp ON tmp.tax_period_id = tp.id
    LEFT JOIN pay_agg pa ON pa.tax_period_id = tp.id
    LEFT JOIN faktur_agg fa ON fa.tax_period_id = tp.id
),
sibling_pph_totals AS (
  SELECT fiscal_year,
         period_month,
         SUM(own_resolved_pph_total)::numeric(18,2) AS siblings_total,
         SUM(actual_paid)::numeric(18,2) AS siblings_paid
    FROM base_amounts
   WHERE tax_type IN ('PPh21', 'PPh22', 'PPh23', 'PPh4(2)')
   GROUP BY fiscal_year, period_month
),
amounts AS (
  SELECT ba.*,
         CASE
           WHEN ba.tax_type = 'PPN' THEN 0::numeric(18,2)
           WHEN ba.tax_type = 'PPh_Unifikasi' AND (NOT ba.is_locked OR (ba.own_resolved_pph_total = 0 AND COALESCE(sp.siblings_total, 0) > 0)) THEN
             (COALESCE(sp.siblings_total, 0) + ba.own_resolved_pph_total)::numeric(18,2)
           ELSE ba.own_resolved_pph_total
         END AS resolved_pph_total,
         CASE
           WHEN ba.tax_type = 'PPh_Unifikasi'
             THEN (ba.actual_paid + COALESCE(sp.siblings_paid, 0))::numeric(18,2)
           ELSE ba.actual_paid
         END AS resolved_paid_amount
    FROM base_amounts ba
    LEFT JOIN sibling_pph_totals sp
      ON sp.fiscal_year = ba.fiscal_year
     AND sp.period_month = ba.period_month
)
SELECT id AS tax_period_id,
       fiscal_year,
       period_month,
       tax_type,
       status,
       filing_status,
       payment_due_date,
       filing_due_date,
       input_ppn_total,
       output_ppn_total,
       net_ppn,
       CASE WHEN tax_type = 'PPN' THEN 0::numeric(18,2) ELSE resolved_pph_total END AS pph_total,
       CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END::numeric(18,2) AS total_tax,
       resolved_paid_amount AS paid_amount,
       GREATEST((CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END) - resolved_paid_amount, 0) AS outstanding_amount,
       GREATEST(resolved_paid_amount - (CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END), 0) AS overpaid_amount,
       (CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END) - resolved_paid_amount AS net_position,
       public.fn_tax_period_payment_status(status, CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END, resolved_paid_amount, payment_due_date) AS payment_status,
       public.fn_period_payment_source(CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END, resolved_paid_amount, 0) AS payment_source,
       reconciled_payments_count,
       unreconciled_payments_count,
       missing_faktur_count
  FROM amounts;

COMMIT;
