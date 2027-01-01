-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20270101_unify_canonical_sales_expense_allocation.sql
--
-- Establishes ONE canonical sales-expense allocation engine across EVERY
-- profitability consumer (invoice, product, batch, customer, monthly, company,
-- dashboards, and exports) with STRICT cross-period conservation:
--   1. All proportional allocation denominators (DC, SI, SO) are computed across
--      ALL eligible posted, non-draft, non-cancelled invoice lines across ALL dates
--      (never date-filtered by the reporting window).
--   2. Date filtering (p_start_date .. p_end_date) is applied ONLY to the final output.
--   3. Deterministic cent-exact remainder allocation on the final line
--      (ordered by invoice_date, invoice_number, line_id) guarantees exact
--      monetary conservation: SUM(monthly reports) == annual report to Rp 0.00.
--   4. Supports ALL eligible sources WITHOUT double counting:
--        - finance_expenses (sales categories incl. marketing_advertising,
--          excluding import landed-cost items)
--        - petty_cash_transactions (approved non-mirrored, non-landed-cost)
--      With strict precedence per allocation/expense row:
--        1) sales_invoice_item_id (in sales_order_allocations)
--        2) delivery_challan_item_id (when sales_invoice_item_id blank)
--        3) sales_order_id (in sales_order_allocations, when both item IDs blank)
--        4) header delivery_challan_id (when sales_order_allocations empty)
--        5) header linked_sales_invoice_id (when allocs empty & DC NULL)
--        6) header sales_order_id (when allocs empty & DC/SI both NULL)
--   5. Delegates private.get_sales_profitability_line_expenses_impl_205418
--      directly to public.get_sales_profitability_line_expense_breakdown.
--
-- Zero historical data edits. Preserves Inventory V1 COGS and GL posting logic.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.get_sales_profitability_line_expense_breakdown(
  p_start_date date,
  p_end_date date
)
 RETURNS TABLE(
   line_id uuid,
   sales_commission numeric,
   other_selling_expense numeric,
   sales_expense numeric
 )
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH all_eligible_lines AS MATERIALIZED (
    -- ALL posted, non-draft, non-cancelled invoice lines across ALL dates/years
    -- so proportional allocation denominators are ALWAYS period-invariant.
    SELECT sii.id AS line_id,
           si.id AS invoice_id,
           si.invoice_date,
           si.invoice_number,
           sii.delivery_challan_item_id AS dci_id,
           dci.challan_id AS dc_id,
           si.sales_order_id AS so_id,
           ROUND(sii.quantity * sii.unit_price, 2) AS line_sales,
           sii.quantity,
           COALESCE(dci.quantity, 0) AS dci_quantity
    FROM public.sales_invoice_items sii
    JOIN public.sales_invoices si ON si.id = sii.invoice_id
    LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    WHERE NOT COALESCE(si.is_draft, false)
      AND COALESCE(si.document_status, 'posted') = 'posted'
      AND NOT (COALESCE(si.notes, '') LIKE '[CANCELLED%' OR LOWER(COALESCE(si.notes, '')) LIKE 'cancelled%')
  ),
  sales_category_keys AS MATERIALIZED (
    SELECT 'delivery_sales' AS category_key
    UNION SELECT 'loading_sales'
    UNION SELECT 'other_sales'
    UNION SELECT 'marketing_advertising'
    UNION SELECT category_key FROM public.expense_categories WHERE category_type = 'sales'
  ),
  eligible AS MATERIALIZED (
    SELECT fe.id,
           (fe.expense_category = 'marketing_advertising') AS is_commission,
           fe.amount,
           fe.delivery_challan_id,
           fe.sales_order_id,
           fe.linked_sales_invoice_id,
           fe.sales_order_allocations
    FROM public.finance_expenses fe
    JOIN sales_category_keys sck ON sck.category_key = fe.expense_category
    WHERE fe.approval_status = 'approved'
      AND NOT COALESCE(fe.include_in_landed_cost, false)
      AND NOT (
        fe.import_container_id IS NOT NULL
        AND public.is_capitalizable_landed_cost_category(
              fe.expense_category,
              COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
            )
      )

    UNION ALL

    SELECT pct.id,
           (COALESCE(pct.expense_category, '') = 'marketing_advertising') AS is_commission,
           pct.amount,
           pct.delivery_challan_id,
           NULL::uuid AS sales_order_id,
           NULL::uuid AS linked_sales_invoice_id,
           pct.sales_order_allocations
    FROM public.petty_cash_transactions pct
    WHERE pct.approval_status = 'approved'
      AND pct.transaction_type = 'expense'
      AND pct.finance_expense_id IS NULL
      AND NOT COALESCE(pct.include_in_landed_cost, false)
      AND NOT (
        pct.import_container_id IS NOT NULL
        AND public.is_capitalizable_landed_cost_category(
              COALESCE(pct.expense_category, pct.transaction_type),
              COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
            )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_expenses fe_mirror
        WHERE fe_mirror.petty_cash_transaction_id = pct.id
      )
  ),
  -- Precedence 1: direct sales_invoice_item_id inside sales_order_allocations
  sii_alloc AS (
    SELECT (elem->>'sales_invoice_item_id')::uuid AS line_id,
           SUM(CASE WHEN e.is_commission THEN COALESCE((elem->>'allocated_amount')::numeric, 0) ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN COALESCE((elem->>'allocated_amount')::numeric, 0) ELSE 0 END) AS other_exp
    FROM eligible e,
    LATERAL jsonb_array_elements(COALESCE(e.sales_order_allocations, '[]'::jsonb)) AS elem
    WHERE jsonb_typeof(e.sales_order_allocations) = 'array'
      AND (elem->>'sales_invoice_item_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    GROUP BY 1
  ),
  -- Precedence 2: delivery_challan_item_id inside sales_order_allocations (when sii_id blank)
  dci_alloc AS (
    SELECT (elem->>'delivery_challan_item_id')::uuid AS dci_id,
           SUM(CASE WHEN e.is_commission THEN COALESCE((elem->>'allocated_amount')::numeric, 0) ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN COALESCE((elem->>'allocated_amount')::numeric, 0) ELSE 0 END) AS other_exp
    FROM eligible e,
    LATERAL jsonb_array_elements(COALESCE(e.sales_order_allocations, '[]'::jsonb)) AS elem
    WHERE jsonb_typeof(e.sales_order_allocations) = 'array'
      AND COALESCE(NULLIF(elem->>'sales_invoice_item_id', ''), '') = ''
      AND (elem->>'delivery_challan_item_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    GROUP BY 1
  ),
  -- Precedence 3: sales_order_id inside sales_order_allocations (when both item IDs blank)
  so_alloc AS (
    SELECT (elem->>'sales_order_id')::uuid AS so_id,
           SUM(CASE WHEN e.is_commission THEN COALESCE((elem->>'allocated_amount')::numeric, 0) ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN COALESCE((elem->>'allocated_amount')::numeric, 0) ELSE 0 END) AS other_exp
    FROM eligible e,
    LATERAL jsonb_array_elements(COALESCE(e.sales_order_allocations, '[]'::jsonb)) AS elem
    WHERE jsonb_typeof(e.sales_order_allocations) = 'array'
      AND COALESCE(NULLIF(elem->>'sales_invoice_item_id', ''), '') = ''
      AND COALESCE(NULLIF(elem->>'delivery_challan_item_id', ''), '') = ''
      AND (elem->>'sales_order_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    GROUP BY 1
  ),
  -- Precedence 4: header delivery_challan_id (only when sales_order_allocations empty)
  dc_hdr AS (
    SELECT e.delivery_challan_id AS dc_id,
           SUM(CASE WHEN e.is_commission THEN e.amount ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN e.amount ELSE 0 END) AS other_exp
    FROM eligible e
    WHERE e.delivery_challan_id IS NOT NULL
      AND COALESCE(jsonb_array_length(COALESCE(e.sales_order_allocations, '[]'::jsonb)), 0) = 0
    GROUP BY e.delivery_challan_id
  ),
  -- Precedence 5: header linked_sales_invoice_id (only when allocs empty & DC NULL)
  si_hdr AS (
    SELECT e.linked_sales_invoice_id AS invoice_id,
           SUM(CASE WHEN e.is_commission THEN e.amount ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN e.amount ELSE 0 END) AS other_exp
    FROM eligible e
    WHERE e.linked_sales_invoice_id IS NOT NULL
      AND e.delivery_challan_id IS NULL
      AND COALESCE(jsonb_array_length(COALESCE(e.sales_order_allocations, '[]'::jsonb)), 0) = 0
    GROUP BY e.linked_sales_invoice_id
  ),
  -- Precedence 6: header sales_order_id (only when allocs empty & DC/SI both NULL)
  so_hdr AS (
    SELECT e.sales_order_id AS so_id,
           SUM(CASE WHEN e.is_commission THEN e.amount ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN e.amount ELSE 0 END) AS other_exp
    FROM eligible e
    WHERE e.sales_order_id IS NOT NULL
      AND e.delivery_challan_id IS NULL
      AND e.linked_sales_invoice_id IS NULL
      AND COALESCE(jsonb_array_length(COALESCE(e.sales_order_allocations, '[]'::jsonb)), 0) = 0
    GROUP BY e.sales_order_id
  ),
  -- Combine SO alloc + header pools
  so_pool AS (
    SELECT COALESCE(a.so_id, h.so_id) AS so_id,
           COALESCE(a.comm, 0) + COALESCE(h.comm, 0) AS comm,
           COALESCE(a.other_exp, 0) + COALESCE(h.other_exp, 0) AS other_exp
    FROM so_alloc a FULL OUTER JOIN so_hdr h ON h.so_id = a.so_id
  ),
  -- Compute period-invariant denominators & deterministic rounding remainder positions
  -- across ALL eligible posted lines (NEVER filtered by p_start_date / p_end_date!).
  weighted AS (
    SELECT
      s.*,
      -- Group totals across ALL dates
      SUM(s.line_sales) OVER (PARTITION BY s.dc_id) AS dc_total_sales,
      SUM(s.quantity)   OVER (PARTITION BY s.dc_id) AS dc_total_qty,
      SUM(s.line_sales) OVER (PARTITION BY s.invoice_id) AS si_total_sales,
      SUM(s.quantity)   OVER (PARTITION BY s.invoice_id) AS si_total_qty,
      SUM(s.line_sales) OVER (PARTITION BY s.so_id) AS so_total_sales,
      SUM(s.quantity)   OVER (PARTITION BY s.so_id) AS so_total_qty,
      -- Deterministic ordering for exact cent-remainder conservation on the final line
      ROW_NUMBER() OVER (PARTITION BY s.dc_id ORDER BY s.invoice_date, s.invoice_number, s.line_id) AS dc_rn,
      COUNT(*)     OVER (PARTITION BY s.dc_id) AS dc_cnt,
      ROW_NUMBER() OVER (PARTITION BY s.invoice_id ORDER BY s.invoice_date, s.invoice_number, s.line_id) AS si_rn,
      COUNT(*)     OVER (PARTITION BY s.invoice_id) AS si_cnt,
      ROW_NUMBER() OVER (PARTITION BY s.so_id ORDER BY s.invoice_date, s.invoice_number, s.line_id) AS so_rn,
      COUNT(*)     OVER (PARTITION BY s.so_id) AS so_cnt,
      -- Raw rounded shares (prior lines)
      CASE WHEN s.dc_id IS NULL THEN 0
           WHEN SUM(s.line_sales) OVER (PARTITION BY s.dc_id) > 0
             THEN ROUND((s.line_sales / SUM(s.line_sales) OVER (PARTITION BY s.dc_id)) * COALESCE(dch.comm, 0), 2)
           WHEN SUM(s.quantity) OVER (PARTITION BY s.dc_id) > 0
             THEN ROUND((s.quantity / SUM(s.quantity) OVER (PARTITION BY s.dc_id)) * COALESCE(dch.comm, 0), 2)
           ELSE 0 END AS dc_comm_r,
      CASE WHEN s.dc_id IS NULL THEN 0
           WHEN SUM(s.line_sales) OVER (PARTITION BY s.dc_id) > 0
             THEN ROUND((s.line_sales / SUM(s.line_sales) OVER (PARTITION BY s.dc_id)) * COALESCE(dch.other_exp, 0), 2)
           WHEN SUM(s.quantity) OVER (PARTITION BY s.dc_id) > 0
             THEN ROUND((s.quantity / SUM(s.quantity) OVER (PARTITION BY s.dc_id)) * COALESCE(dch.other_exp, 0), 2)
           ELSE 0 END AS dc_other_r,
      CASE WHEN SUM(s.line_sales) OVER (PARTITION BY s.invoice_id) > 0
             THEN ROUND((s.line_sales / SUM(s.line_sales) OVER (PARTITION BY s.invoice_id)) * COALESCE(sih.comm, 0), 2)
           WHEN SUM(s.quantity) OVER (PARTITION BY s.invoice_id) > 0
             THEN ROUND((s.quantity / SUM(s.quantity) OVER (PARTITION BY s.invoice_id)) * COALESCE(sih.comm, 0), 2)
           ELSE 0 END AS si_comm_r,
      CASE WHEN SUM(s.line_sales) OVER (PARTITION BY s.invoice_id) > 0
             THEN ROUND((s.line_sales / SUM(s.line_sales) OVER (PARTITION BY s.invoice_id)) * COALESCE(sih.other_exp, 0), 2)
           WHEN SUM(s.quantity) OVER (PARTITION BY s.invoice_id) > 0
             THEN ROUND((s.quantity / SUM(s.quantity) OVER (PARTITION BY s.invoice_id)) * COALESCE(sih.other_exp, 0), 2)
           ELSE 0 END AS si_other_r,
      CASE WHEN s.so_id IS NULL THEN 0
           WHEN SUM(s.line_sales) OVER (PARTITION BY s.so_id) > 0
             THEN ROUND((s.line_sales / SUM(s.line_sales) OVER (PARTITION BY s.so_id)) * COALESCE(sop.comm, 0), 2)
           WHEN SUM(s.quantity) OVER (PARTITION BY s.so_id) > 0
             THEN ROUND((s.quantity / SUM(s.quantity) OVER (PARTITION BY s.so_id)) * COALESCE(sop.comm, 0), 2)
           ELSE 0 END AS so_comm_r,
      CASE WHEN s.so_id IS NULL THEN 0
           WHEN SUM(s.line_sales) OVER (PARTITION BY s.so_id) > 0
             THEN ROUND((s.line_sales / SUM(s.line_sales) OVER (PARTITION BY s.so_id)) * COALESCE(sop.other_exp, 0), 2)
           WHEN SUM(s.quantity) OVER (PARTITION BY s.so_id) > 0
             THEN ROUND((s.quantity / SUM(s.quantity) OVER (PARTITION BY s.so_id)) * COALESCE(sop.other_exp, 0), 2)
           ELSE 0 END AS so_other_r,
      COALESCE(sa.comm, 0) AS sa_comm,
      COALESCE(sa.other_exp, 0) AS sa_other,
      CASE WHEN s.dci_quantity > 0 THEN ROUND((s.quantity / s.dci_quantity) * COALESCE(da.comm, 0), 2) ELSE 0 END AS da_comm,
      CASE WHEN s.dci_quantity > 0 THEN ROUND((s.quantity / s.dci_quantity) * COALESCE(da.other_exp, 0), 2) ELSE 0 END AS da_other,
      COALESCE(dch.comm, 0) AS dch_comm_tot,
      COALESCE(dch.other_exp, 0) AS dch_other_tot,
      COALESCE(sih.comm, 0) AS sih_comm_tot,
      COALESCE(sih.other_exp, 0) AS sih_other_tot,
      COALESCE(sop.comm, 0) AS sop_comm_tot,
      COALESCE(sop.other_exp, 0) AS sop_other_tot
    FROM all_eligible_lines s
    LEFT JOIN sii_alloc sa ON sa.line_id = s.line_id
    LEFT JOIN dci_alloc da ON da.dci_id = s.dci_id
    LEFT JOIN dc_hdr dch ON dch.dc_id = s.dc_id
    LEFT JOIN si_hdr sih ON sih.invoice_id = s.invoice_id
    LEFT JOIN so_pool sop ON sop.so_id = s.so_id
  ),
  conserved AS (
    SELECT
      w.line_id,
      w.invoice_date,
      ROUND(
        w.sa_comm + w.da_comm
        + CASE WHEN w.dc_id IS NOT NULL AND w.dc_rn = w.dc_cnt
               THEN w.dch_comm_tot - COALESCE(SUM(w.dc_comm_r) OVER (PARTITION BY w.dc_id ORDER BY w.invoice_date, w.invoice_number, w.line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
               ELSE w.dc_comm_r END
        + CASE WHEN w.si_rn = w.si_cnt
               THEN w.sih_comm_tot - COALESCE(SUM(w.si_comm_r) OVER (PARTITION BY w.invoice_id ORDER BY w.invoice_date, w.invoice_number, w.line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
               ELSE w.si_comm_r END
        + CASE WHEN w.so_id IS NOT NULL AND w.so_rn = w.so_cnt
               THEN w.sop_comm_tot - COALESCE(SUM(w.so_comm_r) OVER (PARTITION BY w.so_id ORDER BY w.invoice_date, w.invoice_number, w.line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
               ELSE w.so_comm_r END,
        2
      ) AS sales_commission,
      ROUND(
        w.sa_other + w.da_other
        + CASE WHEN w.dc_id IS NOT NULL AND w.dc_rn = w.dc_cnt
               THEN w.dch_other_tot - COALESCE(SUM(w.dc_other_r) OVER (PARTITION BY w.dc_id ORDER BY w.invoice_date, w.invoice_number, w.line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
               ELSE w.dc_other_r END
        + CASE WHEN w.si_rn = w.si_cnt
               THEN w.sih_other_tot - COALESCE(SUM(w.si_other_r) OVER (PARTITION BY w.invoice_id ORDER BY w.invoice_date, w.invoice_number, w.line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
               ELSE w.si_other_r END
        + CASE WHEN w.so_id IS NOT NULL AND w.so_rn = w.so_cnt
               THEN w.sop_other_tot - COALESCE(SUM(w.so_other_r) OVER (PARTITION BY w.so_id ORDER BY w.invoice_date, w.invoice_number, w.line_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)
               ELSE w.so_other_r END,
        2
      ) AS other_selling_expense
    FROM weighted w
  )
  -- Date filter applied ONLY to the final report output!
  SELECT
    c.line_id,
    c.sales_commission,
    c.other_selling_expense,
    ROUND(c.sales_commission + c.other_selling_expense, 2) AS sales_expense
  FROM conserved c
  WHERE c.invoice_date BETWEEN p_start_date AND p_end_date;
END;
$function$;

-- Single source of truth: delegate legacy line_expenses RPC directly to canonical breakdown
CREATE OR REPLACE FUNCTION private.get_sales_profitability_line_expenses_impl_205418(
  p_start_date date,
  p_end_date date
)
 RETURNS TABLE(line_id uuid, sales_expense numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT b.line_id, b.sales_expense
  FROM public.get_sales_profitability_line_expense_breakdown(p_start_date, p_end_date) b;
$function$;

COMMIT;
