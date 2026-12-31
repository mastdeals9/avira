-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20270101_unify_canonical_sales_expense_allocation.sql
--
-- Establishes ONE canonical sales-expense allocation engine across EVERY
-- profitability consumer (invoice, product, batch, customer, monthly, company,
-- dashboards, and exports) by:
--   1. Upgrading public.get_sales_profitability_line_expense_breakdown(date, date)
--      to support ALL eligible sources WITHOUT double counting:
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
--   2. Rewriting private.get_sales_profitability_line_expenses_impl_205418
--      to delegate directly to public.get_sales_profitability_line_expense_breakdown,
--      guaranteeing get_sales_profitability_summary, _product_batches, and
--      _batch_orders all return identical totals to the penny.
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
  WITH scoped AS MATERIALIZED (
    SELECT sii.id AS line_id,
           si.id AS invoice_id,
           sii.delivery_challan_item_id AS dci_id,
           dci.challan_id AS dc_id,
           si.sales_order_id AS so_id,
           ROUND(sii.quantity * sii.unit_price, 2) AS line_sales,
           sii.quantity,
           COALESCE(dci.quantity, 0) AS dci_quantity
    FROM public.sales_invoice_items sii
    JOIN public.sales_invoices si ON si.id = sii.invoice_id
    LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
      AND NOT COALESCE(si.is_draft, false)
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
  -- Denominators for proportional headers (across all posted invoice lines sharing the DC/SI/SO)
  dc_totals AS (
    SELECT s.dc_id, SUM(s.line_sales) AS total_sales, SUM(s.quantity) AS total_qty
    FROM scoped s WHERE s.dc_id IS NOT NULL GROUP BY s.dc_id
  ),
  si_totals AS (
    SELECT s.invoice_id, SUM(s.line_sales) AS total_sales, SUM(s.quantity) AS total_qty
    FROM scoped s GROUP BY s.invoice_id
  ),
  so_totals AS (
    SELECT s.so_id, SUM(s.line_sales) AS total_sales, SUM(s.quantity) AS total_qty
    FROM scoped s WHERE s.so_id IS NOT NULL GROUP BY s.so_id
  ),
  -- Precedence 4: header delivery_challan_id (only when sales_order_allocations is empty)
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
  )
  SELECT
    s.line_id,
    ROUND(
      COALESCE(sa.comm, 0)
      + CASE WHEN s.dci_quantity > 0 THEN (s.quantity / s.dci_quantity) * COALESCE(da.comm, 0) ELSE 0 END
      + CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * (COALESCE(soa.comm, 0) + COALESCE(soh.comm, 0))
             WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * (COALESCE(soa.comm, 0) + COALESCE(soh.comm, 0)) ELSE 0 END
      + CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * COALESCE(dch.comm, 0)
             WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * COALESCE(dch.comm, 0) ELSE 0 END
      + CASE WHEN COALESCE(sit.total_sales, 0) > 0 THEN (s.line_sales / sit.total_sales) * COALESCE(sih.comm, 0)
             WHEN COALESCE(sit.total_qty, 0) > 0 THEN (s.quantity / sit.total_qty) * COALESCE(sih.comm, 0) ELSE 0 END,
      2
    ) AS sales_commission,
    ROUND(
      COALESCE(sa.other_exp, 0)
      + CASE WHEN s.dci_quantity > 0 THEN (s.quantity / s.dci_quantity) * COALESCE(da.other_exp, 0) ELSE 0 END
      + CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * (COALESCE(soa.other_exp, 0) + COALESCE(soh.other_exp, 0))
             WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * (COALESCE(soa.other_exp, 0) + COALESCE(soh.other_exp, 0)) ELSE 0 END
      + CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * COALESCE(dch.other_exp, 0)
             WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * COALESCE(dch.other_exp, 0) ELSE 0 END
      + CASE WHEN COALESCE(sit.total_sales, 0) > 0 THEN (s.line_sales / sit.total_sales) * COALESCE(sih.other_exp, 0)
             WHEN COALESCE(sit.total_qty, 0) > 0 THEN (s.quantity / sit.total_qty) * COALESCE(sih.other_exp, 0) ELSE 0 END,
      2
    ) AS other_selling_expense,
    ROUND(
      COALESCE(sa.comm, 0) + COALESCE(sa.other_exp, 0)
      + CASE WHEN s.dci_quantity > 0 THEN (s.quantity / s.dci_quantity) * (COALESCE(da.comm, 0) + COALESCE(da.other_exp, 0)) ELSE 0 END
      + CASE WHEN COALESCE(sot.total_sales, 0) > 0 THEN (s.line_sales / sot.total_sales) * (COALESCE(soa.comm, 0) + COALESCE(soa.other_exp, 0) + COALESCE(soh.comm, 0) + COALESCE(soh.other_exp, 0))
             WHEN COALESCE(sot.total_qty, 0) > 0 THEN (s.quantity / sot.total_qty) * (COALESCE(soa.comm, 0) + COALESCE(soa.other_exp, 0) + COALESCE(soh.comm, 0) + COALESCE(soh.other_exp, 0)) ELSE 0 END
      + CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * (COALESCE(dch.comm, 0) + COALESCE(dch.other_exp, 0))
             WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * (COALESCE(dch.comm, 0) + COALESCE(dch.other_exp, 0)) ELSE 0 END
      + CASE WHEN COALESCE(sit.total_sales, 0) > 0 THEN (s.line_sales / sit.total_sales) * (COALESCE(sih.comm, 0) + COALESCE(sih.other_exp, 0))
             WHEN COALESCE(sit.total_qty, 0) > 0 THEN (s.quantity / sit.total_qty) * (COALESCE(sih.comm, 0) + COALESCE(sih.other_exp, 0)) ELSE 0 END,
      2
    ) AS sales_expense
  FROM scoped s
  LEFT JOIN sii_alloc sa ON sa.line_id = s.line_id
  LEFT JOIN dci_alloc da ON da.dci_id = s.dci_id
  LEFT JOIN so_alloc soa ON soa.so_id = s.so_id
  LEFT JOIN dc_totals dct ON dct.dc_id = s.dc_id
  LEFT JOIN dc_hdr dch ON dch.dc_id = s.dc_id
  LEFT JOIN si_totals sit ON sit.invoice_id = s.invoice_id
  LEFT JOIN si_hdr sih ON sih.invoice_id = s.invoice_id
  LEFT JOIN so_totals sot ON sot.so_id = s.so_id
  LEFT JOIN so_hdr soh ON soh.so_id = s.so_id;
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
