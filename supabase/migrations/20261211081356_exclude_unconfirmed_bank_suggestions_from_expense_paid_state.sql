CREATE OR REPLACE FUNCTION private.recalculate_expense_payment_state_impl_167649(p_expense_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_supplier_paid numeric := 0;
  v_pph_paid numeric := 0;
  v_payable numeric := 0;
  v_target_paid numeric;
  v_target_pph_paid numeric;
BEGIN
  PERFORM public._sec_check_finance_role();

  IF public.historical_repair_context_active() THEN RETURN; END IF;

  -- 1. Confirmed, posted Payment Vouchers allocated to this expense (supplier kind)
  SELECT COALESCE(sum(va.allocated_amount),0) INTO v_supplier_paid
    FROM public.voucher_allocations va
    JOIN public.payment_vouchers pv ON pv.id=va.payment_voucher_id
   WHERE va.finance_expense_id=p_expense_id
     AND COALESCE(NULLIF(va.payment_kind, 'unclassified'), 'supplier') = 'supplier'
     AND pv.is_posted = true
     AND COALESCE(pv.payment_purpose,'general') NOT IN ('salary_advance','salary_advance_settlement');

  -- 2. Direct Bank Statement Allocations that do NOT duplicate a posted Payment Voucher
  SELECT v_supplier_paid + COALESCE(sum(bsa.allocation_amount),0) INTO v_supplier_paid
    FROM public.bank_statement_allocations bsa
   WHERE bsa.document_type='expense'
     AND bsa.document_id=p_expense_id
     AND COALESCE(NULLIF(bsa.payment_kind, 'unclassified'), 'supplier') = 'supplier'
     AND NOT EXISTS (
       SELECT 1
         FROM public.voucher_allocations va
         JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
        WHERE va.finance_expense_id = p_expense_id
          AND pv.is_posted = true
          AND pv.journal_entry_id = bsa.journal_entry_id
     );

  -- 3. Legacy confirmed bank lines without allocations.
  -- A direct matched_expense_id is only a suggestion until the user confirms it.
  -- Never recognize suggested/needs_review rows as cash paid.
  SELECT v_supplier_paid + COALESCE(sum(COALESCE(NULLIF(b.debit_amount,0),b.credit_amount,0)),0) INTO v_supplier_paid
    FROM public.bank_statement_lines b
   WHERE b.matched_expense_id=p_expense_id
     AND b.matching_status='confirmed'
     AND b.reconciliation_status IN ('matched','recorded','partially_reconciled')
     AND COALESCE(NULLIF(b.payment_kind, 'unclassified'), 'supplier') = 'supplier'
     AND NOT EXISTS (SELECT 1 FROM public.bank_statement_allocations a WHERE a.bank_statement_line_id=b.id)
     AND NOT EXISTS (
       SELECT 1
         FROM public.voucher_allocations va
         JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
        WHERE va.finance_expense_id = p_expense_id
          AND pv.is_posted = true
          AND (pv.journal_entry_id = b.matched_entry_id OR pv.id = b.matched_payment_id)
     );

  -- 4. Include posted salary advance applications (via settlement PV OR settlement Journal Entry)
  SELECT v_supplier_paid + COALESCE(sum(sa.applied_amount),0) INTO v_supplier_paid
    FROM public.salary_advance_applications sa
    LEFT JOIN public.payment_vouchers settlement ON settlement.id = sa.settlement_payment_voucher_id
    LEFT JOIN public.journal_entries je ON je.id = sa.settlement_journal_entry_id
   WHERE sa.salary_expense_id = p_expense_id
     AND (
       (sa.settlement_payment_voucher_id IS NOT NULL AND settlement.is_posted = true)
       OR (
         sa.settlement_journal_entry_id IS NOT NULL
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false)
       )
     );

  -- 5. Legacy cash expense recognition
  SELECT v_supplier_paid + COALESCE(sum(jel.credit), 0) INTO v_supplier_paid
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
   WHERE (je.reference_id = p_expense_id OR je.reference_number = 'EXP-' || p_expense_id::text)
     AND je.source_module IN ('expense', 'expenses')
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND jel.account_id IN (SELECT id FROM public.chart_of_accounts WHERE code IN ('1101', '1102'));

  -- 6. PPh 23 payment state (with deduplication)
  SELECT COALESCE(sum(allocated_amount),0) INTO v_pph_paid
    FROM public.voucher_allocations va
    JOIN public.payment_vouchers pv ON pv.id=va.payment_voucher_id
   WHERE va.finance_expense_id=p_expense_id AND va.payment_kind='pph23'
     AND pv.is_posted = true;

  SELECT v_pph_paid + COALESCE(sum(allocation_amount),0) INTO v_pph_paid
    FROM public.bank_statement_allocations bsa
   WHERE bsa.document_type='expense' AND bsa.document_id=p_expense_id AND bsa.payment_kind='pph23'
     AND NOT EXISTS (
       SELECT 1
         FROM public.voucher_allocations va
         JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
        WHERE va.finance_expense_id = p_expense_id
          AND va.payment_kind = 'pph23'
          AND pv.is_posted = true
          AND pv.journal_entry_id = bsa.journal_entry_id
     );

  v_payable := COALESCE(public.calculate_finance_expense_payable(p_expense_id),0);
  v_target_paid := LEAST(GREATEST(v_supplier_paid,0),GREATEST(v_payable,0));
  v_target_pph_paid := GREATEST(v_pph_paid,0);

  UPDATE public.finance_expenses
     SET paid_amount=v_target_paid,
         pph_paid_amount=v_target_pph_paid
   WHERE id=p_expense_id
     AND (paid_amount IS DISTINCT FROM v_target_paid OR pph_paid_amount IS DISTINCT FROM v_target_pph_paid);
END;
$function$;
