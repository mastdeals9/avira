-- =============================================================================
-- Owner-approved historical reporting migration; read-only functions only.
-- Historical Point-in-Time AR / AP Balances as of p_as_of_date
--
-- Schema-verified against live production (dkrtsqienlhpouohmfki, 2026-12-29):
--   - receipt_vouchers uses `is_posted` (no `status` column)
--   - payment_vouchers uses `is_posted` + `status` (no `approval_status` column)
--   - voucher_allocations uses `status`
--   - credit_notes links via COALESCE(sales_invoice_id, original_invoice_id)
--
-- Safety:
--   Read-only STABLE invoker functions; existing Finance role guard and RLS.
--   Dated rounding adjustments are included. No mutations to postings.
--   Historical reconstruction uses retained records; missing cancellation/reversal
--   history and mutable credit balances cannot be reconstructed exactly.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_historical_ar_balances(p_as_of_date date)
RETURNS TABLE (
  invoice_id uuid,
  invoice_number text,
  customer_id uuid,
  invoice_date date,
  due_date date,
  invoice_total numeric,
  paid_to_date numeric,
  credited_to_date numeric,
  historical_balance numeric,
  days_overdue integer
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
  PERFORM private.assert_active_user_roles(ARRAY['admin','accounts','auditor_ca']::text[], false);
  IF p_as_of_date IS NULL THEN RAISE EXCEPTION 'Reporting date is required' USING ERRCODE = '22004'; END IF;
  RETURN QUERY
  WITH dated_rounding AS (
    SELECT ira.sales_invoice_id AS invoice_id, SUM(ira.adjustment_amount) AS adjustment_amount
    FROM public.invoice_rounding_adjustments ira
    JOIN public.journal_entries j ON j.id = ira.journal_entry_id
    WHERE ira.sales_invoice_id IS NOT NULL
      AND j.entry_date <= p_as_of_date
      AND j.is_posted = true
      AND NOT COALESCE(j.is_cancelled, false)
      AND NOT COALESCE(j.is_reversed, false)
    GROUP BY ira.sales_invoice_id
  ), dated_payments AS (
    SELECT
      va.sales_invoice_id AS invoice_id,
      COALESCE(SUM(va.allocated_amount), 0) AS paid_amount
    FROM public.voucher_allocations va
    JOIN public.receipt_vouchers rv ON rv.id = va.receipt_voucher_id
    WHERE va.sales_invoice_id IS NOT NULL
      AND rv.voucher_date <= p_as_of_date
      AND COALESCE(rv.is_posted, false) = true
      AND COALESCE(va.status, 'active') NOT IN ('cancelled', 'reversed')
    GROUP BY va.sales_invoice_id
  ),
  dated_credits AS (
    SELECT
      COALESCE(cn.sales_invoice_id, cn.original_invoice_id) AS invoice_id,
      COALESCE(SUM(cn.total_amount - COALESCE(cn.customer_credit_balance, 0)), 0) AS credit_amount
    FROM public.credit_notes cn
    WHERE COALESCE(cn.sales_invoice_id, cn.original_invoice_id) IS NOT NULL
      AND cn.credit_note_date <= p_as_of_date
      AND cn.status = 'approved'
    GROUP BY COALESCE(cn.sales_invoice_id, cn.original_invoice_id)
  )
  SELECT
    si.id AS invoice_id,
    si.invoice_number,
    si.customer_id,
    si.invoice_date,
    si.due_date,
    COALESCE(si.total_amount, 0) AS invoice_total,
    (COALESCE(dp.paid_amount, 0) + COALESCE(dr.adjustment_amount, 0)) AS paid_to_date,
    COALESCE(dc.credit_amount, 0) AS credited_to_date,
    GREATEST(0, COALESCE(si.total_amount, 0) - (COALESCE(dp.paid_amount, 0) + COALESCE(dr.adjustment_amount, 0)) - COALESCE(dc.credit_amount, 0)) AS historical_balance,
    GREATEST(0, (p_as_of_date - si.due_date))::integer AS days_overdue
  FROM public.sales_invoices si
  LEFT JOIN dated_payments dp ON dp.invoice_id = si.id
  LEFT JOIN dated_rounding dr ON dr.invoice_id = si.id
  LEFT JOIN dated_credits dc ON dc.invoice_id = si.id
  WHERE si.invoice_date <= p_as_of_date
    AND NOT COALESCE(si.is_draft, false)
    AND (
      LOWER(COALESCE(si.document_status, 'posted')) NOT IN ('cancelled', 'draft', 'void', 'voided', 'reversed')
      OR (LOWER(COALESCE(si.document_status, '')) = 'cancelled' AND si.cancelled_at IS NOT NULL AND si.cancelled_at::date > p_as_of_date)
    )
    AND GREATEST(0, COALESCE(si.total_amount, 0) - (COALESCE(dp.paid_amount, 0) + COALESCE(dr.adjustment_amount, 0)) - COALESCE(dc.credit_amount, 0)) > 0
  ORDER BY si.due_date ASC, si.invoice_number ASC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_historical_ap_balances(p_as_of_date date)
RETURNS TABLE (
  purchase_invoice_id uuid,
  invoice_number text,
  supplier_id uuid,
  invoice_date date,
  due_date date,
  currency text,
  invoice_total numeric,
  paid_to_date numeric,
  historical_balance numeric,
  days_overdue integer
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
  PERFORM private.assert_active_user_roles(ARRAY['admin','accounts']::text[], false);
  IF p_as_of_date IS NULL THEN RAISE EXCEPTION 'Reporting date is required' USING ERRCODE = '22004'; END IF;
  RETURN QUERY
  WITH dated_rounding AS (
    SELECT ira.purchase_invoice_id AS invoice_id, SUM(ira.adjustment_amount) AS adjustment_amount
    FROM public.invoice_rounding_adjustments ira
    JOIN public.journal_entries j ON j.id = ira.journal_entry_id
    WHERE ira.purchase_invoice_id IS NOT NULL
      AND j.entry_date <= p_as_of_date
      AND j.is_posted = true
      AND NOT COALESCE(j.is_cancelled, false)
      AND NOT COALESCE(j.is_reversed, false)
    GROUP BY ira.purchase_invoice_id
  ), dated_payments AS (
    SELECT
      va.purchase_invoice_id,
      COALESCE(SUM(va.allocated_amount), 0) AS paid_amount
    FROM public.voucher_allocations va
    JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
    WHERE va.purchase_invoice_id IS NOT NULL
      AND pv.voucher_date <= p_as_of_date
      AND COALESCE(pv.is_posted, false) = true
      AND LOWER(COALESCE(pv.status, 'posted')) NOT IN ('cancelled', 'void', 'reversed', 'draft')
      AND COALESCE(va.status, 'active') NOT IN ('cancelled', 'reversed')
    GROUP BY va.purchase_invoice_id
  )
  SELECT
    pi.id AS purchase_invoice_id,
    pi.invoice_number::text,
    pi.supplier_id,
    pi.invoice_date,
    pi.due_date,
    COALESCE(pi.currency, 'IDR')::text AS currency,
    COALESCE(pi.total_amount, 0) AS invoice_total,
    (COALESCE(dp.paid_amount, 0) + COALESCE(dr.adjustment_amount, 0)) AS paid_to_date,
    GREATEST(0, COALESCE(pi.total_amount, 0) - (COALESCE(dp.paid_amount, 0) + COALESCE(dr.adjustment_amount, 0))) AS historical_balance,
    GREATEST(0, (p_as_of_date - pi.due_date))::integer AS days_overdue
  FROM public.purchase_invoices pi
  LEFT JOIN dated_payments dp ON dp.purchase_invoice_id = pi.id
  LEFT JOIN dated_rounding dr ON dr.invoice_id = pi.id
  WHERE pi.invoice_date <= p_as_of_date
    AND LOWER(COALESCE(pi.status, 'approved')) NOT IN ('cancelled', 'rejected', 'draft')
    AND GREATEST(0, COALESCE(pi.total_amount, 0) - (COALESCE(dp.paid_amount, 0) + COALESCE(dr.adjustment_amount, 0))) > 0
  ORDER BY pi.due_date ASC, pi.invoice_number ASC;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_historical_ar_balances(date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_historical_ap_balances(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_historical_ar_balances(date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_historical_ap_balances(date) TO authenticated;

-- Validate both report queries during deployment without modifying business data.
DO $validate$
BEGIN
  PERFORM count(*) FROM public.get_historical_ar_balances(CURRENT_DATE);
  PERFORM count(*) FROM public.get_historical_ap_balances(CURRENT_DATE);
END;
$validate$;
