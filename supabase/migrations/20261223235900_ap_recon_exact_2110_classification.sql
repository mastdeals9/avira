-- =============================================================================
-- Exact AP Payment Classification (after live verification of 78f1af59)
-- Branch: fix/financial-audit-phases-1-2-3 (LOCAL ONLY — DO NOT APPLY TO PROD)
--
-- Replaces gross voucher amount with each voucher's actual posted AP 2110
-- debit minus approved IDR-equivalent voucher_allocations:
--   - PV/26-26/030 (DR 1170 Supplier Advances): 0.00 AP unallocated (reported in 1170 bucket)
--   - PV/26-26/040 (DR 2110 35,323,918.50 + DR 7300 0.50): 0.00 AP unallocated
--   - PV/26-26/044 (DR 2110 35,381,250.00, 0 allocations): 35,381,250.00 AP unallocated
-- Zero hardcoded voucher numbers.
-- =============================================================================

DROP FUNCTION IF EXISTS public.get_independent_ap_subledger_reconciliation();
CREATE OR REPLACE FUNCTION public.get_independent_ap_subledger_reconciliation()
RETURNS TABLE (
  trade_pi_outstanding_idr numeric,
  missing_fx_pi_count bigint,
  approved_expense_unpaid_idr numeric,
  unallocated_supplier_ap_payments_idr numeric,
  supplier_advances_1170_idr numeric,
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
  v_unalloc_ap numeric := 0;
  v_adv_1170 numeric := 0;
  v_gl numeric := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_has_permission('finance.payables') THEN
    RAISE EXCEPTION 'Unauthorized: finance.payables required' USING ERRCODE = '42501';
  END IF;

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

  -- Unallocated AP 2110 portion per posted supplier payment voucher (excludes 1170 advances & 7300 FX loss!)
  SELECT COALESCE(sum(
    GREATEST(
      0,
      COALESCE((
        SELECT sum(jel.debit)
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = pv.journal_entry_id
          AND coa.code = '2110'
      ), 0)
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
  INTO v_unalloc_ap
  FROM public.payment_vouchers pv
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier';

  -- Separate Supplier Advances (account 1170) — never conflated with AP 2110
  SELECT COALESCE(sum(jel.debit) - sum(jel.credit), 0)
  INTO v_adv_1170
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '1170';

  SELECT COALESCE(sum(jel.credit) - sum(jel.debit), 0)
  INTO v_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '2110';

  RETURN QUERY SELECT v_pi, v_missing_fx, v_exp, v_unalloc_ap, v_adv_1170, (v_pi + v_exp - v_unalloc_ap), v_gl, ((v_pi + v_exp - v_unalloc_ap) - v_gl);
END;
$$;

REVOKE ALL ON FUNCTION public.get_independent_ap_subledger_reconciliation() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_independent_ap_subledger_reconciliation() TO authenticated, service_role;
