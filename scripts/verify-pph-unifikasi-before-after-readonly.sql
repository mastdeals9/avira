-- ============================================================================
-- AVIRA ERP — SELECT-ONLY BEFORE/AFTER SIMULATION OF REDESIGNED PPh PROPOSAL
-- Project: dkrtsqienlhpouohmfki (Strictly READ-ONLY. Zero DDL, zero writes.)
--
-- Compares current public.vw_canonical_tax_period_amounts ("before") against
-- the redesigned locked-snapshot-preserving sibling aggregation ("after")
-- across EVERY historical month for all PPh tax types.
-- ============================================================================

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
         COALESCE(SUM(amount) FILTER (WHERE status IN ('posted', 'reconciled')), 0) AS actual_paid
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
base_amounts AS (
  SELECT tp.id,
         tp.fiscal_year,
         tp.period_month,
         tp.tax_type,
         tp.status,
         tp.filing_status,
         tp.pph_total AS snapshot_pph_total,
         COALESCE(lp.is_locked, false) AS is_locked,
         COALESCE(pa.actual_paid, 0::numeric) AS direct_paid,
         CASE
           WHEN COALESCE(lp.is_locked, false) THEN tp.pph_total
           ELSE (COALESCE(ap.total, 0) + COALESCE(up.total, 0) + COALESCE(pvp.total, 0) + COALESCE(tmp.total, 0))::numeric(18,2)
         END AS own_resolved_pph_total
    FROM public.tax_periods tp
    LEFT JOIN locked_periods lp ON lp.id = tp.id
    LEFT JOIN alloc_pph ap ON ap.tax_period_id = tp.id
    LEFT JOIN unalloc_pph up ON up.tax_period_id = tp.id
    LEFT JOIN pv_pph pvp ON pvp.tax_period_id = tp.id
    LEFT JOIN tp_missing_pph tmp ON tmp.tax_period_id = tp.id
    LEFT JOIN pay_agg pa ON pa.tax_period_id = tp.id
   WHERE tp.tax_type <> 'PPN'
),
sibling_pph_totals AS (
  SELECT fiscal_year,
         period_month,
         SUM(own_resolved_pph_total) FILTER (WHERE tax_type IN ('PPh21', 'PPh22', 'PPh23'))::numeric(18,2) AS siblings_excl_pph42,
         SUM(own_resolved_pph_total) FILTER (WHERE tax_type = 'PPh4(2)')::numeric(18,2) AS siblings_pph42,
         SUM(own_resolved_pph_total)::numeric(18,2) AS siblings_total,
         SUM(direct_paid)::numeric(18,2) AS siblings_paid
    FROM base_amounts
   WHERE tax_type IN ('PPh21', 'PPh22', 'PPh23', 'PPh4(2)')
   GROUP BY fiscal_year, period_month
),
after_calc AS (
  SELECT ba.*,
         COALESCE(sp.siblings_excl_pph42, 0) AS siblings_excl_pph42,
         COALESCE(sp.siblings_pph42, 0) AS siblings_pph42,
         COALESCE(sp.siblings_total, 0) AS siblings_total,
         COALESCE(sp.siblings_paid, 0) AS siblings_paid,
         CASE
           WHEN ba.tax_type = 'PPh_Unifikasi' AND (NOT ba.is_locked OR (ba.own_resolved_pph_total = 0 AND COALESCE(sp.siblings_total, 0) > 0))
             THEN (COALESCE(sp.siblings_total, 0) + ba.own_resolved_pph_total)::numeric(18,2)
           ELSE ba.own_resolved_pph_total
         END AS after_pph_total,
         CASE
           -- tax_payments.tax_period_id belongs to exactly one period row, so direct + sibling payments are disjoint
           WHEN ba.tax_type = 'PPh_Unifikasi'
             THEN (ba.direct_paid + COALESCE(sp.siblings_paid, 0))::numeric(18,2)
           ELSE ba.direct_paid
         END AS after_paid_amount
    FROM base_amounts ba
    LEFT JOIN sibling_pph_totals sp
      ON sp.fiscal_year = ba.fiscal_year
     AND sp.period_month = ba.period_month
)
SELECT a.fiscal_year,
       a.period_month,
       a.tax_type,
       a.status,
       a.filing_status,
       a.is_locked,
       ROUND(a.snapshot_pph_total, 2) AS snapshot_total,
       ROUND(b.pph_total, 2) AS before_pph_total,
       ROUND(a.siblings_excl_pph42, 2) AS siblings_excl_pph42,
       ROUND(a.siblings_pph42, 2) AS siblings_pph42,
       ROUND(a.after_pph_total, 2) AS after_pph_total,
       ROUND(a.after_pph_total - b.pph_total, 2) AS diff_total,
       ROUND(a.direct_paid, 2) AS direct_paid,
       ROUND(a.siblings_paid, 2) AS sibling_paid,
       ROUND(a.after_paid_amount, 2) AS after_paid_amount,
       ROUND(GREATEST(a.after_pph_total - a.after_paid_amount, 0), 2) AS after_outstanding,
       ROUND(GREATEST(a.after_paid_amount - a.after_pph_total, 0), 2) AS after_overpaid
  FROM after_calc a
  JOIN public.vw_canonical_tax_period_amounts b ON b.tax_period_id = a.id
 ORDER BY a.fiscal_year, a.period_month, a.tax_type;
