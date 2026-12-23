-- =============================================================================
-- Financial Audit Final Local Corrections (after review of f77b6f76)
-- Branch: fix/financial-audit-phases-1-2-3 (LOCAL ONLY — DO NOT APPLY TO PROD)
--
-- Fixes:
-- 1. Independent AP subledger RPC captures ALL unallocated and partially
--    allocated supplier payments regardless of `payment_purpose` label
--    (including PV/26-26/044: IDR 35,381,250 with payment_purpose = 'supplier_invoice_payment').
-- 2. Missing foreign-currency exchange rates produce an explicit exception count
--    (`missing_fx_pi_count`) instead of silently defaulting to 1.
-- 3. Duplicate payment prevention trigger uses ACTUAL production source_module
--    values: 'historical_repair', 'expense_payment', 'payment', 'tax_payment', 'bpjs_payment'.
-- =============================================================================

-- 1. Independent AP Subledger Reconciliation (handles partial/unallocated payments + flags missing FX)
DROP FUNCTION IF EXISTS public.get_independent_ap_subledger_reconciliation();
CREATE OR REPLACE FUNCTION public.get_independent_ap_subledger_reconciliation()
RETURNS TABLE (
  trade_pi_outstanding_idr numeric,
  missing_fx_pi_count bigint,
  approved_expense_unpaid_idr numeric,
  unallocated_supplier_payments_idr numeric,
  subledger_total_idr numeric,
  gl_2110_balance_idr numeric,
  variance_subledger_minus_gl numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pi numeric := 0;
  v_missing_fx bigint := 0;
  v_exp numeric := 0;
  v_unalloc numeric := 0;
  v_gl numeric := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_has_permission('finance.payables') THEN
    RAISE EXCEPTION 'Unauthorized: finance.payables required' USING ERRCODE = '42501';
  END IF;

  -- Flag non-IDR invoices missing a valid exchange_rate instead of silently defaulting to 1
  SELECT count(*)
  INTO v_missing_fx
  FROM public.purchase_invoices pi
  WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void', 'draft')
    AND upper(COALESCE(pi.currency, 'IDR')) <> 'IDR'
    AND (pi.exchange_rate IS NULL OR pi.exchange_rate <= 0);

  SELECT COALESCE(sum(
    GREATEST(0, COALESCE(pi.total_amount, 0) - COALESCE(pi.paid_amount, 0))
    * CASE WHEN upper(COALESCE(pi.currency, 'IDR')) = 'IDR' THEN 1 ELSE pi.exchange_rate END
  ), 0)
  INTO v_pi
  FROM public.purchase_invoices pi
  WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void', 'draft')
    AND (upper(COALESCE(pi.currency, 'IDR')) = 'IDR' OR pi.exchange_rate > 0);

  SELECT COALESCE(sum(GREATEST(0, COALESCE(fe.settlement_amount, fe.amount, 0) - COALESCE(fe.paid_amount, 0))), 0)
  INTO v_exp
  FROM public.finance_expenses fe
  WHERE fe.approval_status = 'approved';

  -- Capture ALL unallocated and partially allocated posted supplier payments regardless of payment_purpose
  SELECT COALESCE(sum(
    GREATEST(
      0,
      COALESCE(pv.payment_amount, pv.net_amount, pv.amount, 0)
      - COALESCE((SELECT sum(pa.allocated_amount) FROM public.invoice_payment_allocations pa WHERE pa.payment_id = pv.id), 0)
    )
  ), 0)
  INTO v_unalloc
  FROM public.payment_vouchers pv
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier';

  SELECT COALESCE(sum(jel.credit) - sum(jel.debit), 0)
  INTO v_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '2110';

  RETURN QUERY SELECT v_pi, v_missing_fx, v_exp, v_unalloc, (v_pi + v_exp - v_unalloc), v_gl, ((v_pi + v_exp - v_unalloc) - v_gl);
END;
$$;

REVOKE ALL ON FUNCTION public.get_independent_ap_subledger_reconciliation() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_independent_ap_subledger_reconciliation() TO authenticated, service_role;

-- 2. Duplicate Payment Prevention Trigger using ACTUAL production source_module values
CREATE OR REPLACE FUNCTION public.prevent_duplicate_expense_payment_journal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.is_posted = true
     AND NOT COALESCE(NEW.is_cancelled, false)
     AND NOT COALESCE(NEW.is_reversed, false)
     AND NEW.reference_id IS NOT NULL
     AND NEW.source_module IN ('historical_repair', 'expense_payment', 'payment', 'tax_payment', 'bpjs_payment')
  THEN
    PERFORM pg_advisory_xact_lock(hashtext('econ_pay:' || NEW.reference_id::text || ':' || NEW.entry_date::text));

    IF NEW.source_module = 'historical_repair' AND EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.entry_date = NEW.entry_date
        AND je.source_module IN ('expense_payment', 'payment', 'tax_payment', 'bpjs_payment')
        AND je.is_posted = true
        AND NOT COALESCE(je.is_cancelled, false)
        AND NOT COALESCE(je.is_reversed, false)
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: active payment journal already exists for reference_id % on %.', NEW.reference_id, NEW.entry_date
        USING ERRCODE = '23505';
    END IF;

    IF NEW.source_module IN ('expense_payment', 'payment', 'tax_payment', 'bpjs_payment') AND EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.entry_date = NEW.entry_date
        AND je.source_module = 'historical_repair'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_cancelled, false)
        AND NOT COALESCE(je.is_reversed, false)
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: active historical_repair journal exists for reference_id % on %. Reverse it first.', NEW.reference_id, NEW.entry_date
        USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
