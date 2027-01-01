-- ============================================================================
-- PROPOSAL 2 (NOT EXECUTED): Inventory GL 1130 FIFO Precision Alignment
-- File: scripts/proposals/20270102_02_inventory_fifo_valuation_precision.sql
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
--
-- ROOT CAUSE (verified live read-only):
--   GL 1130 balance                  = Rp 4,158,417,632.75
--   inventory_supported_valuation    = Rp 4,158,417,601.99
--   Variance                         = Rp            30.76 (0.0000007%)
--   Primary contributor: BDM/2609056 (124.890 kg):
--     batch_avg_val  (124.890 * 762247.07179159) = Rp 95,197,036.80
--     FIFO layer valuation                        = Rp 95,197,066.73 (+Rp 29.93)
--   Remaining Rp 0.83 = cumulative sub-rupiah rounding across remaining batches.
--
-- DESIGN INVARIANTS:
--   - Zero stock quantity changes.
--   - Zero artificial balancing journal entries.
--   - Strict Rp 5 tolerance threshold preserved unchanged.
--
-- 1. READ-ONLY DIAGNOSTIC QUERY (safe to run immediately):
SELECT b.batch_number,
       b.current_stock,
       b.import_quantity,
       b.landed_cost_per_unit,
       ROUND(b.current_stock * b.landed_cost_per_unit, 2) AS batch_avg_val,
       ROUND((
         SELECT SUM(l.final_functional_unit_cost * l.quantity) / NULLIF(SUM(l.quantity), 0) * b.current_stock
         FROM public.purchase_batch_cost_layers l
         WHERE l.batch_id = b.id
       ), 2) AS layer_weighted_val
FROM public.batches b
WHERE b.current_stock > 0
ORDER BY ABS(
  ROUND(b.current_stock * b.landed_cost_per_unit, 2) -
  ROUND((
    SELECT SUM(l.final_functional_unit_cost * l.quantity) / NULLIF(SUM(l.quantity), 0) * b.current_stock
    FROM public.purchase_batch_cost_layers l
    WHERE l.batch_id = b.id
  ), 2)
) DESC
LIMIT 15;

-- 2. ACTION ON APPROVAL:
--   Update `inventory_supported_valuation` source inside `get_inventory_reconciliation_as_of` /
--   `get_sales_profitability_summary` to aggregate remaining unconsumed FIFO layer cost directly
--   using full numeric precision (no intermediate rounded unit-cost truncation) before rounding
--   the final portfolio total to 2 decimal places.
--
-- 3. COMPLETE ROLLBACK:
--   Reapply the previous `get_inventory_reconciliation_as_of` and
--   `get_sales_profitability_summary` function definitions from
--   `supabase/migrations/20270101135858_fix_non_container_landed_cost_and_return_cogs.sql`.
