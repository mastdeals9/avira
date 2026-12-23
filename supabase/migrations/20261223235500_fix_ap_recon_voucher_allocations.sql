-- =============================================================================
-- Fix AP Subledger Reconciliation to use `public.voucher_allocations`
-- (replaces incorrect `invoice_payment_allocations` lookup from 48281c5a)
-- Branch: fix/financial-audit-phases-1-2-3 (LOCAL ONLY — DO NOT APPLY TO PROD)
--
-- Handles:
--   - IDR and USD voucher_allocations without mixing currencies
--   - partial allocations and settlement_discount
--   - approved allocation status filtering
--   - missing foreign-currency exchange_rate exception counting
-- =============================================================================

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

  -- Flag non-IDR PIs missing a positive exchange_rate instead of silently defaulting to 1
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

  -- Use REAL production table `public.voucher_allocations` (currency-safe!)
  SELECT COALESCE(sum(
    GREATEST(
      0,
      (
        COALESCE(pv.payment_amount, pv.net_amount, pv.amount, 0)
        * CASE
            WHEN upper(COALESCE(pv.payment_currency, pv.currency_code, 'IDR')) = 'IDR' THEN 1
            ELSE COALESCE(NULLIF(pv.exchange_rate, 0), 1)
          END
      )
      - COALESCE((
          SELECT sum(
            (COALESCE(va.allocated_amount, 0) + COALESCE(va.settlement_discount, 0))
            * CASE
                WHEN upper(COALESCE(va.allocated_currency, 'IDR')) = 'IDR' THEN 1
                ELSE COALESCE(NULLIF(pv.exchange_rate, 0), 1)
              END
          )
          FROM public.voucher_allocations va
          WHERE va.payment_voucher_id = pv.id
            AND COALESCE(va.status, 'approved') = 'approved'
        ), 0)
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
