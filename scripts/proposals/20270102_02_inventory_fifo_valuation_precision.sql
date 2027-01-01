-- ============================================================================
-- PROPOSAL 2 (NOT EXECUTED): Inventory GL 1130 FIFO Precision Alignment
-- File: scripts/proposals/20270102_02_inventory_fifo_valuation_precision.sql
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
--
-- VERIFIED LIVE `get_inventory_reconciliation_as_of('2026-12-31')`:
--   gl_1130_as_of                     = Rp 4,158,417,632.75
--   physical_batch_valuation_as_of    = Rp 3,842,567,501.99
--   in_transit_valuation_as_of        = Rp   313,196,100.00
--   new_arrival_pending_as_of         = Rp     2,654,000.00
--   total_supported_valuation_as_of   = Rp 4,158,417,601.99 (exact sum of 3 lines above)
--   invoice_vs_container_cogs_delta   = Rp     2,803,030.77
--   net_unexplained_variance          = Rp            30.76 (0.0000007%)
--
-- NOTE (corrected from earlier draft):
--   Live per-batch check proved `BDM/2609056` batch_val === layer_val === Rp 95,197,036.80
--   (diff = Rp 0.00), as did the top 10 batches by value. The Rp 30.76 residual is NOT
--   attributable to `BDM/2609056` batch-average truncation; it is an aggregate GL 1130
--   vs supported-valuation residual across historical posted entries and remains tracked
--   open without artificial balancing or raising the Rp 5 threshold.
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
