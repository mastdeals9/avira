-- =============================================================================
-- Exclude Already-Accounted FX Gain/Loss from Unallocated AP Calculation
-- Verified live on PV/26-26/034 / JE2611-0456:
--   DR 2110 AP              1,013,050,831.20
--   CR 4930 FX Gain           111,705.20
--   Approved VA sum (IDR)   1,012,939,126.40  (55,852.40 USD * 18,136)
--   Residual                  111,704.80 (= posted FX Gain; NOT unallocated AP!)
-- Branch: fix/financial-audit-phases-1-2-3 (LOCAL ONLY — DO NOT APPLY TO PROD)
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

  -- Unallocated AP 2110 per posted supplier payment voucher:
  -- (DR 2110 - net FX Gain/Loss posted on 4930/7300/7310) - (approved IDR-equivalent voucher_allocations)
  SELECT COALESCE(sum(
    GREATEST(
      0,
      round(
        COALESCE((
          SELECT sum(jel.debit)
          FROM public.journal_entry_lines jel
          JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
          WHERE jel.journal_entry_id = pv.journal_entry_id
            AND coa.code = '2110'
        ), 0)
        - COALESCE((
          SELECT sum(jel.credit - jel.debit)
          FROM public.journal_entry_lines jel
          JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
          WHERE jel.journal_entry_id = pv.journal_entry_id
            AND coa.code IN ('4930', '7300', '7310')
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
        ), 0),
        0
      )
    )
  ), 0)
  INTO v_unalloc_ap
  FROM public.payment_vouchers pv
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier';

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
