-- ============================================================================
-- PROPOSAL 20270102_04 (NOT EXECUTED ON PRODUCTION)
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
-- Purpose:
--   1. Preserve strict public.enforce_tax_period_lock() (no broad relaxation
--      of filed-tax-period payment restrictions on direct table updates).
--   2. Provide dedicated, authorized, atomic settlement-only RPC
--      public.settle_approved_expense_on_bank_only(uuid, uuid, date, text)
--      handling both unlinked bank lines AND existing accrual-only allocations
--      (such as EXP/26/103, bank line 57707205-4a0c-444d-beb5-3030d431a4bf,
--      existing allocation 13f5a721-5075-4d0a-bf55-05c073b6e5f9 -> JE2602-0201):
--      - Validates accounting period lock, outstanding 2110 AP balance,
--        existing expense_settlement / expense_payment / direct bank matches.
--      - Repairs the existing accrual-only allocation row in-place to point
--        to the new settlement JE (avoiding duplicate allocations).
--      - Preserves supplier_id on settlement journal_entry_lines.
--      - Preserves filed PPh23 (Rp 18,000), pph_tax_period_id, and accrual JE.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION public.enforce_tax_period_lock()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_status text;
  v_filing_status text;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF current_setting('request.jwt.claim.role', true) = 'service_role' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.tax_period_id IS NOT NULL THEN
      SELECT status INTO v_status
      FROM public.tax_periods
      WHERE id = OLD.tax_period_id;

      IF v_status = 'closed' THEN
        RAISE EXCEPTION 'Tax period is closed; cannot modify % on %',
          TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF TG_TABLE_NAME = 'finance_expenses' THEN
      IF OLD.pph_tax_period_id IS NOT NULL THEN
        SELECT filing_status INTO v_filing_status
        FROM public.tax_periods
        WHERE id = OLD.pph_tax_period_id;

        IF v_filing_status IN ('filed', 'amended') THEN
          IF TG_OP = 'DELETE' THEN
            RAISE EXCEPTION 'PPh tax period is filed; cannot delete % on %',
              TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
          END IF;

          IF ROW(
            NEW.expense_category, NEW.expense_type, NEW.amount, NEW.expense_date,
            NEW.supplier_id, NEW.invoice_number, NEW.due_date,
            NEW.pph_amount, NEW.pph_code_id, NEW.pph_tax_period_id,
            NEW.pph_treatment, NEW.pph_calculation_regime, NEW.pph_dpp_ratio,
            NEW.pph_dpp_amount, NEW.pph_rate, NEW.pph_paid_amount,
            NEW.pib_pph_amount, NEW.is_tax_manual_override,
            NEW.approval_status, NEW.paid_amount, NEW.payment_method,
            NEW.bank_account_id, NEW.payment_reference, NEW.paid_by,
            NEW.bank_charges_amount, NEW.stamp_duty_amount
          ) IS DISTINCT FROM ROW(
            OLD.expense_category, OLD.expense_type, OLD.amount, OLD.expense_date,
            OLD.supplier_id, OLD.invoice_number, OLD.due_date,
            OLD.pph_amount, OLD.pph_code_id, OLD.pph_tax_period_id,
            OLD.pph_treatment, OLD.pph_calculation_regime, OLD.pph_dpp_ratio,
            OLD.pph_dpp_amount, OLD.pph_rate, OLD.pph_paid_amount,
            OLD.pib_pph_amount, OLD.is_tax_manual_override,
            OLD.approval_status, OLD.paid_amount, OLD.payment_method,
            OLD.bank_account_id, OLD.payment_reference, OLD.paid_by,
            OLD.bank_charges_amount, OLD.stamp_duty_amount
          ) THEN
            RAISE EXCEPTION 'PPh tax period is filed; PPh, transaction basis, and payment fields cannot be modified on %',
              TG_TABLE_NAME USING ERRCODE = 'check_violation';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.tax_period_id IS NOT NULL THEN
      SELECT status INTO v_status
      FROM public.tax_periods
      WHERE id = NEW.tax_period_id;

      IF v_status = 'closed' THEN
        RAISE EXCEPTION 'Tax period is closed; cannot assign new rows to it'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF TG_TABLE_NAME = 'finance_expenses' THEN
      IF NEW.pph_tax_period_id IS NOT NULL THEN
        IF TG_OP = 'INSERT'
           OR NEW.pph_tax_period_id IS DISTINCT FROM OLD.pph_tax_period_id THEN
          SELECT filing_status INTO v_filing_status
          FROM public.tax_periods
          WHERE id = NEW.pph_tax_period_id;

          IF v_filing_status IN ('filed', 'amended') THEN
            RAISE EXCEPTION 'PPh tax period is filed; cannot assign new rows to it'
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

CREATE OR REPLACE FUNCTION public.settle_approved_expense_on_bank_only(
  p_expense_id uuid,
  p_bank_statement_line_id uuid,
  p_settlement_date date DEFAULT NULL,
  p_payment_reference text DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_exp public.finance_expenses%ROWTYPE;
  v_bsl public.bank_statement_lines%ROWTYPE;
  v_bank public.bank_accounts%ROWTYPE;
  v_ap_coa_id uuid;
  v_settlement_amount numeric;
  v_other_bank_alloc_sum numeric := 0;
  v_bank_remaining numeric := 0;
  v_accrual_ap_credit numeric := 0;
  v_accrual_bank_credit numeric := 0;
  v_settled_ap_debit numeric := 0;
  v_outstanding_ap numeric := 0;
  v_existing_settlement_je_id uuid;
  v_direct_match_bank_credit numeric := 0;
  v_existing_exp_alloc_id uuid;
  v_existing_exp_alloc_je_id uuid;
  v_existing_alloc_bank_credit numeric := 0;
  v_period_status text;
  v_je_id uuid;
  v_entry_number text;
  v_entry_date date;
  v_prev_repair text;
  v_repair_existing_alloc boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_exp
  FROM public.finance_expenses
  WHERE id = p_expense_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;
  IF v_exp.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'Settlement-only requires an approved expense (status: %)', v_exp.approval_status;
  END IF;

  SELECT * INTO v_bsl
  FROM public.bank_statement_lines
  WHERE id = p_bank_statement_line_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bank statement line not found';
  END IF;
  IF COALESCE(v_bsl.debit_amount, 0) <= 0 OR COALESCE(v_bsl.credit_amount, 0) > 0.01 THEN
    RAISE EXCEPTION 'Bank statement line must be a bank debit (cash out) for expense settlement';
  END IF;

  SELECT * INTO v_bank
  FROM public.bank_accounts
  WHERE id = v_bsl.bank_account_id;
  IF NOT FOUND OR v_bank.coa_id IS NULL THEN
    RAISE EXCEPTION 'Bank account or bank GL COA mapping missing for statement line';
  END IF;

  SELECT id INTO v_ap_coa_id
  FROM public.chart_of_accounts
  WHERE code = '2110'
  LIMIT 1;
  IF v_ap_coa_id IS NULL THEN
    RAISE EXCEPTION 'Accounts Payable (2110) COA not found';
  END IF;

  v_entry_date := COALESCE(p_settlement_date, v_bsl.transaction_date);

  -- Respect accounting period locks
  SELECT ap.status INTO v_period_status
  FROM public.accounting_periods ap
  WHERE ap.start_date <= v_entry_date AND ap.end_date >= v_entry_date
  ORDER BY ap.start_date DESC
  LIMIT 1;
  IF v_period_status IS NOT NULL AND v_period_status <> 'open' THEN
    RAISE EXCEPTION 'Accounting period for % is %; cannot post settlement journal',
      v_entry_date, v_period_status;
  END IF;

  v_settlement_amount := ROUND(
    COALESCE(
      NULLIF(v_exp.settlement_amount, 0),
      COALESCE(v_exp.amount, 0)
        + COALESCE(v_exp.ppn_amount, 0)
        + COALESCE(v_exp.stamp_duty_amount, 0)
        + COALESCE(v_exp.bank_charges_amount, 0)
        - CASE
            WHEN COALESCE(v_exp.pph_treatment, 'deduct') = 'deduct'
            THEN COALESCE(v_exp.pph_amount, 0)
            ELSE 0
          END
    ),
    2
  );
  IF v_settlement_amount <= 0 THEN
    RAISE EXCEPTION 'Settlement amount must be positive';
  END IF;

  -- Block if expense already has an active settlement / payment journal
  SELECT je.id INTO v_existing_settlement_je_id
  FROM public.journal_entries je
  WHERE je.source_module IN ('expense_settlement', 'expense_payment')
    AND je.reference_id = p_expense_id
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  LIMIT 1;
  IF v_existing_settlement_je_id IS NOT NULL THEN
    RAISE EXCEPTION 'Expense already has an active settlement/payment journal (%)', v_existing_settlement_je_id;
  END IF;

  -- Block if the bank statement line already has a valid direct bank-COA journal match
  IF NOT COALESCE(v_bsl.manually_unlinked, false) AND v_bsl.matched_entry_id IS NOT NULL THEN
    SELECT COALESCE(SUM(jel.credit - jel.debit), 0)
    INTO v_direct_match_bank_credit
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    WHERE je.id = v_bsl.matched_entry_id
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
      AND jel.account_id = v_bank.coa_id;
    IF v_direct_match_bank_credit >= v_settlement_amount - 0.01 THEN
      RAISE EXCEPTION 'Bank statement line already has a valid direct bank journal match (%)', v_bsl.matched_entry_id;
    END IF;
  END IF;

  -- Check if an existing allocation on this bank line already links to this expense
  SELECT bsa.id, bsa.journal_entry_id
  INTO v_existing_exp_alloc_id, v_existing_exp_alloc_je_id
  FROM public.bank_statement_allocations bsa
  WHERE bsa.bank_statement_line_id = p_bank_statement_line_id
    AND bsa.document_type = 'expense'
    AND bsa.document_id = p_expense_id
  LIMIT 1;

  IF v_existing_exp_alloc_id IS NOT NULL THEN
    IF v_existing_exp_alloc_je_id IS NOT NULL THEN
      SELECT COALESCE(SUM(jel.credit - jel.debit), 0)
      INTO v_existing_alloc_bank_credit
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      WHERE je.id = v_existing_exp_alloc_je_id
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND jel.account_id = v_bank.coa_id;
      IF v_existing_alloc_bank_credit >= v_settlement_amount - 0.01 THEN
        RAISE EXCEPTION 'Bank statement line is already settled to this expense via valid bank journal (%)', v_existing_exp_alloc_je_id;
      END IF;
    END IF;
    -- Existing allocation points to accrual-only / non-bank journal (e.g. JE2602-0201); repair in-place
    v_repair_existing_alloc := true;
  END IF;

  -- Remaining bank amount excluding any accrual-only allocation being repaired in-place
  SELECT COALESCE(SUM(bsa.allocation_amount), 0)
  INTO v_other_bank_alloc_sum
  FROM public.bank_statement_allocations bsa
  JOIN public.journal_entries je ON je.id = bsa.journal_entry_id
  WHERE bsa.bank_statement_line_id = p_bank_statement_line_id
    AND (v_existing_exp_alloc_id IS NULL OR bsa.id <> v_existing_exp_alloc_id)
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false);

  v_bank_remaining := COALESCE(v_bsl.debit_amount, 0) - v_other_bank_alloc_sum;
  IF v_bank_remaining < v_settlement_amount - 0.01 THEN
    RAISE EXCEPTION 'Insufficient remaining bank statement amount (% available, % required)',
      v_bank_remaining, v_settlement_amount;
  END IF;

  -- Validate actual outstanding AP on 2110 for this expense
  SELECT
    COALESCE(SUM(CASE WHEN jel.account_id = v_ap_coa_id THEN jel.credit - jel.debit ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN jel.account_id = v_bank.coa_id THEN jel.credit - jel.debit ELSE 0 END), 0)
  INTO v_accrual_ap_credit, v_accrual_bank_credit
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  WHERE je.source_module IN ('expense', 'expenses')
    AND je.reference_id = p_expense_id
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false);

  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
  INTO v_settled_ap_debit
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  WHERE je.source_module IN ('expense_settlement', 'expense_payment', 'payment_voucher')
    AND je.reference_id = p_expense_id
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND jel.account_id = v_ap_coa_id;

  v_outstanding_ap := v_accrual_ap_credit - v_settled_ap_debit;
  IF v_outstanding_ap < v_settlement_amount - 0.01 THEN
    RAISE EXCEPTION 'Outstanding AP (2110) balance (%) is less than settlement amount (%)',
      v_outstanding_ap, v_settlement_amount;
  END IF;
  IF v_accrual_bank_credit > 0.01 THEN
    RAISE EXCEPTION 'Expense accrual journal already credits bank GL account (%); settlement-only blocked to prevent double bank credit',
      v_accrual_bank_credit;
  END IF;

  v_entry_number := 'JE-SET-' || to_char(v_entry_date, 'YYMM') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6);
  v_je_id := gen_random_uuid();

  INSERT INTO public.journal_entries (
    id, entry_number, entry_date, source_module, reference_id, reference_number,
    description, total_debit, total_credit, is_posted, is_reversed, is_cancelled,
    posted_by, created_by
  ) VALUES (
    v_je_id,
    v_entry_number,
    v_entry_date,
    'expense_settlement',
    p_expense_id,
    v_exp.voucher_number,
    'Bank settlement for ' || COALESCE(v_exp.voucher_number, p_expense_id::text),
    v_settlement_amount,
    v_settlement_amount,
    true,
    false,
    false,
    v_uid,
    v_uid
  );

  INSERT INTO public.journal_entry_lines (
    journal_entry_id, line_number, account_id, debit, credit, supplier_id, description
  ) VALUES
    (v_je_id, 1, v_ap_coa_id, v_settlement_amount, 0, v_exp.supplier_id, 'Settle AP for ' || COALESCE(v_exp.voucher_number, 'expense')),
    (v_je_id, 2, v_bank.coa_id, 0, v_settlement_amount, v_exp.supplier_id, 'Bank disbursement for ' || COALESCE(v_exp.voucher_number, 'expense'));

  IF v_repair_existing_alloc THEN
    UPDATE public.bank_statement_allocations
       SET journal_entry_id = v_je_id,
           allocation_amount = v_settlement_amount
     WHERE id = v_existing_exp_alloc_id;
  ELSE
    INSERT INTO public.bank_statement_allocations (
      bank_statement_line_id, document_type, document_id, journal_entry_id,
      allocation_amount, payment_kind, created_by
    ) VALUES (
      p_bank_statement_line_id, 'expense', p_expense_id, v_je_id,
      v_settlement_amount,
      CASE WHEN v_exp.supplier_id IS NOT NULL THEN 'supplier' ELSE 'admin_expense' END,
      v_uid
    );
  END IF;

  UPDATE public.bank_statement_lines
     SET matching_status = 'confirmed',
         reconciliation_status = CASE
           WHEN (v_bank_remaining - v_settlement_amount) <= 0.01 THEN 'matched'
           ELSE 'partially_reconciled'
         END,
         manually_unlinked = false,
         matched_expense_id = COALESCE(matched_expense_id, p_expense_id),
         matched_entry_id = CASE
           WHEN matched_entry_id IS NULL OR matched_entry_id = v_existing_exp_alloc_je_id THEN v_je_id
           ELSE matched_entry_id
         END
   WHERE id = p_bank_statement_line_id;

  -- Scoped settlement metadata update only: PPh, tax period, and transaction basis remain untouched
  v_prev_repair := current_setting('app.finance_metadata_repair', true);
  PERFORM set_config('app.finance_metadata_repair', 'on', true);
  BEGIN
    UPDATE public.finance_expenses
       SET paid_amount = GREATEST(COALESCE(paid_amount, 0), v_settlement_amount),
           payment_method = 'bank_transfer',
           bank_account_id = v_bsl.bank_account_id,
           payment_reference = COALESCE(NULLIF(p_payment_reference, ''), v_exp.payment_reference, v_bsl.reference),
           paid_by = 'bank'
     WHERE id = p_expense_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.finance_metadata_repair', COALESCE(v_prev_repair, ''), true);
    RAISE;
  END;
  PERFORM set_config('app.finance_metadata_repair', COALESCE(v_prev_repair, ''), true);

  RETURN jsonb_build_object(
    'expense_id', p_expense_id,
    'voucher_number', v_exp.voucher_number,
    'bank_statement_line_id', p_bank_statement_line_id,
    'repaired_allocation_id', CASE WHEN v_repair_existing_alloc THEN v_existing_exp_alloc_id ELSE NULL END,
    'journal_entry_id', v_je_id,
    'entry_number', v_entry_number,
    'settlement_amount', v_settlement_amount,
    'outstanding_ap_settled', v_outstanding_ap,
    'supplier_id_preserved', v_exp.supplier_id,
    'pph_amount_preserved', v_exp.pph_amount,
    'pph_tax_period_id_preserved', v_exp.pph_tax_period_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.settle_approved_expense_on_bank_only(uuid, uuid, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_approved_expense_on_bank_only(uuid, uuid, date, text) TO authenticated, service_role;

COMMIT;

-- ============================================================================
-- COMPLETE EXECUTABLE ROLLBACK SQL:
-- ============================================================================
/*
BEGIN;
REVOKE ALL ON FUNCTION public.settle_approved_expense_on_bank_only(uuid, uuid, date, text) FROM authenticated, service_role;
DROP FUNCTION IF EXISTS public.settle_approved_expense_on_bank_only(uuid, uuid, date, text);
COMMIT;
*/
