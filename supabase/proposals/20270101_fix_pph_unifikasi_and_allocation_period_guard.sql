-- ============================================================================
-- DO NOT DEPLOY — HOLD PENDING FULL MONTH-BY-MONTH PPH AUDIT
-- Read-only production simulation returned discrepancies:
--   * August 2026:   Rp 1,341,500 vs consolidated Rp 1,441,500 (-Rp 100,000)
--   * November 2026: Rp   898,438 vs expected     Rp   553,000 (+Rp 345,438)
-- Must correct sibling-period aggregation, payment aggregation, cross-period
-- allocations, and filed-period protection across every historical month
-- before proposing deployment.
--
-- PROPOSAL (UNAPPLIED — FOR OWNER REVIEW & PRODUCTION APPROVAL ONLY)
-- File: supabase/proposals/20270101_fix_pph_unifikasi_and_allocation_period_guard.sql
--
-- Fixes two regressions introduced when 20261130040000 replaced
-- vw_canonical_tax_period_amounts:
--   1. alloc_pph omitted the sibling p_sub join for PPh_Unifikasi (unlike
--      unalloc_pph and pv_pph), dropping allocations assigned to PPh21/PPh23/
--      PPh4(2) sibling periods in the same (fiscal_year, period_month).
--   2. resolved_pph_total accidentally dropped tp.status = 'paid',
--      tp.filed_at IS NOT NULL, and COALESCE(pa.actual_paid, 0) > 0.01 from
--      the immutable filed/paid snapshot guard (20261114093434).
--
-- Does NOT modify any historical expense, allocation, tax_payment, journal,
-- or filed tax_periods.pph_total value.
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
alloc_pph AS (
  SELECT tp.id AS tax_period_id,
         SUM(fepa.recognized_pph_amount) AS total
    FROM public.tax_periods tp
    JOIN public.tax_periods p_sub
      ON (p_sub.id = tp.id
          OR (tp.tax_type = 'PPh_Unifikasi'
              AND p_sub.fiscal_year = tp.fiscal_year
              AND p_sub.period_month = tp.period_month
              AND p_sub.tax_type <> 'PPN'))
    JOIN public.finance_expense_pph_allocations fepa ON fepa.tax_period_id = p_sub.id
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
    JOIN public.tax_periods p_sub
      ON (p_sub.id = tp.id
          OR (tp.tax_type = 'PPh_Unifikasi'
              AND p_sub.fiscal_year = tp.fiscal_year
              AND p_sub.period_month = tp.period_month
              AND p_sub.tax_type <> 'PPN'))
    JOIN active_pph_expenses fe ON fe.pph_tax_period_id = p_sub.id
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
    JOIN public.tax_periods p_sub
      ON (p_sub.id = tp.id
          OR (tp.tax_type = 'PPh_Unifikasi'
              AND p_sub.fiscal_year = tp.fiscal_year
              AND p_sub.period_month = tp.period_month
              AND p_sub.tax_type <> 'PPN'))
    JOIN public.payment_vouchers pv ON pv.tax_period_id = p_sub.id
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
pay_agg AS (
  SELECT tax_period_id,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('posted', 'reconciled')), 0) AS actual_paid,
         COUNT(*) FILTER (WHERE status = 'reconciled') AS reconciled_payments_count,
         COUNT(*) FILTER (WHERE status IN ('draft', 'posted')) AS unreconciled_payments_count
    FROM public.tax_payments
   GROUP BY tax_period_id
),
faktur_agg AS (
  SELECT tax_period_id,
         COUNT(*) AS missing_faktur_count
    FROM public.sales_invoices
   WHERE COALESCE(faktur_pajak_number, ''::character varying)::text = ''::text
     AND tax_amount > 0::numeric
   GROUP BY tax_period_id
),
amounts AS (
  SELECT tp.id,
         tp.fiscal_year,
         tp.period_month,
         tp.tax_type,
         tp.period_start,
         tp.period_end,
         tp.filing_due_date,
         tp.payment_due_date,
         tp.status,
         tp.filing_status,
         tp.filed_at,
         tp.filed_by,
         tp.closed_at,
         tp.closed_by,
         tp.reopen_reason,
         tp.reopened_at,
         tp.reopened_by,
         tp.input_ppn_total,
         tp.output_ppn_total,
         tp.net_ppn,
         tp.carry_forward_in,
         tp.carry_forward_out,
         tp.pph_total,
         tp.notes,
         tp.created_by,
         tp.created_at,
         tp.updated_at,
         COALESCE(pa.actual_paid, 0::numeric) AS actual_paid,
         CASE
           WHEN tp.filing_status = 'filed'::text
             OR tp.status = ANY (ARRAY['paid'::text, 'filed'::text, 'closed'::text])
             OR tp.filed_at IS NOT NULL
             OR COALESCE(pa.actual_paid, 0::numeric) > 0.01
             THEN tp.pph_total
           WHEN tp.tax_type = 'PPN' THEN 0::numeric(18,2)
           ELSE (COALESCE(ap.total, 0) + COALESCE(up.total, 0) + COALESCE(pvp.total, 0) + COALESCE(tmp.total, 0))::numeric(18,2)
         END AS resolved_pph_total,
         COALESCE(pa.reconciled_payments_count, 0) AS reconciled_payments_count,
         COALESCE(pa.unreconciled_payments_count, 0) AS unreconciled_payments_count,
         COALESCE(fa.missing_faktur_count, 0) AS missing_faktur_count
    FROM public.tax_periods tp
    LEFT JOIN alloc_pph ap ON ap.tax_period_id = tp.id
    LEFT JOIN unalloc_pph up ON up.tax_period_id = tp.id
    LEFT JOIN pv_pph pvp ON pvp.tax_period_id = tp.id
    LEFT JOIN tp_missing_pph tmp ON tmp.tax_period_id = tp.id
    LEFT JOIN pay_agg pa ON pa.tax_period_id = tp.id
    LEFT JOIN faktur_agg fa ON fa.tax_period_id = tp.id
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
       actual_paid AS paid_amount,
       GREATEST((CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END) - actual_paid, 0) AS outstanding_amount,
       GREATEST(actual_paid - (CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END), 0) AS overpaid_amount,
       (CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END) - actual_paid AS net_position,
       public.fn_tax_period_payment_status(status, CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END, actual_paid, payment_due_date) AS payment_status,
       public.fn_period_payment_source(CASE WHEN tax_type = 'PPN' THEN net_ppn ELSE resolved_pph_total END, actual_paid, 0) AS payment_source,
       reconciled_payments_count,
       unreconciled_payments_count,
       missing_faktur_count
  FROM amounts;

-- Diagnostic (READ-ONLY — run separately after review to audit misallocated rows):
-- SELECT fe.voucher_number, tc.tax_type AS expense_tax_type, tp.tax_type AS alloc_tax_type,
--        tp.fiscal_year, tp.period_month, fepa.recognized_pph_amount, fe.expense_date
-- FROM public.finance_expense_pph_allocations fepa
-- JOIN public.finance_expenses fe ON fe.id = fepa.expense_id
-- LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
-- JOIN public.tax_periods tp ON tp.id = fepa.tax_period_id
-- WHERE NOT COALESCE(fepa.is_reversed, false)
--   AND (tc.tax_type IS DISTINCT FROM tp.tax_type
--        OR EXTRACT(YEAR FROM fe.expense_date)::int <> tp.fiscal_year
--        OR EXTRACT(MONTH FROM fe.expense_date)::int <> tp.period_month)
-- ORDER BY fe.voucher_number;

COMMIT;
