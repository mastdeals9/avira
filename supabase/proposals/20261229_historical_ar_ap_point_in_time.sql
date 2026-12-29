-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT SEPARATE OWNER APPROVAL
-- Historical Point-in-Time AR / AP Balances as of p_as_of_date
--
-- Purpose:
--   Reconstruct customer AR and supplier AP balances strictly from dated
--   invoices, dated receipt/payment voucher allocations, and dated approved
--   credit notes — never leaking post-cutoff payments into historical reports.
--
-- Safety:
--   Read-only STABLE functions; zero mutations to historical postings or logic.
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
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  WITH dated_payments AS (
    SELECT
      va.sales_invoice_id AS invoice_id,
      COALESCE(SUM(va.allocated_amount), 0) AS paid_amount
    FROM public.voucher_allocations va
    JOIN public.receipt_vouchers rv ON rv.id = va.receipt_voucher_id
    WHERE va.sales_invoice_id IS NOT NULL
      AND rv.voucher_date <= p_as_of_date
      AND COALESCE(rv.status, 'posted') NOT IN ('cancelled', 'void', 'reversed', 'draft')
    GROUP BY va.sales_invoice_id
  ),
  dated_credits AS (
    SELECT
      cn.sales_invoice_id AS invoice_id,
      COALESCE(SUM(cn.total_amount), 0) AS credit_amount
    FROM public.credit_notes cn
    WHERE cn.sales_invoice_id IS NOT NULL
      AND cn.credit_note_date <= p_as_of_date
      AND cn.status = 'approved'
    GROUP BY cn.sales_invoice_id
  )
  SELECT
    si.id AS invoice_id,
    si.invoice_number,
    si.customer_id,
    si.invoice_date,
    si.due_date,
    COALESCE(si.total_amount, 0) AS invoice_total,
    COALESCE(dp.paid_amount, 0) AS paid_to_date,
    COALESCE(dc.credit_amount, 0) AS credited_to_date,
    GREATEST(0, COALESCE(si.total_amount, 0) - COALESCE(dp.paid_amount, 0) - COALESCE(dc.credit_amount, 0)) AS historical_balance,
    GREATEST(0, (p_as_of_date - si.due_date))::integer AS days_overdue
  FROM public.sales_invoices si
  LEFT JOIN dated_payments dp ON dp.invoice_id = si.id
  LEFT JOIN dated_credits dc ON dc.invoice_id = si.id
  WHERE si.invoice_date <= p_as_of_date
    AND NOT COALESCE(si.is_draft, false)
    AND LOWER(COALESCE(si.document_status, 'posted')) NOT IN ('cancelled', 'draft', 'void', 'voided', 'reversed')
    AND GREATEST(0, COALESCE(si.total_amount, 0) - COALESCE(dp.paid_amount, 0) - COALESCE(dc.credit_amount, 0)) > 0.01
  ORDER BY si.due_date ASC, si.invoice_number ASC;
$$;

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
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
  WITH dated_payments AS (
    SELECT
      va.purchase_invoice_id,
      COALESCE(SUM(va.allocated_amount), 0) AS paid_amount
    FROM public.voucher_allocations va
    JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
    WHERE va.purchase_invoice_id IS NOT NULL
      AND pv.voucher_date <= p_as_of_date
      AND COALESCE(pv.approval_status, 'approved') NOT IN ('cancelled', 'rejected', 'draft')
    GROUP BY va.purchase_invoice_id
  )
  SELECT
    pi.id AS purchase_invoice_id,
    pi.invoice_number,
    pi.supplier_id,
    pi.invoice_date,
    pi.due_date,
    COALESCE(pi.currency, 'IDR') AS currency,
    COALESCE(pi.total_amount, 0) AS invoice_total,
    COALESCE(dp.paid_amount, 0) AS paid_to_date,
    GREATEST(0, COALESCE(pi.total_amount, 0) - COALESCE(dp.paid_amount, 0)) AS historical_balance,
    GREATEST(0, (p_as_of_date - pi.due_date))::integer AS days_overdue
  FROM public.purchase_invoices pi
  LEFT JOIN dated_payments dp ON dp.purchase_invoice_id = pi.id
  WHERE pi.invoice_date <= p_as_of_date
    AND LOWER(COALESCE(pi.status, 'approved')) NOT IN ('cancelled', 'rejected', 'draft')
    AND GREATEST(0, COALESCE(pi.total_amount, 0) - COALESCE(dp.paid_amount, 0)) > 0.01
  ORDER BY pi.due_date ASC, pi.invoice_number ASC;
$$;

REVOKE ALL ON FUNCTION public.get_historical_ar_balances(date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_historical_ap_balances(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_historical_ar_balances(date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_historical_ap_balances(date) TO authenticated;
