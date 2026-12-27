-- Forward migration: align public.get_overdue_balances() with canonical
-- Receivables eligibility and balance semantics.
--
-- 1. Excludes cancelled, draft, void, voided, reversed sales invoices.
-- 2. Excludes legacy cancellation markers in notes ([CANCELLED / cancelled...).
-- 3. Excludes is_draft = true invoices.
-- 4. Excludes zero/settled balances and respects stored balance_amount when present.
-- 5. Preserves zero-argument signature for full backwards compatibility.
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
    GREATEST(
      0,
      ROUND((COALESCE(si.total_amount, 0) - COALESCE(public.get_invoice_paid_amount(si.id), 0))::numeric, 2)
    ) AS balance_due
  FROM public.sales_invoices si
  WHERE si.payment_status IN ('pending', 'partial')
    AND COALESCE(si.is_draft, false) = false
    AND COALESCE(lower(si.document_status), 'posted') NOT IN ('cancelled', 'draft', 'void', 'voided', 'reversed')
    AND NOT (
      COALESCE(si.notes, '') ILIKE '%[CANCELLED%'
      OR lower(COALESCE(si.notes, '')) LIKE 'cancelled%'
    )
    AND (si.balance_amount IS NULL OR si.balance_amount > 0)
    AND si.due_date IS NOT NULL
    AND si.due_date < CURRENT_DATE
    AND GREATEST(
      0,
      ROUND((COALESCE(si.total_amount, 0) - COALESCE(public.get_invoice_paid_amount(si.id), 0))::numeric, 2)
    ) > 0;
$function$;
