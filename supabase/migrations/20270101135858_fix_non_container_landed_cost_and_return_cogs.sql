DO $guard$ BEGIN IF NOT (pg_get_functiondef('public.recalculate_batch_landed_cost(uuid)'::regprocedure) = $expected$CREATE OR REPLACE FUNCTION public.recalculate_batch_landed_cost(p_batch_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_direct_cost numeric;
  v_b record;
  v_new_unit_cost numeric;
  v_old_unit_cost numeric;
  v_old_alloc numeric;
BEGIN
  SELECT * INTO v_b FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF v_b.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(v_b.import_container_id);
    RETURN;
  END IF;

  v_direct_cost := ROUND(public.calculate_batch_direct_landed_cost(p_batch_id), 2);
  v_old_alloc := ROUND(COALESCE(v_b.import_cost_allocated, 0), 2);

  IF COALESCE(v_b.cost_locked, false) THEN
    IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') <> 'on'
       AND ABS(v_old_alloc - v_direct_cost) > 0.01 THEN
      RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
        COALESCE(v_b.batch_number, v_b.id::text),
        v_old_alloc,
        v_direct_cost
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;

  v_new_unit_cost := ROUND(
    COALESCE(v_b.import_price, 0)
    + COALESCE(v_b.duty_charges, 0)
    + COALESCE(v_b.freight_charges, 0) / NULLIF(v_b.import_quantity, 0)
    + COALESCE(v_b.other_charges, 0) / NULLIF(v_b.import_quantity, 0)
    + v_direct_cost / NULLIF(v_b.import_quantity, 0),
    8
  );
  v_old_unit_cost := ROUND(COALESCE(v_b.landed_cost_per_unit, v_b.cost_per_unit, 0), 8);

  UPDATE public.batches
     SET import_cost_allocated = v_direct_cost,
         final_landed_cost = ROUND((COALESCE(v_b.import_price, 0) + COALESCE(v_b.duty_charges, 0)) * COALESCE(v_b.import_quantity, 0) + COALESCE(v_b.freight_charges, 0) + COALESCE(v_b.other_charges, 0) + v_direct_cost, 2),
         landed_cost_per_unit = v_new_unit_cost,
         cost_per_unit = v_new_unit_cost,
         updated_at = now()
   WHERE id = p_batch_id;

  -- Propagate whenever unit cost OR allocated cost changes (incl. fully sold batches)
  IF (v_new_unit_cost IS DISTINCT FROM v_old_unit_cost)
     OR (ABS(v_direct_cost - v_old_alloc) > 0.01) THEN
    PERFORM public.propagate_batch_cost_change(p_batch_id);
  END IF;
END;
$function$
$expected$ AND pg_get_functiondef('private.get_sales_profitability_summary_impl_205419(date,date)'::regprocedure) = $expected$CREATE OR REPLACE FUNCTION private.get_sales_profitability_summary_impl_205419(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF auth.role() <> 'service_role'
     AND current_user <> 'service_role'
     AND session_user <> 'postgres'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.user_profiles
      WHERE id = auth.uid()
        AND is_active = true
        AND role IN ('admin', 'accounts', 'auditor_ca', 'manager')
    ) THEN
      RAISE EXCEPTION 'Permission denied: unauthorized to access sales profitability reports';
    END IF;
  END IF;

  WITH lines AS (
    SELECT ar.*,
           si.invoice_date,
           si.invoice_number,
           si.customer_id,
           COALESCE(c.company_name, 'Unknown Customer') AS customer_name,
           si.sales_order_id,
           so.so_number,
           sii.unit_price,
           ROUND(sii.quantity * sii.unit_price, 2) AS line_gross_sales,
           p.product_name,
           COALESCE(p.product_code, '') AS product_code,
           COALESCE(p.unit, 'kg') AS product_unit,
           b.batch_number,
           COALESCE(le.sales_expense, 0) AS line_sales_expense,
           dci.challan_id AS dc_id,
           dc.challan_number AS dc_number
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    JOIN public.products p ON p.id = ar.product_id
    LEFT JOIN public.customers c ON c.id = si.customer_id
    LEFT JOIN public.sales_orders so ON so.id = si.sales_order_id
    LEFT JOIN public.batches b ON b.id = ar.batch_id
    LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    LEFT JOIN public.delivery_challans dc ON dc.id = dci.challan_id
    LEFT JOIN public.get_sales_profitability_line_expenses(p_start_date, p_end_date) le
      ON le.line_id = ar.line_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  cn_headers AS (
    SELECT cn.id,
           cn.credit_note_date,
           cn.credit_note_number,
           COALESCE(cn.credit_note_type, 'physical_return') AS credit_note_type,
           COALESCE(cn.subtotal, 0) AS subtotal,
           cn.original_invoice_id,
           cn.customer_id
    FROM public.credit_notes cn
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  cn_items AS (
    SELECT ch.id AS credit_note_id,
           ch.credit_note_date,
           ch.credit_note_number,
           ch.credit_note_type,
           cni.id AS credit_note_item_id,
           cni.product_id,
           cni.batch_id,
           COALESCE(cni.quantity, 0) AS quantity,
           COALESCE(cni.total_price, 0) AS return_revenue,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE COALESCE(cni.quantity, 0) END AS return_qty,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE public.get_credit_note_item_fifo_cogs(cni.id) END AS return_cogs
    FROM cn_headers ch
    JOIN public.credit_note_items cni ON cni.credit_note_id = ch.id
  ),
  cn_item_totals AS (
    SELECT credit_note_id,
           SUM(return_revenue) AS item_return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(COALESCE(return_cogs, 0)) AS resolved_return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY credit_note_id
  ),
  cn_gl AS (
    SELECT ch.id AS credit_note_id,
           COALESCE((
             SELECT SUM(jel.credit - jel.debit)
             FROM public.journal_entries je
             JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
             JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
             WHERE je.reference_id = ch.id
               AND je.source_module = 'credit_note_cogs'
               AND je.is_posted = true
               AND NOT COALESCE(je.is_reversed, false)
               AND NOT COALESCE(je.is_cancelled, false)
               AND coa.code = '5100'
           ), 0) AS posted_return_cogs
    FROM cn_headers ch
    WHERE ch.credit_note_type <> 'commercial_credit'
  ),
  cn_quality AS (
    SELECT ch.id,
           ch.credit_note_date,
           ch.credit_note_type,
           ch.subtotal,
           COALESCE(it.item_return_revenue, 0) AS item_return_revenue,
           COALESCE(it.return_qty, 0) AS return_qty,
           COALESCE(it.resolved_return_cogs, 0) AS resolved_return_cogs,
           COALESCE(it.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           COALESCE(gl.posted_return_cogs, 0) AS posted_return_cogs,
           (it.credit_note_id IS NULL OR ABS(ch.subtotal - COALESCE(it.item_return_revenue, 0)) > 0.01)
             AS item_subtotal_mismatch
    FROM cn_headers ch
    LEFT JOIN cn_item_totals it ON it.credit_note_id = ch.id
    LEFT JOIN cn_gl gl ON gl.credit_note_id = ch.id
  ),
  returns AS (
    SELECT COALESCE(SUM(subtotal), 0) AS total_return_revenue,
           COALESCE(SUM(return_qty), 0) AS total_return_qty,
           COALESCE(SUM(posted_return_cogs), 0) AS total_return_cogs,
           COALESCE(SUM(resolved_return_cogs), 0) AS resolved_item_return_cogs,
           COALESCE(SUM(unresolved_return_cogs_count), 0)::int AS unresolved_return_cogs_count,
           COUNT(*) FILTER (WHERE item_subtotal_mismatch)::int AS item_subtotal_mismatch_count,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit'
               AND ABS(posted_return_cogs - resolved_return_cogs) > 0.05
           )::int AS return_cogs_allocation_mismatch_count
    FROM cn_quality
  ),
  prod_returns AS (
    SELECT product_id,
           COALESCE(SUM(return_revenue), 0) AS return_revenue,
           COALESCE(SUM(return_qty), 0) AS return_qty,
           COALESCE(SUM(CASE WHEN return_cogs IS NULL THEN 0 ELSE return_cogs END), 0) AS return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY product_id
  ),
  product_keys AS (
    SELECT product_id FROM lines
    UNION
    SELECT product_id FROM cn_items
  ),
  product_sales AS (
    SELECT l.product_id,
           MAX(l.product_name) AS product_name,
           MAX(l.product_code) AS product_code,
           MAX(l.product_unit) AS product_unit,
           SUM(l.quantity) AS sold_qty,
           SUM(l.line_gross_sales) AS gross_sales,
           SUM(l.authoritative_cogs) AS product_cost,
           SUM(l.line_gross_sales) FILTER (WHERE l.authoritative_cogs IS NOT NULL) AS costed_revenue,
           SUM(l.line_sales_expense) AS sales_expenses,
           COUNT(l.authoritative_cogs) AS costed_lines,
           COUNT(*) AS total_lines,
           COUNT(*) FILTER (WHERE l.authoritative_cogs IS NULL) AS unresolved_sales_cogs_count,
           COUNT(DISTINCT l.invoice_id) AS order_count
    FROM lines l
    GROUP BY l.product_id
  ),
  products_report AS (
    SELECT pk.product_id,
           COALESCE(ps.product_name, p.product_name, 'Unknown Product') AS product_name,
           COALESCE(ps.product_code, p.product_code, '') AS product_code,
           COALESCE(ps.product_unit, p.unit, 'kg') AS product_unit,
           COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0) AS total_qty_sold,
           COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0) AS total_revenue,
           COALESCE(ps.costed_revenue, 0) - COALESCE(pr.return_revenue, 0) AS costed_revenue,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0)
           END AS total_cogs,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
           END AS gross_profit,
           COALESCE(ps.sales_expenses, 0) AS total_sales_expenses,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                  - COALESCE(ps.sales_expenses, 0)
           END AS profit_after_sales_expenses,
           COALESCE(ps.costed_lines, 0) AS costed_lines,
           COALESCE(ps.total_lines, 0) AS total_lines,
           COALESCE(ps.order_count, 0) AS order_count,
           COALESCE(pr.return_revenue, 0) AS return_revenue,
           COALESCE(pr.return_qty, 0) AS return_qty,
           COALESCE(pr.return_cogs, 0) AS resolved_return_cogs,
           COALESCE(pr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           (COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
             OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0) AS has_unreported_cost,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS avg_landed_cost,
           ROUND(
             (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS avg_selling_price,
           ROUND(
             COALESCE(ps.sales_expenses, 0)
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS sales_expense_per_unit,
           ROUND(
             ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) - COALESCE(ps.sales_expenses, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS net_selling_price_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                - COALESCE(ps.sales_expenses, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS profit_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             WHEN (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) = 0 THEN NULL
             ELSE ROUND(
               (
                 (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                 - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                 - COALESCE(ps.sales_expenses, 0)
               )
               / (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) * 100, 2
             )
           END AS profit_margin_pct
    FROM product_keys pk
    JOIN public.products p ON p.id = pk.product_id
    LEFT JOIN product_sales ps ON ps.product_id = pk.product_id
    LEFT JOIN prod_returns pr ON pr.product_id = pk.product_id
  ),
  cancelled_headers AS (
    SELECT id,
           COALESCE(total_amount, 0) AS total_amount,
           COALESCE(subtotal, 0) AS subtotal
    FROM public.sales_invoices
    WHERE invoice_date BETWEEN p_start_date AND p_end_date
      AND NOT public.is_reportable_sales_invoice(document_status, is_draft, notes)
      AND (
        document_status = 'cancelled'
        OR COALESCE(notes, '') LIKE '[CANCELLED%'
        OR LOWER(COALESCE(notes, '')) LIKE 'cancelled%'
      )
  ),
  cancelled_invoices_data AS (
    SELECT COUNT(ch.id)::int AS cancelled_count,
           COALESCE(SUM(ch.total_amount), 0)::numeric AS cancelled_total_amount,
           COALESCE(SUM(ch.subtotal), 0)::numeric AS cancelled_subtotal,
           COALESCE((
             SELECT SUM(sii.quantity)
             FROM public.sales_invoice_items sii
             WHERE sii.invoice_id IN (SELECT id FROM cancelled_headers)
           ), 0)::numeric AS cancelled_total_qty
    FROM cancelled_headers ch
  ),
  inv AS (
    SELECT invoice_id,
           MAX(invoice_date) AS invoice_date,
           MAX(posted_invoice_cogs) AS posted_invoice_cogs,
           SUM(line_gross_sales) AS gross_sales,
           SUM(authoritative_cogs) AS item_cogs_sum,
           COUNT(*) FILTER (WHERE authoritative_cogs IS NULL) AS unresolved_cogs_lines,
           SUM(line_sales_expense) AS sales_expenses,
           SUM(quantity) AS total_qty_sold
    FROM lines
    GROUP BY invoice_id
  ),
  invoice_totals AS (
    SELECT invoice_id,
           invoice_date,
           gross_sales,
           CASE WHEN unresolved_cogs_lines > 0 THEN 0::numeric
                ELSE COALESCE(item_cogs_sum, posted_invoice_cogs, 0::numeric) END AS report_product_cost,
           sales_expenses,
           total_qty_sold,
           unresolved_cogs_lines
    FROM inv
  ),
  unallocated_rows AS (
    SELECT DATE_TRUNC('month', fe.expense_date)::date AS month_start,
           COALESCE(fe.amount, 0) AS amount,
           'finance_expense'::text AS source_type,
           COALESCE(fe.voucher_number, fe.id::text) AS reference_number,
           fe.expense_date::text AS expense_date,
           fe.expense_category AS expense_category,
           COALESCE(fe.description, '') AS description
    FROM public.finance_expenses fe
    WHERE fe.expense_date BETWEEN p_start_date AND p_end_date
      AND (
        fe.expense_category IN (
          'delivery_sales', 'loading_sales', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1
          FROM public.expense_categories ec
          WHERE ec.category_key = fe.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND fe.approval_status = 'approved'
      AND fe.batch_id IS NULL
      AND fe.import_container_id IS NULL
      AND fe.delivery_challan_id IS NULL
      AND fe.sales_order_id IS NULL
      AND fe.linked_sales_invoice_id IS NULL
      AND CASE
            WHEN fe.sales_order_allocations IS NULL THEN true
            WHEN jsonb_typeof(fe.sales_order_allocations) = 'array'
              THEN jsonb_array_length(fe.sales_order_allocations) = 0
            ELSE false
          END
    UNION ALL
    SELECT DATE_TRUNC('month', pct.transaction_date)::date AS month_start,
           GREATEST(COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0), 0)::numeric AS amount,
           'petty_cash'::text AS source_type,
           COALESCE(pct.transaction_number, pct.id::text) AS reference_number,
           pct.transaction_date::text AS expense_date,
           pct.expense_category AS expense_category,
           COALESCE(pct.description, '') AS description
    FROM public.petty_cash_transactions pct
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE((a.elem->>'allocated_amount')::numeric, 0)), 0) AS allocated_amount
      FROM jsonb_array_elements(
        CASE
          WHEN pct.sales_order_allocations IS NOT NULL AND jsonb_typeof(pct.sales_order_allocations) = 'array'
            THEN pct.sales_order_allocations
          ELSE '[]'::jsonb
        END
      ) AS a(elem)
    ) alloc
    WHERE pct.transaction_date BETWEEN p_start_date AND p_end_date
      AND pct.transaction_type = 'expense'
      AND pct.approval_status = 'approved'
      AND (
        pct.expense_category IN (
          'delivery_sales', 'loading_sales', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1 FROM public.expense_categories ec
          WHERE ec.category_key = pct.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND (
        (
          pct.sales_order_allocations IS NOT NULL
          AND jsonb_typeof(pct.sales_order_allocations) = 'array'
          AND jsonb_array_length(pct.sales_order_allocations) > 0
        )
        OR (
          pct.delivery_challan_id IS NULL
          AND (
            pct.sales_order_allocations IS NULL
            OR jsonb_typeof(pct.sales_order_allocations) != 'array'
            OR jsonb_array_length(pct.sales_order_allocations) = 0
          )
        )
      )
      AND pct.finance_expense_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_expenses fe_pc
        WHERE fe_pc.petty_cash_transaction_id = pct.id
      )
      AND COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0) > 0.01
  ),
  unallocated AS (
    SELECT COALESCE(SUM(amount), 0) AS amount FROM unallocated_rows
  ),
  monthly_unallocated AS (
    SELECT month_start, SUM(amount) AS amount
    FROM unallocated_rows
    GROUP BY month_start
  ),
  monthly_sales AS (
    SELECT DATE_TRUNC('month', invoice_date)::date AS month_start,
           SUM(gross_sales) AS gross_sales,
           SUM(report_product_cost) AS product_cost,
           SUM(sales_expenses) AS sales_expenses,
           SUM(total_qty_sold) AS total_qty_sold,
           COUNT(*) AS order_count,
           BOOL_OR(unresolved_cogs_lines > 0) AS has_unreported_cost
    FROM invoice_totals
    GROUP BY 1
  ),
  monthly_returns AS (
    SELECT DATE_TRUNC('month', credit_note_date)::date AS month_start,
           SUM(subtotal) AS return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(posted_return_cogs) AS return_cogs,
           SUM(unresolved_return_cogs_count) AS unresolved_return_cogs_count
    FROM cn_quality
    GROUP BY 1
  ),
  months AS (
    SELECT COALESCE(ms.month_start, mr.month_start, mu.month_start) AS month_start,
           TO_CHAR(COALESCE(ms.month_start, mr.month_start, mu.month_start), 'Mon YYYY') AS month_label,
           COALESCE(ms.gross_sales, 0) AS gross_sales_before_returns,
           COALESCE(mr.return_revenue, 0) AS sales_returns,
           COALESCE(ms.gross_sales, 0) - COALESCE(mr.return_revenue, 0) AS net_sales,
           COALESCE(ms.product_cost, 0) - COALESCE(mr.return_cogs, 0) AS net_product_cost,
           COALESCE(ms.sales_expenses, 0) + COALESCE(mu.amount, 0) AS sales_expenses,
           COALESCE(ms.total_qty_sold, 0) - COALESCE(mr.return_qty, 0) AS total_qty_sold,
           COALESCE(ms.order_count, 0) AS order_count,
           COALESCE(ms.has_unreported_cost, false) AS has_unreported_cost,
           COALESCE(mr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count
    FROM monthly_sales ms
    FULL OUTER JOIN monthly_returns mr ON mr.month_start = ms.month_start
    FULL OUTER JOIN monthly_unallocated mu
      ON mu.month_start = COALESCE(ms.month_start, mr.month_start)
  ),
  company AS (
    SELECT COALESCE(SUM(gross_sales), 0) AS gross_sales,
           COALESCE(SUM(report_product_cost), 0) AS product_cost,
           COALESCE(SUM(sales_expenses), 0) + (SELECT amount FROM unallocated) AS sales_expenses,
           (SELECT amount FROM unallocated) AS unallocated_sales_expenses,
           COALESCE((SELECT SUM(total_qty_sold) FROM products_report), 0) AS total_qty_sold,
           COUNT(*) AS order_count,
           (SELECT COUNT(*) FROM products_report) AS product_count,
           COALESCE((SELECT total_return_revenue FROM returns), 0) AS sales_returns,
           COALESCE((SELECT total_return_cogs FROM returns), 0) AS return_cogs,
           COALESCE(BOOL_OR(unresolved_cogs_lines > 0), false) AS has_unreported_cost
    FROM invoice_totals
  ),
  gl_5100 AS (
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_net_cogs
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  landed_cost_reclass_5100 AS (
    SELECT (
      COALESCE(SUM(jel.debit - jel.credit), 0)
      - COALESCE((
          SELECT SUM(hlcr.delta)
          FROM public.historical_layer_cogs_reconciliations hlcr
          JOIN public.sales_invoices si ON si.id = hlcr.sales_invoice_id
          JOIN public.journal_entries je2 ON je2.id = hlcr.journal_entry_id
          WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
            AND je2.source_module = 'landed_cost_inventory_reclass'
            AND je2.is_posted = true
            AND NOT COALESCE(je2.is_reversed, false)
            AND NOT COALESCE(je2.is_cancelled, false)
            AND je2.entry_date BETWEEN p_start_date AND p_end_date
        ), 0)
    ) AS reclass_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  reclass_5100_lines AS (
    SELECT je.id AS journal_id,
           je.entry_number,
           je.entry_date,
           je.reference_id,
           je.description AS journal_description,
           jel.id AS journal_entry_line_id,
           (jel.debit - jel.credit) AS line_amount,
           (
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               JOIN public.journal_entries allocation_je ON allocation_je.id = cta.journal_entry_id
               WHERE cta.journal_entry_line_id = jel.id
                 AND allocation_je.is_posted = true
                 AND NOT COALESCE(allocation_je.is_reversed, false)
                 AND NOT COALESCE(allocation_je.is_cancelled, false)
             ), 0)
             +
             COALESCE((
               SELECT SUM(lcra.reconciled_amount)
               FROM public.landed_cost_reclass_allocations lcra
               WHERE lcra.journal_entry_line_id = jel.id
                 AND lcra.allocation_type IN ('already_in_invoice_cogs', 'inventory_fx_alignment', 'inventory_gl_prior_offset')
             ), 0)
           ) AS allocated_amount
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
  ),
  landed_cost_reclass_sources AS (
    -- Expense vouchers named in the original source journal description.
    SELECT DISTINCT r.journal_id, fe.import_container_id
    FROM reclass_5100_lines r
    CROSS JOIN LATERAL regexp_matches(
      COALESCE(r.journal_description, ''),
      '(EXP/[0-9]{2}-[0-9]{2}/[0-9]+|EXP/[0-9]{2}/[0-9]+)',
      'g'
    ) AS m(voucher_parts)
    JOIN public.finance_expenses fe
      ON fe.voucher_number = m.voucher_parts[1]
    WHERE fe.import_container_id IS NOT NULL

    UNION

    -- Historical petty-cash import loading is linked only when its source pool
    -- exactly reconciles to the clearing credit in the same journal.
    SELECT DISTINCT r.journal_id, pct.import_container_id
    FROM reclass_5100_lines r
    JOIN LATERAL (
      SELECT COALESCE(SUM(src_pct.amount), 0) AS source_amount
      FROM public.petty_cash_transactions src_pct
      WHERE src_pct.transaction_type = 'expense'
        AND src_pct.expense_category = 'loading_import'
        AND src_pct.import_container_id IS NOT NULL
        AND src_pct.description ILIKE 'Historical cash loading/unloading charges%'
    ) source_pool ON true
    JOIN LATERAL (
      SELECT COALESCE(SUM(clear_line.credit - clear_line.debit), 0) AS cleared_amount
      FROM public.journal_entry_lines clear_line
      JOIN public.chart_of_accounts clear_coa ON clear_coa.id = clear_line.account_id
      WHERE clear_line.journal_entry_id = r.journal_id
        AND clear_coa.code = '5300'
    ) clearing_pool ON true
    JOIN public.petty_cash_transactions pct
      ON pct.transaction_type = 'expense'
     AND pct.expense_category = 'loading_import'
     AND pct.import_container_id IS NOT NULL
     AND pct.description ILIKE 'Historical cash loading/unloading charges%'
    WHERE r.journal_description ILIKE '%historical company petty cash loading%'
      AND ABS(source_pool.source_amount - clearing_pool.cleared_amount) <= 0.01

    UNION

    -- FX/inventory alignment journals carry their source import-container ID.
    SELECT DISTINCT r.journal_id, ic.id AS import_container_id
    FROM reclass_5100_lines r
    JOIN public.import_containers ic ON ic.id = r.reference_id
  ),
  unallocated_landed_cost_reclass_scope AS (
    SELECT COALESCE(SUM(r.line_amount - r.allocated_amount), 0) AS unallocated_amount
    FROM reclass_5100_lines r
    WHERE ABS(r.line_amount - r.allocated_amount) > 5.00
      AND (
        -- Unknown lineage must remain unresolved, never silently pass.
        NOT EXISTS (
          SELECT 1
          FROM landed_cost_reclass_sources unlinked
          WHERE unlinked.journal_id = r.journal_id
        )
        -- For traced entries, flag invoice-date ranges containing a sale
        -- from a source-linked batch or purchase cost layer.
        OR EXISTS (
          SELECT 1
          FROM landed_cost_reclass_sources src
          JOIN public.sales_invoice_items sii
            ON (
              EXISTS (
                SELECT 1
                FROM public.batches b
                WHERE b.id = sii.batch_id
                  AND b.import_container_id = src.import_container_id
              )
              OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements(
                  CASE
                    WHEN sii.cogs_layer_allocations IS NOT NULL
                     AND jsonb_typeof(sii.cogs_layer_allocations) = 'array'
                    THEN sii.cogs_layer_allocations
                    ELSE '[]'::jsonb
                  END
                ) AS layer(elem)
                JOIN public.purchase_batch_cost_layers pbl
                  ON pbl.id::text = layer.elem->>'layer_id'
                WHERE pbl.import_container_id = src.import_container_id
              )
            )
          JOIN public.sales_invoices si ON si.id = sii.invoice_id
          WHERE src.journal_id = r.journal_id
            AND si.invoice_date BETWEEN p_start_date AND p_end_date
            AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        )
      )
  ),
  unallocated_trueups AS (
    SELECT COUNT(*)::int AS unallocated_trueup_count,
           COALESCE(SUM(ABS(jel_sum - alloc_sum)), 0) AS unallocated_trueup_amount
    FROM (
      SELECT je.id,
             COALESCE(SUM(jel.debit - jel.credit), 0) AS jel_sum,
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               WHERE cta.journal_entry_id = je.id
             ), 0) AS alloc_sum
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code = '5100'
        AND je.source_module = 'cogs_landed_cost_trueup'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date BETWEEN p_start_date AND p_end_date
      GROUP BY je.id
    ) t
    WHERE ABS(jel_sum - alloc_sum) > 5.00
  ),
  post_cutoff_trueup_alloc AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS post_cutoff_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date > p_end_date
  ),
  prior_period_trueup_in_gl AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS prior_period_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date < p_start_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  approved_5100 AS (
    SELECT COALESCE(SUM(rra.residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals rra
    WHERE rra.reconciliation_type = 'gl_5100_cogs'
      AND rra.is_active = true
      AND rra.journal_entry_number IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.journal_entries je
        WHERE je.entry_number = rra.journal_entry_number
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date BETWEEN p_start_date AND p_end_date
      )
  ),
  approved_1130 AS (
    SELECT COALESCE((
      SELECT rra.residual_amount
      FROM public.reconciliation_residual_approvals rra
      WHERE rra.reconciliation_type = 'gl_1130_inventory'
        AND rra.is_active = true
        AND (rra.period_end IS NULL OR rra.period_end::date <= p_end_date)
        AND NULLIF(TRIM(COALESCE(rra.reason, '')), '') IS NOT NULL
      ORDER BY (rra.period_end = p_end_date) DESC, rra.approved_at DESC
      LIMIT 1
    ), 0) AS approved_amount
  ),
  inv_1130 AS (
    SELECT COALESCE(gl_1130_as_of, 0) AS inventory_gl_1130,
           COALESCE(total_supported_valuation_as_of, 0) AS inventory_supported_valuation,
           COALESCE(as_of_variance, 0) AS inventory_1130_variance
    FROM public.get_inventory_valuation_as_of(p_end_date)
    LIMIT 1
  ),
  detail_rollup_check AS (
    SELECT COALESCE((SELECT SUM(p.total_cogs) FROM products_report p), 0) AS product_total_cogs,
           COALESCE((SELECT SUM(p.gross_profit) FROM products_report p), 0) AS product_total_gross_profit,
           COALESCE((SELECT SUM(p.profit_after_sales_expenses) FROM products_report p), 0) AS product_total_net_profit,
           COALESCE((SELECT SUM(m.net_product_cost) FROM months m), 0) AS monthly_total_cogs,
           COALESCE((SELECT SUM(m.net_sales - m.net_product_cost) FROM months m), 0) AS monthly_total_gross_profit,
           COALESCE((SELECT SUM(m.net_sales - m.net_product_cost - m.sales_expenses) FROM months m), 0) AS monthly_total_net_profit
  ),
  gl_check AS (
    SELECT (SELECT gl_net_cogs FROM gl_5100) AS gl_5100_cogs,
           (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) AS post_cutoff_trueup_cogs,
           (SELECT prior_period_amount FROM prior_period_trueup_in_gl) AS prior_period_trueup_in_gl,
           ((SELECT gl_net_cogs FROM gl_5100) - (SELECT reclass_amount FROM landed_cost_reclass_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl)) AS comparable_gl_5100_cogs,
           (SELECT reclass_amount FROM landed_cost_reclass_5100) AS current_period_landed_cost_reclass,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             ABS(((c.product_cost - c.return_cogs) - ((SELECT gl_net_cogs FROM gl_5100) - (SELECT reclass_amount FROM landed_cost_reclass_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl))) - (SELECT approved_amount FROM approved_5100)) > 5.00
           ) AS has_gl_cogs_mismatch,
           COALESCE((SELECT unallocated_amount FROM unallocated_landed_cost_reclass_scope), 0) AS unallocated_landed_cost_reclass,
           ABS(COALESCE((SELECT unallocated_amount FROM unallocated_landed_cost_reclass_scope), 0)) > 5.00 AS has_unallocated_landed_cost_reclass,
           (
             ABS((c.product_cost - c.return_cogs) - drc.product_total_cogs) > 5.00
             OR ABS((c.product_cost - c.return_cogs) - drc.monthly_total_cogs) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs)) - drc.product_total_gross_profit) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs)) - drc.monthly_total_gross_profit) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses) - (drc.product_total_net_profit - c.unallocated_sales_expenses)) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses) - drc.monthly_total_net_profit) > 5.00
           ) AS has_detail_rollup_mismatch,
           (SELECT inventory_gl_1130 FROM inv_1130) AS inventory_gl_1130,
           (SELECT inventory_supported_valuation FROM inv_1130) AS inventory_supported_valuation,
           (SELECT inventory_1130_variance FROM inv_1130) AS inventory_1130_variance,
           ABS(COALESCE((SELECT inventory_1130_variance FROM inv_1130), 0) - (SELECT approved_amount FROM approved_1130)) > 5.00 AS has_inventory_1130_mismatch
    FROM company c
    CROSS JOIN detail_rollup_check drc
  )
  SELECT jsonb_build_object(
    'company', jsonb_build_object(
      'gross_sales', c.gross_sales,
      'sales_returns', c.sales_returns,
      'net_sales', c.gross_sales - c.sales_returns,
      'product_cost', c.product_cost,
      'return_cogs', c.return_cogs,
      'net_product_cost', c.product_cost - c.return_cogs,
      'current_period_landed_cost_reclass', gc.current_period_landed_cost_reclass,
      'unallocated_landed_cost_reclass', gc.unallocated_landed_cost_reclass,
      'reconciled_product_cogs', (c.product_cost - c.return_cogs),
      'gl_5100_cogs', gc.gl_5100_cogs,
      'post_cutoff_trueup_cogs', gc.post_cutoff_trueup_cogs,
      'prior_period_trueup_in_gl', gc.prior_period_trueup_in_gl,
      'comparable_gl_5100_cogs', gc.comparable_gl_5100_cogs,
      'gl_cogs_variance', (c.product_cost - c.return_cogs) - gc.comparable_gl_5100_cogs,
      'has_unallocated_landed_cost_reclass', gc.has_unallocated_landed_cost_reclass,
      'has_detail_rollup_mismatch', gc.has_detail_rollup_mismatch,
      'unallocated_trueup_count', gc.unallocated_trueup_count,
      'has_gl_cogs_mismatch', gc.has_gl_cogs_mismatch,
      'inventory_gl_1130', gc.inventory_gl_1130,
      'inventory_supported_valuation', gc.inventory_supported_valuation,
      'inventory_1130_variance', gc.inventory_1130_variance,
      'has_inventory_1130_mismatch', gc.has_inventory_1130_mismatch,
      'sales_expenses', c.sales_expenses,
      'unallocated_sales_expenses', c.unallocated_sales_expenses,
      'unallocated_sales_expense_items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'source_type', ur.source_type,
            'reference_number', ur.reference_number,
            'expense_date', ur.expense_date,
            'expense_category', ur.expense_category,
            'description', ur.description,
            'amount', ur.amount
          )
          ORDER BY ur.expense_date, ur.reference_number
        )
        FROM unallocated_rows ur
      ), '[]'::jsonb),
      'gross_profit', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs),
      'profit_after_sales_expenses', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses,
      'profit_margin_pct', CASE
        WHEN (c.gross_sales - c.sales_returns) = 0 THEN NULL
        ELSE ROUND(
          ((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses)
          / (c.gross_sales - c.sales_returns) * 100, 2
        )
      END,
      'total_qty_sold', c.total_qty_sold,
      'order_count', c.order_count,
      'product_count', c.product_count,
      'has_unreported_cost', c.has_unreported_cost,
      'unresolved_return_cogs_count', (SELECT unresolved_return_cogs_count FROM returns),
      'return_cogs_allocation_mismatch_count', (SELECT return_cogs_allocation_mismatch_count FROM returns),
      'credit_note_item_subtotal_mismatch_count', (SELECT item_subtotal_mismatch_count FROM returns),
      'has_unresolved_return_cogs', (
        (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
      ),
      'has_credit_note_item_subtotal_mismatch', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'has_unallocated_return_revenue', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'profitability_certified', NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
        OR gc.has_unallocated_landed_cost_reclass
        OR gc.has_detail_rollup_mismatch
        OR gc.unallocated_trueup_count > 0
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ),
      'certification_status', CASE WHEN NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
        OR gc.has_unallocated_landed_cost_reclass
        OR gc.has_detail_rollup_mismatch
        OR gc.unallocated_trueup_count > 0
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ) THEN 'RECONCILED' ELSE 'UNRESOLVED' END,
      'cancelled_invoices', jsonb_build_object(
        'count', cid.cancelled_count,
        'total_amount', cid.cancelled_total_amount,
        'subtotal', cid.cancelled_subtotal,
        'total_qty', cid.cancelled_total_qty
      )
    ),
    'cancelled_invoices', jsonb_build_object(
      'count', cid.cancelled_count,
      'total_amount', cid.cancelled_total_amount,
      'subtotal', cid.cancelled_subtotal,
      'total_qty', cid.cancelled_total_qty
    ),
    'products', COALESCE((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.product_name)
      FROM products_report p
    ), '[]'::jsonb),
    'monthly', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'month_label', m.month_label,
          'month_start', m.month_start,
          'gross_sales', m.gross_sales_before_returns,
          'gross_sales_before_returns', m.gross_sales_before_returns,
          'net_sales', m.net_sales,
          'sales_returns', m.sales_returns,
          'product_cost', m.net_product_cost,
          'sales_expenses', m.sales_expenses,
          'gross_profit', m.net_sales - m.net_product_cost,
          'profit_after_sales_expenses', m.net_sales - m.net_product_cost - m.sales_expenses,
          'profit_margin_pct', CASE
            WHEN m.net_sales = 0 THEN NULL
            ELSE ROUND((m.net_sales - m.net_product_cost - m.sales_expenses) / m.net_sales * 100, 2)
          END,
          'total_qty_sold', m.total_qty_sold,
          'order_count', m.order_count,
          'has_unreported_cost', m.has_unreported_cost,
          'unresolved_return_cogs_count', m.unresolved_return_cogs_count
        ) ORDER BY m.month_start
      ) FROM months m
    ), '[]'::jsonb)
  ) INTO v_result
  FROM company c
  CROSS JOIN gl_check gc
  CROSS JOIN cancelled_invoices_data cid;

  RETURN v_result;
END;
$function$
$expected$ AND pg_get_functiondef('private.get_customer_sales_report_impl_179277(date,date)'::regprocedure) = $expected$CREATE OR REPLACE FUNCTION private.get_customer_sales_report_impl_179277(p_start_date date, p_end_date date)
 RETURNS TABLE(customer_id uuid, customer_name text, total_orders bigint, total_sales numeric, avg_order_value numeric, last_order_date date, total_qty numeric, total_cogs numeric, total_profit numeric, profit_pct numeric, costed_lines bigint, total_lines bigint, cost_coverage numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH reportable_lines AS (
  SELECT
    si.id as invoice_id,
    si.customer_id,
    c.company_name,
    si.invoice_date,
    ar.quantity,
    sii.unit_price,
    ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
    ar.authoritative_cogs,
    (ar.authoritative_cogs IS NOT NULL) AS is_costed
  FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
  JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
  JOIN public.sales_invoices si ON si.id = ar.invoice_id
  JOIN public.customers c ON c.id = si.customer_id
  WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
),
customer_returns AS (
  SELECT 
    cn.customer_id,
    COALESCE(SUM(cn.subtotal), 0) AS return_revenue,
    COALESCE(SUM(cogs_reversal.total_cogs), 0) AS return_cogs,
    COALESCE(SUM(cni_q.qty), 0) AS return_qty
  FROM public.credit_notes cn
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
    WHERE je.source_module = 'credit_note_cogs'
      AND je.reference_id = cn.id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
  ) cogs_reversal ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(cni.quantity), 0) AS qty
    FROM public.credit_note_items cni
    WHERE cni.credit_note_id = cn.id
  ) cni_q ON true
  WHERE cn.status = 'approved'
    AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  GROUP BY cn.customer_id
),
grouped AS (
  SELECT
    l.customer_id,
    l.company_name,
    COUNT(DISTINCT l.invoice_id) AS total_orders,
    MAX(l.invoice_date) AS last_order_date,
    SUM(l.quantity) AS invoice_qty,
    SUM(l.line_gross_sales) AS invoice_sales,
    COALESCE(SUM(l.authoritative_cogs) FILTER (WHERE l.is_costed), 0) AS invoice_cogs,
    SUM(l.line_gross_sales) FILTER (WHERE l.is_costed) AS costed_revenue,
    COUNT(*) FILTER (WHERE l.is_costed) AS costed_lines,
    COUNT(*) AS total_lines,
    COALESCE(MAX(cr.return_revenue), 0) AS return_revenue,
    COALESCE(MAX(cr.return_cogs), 0) AS return_cogs,
    COALESCE(MAX(cr.return_qty), 0) AS return_qty
  FROM reportable_lines l
  LEFT JOIN customer_returns cr ON cr.customer_id = l.customer_id
  GROUP BY l.customer_id, l.company_name
)
SELECT
  g.customer_id,
  g.company_name AS customer_name,
  g.total_orders,
  ROUND(g.invoice_sales - g.return_revenue, 2) AS total_sales,
  ROUND((g.invoice_sales - g.return_revenue) / NULLIF(g.total_orders, 0), 2) AS avg_order_value,
  g.last_order_date,
  g.invoice_qty - g.return_qty AS total_qty,
  ROUND(g.invoice_cogs - g.return_cogs, 2) AS total_cogs,
  ROUND((COALESCE(g.costed_revenue, 0) - g.return_revenue) - (g.invoice_cogs - g.return_cogs), 2) AS total_profit,
  CASE
    WHEN (COALESCE(g.costed_revenue, 0) - g.return_revenue) = 0 THEN NULL
    ELSE ROUND(((COALESCE(g.costed_revenue, 0) - g.return_revenue) - (g.invoice_cogs - g.return_cogs)) / (COALESCE(g.costed_revenue, 0) - g.return_revenue) * 100, 2)
  END AS profit_pct,
  g.costed_lines,
  g.total_lines,
  ROUND(g.costed_lines::numeric / NULLIF(g.total_lines, 0) * 100, 2) AS cost_coverage
FROM grouped g
ORDER BY total_sales DESC;
END;
$function$
$expected$ AND pg_get_functiondef('private.get_expense_vs_profit_report_impl_179278(date,date)'::regprocedure) = $expected$CREATE OR REPLACE FUNCTION private.get_expense_vs_profit_report_impl_179278(p_start_date date, p_end_date date)
 RETURNS TABLE(total_sales numeric, total_cogs numeric, gross_profit numeric, outbound_delivery numeric, contribution_profit numeric, operating_expenses numeric, operational_profit numeric, profit_pct numeric, costed_lines bigint, total_lines bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH reportable_lines AS (
    SELECT
      ar.line_id,
      ar.invoice_id,
      ar.quantity,
      sii.unit_price,
      ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
      ar.authoritative_cogs,
      (ar.authoritative_cogs IS NOT NULL) AS is_costed
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  returns AS (
    SELECT 
      COALESCE(SUM(cn.subtotal), 0) AS total_return_revenue,
      COALESCE(SUM(cogs_reversal.total_cogs), 0) AS total_return_cogs
    FROM public.credit_notes cn
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
      WHERE je.source_module = 'credit_note_cogs'
        AND je.reference_id = cn.id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
    ) cogs_reversal ON true
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  sales AS (
    SELECT 
      COALESCE(SUM(line_gross_sales), 0) - (SELECT total_return_revenue FROM returns) AS total_sales,
      COALESCE(SUM(line_gross_sales) FILTER (WHERE is_costed), 0) - (SELECT total_return_revenue FROM returns) AS costed_revenue,
      COALESCE(SUM(authoritative_cogs) FILTER (WHERE is_costed), 0) - (SELECT total_return_cogs FROM returns) AS total_cogs,
      COUNT(*) FILTER (WHERE is_costed) AS costed_lines,
      COUNT(*) AS total_lines
    FROM reportable_lines
  ),
  expenses AS (
    SELECT 
      COALESCE(SUM(amount) FILTER (WHERE expense_category IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')), 0) AS outbound_delivery,
      COALESCE(SUM(amount) FILTER (WHERE expense_category NOT IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')), 0) AS operating_expenses
    FROM public.finance_expenses
    WHERE expense_date >= p_start_date AND expense_date <= p_end_date
      AND COALESCE(approval_status, 'approved') NOT IN ('cancelled', 'rejected')
  )
  SELECT 
    ROUND(s.total_sales, 2),
    ROUND(s.total_cogs, 2),
    ROUND(s.costed_revenue - s.total_cogs, 2) AS gross_profit,
    ROUND(e.outbound_delivery, 2),
    ROUND(s.costed_revenue - s.total_cogs - e.outbound_delivery, 2) AS contribution_profit,
    ROUND(e.operating_expenses, 2),
    ROUND(s.costed_revenue - s.total_cogs - e.outbound_delivery - e.operating_expenses, 2) AS operational_profit,
    CASE WHEN s.costed_revenue = 0 THEN NULL 
      ELSE ROUND((s.costed_revenue - s.total_cogs - e.outbound_delivery - e.operating_expenses) / s.costed_revenue * 100, 2) 
    END AS profit_pct,
    s.costed_lines,
    s.total_lines
  FROM sales s CROSS JOIN expenses e;
END;
$function$
$expected$ AND pg_get_functiondef('private.get_monthly_sales_report_impl_179275(date,date)'::regprocedure) = $expected$CREATE OR REPLACE FUNCTION private.get_monthly_sales_report_impl_179275(p_start_date date, p_end_date date)
 RETURNS TABLE(month_label text, month_start date, total_sales numeric, total_orders bigint, total_qty_sold numeric, avg_order_value numeric, total_cogs numeric, gross_profit numeric, profit_pct numeric, outbound_delivery numeric, operational_profit numeric, costed_lines bigint, total_lines bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH reportable_lines AS (
  SELECT
    ar.line_id,
    ar.invoice_id,
    si.invoice_date,
    ar.quantity,
    sii.unit_price,
    ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
    ar.authoritative_cogs,
    (ar.authoritative_cogs IS NOT NULL) AS is_costed
  FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
  JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
  JOIN public.sales_invoices si ON si.id = ar.invoice_id
  WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
),
monthly_returns AS (
  SELECT 
    DATE_TRUNC('month', cn.credit_note_date)::date as month_start,
    COALESCE(SUM(cn.subtotal), 0) AS return_revenue,
    COALESCE(SUM(cogs_reversal.total_cogs), 0) AS return_cogs,
    COALESCE(SUM(cni_q.qty), 0) AS return_qty
  FROM public.credit_notes cn
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
    WHERE je.source_module = 'credit_note_cogs'
      AND je.reference_id = cn.id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
  ) cogs_reversal ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(cni.quantity), 0) AS qty
    FROM public.credit_note_items cni
    WHERE cni.credit_note_id = cn.id
  ) cni_q ON true
  WHERE cn.status = 'approved'
    AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  GROUP BY 1
),
monthly_sales AS (
  SELECT 
    DATE_TRUNC('month', invoice_date)::date as month_start,
    TO_CHAR(DATE_TRUNC('month', invoice_date), 'Mon YYYY') as month_label,
    COUNT(DISTINCT invoice_id) as total_orders,
    SUM(quantity) as total_qty_sold,
    SUM(line_gross_sales) as gross_sales,
    SUM(authoritative_cogs) as gross_cogs,
    COUNT(*) FILTER (WHERE is_costed) as costed_lines,
    COUNT(*) as total_lines
  FROM reportable_lines
  GROUP BY 1, 2
),
monthly_expenses AS (
  SELECT 
    DATE_TRUNC('month', expense_date)::date as month_start,
    COALESCE(SUM(amount), 0) as outbound_delivery
  FROM public.finance_expenses 
  WHERE expense_category IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')
    AND approval_status = 'approved'
    AND expense_date BETWEEN p_start_date AND p_end_date
  GROUP BY 1
)
SELECT 
  ms.month_label,
  ms.month_start,
  ROUND(ms.gross_sales - COALESCE(mr.return_revenue, 0), 2) as total_sales,
  ms.total_orders,
  ms.total_qty_sold - COALESCE(mr.return_qty, 0) as total_qty_sold,
  ROUND((ms.gross_sales - COALESCE(mr.return_revenue, 0)) / NULLIF(ms.total_orders, 0), 2) as avg_order_value,
  ROUND(ms.gross_cogs - COALESCE(mr.return_cogs, 0), 2) as total_cogs,
  ROUND((ms.gross_sales - COALESCE(mr.return_revenue, 0)) - (ms.gross_cogs - COALESCE(mr.return_cogs, 0)), 2) as gross_profit,
  CASE 
    WHEN (ms.gross_sales - COALESCE(mr.return_revenue, 0)) = 0 THEN NULL
    ELSE ROUND(((ms.gross_sales - COALESCE(mr.return_revenue, 0)) - (ms.gross_cogs - COALESCE(mr.return_cogs, 0))) / (ms.gross_sales - COALESCE(mr.return_revenue, 0)) * 100, 2)
  END as profit_pct,
  ROUND(COALESCE(me.outbound_delivery, 0), 2) as outbound_delivery,
  ROUND((ms.gross_sales - COALESCE(mr.return_revenue, 0)) - (ms.gross_cogs - COALESCE(mr.return_cogs, 0)) - COALESCE(me.outbound_delivery, 0), 2) as operational_profit,
  ms.costed_lines,
  ms.total_lines
FROM monthly_sales ms
LEFT JOIN monthly_returns mr ON mr.month_start = ms.month_start
LEFT JOIN monthly_expenses me ON me.month_start = ms.month_start
ORDER BY ms.month_start;
$function$
$expected$) THEN RAISE EXCEPTION 'Finance definitions changed'; END IF; END $guard$;
CREATE OR REPLACE FUNCTION public.recalculate_batch_landed_cost(p_batch_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_direct_cost numeric;
  v_b record;
  v_new_unit_cost numeric;
  v_old_unit_cost numeric;
  v_old_alloc numeric;
  v_layer_count integer := 0;
  v_layer_total_base numeric := 0;
  v_layer_total_qty numeric := 0;
  v_allocated_so_far numeric := 0;
  v_layer record;
  v_layer_idx integer := 0;
  v_layer_alloc numeric := 0;
  v_layer_final_unit numeric := 0;
  v_layer_base_total numeric := 0;
  v_layer_changed boolean := false;
  v_prev_defer text;
BEGIN
  SELECT * INTO v_b FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  -- Container-linked batches continue to use the canonical container reallocation engine
  IF v_b.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(v_b.import_container_id);
    RETURN;
  END IF;

  v_direct_cost := ROUND(public.calculate_batch_direct_landed_cost(p_batch_id), 2);
  v_old_alloc := ROUND(COALESCE(v_b.import_cost_allocated, 0), 2);

  IF COALESCE(v_b.cost_locked, false) THEN
    IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') <> 'on'
       AND ABS(v_old_alloc - v_direct_cost) > 0.01 THEN
      RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
        COALESCE(v_b.batch_number, v_b.id::text),
        v_old_alloc,
        v_direct_cost
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;

  v_old_unit_cost := ROUND(COALESCE(v_b.landed_cost_per_unit, v_b.cost_per_unit, 0), 8);

  -- Synchronize non-container FIFO layers in purchase_batch_cost_layers atomically
  -- before propagating cost changes to sold invoices & credit notes.
  SELECT COUNT(*),
         COALESCE(SUM(GREATEST(COALESCE(NULLIF(functional_total_cost, 0), quantity * COALESCE(functional_unit_cost, 0)), 0)), 0),
         COALESCE(SUM(COALESCE(quantity, 0)), 0)
    INTO v_layer_count, v_layer_total_base, v_layer_total_qty
    FROM public.purchase_batch_cost_layers
   WHERE batch_id = p_batch_id;

  IF v_layer_count > 0 AND v_layer_total_qty > 0 THEN
    v_prev_defer := current_setting('app.defer_cogs_propagation', true);
    PERFORM set_config('app.defer_cogs_propagation', 'on', true);
    BEGIN
      FOR v_layer IN
        SELECT id, quantity, functional_unit_cost, functional_total_cost, landed_cost_amount, final_functional_unit_cost
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = p_batch_id
         ORDER BY created_at ASC, id ASC
         FOR UPDATE
      LOOP
        v_layer_idx := v_layer_idx + 1;
        v_layer_base_total := COALESCE(NULLIF(v_layer.functional_total_cost, 0), v_layer.quantity * COALESCE(v_layer.functional_unit_cost, 0));

        IF v_layer_idx = v_layer_count THEN
          -- Put exact rounding remainder on the final layer to guarantee exact conservation
          v_layer_alloc := ROUND(v_direct_cost - v_allocated_so_far, 2);
        ELSIF v_layer_total_base > 0 THEN
          v_layer_alloc := ROUND(v_direct_cost * (GREATEST(v_layer_base_total, 0) / v_layer_total_base), 2);
        ELSE
          v_layer_alloc := ROUND(v_direct_cost * (v_layer.quantity / v_layer_total_qty), 2);
        END IF;
        v_allocated_so_far := v_allocated_so_far + v_layer_alloc;

        v_layer_final_unit := CASE
          WHEN COALESCE(v_layer.quantity, 0) > 0 THEN ROUND((v_layer_base_total + v_layer_alloc) / v_layer.quantity, 8)
          ELSE 0
        END;

        IF COALESCE(v_layer.landed_cost_amount, 0) IS DISTINCT FROM v_layer_alloc
           OR ABS(COALESCE(v_layer.final_functional_unit_cost, 0) - v_layer_final_unit) > 0.0001 THEN
          UPDATE public.purchase_batch_cost_layers
             SET landed_cost_amount = v_layer_alloc,
                 final_functional_unit_cost = v_layer_final_unit
           WHERE id = v_layer.id;
          v_layer_changed := true;
        END IF;
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('app.defer_cogs_propagation', COALESCE(v_prev_defer, ''), true);
      RAISE;
    END;
    PERFORM set_config('app.defer_cogs_propagation', COALESCE(v_prev_defer, ''), true);

    SELECT ROUND(SUM(quantity * final_functional_unit_cost) / NULLIF(SUM(quantity), 0), 8)
      INTO v_new_unit_cost
      FROM public.purchase_batch_cost_layers
     WHERE batch_id = p_batch_id;
  ELSE
    v_new_unit_cost := ROUND(
      COALESCE(v_b.import_price, 0)
      + COALESCE(v_b.duty_charges, 0)
      + COALESCE(v_b.freight_charges, 0) / NULLIF(v_b.import_quantity, 0)
      + COALESCE(v_b.other_charges, 0) / NULLIF(v_b.import_quantity, 0)
      + v_direct_cost / NULLIF(v_b.import_quantity, 0),
      8
    );
  END IF;

  UPDATE public.batches
     SET import_cost_allocated = v_direct_cost,
         final_landed_cost = ROUND(
           CASE
             WHEN v_layer_count > 0 AND v_layer_total_base > 0 THEN v_layer_total_base + v_direct_cost
             ELSE (COALESCE(v_b.import_price, 0) + COALESCE(v_b.duty_charges, 0)) * COALESCE(v_b.import_quantity, 0)
                  + COALESCE(v_b.freight_charges, 0) + COALESCE(v_b.other_charges, 0) + v_direct_cost
           END,
           2
         ),
         landed_cost_per_unit = COALESCE(v_new_unit_cost, 0),
         cost_per_unit = COALESCE(v_new_unit_cost, 0),
         updated_at = now()
   WHERE id = p_batch_id;

  -- Propagate whenever unit cost, allocated cost, or any FIFO layer changed (incl. fully sold batches)
  IF (v_new_unit_cost IS DISTINCT FROM v_old_unit_cost)
     OR (ABS(v_direct_cost - v_old_alloc) > 0.01)
     OR v_layer_changed THEN
    IF COALESCE(current_setting('app.in_cogs_propagation', true), '') IS DISTINCT FROM 'on'
       AND COALESCE(current_setting('app.defer_cogs_propagation', true), '') IS DISTINCT FROM 'on' THEN
      PERFORM public.propagate_batch_cost_change(p_batch_id);
    END IF;
  END IF;
END;
$function$;
CREATE OR REPLACE FUNCTION private.get_sales_profitability_summary_impl_205419(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF auth.role() <> 'service_role'
     AND current_user <> 'service_role'
     AND session_user <> 'postgres'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = session_user) THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.user_profiles
      WHERE id = auth.uid()
        AND is_active = true
        AND role IN ('admin', 'accounts', 'auditor_ca', 'manager')
    ) THEN
      RAISE EXCEPTION 'Permission denied: unauthorized to access sales profitability reports';
    END IF;
  END IF;

  WITH lines AS (
    SELECT ar.*,
           si.invoice_date,
           si.invoice_number,
           si.customer_id,
           COALESCE(c.company_name, 'Unknown Customer') AS customer_name,
           si.sales_order_id,
           so.so_number,
           sii.unit_price,
           ROUND(sii.quantity * sii.unit_price, 2) AS line_gross_sales,
           p.product_name,
           COALESCE(p.product_code, '') AS product_code,
           COALESCE(p.unit, 'kg') AS product_unit,
           b.batch_number,
           COALESCE(le.sales_expense, 0) AS line_sales_expense,
           dci.challan_id AS dc_id,
           dc.challan_number AS dc_number
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    JOIN public.products p ON p.id = ar.product_id
    LEFT JOIN public.customers c ON c.id = si.customer_id
    LEFT JOIN public.sales_orders so ON so.id = si.sales_order_id
    LEFT JOIN public.batches b ON b.id = ar.batch_id
    LEFT JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
    LEFT JOIN public.delivery_challans dc ON dc.id = dci.challan_id
    LEFT JOIN public.get_sales_profitability_line_expenses(p_start_date, p_end_date) le
      ON le.line_id = ar.line_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  cn_headers AS (
    SELECT cn.id,
           cn.credit_note_date,
           cn.credit_note_number,
           COALESCE(cn.credit_note_type, 'physical_return') AS credit_note_type,
           COALESCE(cn.subtotal, 0) AS subtotal,
           cn.original_invoice_id,
           cn.customer_id
    FROM public.credit_notes cn
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  cn_items AS (
    SELECT ch.id AS credit_note_id,
           ch.credit_note_date,
           ch.credit_note_number,
           ch.credit_note_type,
           cni.id AS credit_note_item_id,
           cni.product_id,
           cni.batch_id,
           COALESCE(cni.quantity, 0) AS quantity,
           COALESCE(cni.total_price, 0) AS return_revenue,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE COALESCE(cni.quantity, 0) END AS return_qty,
           CASE WHEN ch.credit_note_type = 'commercial_credit' THEN 0::numeric
                ELSE public.get_credit_note_item_fifo_cogs(cni.id) END AS return_cogs
    FROM cn_headers ch
    JOIN public.credit_note_items cni ON cni.credit_note_id = ch.id
  ),
  cn_item_totals AS (
    SELECT credit_note_id,
           SUM(return_revenue) AS item_return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(COALESCE(return_cogs, 0)) AS resolved_return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY credit_note_id
  ),
  cn_gl AS (
    SELECT ch.id AS credit_note_id,
           COALESCE((
             SELECT SUM(jel.credit - jel.debit)
             FROM public.journal_entries je
             JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
             JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
             WHERE je.reference_id = ch.id
               AND je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
               AND je.is_posted = true
               AND NOT COALESCE(je.is_reversed, false)
               AND NOT COALESCE(je.is_cancelled, false)
               AND coa.code = '5100'
           ), 0) AS posted_return_cogs
    FROM cn_headers ch
    WHERE ch.credit_note_type <> 'commercial_credit'
  ),
  cn_quality AS (
    SELECT ch.id,
           ch.credit_note_date,
           ch.credit_note_type,
           ch.subtotal,
           COALESCE(it.item_return_revenue, 0) AS item_return_revenue,
           COALESCE(it.return_qty, 0) AS return_qty,
           COALESCE(it.resolved_return_cogs, 0) AS resolved_return_cogs,
           COALESCE(it.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           COALESCE(gl.posted_return_cogs, 0) AS posted_return_cogs,
           (it.credit_note_id IS NULL OR ABS(ch.subtotal - COALESCE(it.item_return_revenue, 0)) > 0.01)
             AS item_subtotal_mismatch
    FROM cn_headers ch
    LEFT JOIN cn_item_totals it ON it.credit_note_id = ch.id
    LEFT JOIN cn_gl gl ON gl.credit_note_id = ch.id
  ),
  returns AS (
    SELECT COALESCE(SUM(subtotal), 0) AS total_return_revenue,
           COALESCE(SUM(return_qty), 0) AS total_return_qty,
           COALESCE(SUM(posted_return_cogs), 0) AS total_return_cogs,
           COALESCE(SUM(resolved_return_cogs), 0) AS resolved_item_return_cogs,
           COALESCE(SUM(unresolved_return_cogs_count), 0)::int AS unresolved_return_cogs_count,
           COUNT(*) FILTER (WHERE item_subtotal_mismatch)::int AS item_subtotal_mismatch_count,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit'
               AND ABS(posted_return_cogs - resolved_return_cogs) > 0.05
           )::int AS return_cogs_allocation_mismatch_count
    FROM cn_quality
  ),
  prod_returns AS (
    SELECT product_id,
           COALESCE(SUM(return_revenue), 0) AS return_revenue,
           COALESCE(SUM(return_qty), 0) AS return_qty,
           COALESCE(SUM(CASE WHEN return_cogs IS NULL THEN 0 ELSE return_cogs END), 0) AS return_cogs,
           COUNT(*) FILTER (
             WHERE credit_note_type <> 'commercial_credit' AND return_cogs IS NULL
           ) AS unresolved_return_cogs_count
    FROM cn_items
    GROUP BY product_id
  ),
  product_keys AS (
    SELECT product_id FROM lines
    UNION
    SELECT product_id FROM cn_items
  ),
  product_sales AS (
    SELECT l.product_id,
           MAX(l.product_name) AS product_name,
           MAX(l.product_code) AS product_code,
           MAX(l.product_unit) AS product_unit,
           SUM(l.quantity) AS sold_qty,
           SUM(l.line_gross_sales) AS gross_sales,
           SUM(l.authoritative_cogs) AS product_cost,
           SUM(l.line_gross_sales) FILTER (WHERE l.authoritative_cogs IS NOT NULL) AS costed_revenue,
           SUM(l.line_sales_expense) AS sales_expenses,
           COUNT(l.authoritative_cogs) AS costed_lines,
           COUNT(*) AS total_lines,
           COUNT(*) FILTER (WHERE l.authoritative_cogs IS NULL) AS unresolved_sales_cogs_count,
           COUNT(DISTINCT l.invoice_id) AS order_count
    FROM lines l
    GROUP BY l.product_id
  ),
  products_report AS (
    SELECT pk.product_id,
           COALESCE(ps.product_name, p.product_name, 'Unknown Product') AS product_name,
           COALESCE(ps.product_code, p.product_code, '') AS product_code,
           COALESCE(ps.product_unit, p.unit, 'kg') AS product_unit,
           COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0) AS total_qty_sold,
           COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0) AS total_revenue,
           COALESCE(ps.costed_revenue, 0) - COALESCE(pr.return_revenue, 0) AS costed_revenue,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0)
           END AS total_cogs,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
           END AS gross_profit,
           COALESCE(ps.sales_expenses, 0) AS total_sales_expenses,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                  - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                  - COALESCE(ps.sales_expenses, 0)
           END AS profit_after_sales_expenses,
           COALESCE(ps.costed_lines, 0) AS costed_lines,
           COALESCE(ps.total_lines, 0) AS total_lines,
           COALESCE(ps.order_count, 0) AS order_count,
           COALESCE(pr.return_revenue, 0) AS return_revenue,
           COALESCE(pr.return_qty, 0) AS return_qty,
           COALESCE(pr.return_cogs, 0) AS resolved_return_cogs,
           COALESCE(pr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count,
           (COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
             OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0) AS has_unreported_cost,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS avg_landed_cost,
           ROUND(
             (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS avg_selling_price,
           ROUND(
             COALESCE(ps.sales_expenses, 0)
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS sales_expense_per_unit,
           ROUND(
             ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) - COALESCE(ps.sales_expenses, 0))
             / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
           ) AS net_selling_price_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             ELSE ROUND(
               ((COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                - COALESCE(ps.sales_expenses, 0))
               / NULLIF(COALESCE(ps.sold_qty, 0) - COALESCE(pr.return_qty, 0), 0), 2
             )
           END AS profit_per_unit,
           CASE
             WHEN COALESCE(ps.unresolved_sales_cogs_count, 0) > 0
               OR COALESCE(pr.unresolved_return_cogs_count, 0) > 0 THEN NULL
             WHEN (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) = 0 THEN NULL
             ELSE ROUND(
               (
                 (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0))
                 - (COALESCE(ps.product_cost, 0) - COALESCE(pr.return_cogs, 0))
                 - COALESCE(ps.sales_expenses, 0)
               )
               / (COALESCE(ps.gross_sales, 0) - COALESCE(pr.return_revenue, 0)) * 100, 2
             )
           END AS profit_margin_pct
    FROM product_keys pk
    JOIN public.products p ON p.id = pk.product_id
    LEFT JOIN product_sales ps ON ps.product_id = pk.product_id
    LEFT JOIN prod_returns pr ON pr.product_id = pk.product_id
  ),
  cancelled_headers AS (
    SELECT id,
           COALESCE(total_amount, 0) AS total_amount,
           COALESCE(subtotal, 0) AS subtotal
    FROM public.sales_invoices
    WHERE invoice_date BETWEEN p_start_date AND p_end_date
      AND NOT public.is_reportable_sales_invoice(document_status, is_draft, notes)
      AND (
        document_status = 'cancelled'
        OR COALESCE(notes, '') LIKE '[CANCELLED%'
        OR LOWER(COALESCE(notes, '')) LIKE 'cancelled%'
      )
  ),
  cancelled_invoices_data AS (
    SELECT COUNT(ch.id)::int AS cancelled_count,
           COALESCE(SUM(ch.total_amount), 0)::numeric AS cancelled_total_amount,
           COALESCE(SUM(ch.subtotal), 0)::numeric AS cancelled_subtotal,
           COALESCE((
             SELECT SUM(sii.quantity)
             FROM public.sales_invoice_items sii
             WHERE sii.invoice_id IN (SELECT id FROM cancelled_headers)
           ), 0)::numeric AS cancelled_total_qty
    FROM cancelled_headers ch
  ),
  inv AS (
    SELECT invoice_id,
           MAX(invoice_date) AS invoice_date,
           MAX(posted_invoice_cogs) AS posted_invoice_cogs,
           SUM(line_gross_sales) AS gross_sales,
           SUM(authoritative_cogs) AS item_cogs_sum,
           COUNT(*) FILTER (WHERE authoritative_cogs IS NULL) AS unresolved_cogs_lines,
           SUM(line_sales_expense) AS sales_expenses,
           SUM(quantity) AS total_qty_sold
    FROM lines
    GROUP BY invoice_id
  ),
  invoice_totals AS (
    SELECT invoice_id,
           invoice_date,
           gross_sales,
           CASE WHEN unresolved_cogs_lines > 0 THEN 0::numeric
                ELSE COALESCE(item_cogs_sum, posted_invoice_cogs, 0::numeric) END AS report_product_cost,
           sales_expenses,
           total_qty_sold,
           unresolved_cogs_lines
    FROM inv
  ),
  unallocated_rows AS (
    SELECT DATE_TRUNC('month', fe.expense_date)::date AS month_start,
           COALESCE(fe.amount, 0) AS amount,
           'finance_expense'::text AS source_type,
           COALESCE(fe.voucher_number, fe.id::text) AS reference_number,
           fe.expense_date::text AS expense_date,
           fe.expense_category AS expense_category,
           COALESCE(fe.description, '') AS description
    FROM public.finance_expenses fe
    WHERE fe.expense_date BETWEEN p_start_date AND p_end_date
      AND (
        fe.expense_category IN (
          'delivery_sales', 'loading_sales', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1
          FROM public.expense_categories ec
          WHERE ec.category_key = fe.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND fe.approval_status = 'approved'
      AND fe.batch_id IS NULL
      AND fe.import_container_id IS NULL
      AND fe.delivery_challan_id IS NULL
      AND fe.sales_order_id IS NULL
      AND fe.linked_sales_invoice_id IS NULL
      AND CASE
            WHEN fe.sales_order_allocations IS NULL THEN true
            WHEN jsonb_typeof(fe.sales_order_allocations) = 'array'
              THEN jsonb_array_length(fe.sales_order_allocations) = 0
            ELSE false
          END
    UNION ALL
    SELECT DATE_TRUNC('month', pct.transaction_date)::date AS month_start,
           GREATEST(COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0), 0)::numeric AS amount,
           'petty_cash'::text AS source_type,
           COALESCE(pct.transaction_number, pct.id::text) AS reference_number,
           pct.transaction_date::text AS expense_date,
           pct.expense_category AS expense_category,
           COALESCE(pct.description, '') AS description
    FROM public.petty_cash_transactions pct
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(COALESCE((a.elem->>'allocated_amount')::numeric, 0)), 0) AS allocated_amount
      FROM jsonb_array_elements(
        CASE
          WHEN pct.sales_order_allocations IS NOT NULL AND jsonb_typeof(pct.sales_order_allocations) = 'array'
            THEN pct.sales_order_allocations
          ELSE '[]'::jsonb
        END
      ) AS a(elem)
    ) alloc
    WHERE pct.transaction_date BETWEEN p_start_date AND p_end_date
      AND pct.transaction_type = 'expense'
      AND pct.approval_status = 'approved'
      AND (
        pct.expense_category IN (
          'delivery_sales', 'loading_sales', 'other_sales',
          'sales_distribution', 'freight_outward', 'delivery_expense',
          'sales_commission', 'travel_sales'
        )
        OR EXISTS (
          SELECT 1 FROM public.expense_categories ec
          WHERE ec.category_key = pct.expense_category
            AND ec.category_type = 'sales'
        )
      )
      AND (
        (
          pct.sales_order_allocations IS NOT NULL
          AND jsonb_typeof(pct.sales_order_allocations) = 'array'
          AND jsonb_array_length(pct.sales_order_allocations) > 0
        )
        OR (
          pct.delivery_challan_id IS NULL
          AND (
            pct.sales_order_allocations IS NULL
            OR jsonb_typeof(pct.sales_order_allocations) != 'array'
            OR jsonb_array_length(pct.sales_order_allocations) = 0
          )
        )
      )
      AND pct.finance_expense_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_expenses fe_pc
        WHERE fe_pc.petty_cash_transaction_id = pct.id
      )
      AND COALESCE(pct.amount, 0) - COALESCE(alloc.allocated_amount, 0) > 0.01
  ),
  unallocated AS (
    SELECT COALESCE(SUM(amount), 0) AS amount FROM unallocated_rows
  ),
  monthly_unallocated AS (
    SELECT month_start, SUM(amount) AS amount
    FROM unallocated_rows
    GROUP BY month_start
  ),
  monthly_sales AS (
    SELECT DATE_TRUNC('month', invoice_date)::date AS month_start,
           SUM(gross_sales) AS gross_sales,
           SUM(report_product_cost) AS product_cost,
           SUM(sales_expenses) AS sales_expenses,
           SUM(total_qty_sold) AS total_qty_sold,
           COUNT(*) AS order_count,
           BOOL_OR(unresolved_cogs_lines > 0) AS has_unreported_cost
    FROM invoice_totals
    GROUP BY 1
  ),
  monthly_returns AS (
    SELECT DATE_TRUNC('month', credit_note_date)::date AS month_start,
           SUM(subtotal) AS return_revenue,
           SUM(return_qty) AS return_qty,
           SUM(posted_return_cogs) AS return_cogs,
           SUM(unresolved_return_cogs_count) AS unresolved_return_cogs_count
    FROM cn_quality
    GROUP BY 1
  ),
  months AS (
    SELECT COALESCE(ms.month_start, mr.month_start, mu.month_start) AS month_start,
           TO_CHAR(COALESCE(ms.month_start, mr.month_start, mu.month_start), 'Mon YYYY') AS month_label,
           COALESCE(ms.gross_sales, 0) AS gross_sales_before_returns,
           COALESCE(mr.return_revenue, 0) AS sales_returns,
           COALESCE(ms.gross_sales, 0) - COALESCE(mr.return_revenue, 0) AS net_sales,
           COALESCE(ms.product_cost, 0) - COALESCE(mr.return_cogs, 0) AS net_product_cost,
           COALESCE(ms.sales_expenses, 0) + COALESCE(mu.amount, 0) AS sales_expenses,
           COALESCE(ms.total_qty_sold, 0) - COALESCE(mr.return_qty, 0) AS total_qty_sold,
           COALESCE(ms.order_count, 0) AS order_count,
           COALESCE(ms.has_unreported_cost, false) AS has_unreported_cost,
           COALESCE(mr.unresolved_return_cogs_count, 0) AS unresolved_return_cogs_count
    FROM monthly_sales ms
    FULL OUTER JOIN monthly_returns mr ON mr.month_start = ms.month_start
    FULL OUTER JOIN monthly_unallocated mu
      ON mu.month_start = COALESCE(ms.month_start, mr.month_start)
  ),
  company AS (
    SELECT COALESCE(SUM(gross_sales), 0) AS gross_sales,
           COALESCE(SUM(report_product_cost), 0) AS product_cost,
           COALESCE(SUM(sales_expenses), 0) + (SELECT amount FROM unallocated) AS sales_expenses,
           (SELECT amount FROM unallocated) AS unallocated_sales_expenses,
           COALESCE((SELECT SUM(total_qty_sold) FROM products_report), 0) AS total_qty_sold,
           COUNT(*) AS order_count,
           (SELECT COUNT(*) FROM products_report) AS product_count,
           COALESCE((SELECT total_return_revenue FROM returns), 0) AS sales_returns,
           COALESCE((SELECT total_return_cogs FROM returns), 0) AS return_cogs,
           COALESCE(BOOL_OR(unresolved_cogs_lines > 0), false) AS has_unreported_cost
    FROM invoice_totals
  ),
  gl_5100 AS (
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS gl_net_cogs
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  landed_cost_reclass_5100 AS (
    SELECT (
      COALESCE(SUM(jel.debit - jel.credit), 0)
      - COALESCE((
          SELECT SUM(hlcr.delta)
          FROM public.historical_layer_cogs_reconciliations hlcr
          JOIN public.sales_invoices si ON si.id = hlcr.sales_invoice_id
          JOIN public.journal_entries je2 ON je2.id = hlcr.journal_entry_id
          WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
            AND je2.source_module = 'landed_cost_inventory_reclass'
            AND je2.is_posted = true
            AND NOT COALESCE(je2.is_reversed, false)
            AND NOT COALESCE(je2.is_cancelled, false)
            AND je2.entry_date BETWEEN p_start_date AND p_end_date
        ), 0)
    ) AS reclass_amount
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  reclass_5100_lines AS (
    SELECT je.id AS journal_id,
           je.entry_number,
           je.entry_date,
           je.reference_id,
           je.description AS journal_description,
           jel.id AS journal_entry_line_id,
           (jel.debit - jel.credit) AS line_amount,
           (
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               JOIN public.journal_entries allocation_je ON allocation_je.id = cta.journal_entry_id
               WHERE cta.journal_entry_line_id = jel.id
                 AND allocation_je.is_posted = true
                 AND NOT COALESCE(allocation_je.is_reversed, false)
                 AND NOT COALESCE(allocation_je.is_cancelled, false)
             ), 0)
             +
             COALESCE((
               SELECT SUM(lcra.reconciled_amount)
               FROM public.landed_cost_reclass_allocations lcra
               WHERE lcra.journal_entry_line_id = jel.id
                 AND lcra.allocation_type IN ('already_in_invoice_cogs', 'inventory_fx_alignment', 'inventory_gl_prior_offset')
             ), 0)
           ) AS allocated_amount
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.source_module = 'landed_cost_inventory_reclass'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
  ),
  landed_cost_reclass_sources AS (
    -- Expense vouchers named in the original source journal description.
    SELECT DISTINCT r.journal_id, fe.import_container_id
    FROM reclass_5100_lines r
    CROSS JOIN LATERAL regexp_matches(
      COALESCE(r.journal_description, ''),
      '(EXP/[0-9]{2}-[0-9]{2}/[0-9]+|EXP/[0-9]{2}/[0-9]+)',
      'g'
    ) AS m(voucher_parts)
    JOIN public.finance_expenses fe
      ON fe.voucher_number = m.voucher_parts[1]
    WHERE fe.import_container_id IS NOT NULL

    UNION

    -- Historical petty-cash import loading is linked only when its source pool
    -- exactly reconciles to the clearing credit in the same journal.
    SELECT DISTINCT r.journal_id, pct.import_container_id
    FROM reclass_5100_lines r
    JOIN LATERAL (
      SELECT COALESCE(SUM(src_pct.amount), 0) AS source_amount
      FROM public.petty_cash_transactions src_pct
      WHERE src_pct.transaction_type = 'expense'
        AND src_pct.expense_category = 'loading_import'
        AND src_pct.import_container_id IS NOT NULL
        AND src_pct.description ILIKE 'Historical cash loading/unloading charges%'
    ) source_pool ON true
    JOIN LATERAL (
      SELECT COALESCE(SUM(clear_line.credit - clear_line.debit), 0) AS cleared_amount
      FROM public.journal_entry_lines clear_line
      JOIN public.chart_of_accounts clear_coa ON clear_coa.id = clear_line.account_id
      WHERE clear_line.journal_entry_id = r.journal_id
        AND clear_coa.code = '5300'
    ) clearing_pool ON true
    JOIN public.petty_cash_transactions pct
      ON pct.transaction_type = 'expense'
     AND pct.expense_category = 'loading_import'
     AND pct.import_container_id IS NOT NULL
     AND pct.description ILIKE 'Historical cash loading/unloading charges%'
    WHERE r.journal_description ILIKE '%historical company petty cash loading%'
      AND ABS(source_pool.source_amount - clearing_pool.cleared_amount) <= 0.01

    UNION

    -- FX/inventory alignment journals carry their source import-container ID.
    SELECT DISTINCT r.journal_id, ic.id AS import_container_id
    FROM reclass_5100_lines r
    JOIN public.import_containers ic ON ic.id = r.reference_id
  ),
  unallocated_landed_cost_reclass_scope AS (
    SELECT COALESCE(SUM(r.line_amount - r.allocated_amount), 0) AS unallocated_amount
    FROM reclass_5100_lines r
    WHERE ABS(r.line_amount - r.allocated_amount) > 5.00
      AND (
        -- Unknown lineage must remain unresolved, never silently pass.
        NOT EXISTS (
          SELECT 1
          FROM landed_cost_reclass_sources unlinked
          WHERE unlinked.journal_id = r.journal_id
        )
        -- For traced entries, flag invoice-date ranges containing a sale
        -- from a source-linked batch or purchase cost layer.
        OR EXISTS (
          SELECT 1
          FROM landed_cost_reclass_sources src
          JOIN public.sales_invoice_items sii
            ON (
              EXISTS (
                SELECT 1
                FROM public.batches b
                WHERE b.id = sii.batch_id
                  AND b.import_container_id = src.import_container_id
              )
              OR EXISTS (
                SELECT 1
                FROM jsonb_array_elements(
                  CASE
                    WHEN sii.cogs_layer_allocations IS NOT NULL
                     AND jsonb_typeof(sii.cogs_layer_allocations) = 'array'
                    THEN sii.cogs_layer_allocations
                    ELSE '[]'::jsonb
                  END
                ) AS layer(elem)
                JOIN public.purchase_batch_cost_layers pbl
                  ON pbl.id::text = layer.elem->>'layer_id'
                WHERE pbl.import_container_id = src.import_container_id
              )
            )
          JOIN public.sales_invoices si ON si.id = sii.invoice_id
          WHERE src.journal_id = r.journal_id
            AND si.invoice_date BETWEEN p_start_date AND p_end_date
            AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        )
      )
  ),
  unallocated_trueups AS (
    SELECT COUNT(*)::int AS unallocated_trueup_count,
           COALESCE(SUM(ABS(jel_sum - alloc_sum)), 0) AS unallocated_trueup_amount
    FROM (
      SELECT je.id,
             COALESCE(SUM(jel.debit - jel.credit), 0) AS jel_sum,
             COALESCE((
               SELECT SUM(cta.allocated_amount)
               FROM public.cogs_trueup_allocations cta
               WHERE cta.journal_entry_id = je.id
             ), 0) AS alloc_sum
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code = '5100'
        AND je.source_module = 'cogs_landed_cost_trueup'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.entry_date BETWEEN p_start_date AND p_end_date
      GROUP BY je.id
    ) t
    WHERE ABS(jel_sum - alloc_sum) > 5.00
  ),
  post_cutoff_trueup_alloc AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS post_cutoff_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date BETWEEN p_start_date AND p_end_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date > p_end_date
  ),
  prior_period_trueup_in_gl AS (
    SELECT COALESCE(SUM(cta.allocated_amount), 0) AS prior_period_amount
    FROM public.cogs_trueup_allocations cta
    JOIN public.journal_entries je ON je.id = cta.journal_entry_id
    JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
    WHERE si.invoice_date < p_start_date
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND je.entry_date BETWEEN p_start_date AND p_end_date
  ),
  approved_5100 AS (
    SELECT COALESCE(SUM(rra.residual_amount), 0) AS approved_amount
    FROM public.reconciliation_residual_approvals rra
    WHERE rra.reconciliation_type = 'gl_5100_cogs'
      AND rra.is_active = true
      AND rra.journal_entry_number IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.journal_entries je
        WHERE je.entry_number = rra.journal_entry_number
          AND je.is_posted = true
          AND NOT COALESCE(je.is_reversed, false)
          AND NOT COALESCE(je.is_cancelled, false)
          AND je.entry_date BETWEEN p_start_date AND p_end_date
      )
  ),
  approved_1130 AS (
    SELECT COALESCE((
      SELECT rra.residual_amount
      FROM public.reconciliation_residual_approvals rra
      WHERE rra.reconciliation_type = 'gl_1130_inventory'
        AND rra.is_active = true
        AND (rra.period_end IS NULL OR rra.period_end::date <= p_end_date)
        AND NULLIF(TRIM(COALESCE(rra.reason, '')), '') IS NOT NULL
      ORDER BY (rra.period_end = p_end_date) DESC, rra.approved_at DESC
      LIMIT 1
    ), 0) AS approved_amount
  ),
  inv_1130 AS (
    SELECT COALESCE(gl_1130_as_of, 0) AS inventory_gl_1130,
           COALESCE(total_supported_valuation_as_of, 0) AS inventory_supported_valuation,
           COALESCE(as_of_variance, 0) AS inventory_1130_variance
    FROM public.get_inventory_valuation_as_of(p_end_date)
    LIMIT 1
  ),
  detail_rollup_check AS (
    SELECT COALESCE((SELECT SUM(p.total_cogs) FROM products_report p), 0) AS product_total_cogs,
           COALESCE((SELECT SUM(p.gross_profit) FROM products_report p), 0) AS product_total_gross_profit,
           COALESCE((SELECT SUM(p.profit_after_sales_expenses) FROM products_report p), 0) AS product_total_net_profit,
           COALESCE((SELECT SUM(m.net_product_cost) FROM months m), 0) AS monthly_total_cogs,
           COALESCE((SELECT SUM(m.net_sales - m.net_product_cost) FROM months m), 0) AS monthly_total_gross_profit,
           COALESCE((SELECT SUM(m.net_sales - m.net_product_cost - m.sales_expenses) FROM months m), 0) AS monthly_total_net_profit
  ),
  gl_check AS (
    SELECT (SELECT gl_net_cogs FROM gl_5100) AS gl_5100_cogs,
           (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) AS post_cutoff_trueup_cogs,
           (SELECT prior_period_amount FROM prior_period_trueup_in_gl) AS prior_period_trueup_in_gl,
           ((SELECT gl_net_cogs FROM gl_5100) - (SELECT reclass_amount FROM landed_cost_reclass_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl)) AS comparable_gl_5100_cogs,
           (SELECT reclass_amount FROM landed_cost_reclass_5100) AS current_period_landed_cost_reclass,
           (SELECT unallocated_trueup_count FROM unallocated_trueups) AS unallocated_trueup_count,
           (
             ABS(((c.product_cost - c.return_cogs) - ((SELECT gl_net_cogs FROM gl_5100) - (SELECT reclass_amount FROM landed_cost_reclass_5100) + (SELECT post_cutoff_amount FROM post_cutoff_trueup_alloc) - (SELECT prior_period_amount FROM prior_period_trueup_in_gl))) - (SELECT approved_amount FROM approved_5100)) > 5.00
           ) AS has_gl_cogs_mismatch,
           COALESCE((SELECT unallocated_amount FROM unallocated_landed_cost_reclass_scope), 0) AS unallocated_landed_cost_reclass,
           ABS(COALESCE((SELECT unallocated_amount FROM unallocated_landed_cost_reclass_scope), 0)) > 5.00 AS has_unallocated_landed_cost_reclass,
           (
             ABS((c.product_cost - c.return_cogs) - drc.product_total_cogs) > 5.00
             OR ABS((c.product_cost - c.return_cogs) - drc.monthly_total_cogs) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs)) - drc.product_total_gross_profit) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs)) - drc.monthly_total_gross_profit) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses) - (drc.product_total_net_profit - c.unallocated_sales_expenses)) > 5.00
             OR ABS(((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses) - drc.monthly_total_net_profit) > 5.00
           ) AS has_detail_rollup_mismatch,
           (SELECT inventory_gl_1130 FROM inv_1130) AS inventory_gl_1130,
           (SELECT inventory_supported_valuation FROM inv_1130) AS inventory_supported_valuation,
           (SELECT inventory_1130_variance FROM inv_1130) AS inventory_1130_variance,
           ABS(COALESCE((SELECT inventory_1130_variance FROM inv_1130), 0) - (SELECT approved_amount FROM approved_1130)) > 5.00 AS has_inventory_1130_mismatch
    FROM company c
    CROSS JOIN detail_rollup_check drc
  )
  SELECT jsonb_build_object(
    'company', jsonb_build_object(
      'gross_sales', c.gross_sales,
      'sales_returns', c.sales_returns,
      'net_sales', c.gross_sales - c.sales_returns,
      'product_cost', c.product_cost,
      'return_cogs', c.return_cogs,
      'net_product_cost', c.product_cost - c.return_cogs,
      'current_period_landed_cost_reclass', gc.current_period_landed_cost_reclass,
      'unallocated_landed_cost_reclass', gc.unallocated_landed_cost_reclass,
      'reconciled_product_cogs', (c.product_cost - c.return_cogs),
      'gl_5100_cogs', gc.gl_5100_cogs,
      'post_cutoff_trueup_cogs', gc.post_cutoff_trueup_cogs,
      'prior_period_trueup_in_gl', gc.prior_period_trueup_in_gl,
      'comparable_gl_5100_cogs', gc.comparable_gl_5100_cogs,
      'gl_cogs_variance', (c.product_cost - c.return_cogs) - gc.comparable_gl_5100_cogs,
      'has_unallocated_landed_cost_reclass', gc.has_unallocated_landed_cost_reclass,
      'has_detail_rollup_mismatch', gc.has_detail_rollup_mismatch,
      'unallocated_trueup_count', gc.unallocated_trueup_count,
      'has_gl_cogs_mismatch', gc.has_gl_cogs_mismatch,
      'inventory_gl_1130', gc.inventory_gl_1130,
      'inventory_supported_valuation', gc.inventory_supported_valuation,
      'inventory_1130_variance', gc.inventory_1130_variance,
      'has_inventory_1130_mismatch', gc.has_inventory_1130_mismatch,
      'sales_expenses', c.sales_expenses,
      'unallocated_sales_expenses', c.unallocated_sales_expenses,
      'unallocated_sales_expense_items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'source_type', ur.source_type,
            'reference_number', ur.reference_number,
            'expense_date', ur.expense_date,
            'expense_category', ur.expense_category,
            'description', ur.description,
            'amount', ur.amount
          )
          ORDER BY ur.expense_date, ur.reference_number
        )
        FROM unallocated_rows ur
      ), '[]'::jsonb),
      'gross_profit', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs),
      'profit_after_sales_expenses', (c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses,
      'profit_margin_pct', CASE
        WHEN (c.gross_sales - c.sales_returns) = 0 THEN NULL
        ELSE ROUND(
          ((c.gross_sales - c.sales_returns) - (c.product_cost - c.return_cogs) - c.sales_expenses)
          / (c.gross_sales - c.sales_returns) * 100, 2
        )
      END,
      'total_qty_sold', c.total_qty_sold,
      'order_count', c.order_count,
      'product_count', c.product_count,
      'has_unreported_cost', c.has_unreported_cost,
      'unresolved_return_cogs_count', (SELECT unresolved_return_cogs_count FROM returns),
      'return_cogs_allocation_mismatch_count', (SELECT return_cogs_allocation_mismatch_count FROM returns),
      'credit_note_item_subtotal_mismatch_count', (SELECT item_subtotal_mismatch_count FROM returns),
      'has_unresolved_return_cogs', (
        (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
      ),
      'has_credit_note_item_subtotal_mismatch', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'has_unallocated_return_revenue', (SELECT item_subtotal_mismatch_count FROM returns) > 0,
      'profitability_certified', NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
        OR gc.has_unallocated_landed_cost_reclass
        OR gc.has_detail_rollup_mismatch
        OR gc.unallocated_trueup_count > 0
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ),
      'certification_status', CASE WHEN NOT (
        c.has_unreported_cost
        OR gc.has_gl_cogs_mismatch
        OR gc.has_inventory_1130_mismatch
        OR gc.has_unallocated_landed_cost_reclass
        OR gc.has_detail_rollup_mismatch
        OR gc.unallocated_trueup_count > 0
        OR (SELECT unresolved_return_cogs_count FROM returns) > 0
        OR (SELECT return_cogs_allocation_mismatch_count FROM returns) > 0
        OR (SELECT item_subtotal_mismatch_count FROM returns) > 0
      ) THEN 'RECONCILED' ELSE 'UNRESOLVED' END,
      'cancelled_invoices', jsonb_build_object(
        'count', cid.cancelled_count,
        'total_amount', cid.cancelled_total_amount,
        'subtotal', cid.cancelled_subtotal,
        'total_qty', cid.cancelled_total_qty
      )
    ),
    'cancelled_invoices', jsonb_build_object(
      'count', cid.cancelled_count,
      'total_amount', cid.cancelled_total_amount,
      'subtotal', cid.cancelled_subtotal,
      'total_qty', cid.cancelled_total_qty
    ),
    'products', COALESCE((
      SELECT jsonb_agg(to_jsonb(p) ORDER BY p.product_name)
      FROM products_report p
    ), '[]'::jsonb),
    'monthly', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'month_label', m.month_label,
          'month_start', m.month_start,
          'gross_sales', m.gross_sales_before_returns,
          'gross_sales_before_returns', m.gross_sales_before_returns,
          'net_sales', m.net_sales,
          'sales_returns', m.sales_returns,
          'product_cost', m.net_product_cost,
          'sales_expenses', m.sales_expenses,
          'gross_profit', m.net_sales - m.net_product_cost,
          'profit_after_sales_expenses', m.net_sales - m.net_product_cost - m.sales_expenses,
          'profit_margin_pct', CASE
            WHEN m.net_sales = 0 THEN NULL
            ELSE ROUND((m.net_sales - m.net_product_cost - m.sales_expenses) / m.net_sales * 100, 2)
          END,
          'total_qty_sold', m.total_qty_sold,
          'order_count', m.order_count,
          'has_unreported_cost', m.has_unreported_cost,
          'unresolved_return_cogs_count', m.unresolved_return_cogs_count
        ) ORDER BY m.month_start
      ) FROM months m
    ), '[]'::jsonb)
  ) INTO v_result
  FROM company c
  CROSS JOIN gl_check gc
  CROSS JOIN cancelled_invoices_data cid;

  RETURN v_result;
END;
$function$;
CREATE OR REPLACE FUNCTION private.get_customer_sales_report_impl_179277(p_start_date date, p_end_date date)
 RETURNS TABLE(customer_id uuid, customer_name text, total_orders bigint, total_sales numeric, avg_order_value numeric, last_order_date date, total_qty numeric, total_cogs numeric, total_profit numeric, profit_pct numeric, costed_lines bigint, total_lines bigint, cost_coverage numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH reportable_lines AS (
  SELECT
    si.id as invoice_id,
    si.customer_id,
    c.company_name,
    si.invoice_date,
    ar.quantity,
    sii.unit_price,
    ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
    ar.authoritative_cogs,
    (ar.authoritative_cogs IS NOT NULL) AS is_costed
  FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
  JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
  JOIN public.sales_invoices si ON si.id = ar.invoice_id
  JOIN public.customers c ON c.id = si.customer_id
  WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
),
customer_returns AS (
  SELECT 
    cn.customer_id,
    COALESCE(SUM(cn.subtotal), 0) AS return_revenue,
    COALESCE(SUM(cogs_reversal.total_cogs), 0) AS return_cogs,
    COALESCE(SUM(cni_q.qty), 0) AS return_qty
  FROM public.credit_notes cn
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
    WHERE je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
      AND je.reference_id = cn.id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
  ) cogs_reversal ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(cni.quantity), 0) AS qty
    FROM public.credit_note_items cni
    WHERE cni.credit_note_id = cn.id
  ) cni_q ON true
  WHERE cn.status = 'approved'
    AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  GROUP BY cn.customer_id
),
grouped AS (
  SELECT
    l.customer_id,
    l.company_name,
    COUNT(DISTINCT l.invoice_id) AS total_orders,
    MAX(l.invoice_date) AS last_order_date,
    SUM(l.quantity) AS invoice_qty,
    SUM(l.line_gross_sales) AS invoice_sales,
    COALESCE(SUM(l.authoritative_cogs) FILTER (WHERE l.is_costed), 0) AS invoice_cogs,
    SUM(l.line_gross_sales) FILTER (WHERE l.is_costed) AS costed_revenue,
    COUNT(*) FILTER (WHERE l.is_costed) AS costed_lines,
    COUNT(*) AS total_lines,
    COALESCE(MAX(cr.return_revenue), 0) AS return_revenue,
    COALESCE(MAX(cr.return_cogs), 0) AS return_cogs,
    COALESCE(MAX(cr.return_qty), 0) AS return_qty
  FROM reportable_lines l
  LEFT JOIN customer_returns cr ON cr.customer_id = l.customer_id
  GROUP BY l.customer_id, l.company_name
)
SELECT
  g.customer_id,
  g.company_name AS customer_name,
  g.total_orders,
  ROUND(g.invoice_sales - g.return_revenue, 2) AS total_sales,
  ROUND((g.invoice_sales - g.return_revenue) / NULLIF(g.total_orders, 0), 2) AS avg_order_value,
  g.last_order_date,
  g.invoice_qty - g.return_qty AS total_qty,
  ROUND(g.invoice_cogs - g.return_cogs, 2) AS total_cogs,
  ROUND((COALESCE(g.costed_revenue, 0) - g.return_revenue) - (g.invoice_cogs - g.return_cogs), 2) AS total_profit,
  CASE
    WHEN (COALESCE(g.costed_revenue, 0) - g.return_revenue) = 0 THEN NULL
    ELSE ROUND(((COALESCE(g.costed_revenue, 0) - g.return_revenue) - (g.invoice_cogs - g.return_cogs)) / (COALESCE(g.costed_revenue, 0) - g.return_revenue) * 100, 2)
  END AS profit_pct,
  g.costed_lines,
  g.total_lines,
  ROUND(g.costed_lines::numeric / NULLIF(g.total_lines, 0) * 100, 2) AS cost_coverage
FROM grouped g
ORDER BY total_sales DESC;
END;
$function$;
CREATE OR REPLACE FUNCTION private.get_expense_vs_profit_report_impl_179278(p_start_date date, p_end_date date)
 RETURNS TABLE(total_sales numeric, total_cogs numeric, gross_profit numeric, outbound_delivery numeric, contribution_profit numeric, operating_expenses numeric, operational_profit numeric, profit_pct numeric, costed_lines bigint, total_lines bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
#variable_conflict use_column
BEGIN
  PERFORM public._sec_check_finance_read_role();
  RETURN QUERY
  WITH reportable_lines AS (
    SELECT
      ar.line_id,
      ar.invoice_id,
      ar.quantity,
      sii.unit_price,
      ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
      ar.authoritative_cogs,
      (ar.authoritative_cogs IS NOT NULL) AS is_costed
    FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
    JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
    JOIN public.sales_invoices si ON si.id = ar.invoice_id
    WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
  ),
  returns AS (
    SELECT 
      COALESCE(SUM(cn.subtotal), 0) AS total_return_revenue,
      COALESCE(SUM(cogs_reversal.total_cogs), 0) AS total_return_cogs
    FROM public.credit_notes cn
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
      WHERE je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
        AND je.reference_id = cn.id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
    ) cogs_reversal ON true
    WHERE cn.status = 'approved'
      AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  ),
  sales AS (
    SELECT 
      COALESCE(SUM(line_gross_sales), 0) - (SELECT total_return_revenue FROM returns) AS total_sales,
      COALESCE(SUM(line_gross_sales) FILTER (WHERE is_costed), 0) - (SELECT total_return_revenue FROM returns) AS costed_revenue,
      COALESCE(SUM(authoritative_cogs) FILTER (WHERE is_costed), 0) - (SELECT total_return_cogs FROM returns) AS total_cogs,
      COUNT(*) FILTER (WHERE is_costed) AS costed_lines,
      COUNT(*) AS total_lines
    FROM reportable_lines
  ),
  expenses AS (
    SELECT 
      COALESCE(SUM(amount) FILTER (WHERE expense_category IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')), 0) AS outbound_delivery,
      COALESCE(SUM(amount) FILTER (WHERE expense_category NOT IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')), 0) AS operating_expenses
    FROM public.finance_expenses
    WHERE expense_date >= p_start_date AND expense_date <= p_end_date
      AND COALESCE(approval_status, 'approved') NOT IN ('cancelled', 'rejected')
  )
  SELECT 
    ROUND(s.total_sales, 2),
    ROUND(s.total_cogs, 2),
    ROUND(s.costed_revenue - s.total_cogs, 2) AS gross_profit,
    ROUND(e.outbound_delivery, 2),
    ROUND(s.costed_revenue - s.total_cogs - e.outbound_delivery, 2) AS contribution_profit,
    ROUND(e.operating_expenses, 2),
    ROUND(s.costed_revenue - s.total_cogs - e.outbound_delivery - e.operating_expenses, 2) AS operational_profit,
    CASE WHEN s.costed_revenue = 0 THEN NULL 
      ELSE ROUND((s.costed_revenue - s.total_cogs - e.outbound_delivery - e.operating_expenses) / s.costed_revenue * 100, 2) 
    END AS profit_pct,
    s.costed_lines,
    s.total_lines
  FROM sales s CROSS JOIN expenses e;
END;
$function$;
CREATE OR REPLACE FUNCTION private.get_monthly_sales_report_impl_179275(p_start_date date, p_end_date date)
 RETURNS TABLE(month_label text, month_start date, total_sales numeric, total_orders bigint, total_qty_sold numeric, avg_order_value numeric, total_cogs numeric, gross_profit numeric, profit_pct numeric, outbound_delivery numeric, operational_profit numeric, costed_lines bigint, total_lines bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH reportable_lines AS (
  SELECT
    ar.line_id,
    ar.invoice_id,
    si.invoice_date,
    ar.quantity,
    sii.unit_price,
    ROUND(ar.quantity * sii.unit_price, 2) AS line_gross_sales,
    ar.authoritative_cogs,
    (ar.authoritative_cogs IS NOT NULL) AS is_costed
  FROM public.get_authoritative_sales_line_cogs(p_start_date, p_end_date) ar
  JOIN public.sales_invoice_items sii ON sii.id = ar.line_id
  JOIN public.sales_invoices si ON si.id = ar.invoice_id
  WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
),
monthly_returns AS (
  SELECT 
    DATE_TRUNC('month', cn.credit_note_date)::date as month_start,
    COALESCE(SUM(cn.subtotal), 0) AS return_revenue,
    COALESCE(SUM(cogs_reversal.total_cogs), 0) AS return_cogs,
    COALESCE(SUM(cni_q.qty), 0) AS return_qty
  FROM public.credit_notes cn
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(jel.credit), 0) AS total_cogs
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '5100'
    WHERE je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
      AND je.reference_id = cn.id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
  ) cogs_reversal ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(cni.quantity), 0) AS qty
    FROM public.credit_note_items cni
    WHERE cni.credit_note_id = cn.id
  ) cni_q ON true
  WHERE cn.status = 'approved'
    AND cn.credit_note_date BETWEEN p_start_date AND p_end_date
  GROUP BY 1
),
monthly_sales AS (
  SELECT 
    DATE_TRUNC('month', invoice_date)::date as month_start,
    TO_CHAR(DATE_TRUNC('month', invoice_date), 'Mon YYYY') as month_label,
    COUNT(DISTINCT invoice_id) as total_orders,
    SUM(quantity) as total_qty_sold,
    SUM(line_gross_sales) as gross_sales,
    SUM(authoritative_cogs) as gross_cogs,
    COUNT(*) FILTER (WHERE is_costed) as costed_lines,
    COUNT(*) as total_lines
  FROM reportable_lines
  GROUP BY 1, 2
),
monthly_expenses AS (
  SELECT 
    DATE_TRUNC('month', expense_date)::date as month_start,
    COALESCE(SUM(amount), 0) as outbound_delivery
  FROM public.finance_expenses 
  WHERE expense_category IN ('delivery_sales', 'loading_sales', 'freight_outward', 'delivery_expense')
    AND approval_status = 'approved'
    AND expense_date BETWEEN p_start_date AND p_end_date
  GROUP BY 1
)
SELECT 
  ms.month_label,
  ms.month_start,
  ROUND(ms.gross_sales - COALESCE(mr.return_revenue, 0), 2) as total_sales,
  ms.total_orders,
  ms.total_qty_sold - COALESCE(mr.return_qty, 0) as total_qty_sold,
  ROUND((ms.gross_sales - COALESCE(mr.return_revenue, 0)) / NULLIF(ms.total_orders, 0), 2) as avg_order_value,
  ROUND(ms.gross_cogs - COALESCE(mr.return_cogs, 0), 2) as total_cogs,
  ROUND((ms.gross_sales - COALESCE(mr.return_revenue, 0)) - (ms.gross_cogs - COALESCE(mr.return_cogs, 0)), 2) as gross_profit,
  CASE 
    WHEN (ms.gross_sales - COALESCE(mr.return_revenue, 0)) = 0 THEN NULL
    ELSE ROUND(((ms.gross_sales - COALESCE(mr.return_revenue, 0)) - (ms.gross_cogs - COALESCE(mr.return_cogs, 0))) / (ms.gross_sales - COALESCE(mr.return_revenue, 0)) * 100, 2)
  END as profit_pct,
  ROUND(COALESCE(me.outbound_delivery, 0), 2) as outbound_delivery,
  ROUND((ms.gross_sales - COALESCE(mr.return_revenue, 0)) - (ms.gross_cogs - COALESCE(mr.return_cogs, 0)) - COALESCE(me.outbound_delivery, 0), 2) as operational_profit,
  ms.costed_lines,
  ms.total_lines
FROM monthly_sales ms
LEFT JOIN monthly_returns mr ON mr.month_start = ms.month_start
LEFT JOIN monthly_expenses me ON me.month_start = ms.month_start
ORDER BY ms.month_start;
$function$;