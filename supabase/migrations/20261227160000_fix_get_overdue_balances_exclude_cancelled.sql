-- Forward migration: exclude cancelled, draft, voided, reversed, and zero-balance
-- sales invoices from public.get_overdue_balances().
--
-- Prepared for separate production approval. Do NOT apply without authorization.

CREATE OR REPLACE FUNCTION public.get_overdue_balances()
RETURNS TABLE(invoice_id uuid, balance_due numeric)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  SELECT
    si.id AS invoice_id,
    GREATEST(0, COALESCE(si.total_amount, 0) - COALESCE(public.get_invoice_paid_amount(si.id), 0)) AS balance_due
  FROM public.sales_invoices si
  WHERE si.payment_status IN ('pending', 'partial')
    AND COALESCE(lower(si.document_status), 'posted') NOT IN ('cancelled', 'draft', 'void', 'voided', 'reversed')
    AND si.due_date IS NOT NULL
    AND si.due_date < CURRENT_DATE
    AND GREATEST(0, COALESCE(si.total_amount, 0) - COALESCE(public.get_invoice_paid_amount(si.id), 0)) > 0;
$function$;
