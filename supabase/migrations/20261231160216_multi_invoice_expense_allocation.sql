-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20261231_multi_invoice_expense_allocation.sql
--
-- P0: Restores audited multi-invoice analytical allocation for sales expenses
--     (including Marketing & Advertising / Sales Commission) WITHOUT reposting
--     financial journals, changing payment status, or altering inventory valuation.
--
-- Includes:
--   1. public.finance_expense_allocation_audit_log (append-only audit trail)
--   2. Hardened update_finance_expense_analytical_allocation:
--      - Rejects negative allocations & duplicate invoice/DC item IDs
--      - Requires non-empty sum == finance_expenses.amount (within 0.05)
--      - Allows clearing to [] (intentionally unallocated)
--      - Syncs linked_sales_invoice_id ONLY when 1 unique invoice is allocated
--        (sets NULL when multi-invoice or unallocated so header is never misleading)
--      - Appends immutable audit row (actor_id, before/after JSON)
--   3. New public.get_sales_profitability_line_expense_breakdown(date, date):
--      Returns (line_id, sales_commission, other_selling_expense, sales_expense)
--      matching sales_invoice_item_id directly, then DC item, DC, and SO
--      without EVER double-counting commission or altering GL accounting.
-- =============================================================================



CREATE TABLE IF NOT EXISTS public.finance_expense_allocation_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id uuid NOT NULL REFERENCES public.finance_expenses(id) ON DELETE RESTRICT,
  actor_id uuid REFERENCES auth.users(id),
  before_delivery_challan_id uuid,
  after_delivery_challan_id uuid,
  before_linked_sales_invoice_id uuid,
  after_linked_sales_invoice_id uuid,
  before_allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
  after_allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
  changed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.finance_expense_allocation_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.finance_expense_allocation_audit_log FROM anon;
REVOKE UPDATE, DELETE ON public.finance_expense_allocation_audit_log FROM authenticated;

DROP POLICY IF EXISTS fe_alloc_audit_select ON public.finance_expense_allocation_audit_log;
CREATE POLICY fe_alloc_audit_select ON public.finance_expense_allocation_audit_log
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'accounts', 'auditor_ca', 'manager')
  ));

CREATE OR REPLACE FUNCTION private.update_finance_expense_analytical_allocati_impl_262985(
  p_expense_id uuid,
  p_delivery_challan_id uuid DEFAULT NULL::uuid,
  p_allocations jsonb DEFAULT '[]'::jsonb
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%ROWTYPE;
  v_alloc_sum numeric := 0;
  v_alloc_len integer := 0;
  v_dup_count integer := 0;
  v_neg_count integer := 0;
  v_unique_invoices integer := 0;
  v_next_header_si uuid := NULL;
  v_clean_allocs jsonb := COALESCE(p_allocations, '[]'::jsonb);
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_exp FROM public.finance_expenses WHERE id = p_expense_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;

  IF jsonb_typeof(v_clean_allocs) <> 'array' THEN
    RAISE EXCEPTION 'Allocations payload must be a JSON array';
  END IF;

  v_alloc_len := jsonb_array_length(v_clean_allocs);
  IF v_alloc_len > 0 THEN
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_clean_allocs) a WHERE a->>'sales_invoice_item_id' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.sales_invoice_items i JOIN public.sales_invoices si ON si.id=i.invoice_id WHERE i.id=(a->>'sales_invoice_item_id')::uuid AND i.invoice_id=(a->>'sales_invoice_id')::uuid AND NOT COALESCE(si.is_draft,false) AND COALESCE(si.document_status,'posted')='posted')) THEN RAISE EXCEPTION 'Invoice allocation must match a posted invoice line'; END IF;
    -- Reject negative allocations
    SELECT COUNT(*) INTO v_neg_count
    FROM jsonb_array_elements(v_clean_allocs) AS elem
    WHERE COALESCE((elem->>'allocated_amount')::numeric, 0) < 0;
    IF v_neg_count > 0 THEN
      RAISE EXCEPTION 'Allocated amounts cannot be negative';
    END IF;

    -- Reject duplicate sales_invoice_item_id or delivery_challan_item_id
    SELECT COUNT(*) INTO v_dup_count
    FROM (
      SELECT COALESCE(
               NULLIF(elem->>'sales_invoice_item_id', ''),
               NULLIF(elem->>'delivery_challan_item_id', '')
             ) AS item_key
      FROM jsonb_array_elements(v_clean_allocs) AS elem
      WHERE COALESCE(NULLIF(elem->>'sales_invoice_item_id', ''), NULLIF(elem->>'delivery_challan_item_id', '')) IS NOT NULL
      GROUP BY 1
      HAVING COUNT(*) > 1
    ) dups;
    IF v_dup_count > 0 THEN
      RAISE EXCEPTION 'Duplicate allocation line detected';
    END IF;

    -- Validate balanced total
    SELECT COALESCE(SUM(COALESCE((elem->>'allocated_amount')::numeric, 0)), 0)
      INTO v_alloc_sum
      FROM jsonb_array_elements(v_clean_allocs) AS elem;
    IF ABS(v_alloc_sum - COALESCE(v_exp.amount, 0)) > 0.05 THEN
      RAISE EXCEPTION 'Allocated total (%) must equal expense amount (%)', v_alloc_sum, v_exp.amount;
    END IF;

    -- Set header linked_sales_invoice_id only when exactly 1 unique invoice is allocated
    SELECT COUNT(DISTINCT elem->>'sales_invoice_id') INTO v_unique_invoices
    FROM jsonb_array_elements(v_clean_allocs) AS elem
    WHERE (elem->>'sales_invoice_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

    IF v_unique_invoices = 1 THEN
      SELECT (elem->>'sales_invoice_id')::uuid INTO v_next_header_si
      FROM jsonb_array_elements(v_clean_allocs) AS elem
      WHERE (elem->>'sales_invoice_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      LIMIT 1;
    ELSE
      v_next_header_si := NULL;
    END IF;
  ELSE
    v_next_header_si := NULL;
  END IF;

  INSERT INTO public.finance_expense_allocation_audit_log (
    expense_id, actor_id,
    before_delivery_challan_id, after_delivery_challan_id,
    before_linked_sales_invoice_id, after_linked_sales_invoice_id,
    before_allocations, after_allocations
  ) VALUES (
    p_expense_id, auth.uid(),
    v_exp.delivery_challan_id, p_delivery_challan_id,
    v_exp.linked_sales_invoice_id, v_next_header_si,
    COALESCE(v_exp.sales_order_allocations, '[]'::jsonb), v_clean_allocs
  );

  -- Analytical update ONLY — zero changes to amount, paid_amount, approval_status, or journal_entries
  UPDATE public.finance_expenses
     SET delivery_challan_id = p_delivery_challan_id,
         linked_sales_invoice_id = v_next_header_si,
         sales_order_allocations = v_clean_allocs
   WHERE id = p_expense_id;

  RETURN p_expense_id;
END;
$function$;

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
  ),
  -- Direct sales_invoice_item_id allocations (highest precedence — never double counted!)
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
  -- Legacy delivery_challan_item_id allocations (only rows without sales_invoice_item_id)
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
  -- Legacy header DC-level expenses (only when sales_order_allocations is empty)
  dc_totals AS (
    SELECT s.dc_id, SUM(s.line_sales) AS total_sales, SUM(s.quantity) AS total_qty
    FROM scoped s WHERE s.dc_id IS NOT NULL GROUP BY s.dc_id
  ),
  dc_hdr AS (
    SELECT e.delivery_challan_id AS dc_id,
           SUM(CASE WHEN e.is_commission THEN e.amount ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN e.amount ELSE 0 END) AS other_exp
    FROM eligible e
    WHERE e.delivery_challan_id IS NOT NULL
      AND COALESCE(jsonb_array_length(COALESCE(e.sales_order_allocations, '[]'::jsonb)), 0) = 0
    GROUP BY e.delivery_challan_id
  ),
  -- Legacy header single-invoice link (only when sales_order_allocations is empty & no DC link)
  si_totals AS (
    SELECT s.invoice_id, SUM(s.line_sales) AS total_sales, SUM(s.quantity) AS total_qty
    FROM scoped s GROUP BY s.invoice_id
  ),
  si_hdr AS (
    SELECT e.linked_sales_invoice_id AS invoice_id,
           SUM(CASE WHEN e.is_commission THEN e.amount ELSE 0 END) AS comm,
           SUM(CASE WHEN NOT e.is_commission THEN e.amount ELSE 0 END) AS other_exp
    FROM eligible e
    WHERE e.linked_sales_invoice_id IS NOT NULL
      AND e.delivery_challan_id IS NULL
      AND COALESCE(jsonb_array_length(COALESCE(e.sales_order_allocations, '[]'::jsonb)), 0) = 0
    GROUP BY e.linked_sales_invoice_id
  )
  SELECT
    s.line_id,
    ROUND(
      COALESCE(sa.comm, 0)
      + CASE WHEN s.dci_quantity > 0 THEN (s.quantity / s.dci_quantity) * COALESCE(da.comm, 0) ELSE 0 END
      + CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * COALESCE(dch.comm, 0)
             WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * COALESCE(dch.comm, 0) ELSE 0 END
      + CASE WHEN COALESCE(sit.total_sales, 0) > 0 THEN (s.line_sales / sit.total_sales) * COALESCE(sih.comm, 0)
             WHEN COALESCE(sit.total_qty, 0) > 0 THEN (s.quantity / sit.total_qty) * COALESCE(sih.comm, 0) ELSE 0 END,
      2
    ) AS sales_commission,
    ROUND(
      COALESCE(sa.other_exp, 0)
      + CASE WHEN s.dci_quantity > 0 THEN (s.quantity / s.dci_quantity) * COALESCE(da.other_exp, 0) ELSE 0 END
      + CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * COALESCE(dch.other_exp, 0)
             WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * COALESCE(dch.other_exp, 0) ELSE 0 END
      + CASE WHEN COALESCE(sit.total_sales, 0) > 0 THEN (s.line_sales / sit.total_sales) * COALESCE(sih.other_exp, 0)
             WHEN COALESCE(sit.total_qty, 0) > 0 THEN (s.quantity / sit.total_qty) * COALESCE(sih.other_exp, 0) ELSE 0 END,
      2
    ) AS other_selling_expense,
    ROUND(
      COALESCE(sa.comm, 0) + COALESCE(sa.other_exp, 0)
      + CASE WHEN s.dci_quantity > 0 THEN (s.quantity / s.dci_quantity) * (COALESCE(da.comm, 0) + COALESCE(da.other_exp, 0)) ELSE 0 END
      + CASE WHEN COALESCE(dct.total_sales, 0) > 0 THEN (s.line_sales / dct.total_sales) * (COALESCE(dch.comm, 0) + COALESCE(dch.other_exp, 0))
             WHEN COALESCE(dct.total_qty, 0) > 0 THEN (s.quantity / dct.total_qty) * (COALESCE(dch.comm, 0) + COALESCE(dch.other_exp, 0)) ELSE 0 END
      + CASE WHEN COALESCE(sit.total_sales, 0) > 0 THEN (s.line_sales / sit.total_sales) * (COALESCE(sih.comm, 0) + COALESCE(sih.other_exp, 0))
             WHEN COALESCE(sit.total_qty, 0) > 0 THEN (s.quantity / sit.total_qty) * (COALESCE(sih.comm, 0) + COALESCE(sih.other_exp, 0)) ELSE 0 END,
      2
    ) AS sales_expense
  FROM scoped s
  LEFT JOIN sii_alloc sa ON sa.line_id = s.line_id
  LEFT JOIN dci_alloc da ON da.dci_id = s.dci_id
  LEFT JOIN dc_totals dct ON dct.dc_id = s.dc_id
  LEFT JOIN dc_hdr dch ON dch.dc_id = s.dc_id
  LEFT JOIN si_totals sit ON sit.invoice_id = s.invoice_id
  LEFT JOIN si_hdr sih ON sih.invoice_id = s.invoice_id;
END;
$function$;


REVOKE ALL ON public.finance_expense_allocation_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.finance_expense_allocation_audit_log TO authenticated;
REVOKE EXECUTE ON FUNCTION public.get_sales_profitability_line_expense_breakdown(date,date) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_sales_profitability_line_expense_breakdown(date,date) TO authenticated;