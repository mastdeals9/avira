-- =============================================================================
-- Financial Audit Remediation — Complete Hardening, Prevention & Reconciliation
-- Branch: fix/financial-audit-phases-1-2-3 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Adds:
-- 1. Concurrency-safe duplicate payment prevention trigger (pg_advisory_xact_lock).
-- 2. Authoritative bank balance cache sync RPC (derived from canonical book balance).
-- 3. Independent (non-circular) AP subledger vs GL reconciliation RPC.
-- 4. Historical dated AP as-of balance RPC (no mutable paid_amount/status leakage).
-- 5. Batch-level Inventory vs GL reconciliation RPC.
-- 6. Read-only fund-transfer repair preview RPC.
-- Does NOT modify historical posted journals, relock batch costs, or relock tax periods.
-- =============================================================================

-- 1. Concurrency-safe duplicate payment prevention trigger
CREATE OR REPLACE FUNCTION public.prevent_duplicate_expense_payment_journal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.is_posted = true
     AND COALESCE(NEW.is_cancelled, false) = false
     AND COALESCE(NEW.is_reversed, false) = false
     AND NEW.reference_id IS NOT NULL
     AND NEW.source_module IN ('historical_repair', 'expense_payment')
  THEN
    -- Serialize concurrent submissions for the same economic expense/date.
    PERFORM pg_advisory_xact_lock(hashtext('exp_pay:' || NEW.reference_id::text || ':' || NEW.entry_date::text));

    IF NEW.source_module = 'historical_repair' AND EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.entry_date = NEW.entry_date
        AND je.source_module = 'expense_payment'
        AND je.is_posted = true
        AND COALESCE(je.is_cancelled, false) = false
        AND COALESCE(je.is_reversed, false) = false
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: active expense_payment journal already exists for reference_id % on %.', NEW.reference_id, NEW.entry_date
        USING ERRCODE = '23505';
    END IF;

    IF NEW.source_module = 'expense_payment' AND EXISTS (
      SELECT 1 FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.entry_date = NEW.entry_date
        AND je.source_module = 'historical_repair'
        AND je.is_posted = true
        AND COALESCE(je.is_cancelled, false) = false
        AND COALESCE(je.is_reversed, false) = false
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: active historical_repair payment journal already exists for reference_id % on %. Reverse the repair journal first.', NEW.reference_id, NEW.entry_date
        USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_je_prevent_dup_payment ON public.journal_entries;
CREATE TRIGGER trg_je_prevent_dup_payment
  BEFORE INSERT OR UPDATE ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION public.prevent_duplicate_expense_payment_journal();

-- 2. Authoritative Bank Balance Cache Sync RPCs
CREATE OR REPLACE FUNCTION public.sync_all_bank_account_balances_atomic()
RETURNS TABLE (
  bank_account_id uuid,
  bank_label text,
  previous_balance numeric,
  canonical_book_balance numeric,
  drift numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ba RECORD;
  v_canon numeric;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.bank_ledger')
    OR public.user_has_permission('action.finance.bank_recon.edit')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: finance bank access required' USING ERRCODE = '42501';
  END IF;

  FOR v_ba IN
    SELECT id, bank_name, currency, COALESCE(current_balance, 0) AS prev_bal
    FROM public.bank_accounts
    WHERE is_active = true
    ORDER BY currency, bank_name
    FOR UPDATE
  LOOP
    v_canon := COALESCE(public.calculate_bank_account_book_balance(v_ba.id), 0);
    IF abs(v_ba.prev_bal - v_canon) > 0.005 THEN
      UPDATE public.bank_accounts
      SET current_balance = v_canon
      WHERE id = v_ba.id;
    END IF;
    RETURN QUERY SELECT v_ba.id, (v_ba.bank_name || ' ' || v_ba.currency)::text, v_ba.prev_bal, v_canon, (v_ba.prev_bal - v_canon);
  END LOOP;
END;
$$;

-- 3. Independent (Non-Circular) AP Subledger vs GL Reconciliation RPC
--    Subledger side reads SOURCE documents ONLY (never journal_entry_lines).
--    GL side reads posted non-cancelled account 2110 lines.
CREATE OR REPLACE FUNCTION public.get_independent_ap_subledger_reconciliation()
RETURNS TABLE (
  trade_pi_outstanding numeric,
  approved_expense_unpaid numeric,
  unposted_or_unallocated_pv_advances numeric,
  subledger_total numeric,
  gl_2110_balance numeric,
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

  SELECT COALESCE(sum(GREATEST(0, COALESCE(pi.total_amount, 0) - COALESCE(pi.paid_amount, 0))), 0)
  INTO v_pi
  FROM public.purchase_invoices pi
  WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void', 'draft');

  SELECT COALESCE(sum(GREATEST(0, COALESCE(fe.settlement_amount, fe.amount, 0) - COALESCE(fe.paid_amount, 0))), 0)
  INTO v_exp
  FROM public.finance_expenses fe
  WHERE fe.approval_status = 'approved';

  SELECT COALESCE(sum(COALESCE(pv.payment_amount, pv.net_amount, pv.amount, 0)), 0)
  INTO v_pv_adv
  FROM public.payment_vouchers pv
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier'
    AND COALESCE(pv.payment_purpose, '') ILIKE '%advance%';

  SELECT COALESCE(sum(jel.credit) - sum(jel.debit), 0)
  INTO v_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND COALESCE(je.is_cancelled, false) = false
    AND coa.code = '2110';

  RETURN QUERY SELECT v_pi, v_exp, v_pv_adv, (v_pi + v_exp - v_pv_adv), v_gl, ((v_pi + v_exp - v_pv_adv) - v_gl);
END;
$$;

-- 4. Historical Dated AP As-Of Balance (never uses today's mutable paid_amount/status)
CREATE OR REPLACE FUNCTION public.get_ap_balance_as_of(p_as_of_date date)
RETURNS TABLE (
  as_of_date date,
  total_debit numeric,
  total_credit numeric,
  net_ap_balance numeric,
  journal_line_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
    AND COALESCE(je.is_cancelled, false) = false
    AND coa.code = '2110'
    AND je.entry_date <= p_as_of_date;
$$;

-- 5. Batch-Level Inventory vs GL 1130 Reconciliation RPC
CREATE OR REPLACE FUNCTION public.get_inventory_batch_vs_gl_reconciliation()
RETURNS TABLE (
  gl_1130_balance numeric,
  batch_physical_value numeric,
  active_batch_count bigint,
  variance_gl_minus_batch numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH gl AS (
    SELECT COALESCE(sum(jel.debit) - sum(jel.credit), 0) AS bal
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE je.is_posted = true
      AND COALESCE(je.is_cancelled, false) = false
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
$$;

-- 6. Read-only fund-transfer repair preview RPC
CREATE OR REPLACE FUNCTION public.preview_fund_transfer_repairs()
RETURNS TABLE (
  fund_transfer_id uuid,
  transfer_date date,
  amount numeric,
  eligibility_status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    ft.id,
    ft.transfer_date,
    ft.amount,
    COALESCE(public.audit_fund_transfer_repair_eligibility(ft.id)::text, 'review_required')
  FROM public.fund_transfers ft
  ORDER BY ft.transfer_date DESC
  LIMIT 100;
$$;

REVOKE ALL ON FUNCTION public.sync_all_bank_account_balances_atomic() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_independent_ap_subledger_reconciliation() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_ap_balance_as_of(date) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_inventory_batch_vs_gl_reconciliation() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.preview_fund_transfer_repairs() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.sync_all_bank_account_balances_atomic() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_independent_ap_subledger_reconciliation() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_ap_balance_as_of(date) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_inventory_batch_vs_gl_reconciliation() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.preview_fund_transfer_repairs() TO authenticated, service_role;
