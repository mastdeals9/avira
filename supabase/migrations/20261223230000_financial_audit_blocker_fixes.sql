-- =============================================================================
-- Financial Audit Blocker Fixes (after independent review of a0f94641)
-- Branch: fix/financial-audit-phases-1-2-3 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Fixes:
-- 1. Adds explicit server-side permission checks (42501) inside all 3
--    SECURITY DEFINER RPCs: get_ap_balance_as_of, get_inventory_batch_vs_gl_reconciliation,
--    preview_fund_transfer_repairs.
-- 2. Converts foreign-currency Purchase Invoices by authoritative exchange_rate
--    in get_independent_ap_subledger_reconciliation() and prevents double-counting
--    applied advances.
-- 3. Replaces duplicate-payment trigger with broader economic-identity guard
--    covering historical_repair, expense_payment, and payment_voucher.
-- 4. Excludes is_reversed = true consistently in GL aggregations matching
--    existing ERP convention (238 reversed rows, 0 journal_reversal counter-rows).
-- =============================================================================

-- 1. Authorized Historical AP Balance As-Of (excludes reversed & cancelled)
CREATE OR REPLACE FUNCTION public.get_ap_balance_as_of(p_as_of_date date)
RETURNS TABLE (
  as_of_date date,
  total_debit numeric,
  total_credit numeric,
  net_ap_balance numeric,
  journal_line_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.payables')
    OR public.user_has_permission('finance.reports')
    OR public.user_has_permission('finance.journal')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: finance payables/reports access required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    p_as_of_date,
    COALESCE(sum(jel.debit), 0),
    COALESCE(sum(jel.credit), 0),
    COALESCE(sum(jel.credit) - sum(jel.debit), 0),
    count(jel.id)
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '2110'
    AND je.entry_date <= p_as_of_date;
END;
$$;

-- 2. Authorized Batch-Level Inventory vs GL 1130 Reconciliation
CREATE OR REPLACE FUNCTION public.get_inventory_batch_vs_gl_reconciliation()
RETURNS TABLE (
  gl_1130_balance numeric,
  batch_physical_value numeric,
  active_batch_count bigint,
  variance_gl_minus_batch numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.reports')
    OR public.user_has_permission('finance.journal')
    OR public.user_has_permission('action.batches.view')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: inventory/finance reporting access required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH gl AS (
    SELECT COALESCE(sum(jel.debit) - sum(jel.credit), 0) AS bal
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND coa.code = '1130'
  ),
  bat AS (
    SELECT
      COALESCE(sum(b.current_stock * COALESCE(NULLIF(b.landed_cost_per_unit, 0), NULLIF(b.cost_per_unit, 0), 0)), 0) AS val,
      count(*) AS cnt
    FROM public.batches b
    WHERE b.current_stock > 0
  )
  SELECT gl.bal, bat.val, bat.cnt, (gl.bal - bat.val)
  FROM gl CROSS JOIN bat;
END;
$$;

-- 3. Authorized Read-Only Fund Transfer Repair Preview
CREATE OR REPLACE FUNCTION public.preview_fund_transfer_repairs()
RETURNS TABLE (
  fund_transfer_id uuid,
  transfer_date date,
  amount numeric,
  eligibility_status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.fund_transfers')
    OR public.user_has_permission('action.finance.bank_recon.edit')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: finance fund_transfers access required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    ft.id,
    ft.transfer_date,
    ft.amount,
    COALESCE(public.audit_fund_transfer_repair_eligibility(ft.id)::text, 'review_required')
  FROM public.fund_transfers ft
  ORDER BY ft.transfer_date DESC
  LIMIT 100;
END;
$$;

-- 4. FX-Converted Independent AP Subledger vs GL 2110 Reconciliation
DROP FUNCTION IF EXISTS public.get_independent_ap_subledger_reconciliation();
CREATE OR REPLACE FUNCTION public.get_independent_ap_subledger_reconciliation()
RETURNS TABLE (
  trade_pi_outstanding_idr numeric,
  approved_expense_unpaid_idr numeric,
  unallocated_supplier_advances_idr numeric,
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
  v_exp numeric := 0;
  v_pv_adv numeric := 0;
  v_gl numeric := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_has_permission('finance.payables') THEN
    RAISE EXCEPTION 'Unauthorized: finance.payables required' USING ERRCODE = '42501';
  END IF;

  -- Convert foreign-currency import PIs into functional IDR using invoice exchange_rate
  SELECT COALESCE(sum(
    GREATEST(0, COALESCE(pi.total_amount, 0) - COALESCE(pi.paid_amount, 0))
    * CASE WHEN upper(COALESCE(pi.currency, 'IDR')) = 'IDR' THEN 1 ELSE COALESCE(NULLIF(pi.exchange_rate, 0), 1) END
  ), 0)
  INTO v_pi
  FROM public.purchase_invoices pi
  WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void', 'draft');

  SELECT COALESCE(sum(GREATEST(0, COALESCE(fe.settlement_amount, fe.amount, 0) - COALESCE(fe.paid_amount, 0))), 0)
  INTO v_exp
  FROM public.finance_expenses fe
  WHERE fe.approval_status = 'approved';

  -- Only count UNALLOCATED advances (avoid double-counting applied advances already reflected in paid_amount)
  SELECT COALESCE(sum(COALESCE(pv.payment_amount, pv.net_amount, pv.amount, 0)), 0)
  INTO v_pv_adv
  FROM public.payment_vouchers pv
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier'
    AND COALESCE(pv.payment_purpose, '') ILIKE '%advance%'
    AND NOT EXISTS (
      SELECT 1 FROM public.invoice_payment_allocations pa WHERE pa.payment_id = pv.id
    );

  SELECT COALESCE(sum(jel.credit) - sum(jel.debit), 0)
  INTO v_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '2110';

  RETURN QUERY SELECT v_pi, v_exp, v_pv_adv, (v_pi + v_exp - v_pv_adv), v_gl, ((v_pi + v_exp - v_pv_adv) - v_gl);
END;
$$;

-- 5. Broader Economic-Identity Duplicate Payment Prevention Trigger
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
     AND NEW.source_module IN ('historical_repair', 'expense_payment', 'payment_voucher')
  THEN
    PERFORM pg_advisory_xact_lock(hashtext('econ_pay:' || NEW.reference_id::text || ':' || NEW.entry_date::text));

    IF NEW.source_module = 'historical_repair' AND EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.entry_date = NEW.entry_date
        AND je.source_module IN ('expense_payment', 'payment_voucher')
        AND je.is_posted = true
        AND NOT COALESCE(je.is_cancelled, false)
        AND NOT COALESCE(je.is_reversed, false)
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: active % journal already exists for reference_id % on %.', 'payment', NEW.reference_id, NEW.entry_date
        USING ERRCODE = '23505';
    END IF;

    IF NEW.source_module IN ('expense_payment', 'payment_voucher') AND EXISTS (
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

REVOKE ALL ON FUNCTION public.get_independent_ap_subledger_reconciliation() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_independent_ap_subledger_reconciliation() TO authenticated, service_role;
