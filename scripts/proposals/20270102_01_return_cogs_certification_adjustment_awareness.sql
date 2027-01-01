-- ============================================================================
-- PROPOSAL 1 (NOT EXECUTED): Return COGS Certification — Include Adjustments
-- File: scripts/proposals/20270102_01_return_cogs_certification_adjustment_awareness.sql
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
--
-- ROOT CAUSE (verified in 20270101135858_fix_non_container_landed_cost_and_return_cogs.sql:167):
--   The `cn_gl` CTE filters `je.source_module = 'credit_note_cogs'`, omitting
--   legitimate posted `credit_note_cogs_adjustment` journals created when
--   landed-cost changes propagate after a credit note is approved.
--   Meanwhile, `public.get_credit_note_item_fifo_cogs(cni.id)` returns per-item
--   FIFO COGS already reflecting adjustments, producing false-positive mismatches:
--     CN-26-0001 (B108 100kg 981,682.00 + B109 25kg 245,420.50 = 1,227,102.50):
--       orig 1,227,102.50 + adj   -0.39 (JE2612-0351) = 1,227,102.11 | diff = +0.39
--     CN-26-0023 (E441 25kg = 246,527.00):
--       orig   247,090.75 + adj -563.66 (JE2612-0350) =   246,527.09 | diff = -0.09
--     CN-26-0024 (M014 25kg = 252,663.75):
--       orig   253,300.00 + adj -636.19 (JE2612-0332) =   252,663.81 | diff = -0.06
--     TOTAL: item FIFO = 1,726,293.25 | GL net = 1,726,293.01 | net diff = +0.24
--
-- BEFORE (verified live read-only): CN-26-0023 diff = 563.75, CN-26-0024 diff = 636.25
-- AFTER  (verified live read-only): CN-26-0023 diff = -0.09,  CN-26-0024 diff = -0.06, CN-26-0001 diff = +0.39
-- THRESHOLD: Strict `> 0.05` mismatch threshold is PRESERVED unchanged (discloses sub-rupiah rounding honestly).
-- ROLLBACK: Restore `AND je.source_module = 'credit_note_cogs'` from
--           supabase/migrations/20270101135858_fix_non_container_landed_cost_and_return_cogs.sql.
-- ============================================================================

-- 1. READ-ONLY BEFORE/AFTER SIMULATION (safe to execute immediately)
WITH sim AS (
  SELECT cn.credit_note_number,
         ROUND(COALESCE(SUM(jel.credit - jel.debit) FILTER (
           WHERE je.source_module = 'credit_note_cogs' AND coa.code = '5100'
         ), 0), 2) AS before_posted_return_cogs,
         ROUND(COALESCE(SUM(jel.credit - jel.debit) FILTER (
           WHERE je.source_module = 'credit_note_cogs_adjustment' AND coa.code = '5100'
         ), 0), 2) AS adjustment_delta,
         ROUND(COALESCE(SUM(jel.credit - jel.debit) FILTER (
           WHERE je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment') AND coa.code = '5100'
         ), 0), 2) AS after_posted_return_cogs
  FROM public.credit_notes cn
  JOIN public.journal_entries je
    ON je.reference_id = cn.id
   AND je.is_posted = true
   AND NOT COALESCE(je.is_reversed, false)
   AND NOT COALESCE(je.is_cancelled, false)
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE cn.status = 'approved'
    AND cn.credit_note_type <> 'commercial_credit'
  GROUP BY cn.credit_note_number
)
SELECT * FROM sim ORDER BY credit_note_number;

-- 2. EXACT PATCH TO APPLY (inside transaction with validation upon approval):
-- In `public.get_sales_profitability_summary` (and its private impl):
--   Change line:
--     AND je.source_module = 'credit_note_cogs'
--   To:
--     AND je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
--
-- Post-deploy assertion:
--   SELECT (public.get_sales_profitability_summary('2025-01-01'::date, '2026-12-31'::date)->'company'->>'return_cogs_allocation_mismatch_count')::int = 0;
--   SELECT (public.get_sales_profitability_summary('2025-01-01'::date, '2026-12-31'::date)->'company'->>'return_cogs')::numeric = 1726293.01;
--
-- 3. COMPLETE ROLLBACK:
--   Revert `AND je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')`
--   back to `AND je.source_module = 'credit_note_cogs'` by reapplying the exact
--   function body from `supabase/migrations/20270101135858_fix_non_container_landed_cost_and_return_cogs.sql`.
