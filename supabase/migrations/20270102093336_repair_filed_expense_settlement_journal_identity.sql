-- Correct canonical expense settlement identity and preserve filed allocation event on journal-only repairs.
CREATE OR REPLACE FUNCTION public.resolve_bank_allocation_document(p_journal_entry_id uuid)
 RETURNS TABLE(document_type text, document_id uuid)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_module text;
  v_reference uuid;
BEGIN
  SELECT lower(COALESCE(source_module,'')), reference_id
    INTO v_module, v_reference
    FROM public.journal_entries
   WHERE id = p_journal_entry_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_module IN ('payment','payments','payment_voucher')
     AND v_reference IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.payment_vouchers WHERE id=v_reference) THEN
    document_type := 'payment'; document_id := v_reference; RETURN NEXT; RETURN;
  ELSIF v_module IN ('receipt','receipts','receipt_voucher')
     AND v_reference IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.receipt_vouchers WHERE id=v_reference) THEN
    document_type := 'receipt'; document_id := v_reference; RETURN NEXT; RETURN;
  ELSIF v_module IN ('expense','expenses','expense_payment','expense_settlement')
     AND v_reference IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.finance_expenses WHERE id=v_reference) THEN
    document_type := 'expense'; document_id := v_reference; RETURN NEXT; RETURN;
  ELSIF v_module IN ('fund_transfer','fund_transfers')
     AND v_reference IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.fund_transfers WHERE id=v_reference) THEN
    document_type := 'fund_transfer'; document_id := v_reference; RETURN NEXT; RETURN;
  ELSIF v_module IN ('tax_payment','tax_payments')
     AND v_reference IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.tax_payments WHERE id=v_reference) THEN
    document_type := 'tax_payment'; document_id := v_reference; RETURN NEXT; RETURN;
  ELSIF v_module IN ('petty_cash','petty_cash_transaction')
     AND v_reference IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.petty_cash_transactions WHERE id=v_reference) THEN
    document_type := 'petty_cash'; document_id := v_reference; RETURN NEXT; RETURN;
  ELSIF v_module = 'historical_repair' AND v_reference IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.finance_expenses WHERE id=v_reference) THEN
      document_type := 'expense'; document_id := v_reference; RETURN NEXT; RETURN;
    ELSIF EXISTS (SELECT 1 FROM public.payment_vouchers WHERE id=v_reference) THEN
      document_type := 'payment'; document_id := v_reference; RETURN NEXT; RETURN;
    ELSIF EXISTS (SELECT 1 FROM public.receipt_vouchers WHERE id=v_reference) THEN
      document_type := 'receipt'; document_id := v_reference; RETURN NEXT; RETURN;
    ELSIF EXISTS (SELECT 1 FROM public.fund_transfers WHERE id=v_reference) THEN
      document_type := 'fund_transfer'; document_id := v_reference; RETURN NEXT; RETURN;
    ELSIF EXISTS (SELECT 1 FROM public.tax_payments WHERE id=v_reference) THEN
      document_type := 'tax_payment'; document_id := v_reference; RETURN NEXT; RETURN;
    ELSIF EXISTS (SELECT 1 FROM public.petty_cash_transactions WHERE id=v_reference) THEN
      document_type := 'petty_cash'; document_id := v_reference; RETURN NEXT; RETURN;
    END IF;
  END IF;

  document_type := 'journal';
  document_id := p_journal_entry_id;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_fn_sync_bank_alloc_pph()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_tx_date DATE;
    v_has_pph BOOLEAN;
BEGIN
  -- A filed withholding event is unchanged when repairing only the accounting
  -- journal pointer of its existing, same-value supplier allocation.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.document_type = 'expense' AND OLD.payment_kind = 'supplier'
       AND OLD.journal_entry_id IS DISTINCT FROM NEW.journal_entry_id
       AND (to_jsonb(OLD) - 'journal_entry_id') = (to_jsonb(NEW) - 'journal_entry_id')
       AND EXISTS (
         SELECT 1 FROM public.finance_expenses e
         JOIN public.tax_periods tp ON tp.id=e.pph_tax_period_id
         JOIN public.journal_entries oldj ON oldj.id=OLD.journal_entry_id
         JOIN public.journal_entries newj ON newj.id=NEW.journal_entry_id
         JOIN public.bank_statement_lines b ON b.id=NEW.bank_statement_line_id
         JOIN public.bank_accounts ba ON ba.id=b.bank_account_id
         WHERE e.id=NEW.document_id AND tp.filing_status IN ('filed','amended')
           AND e.approval_status='approved' AND e.paid_amount=NEW.allocation_amount
           AND oldj.reference_id=e.id AND oldj.source_module IN ('expense','expenses')
           AND oldj.is_posted AND NOT COALESCE(oldj.is_reversed,false) AND NOT COALESCE(oldj.is_cancelled,false)
           AND newj.reference_id=e.id AND newj.source_module='expense_settlement'
           AND newj.is_posted AND NOT COALESCE(newj.is_reversed,false) AND NOT COALESCE(newj.is_cancelled,false)
           AND newj.entry_date=b.transaction_date AND b.debit_amount=NEW.allocation_amount
           AND NOT EXISTS (SELECT 1 FROM public.journal_entry_lines l JOIN public.bank_accounts x ON x.coa_id=l.account_id WHERE l.journal_entry_id=oldj.id)
           AND (SELECT COALESCE(SUM(l.credit-l.debit),0) FROM public.journal_entry_lines l WHERE l.journal_entry_id=newj.id AND l.account_id=ba.coa_id)=NEW.allocation_amount
           AND (SELECT COALESCE(SUM(l.debit-l.credit),0) FROM public.journal_entry_lines l JOIN public.chart_of_accounts c ON c.id=l.account_id WHERE l.journal_entry_id=newj.id AND c.code='2110' AND l.supplier_id=e.supplier_id)=NEW.allocation_amount
       ) THEN
      RETURN NEW;
    END IF;
  END IF;
    IF NEW.document_type = 'expense' THEN
        SELECT (COALESCE(pph_amount, 0) > 0) INTO v_has_pph
        FROM public.finance_expenses
        WHERE id = NEW.document_id;

        IF v_has_pph THEN
            SELECT transaction_date INTO v_tx_date
            FROM public.bank_statement_lines
            WHERE id = NEW.bank_statement_line_id;

            IF v_tx_date IS NOT NULL THEN
                PERFORM public.sync_expense_pph_allocation(
                    NEW.document_id,
                    'bank_statement_allocation',
                    NEW.id, -- Use allocation UUID as the stable payment_event_id
                    v_tx_date,
                    NEW.allocation_amount,
                    false,
                    NEW.id,
                    'Synced from bank statement allocation'
                );
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sync_expense_from_bank_allocation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_old_expense uuid;
  v_new_expense uuid;
  v_old_date date;
  v_new_date date;
  v_fallback date;
  v_exp_date date;
BEGIN
  -- A filed withholding event is unchanged when repairing only the accounting
  -- journal pointer of its existing, same-value supplier allocation.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.document_type = 'expense' AND OLD.payment_kind = 'supplier'
       AND OLD.journal_entry_id IS DISTINCT FROM NEW.journal_entry_id
       AND (to_jsonb(OLD) - 'journal_entry_id') = (to_jsonb(NEW) - 'journal_entry_id')
       AND EXISTS (
         SELECT 1 FROM public.finance_expenses e
         JOIN public.tax_periods tp ON tp.id=e.pph_tax_period_id
         JOIN public.journal_entries oldj ON oldj.id=OLD.journal_entry_id
         JOIN public.journal_entries newj ON newj.id=NEW.journal_entry_id
         JOIN public.bank_statement_lines b ON b.id=NEW.bank_statement_line_id
         JOIN public.bank_accounts ba ON ba.id=b.bank_account_id
         WHERE e.id=NEW.document_id AND tp.filing_status IN ('filed','amended')
           AND e.approval_status='approved' AND e.paid_amount=NEW.allocation_amount
           AND oldj.reference_id=e.id AND oldj.source_module IN ('expense','expenses')
           AND oldj.is_posted AND NOT COALESCE(oldj.is_reversed,false) AND NOT COALESCE(oldj.is_cancelled,false)
           AND newj.reference_id=e.id AND newj.source_module='expense_settlement'
           AND newj.is_posted AND NOT COALESCE(newj.is_reversed,false) AND NOT COALESCE(newj.is_cancelled,false)
           AND newj.entry_date=b.transaction_date AND b.debit_amount=NEW.allocation_amount
           AND NOT EXISTS (SELECT 1 FROM public.journal_entry_lines l JOIN public.bank_accounts x ON x.coa_id=l.account_id WHERE l.journal_entry_id=oldj.id)
           AND (SELECT COALESCE(SUM(l.credit-l.debit),0) FROM public.journal_entry_lines l WHERE l.journal_entry_id=newj.id AND l.account_id=ba.coa_id)=NEW.allocation_amount
           AND (SELECT COALESCE(SUM(l.debit-l.credit),0) FROM public.journal_entry_lines l JOIN public.chart_of_accounts c ON c.id=l.account_id WHERE l.journal_entry_id=newj.id AND c.code='2110' AND l.supplier_id=e.supplier_id)=NEW.allocation_amount
       ) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF public.historical_repair_context_active() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.document_type = 'expense' THEN
    v_old_expense := OLD.document_id;
    SELECT transaction_date INTO v_old_date FROM public.bank_statement_lines WHERE id = OLD.bank_statement_line_id;
    PERFORM public.recalculate_expense_payment_state(v_old_expense);
    IF EXISTS (
      SELECT 1 FROM public.finance_expenses
      WHERE id = v_old_expense
        AND (COALESCE(pph_amount, 0) > 0 OR COALESCE(pib_pph_amount, 0) > 0 OR expense_category = 'pph_import')
    ) THEN
      PERFORM public.enqueue_pph_period_recompute(v_old_date);
      v_exp_date := public.get_expense_pph_period_date(v_old_expense);
      PERFORM public.enqueue_pph_period_recompute(v_exp_date);
      SELECT COALESCE(due_date, expense_date) INTO v_fallback FROM public.finance_expenses WHERE id = v_old_expense;
      PERFORM public.enqueue_pph_period_recompute(v_fallback);
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.document_type = 'expense' THEN
    v_new_expense := NEW.document_id;
    SELECT transaction_date INTO v_new_date FROM public.bank_statement_lines WHERE id = NEW.bank_statement_line_id;
    PERFORM public.recalculate_expense_payment_state(v_new_expense);
    IF EXISTS (
      SELECT 1 FROM public.finance_expenses
      WHERE id = v_new_expense
        AND (COALESCE(pph_amount, 0) > 0 OR COALESCE(pib_pph_amount, 0) > 0 OR expense_category = 'pph_import')
    ) THEN
      PERFORM public.enqueue_pph_period_recompute(v_new_date);
      v_exp_date := public.get_expense_pph_period_date(v_new_expense);
      PERFORM public.enqueue_pph_period_recompute(v_exp_date);
      SELECT COALESCE(due_date, expense_date) INTO v_fallback FROM public.finance_expenses WHERE id = v_new_expense;
      PERFORM public.enqueue_pph_period_recompute(v_fallback);
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

CREATE OR REPLACE FUNCTION public.settle_approved_expense_on_bank_only(p_expense_id uuid, p_bank_statement_line_id uuid, p_settlement_date date DEFAULT NULL::date, p_payment_reference text DEFAULT NULL::text)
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
  v_filed_pph boolean := false;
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
  SELECT EXISTS (SELECT 1 FROM public.tax_periods t WHERE t.id=v_exp.pph_tax_period_id AND t.filing_status IN ('filed','amended')) INTO v_filed_pph;

  -- Respect accounting period locks
  SELECT ap.status INTO v_period_status
  FROM public.accounting_periods ap
  WHERE ap.start_date <= v_entry_date AND ap.end_date >= v_entry_date
  ORDER BY ap.start_date DESC
  LIMIT 1;
  IF v_period_status IS DISTINCT FROM 'open' THEN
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

  IF v_filed_pph THEN
    -- Filed records may only repair an already-recorded identical settlement event.
    -- No expense or tax metadata is written, and no lock is bypassed.
    IF NOT v_repair_existing_alloc OR v_exp.supplier_id IS NULL
       OR v_entry_date IS DISTINCT FROM v_bsl.transaction_date
       OR v_exp.paid_amount IS DISTINCT FROM v_settlement_amount
       OR v_exp.bank_account_id IS DISTINCT FROM v_bsl.bank_account_id
       OR v_exp.payment_method IS DISTINCT FROM 'bank_transfer'
       OR v_bsl.debit_amount IS DISTINCT FROM v_settlement_amount
       OR v_outstanding_ap IS DISTINCT FROM v_settlement_amount
       OR v_bsl.matched_expense_id IS DISTINCT FROM p_expense_id
       OR NOT EXISTS (SELECT 1 FROM public.bank_statement_allocations a
         WHERE a.id=v_existing_exp_alloc_id AND a.allocation_amount=v_settlement_amount AND a.payment_kind='supplier')
       OR (SELECT COUNT(*) FROM public.bank_statement_allocations a WHERE a.bank_statement_line_id=p_bank_statement_line_id) <> 1
       OR EXISTS (SELECT 1 FROM public.bank_statement_allocations a WHERE a.document_type='expense' AND a.document_id=p_expense_id AND a.id<>v_existing_exp_alloc_id)
       OR EXISTS (SELECT 1 FROM public.voucher_allocations a JOIN public.payment_vouchers pv ON pv.id=a.payment_voucher_id WHERE a.finance_expense_id=p_expense_id AND pv.is_posted)
       OR NOT EXISTS (SELECT 1 FROM public.journal_entries j WHERE j.id=v_existing_exp_alloc_je_id AND j.reference_id=p_expense_id AND j.source_module IN ('expense','expenses') AND j.is_posted AND NOT COALESCE(j.is_reversed,false) AND NOT COALESCE(j.is_cancelled,false))
       OR EXISTS (SELECT 1 FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id JOIN public.bank_accounts ba ON ba.coa_id=l.account_id WHERE j.reference_id=p_expense_id AND j.is_posted AND NOT COALESCE(j.is_reversed,false) AND NOT COALESCE(j.is_cancelled,false) AND l.credit<>0)
       OR (SELECT COALESCE(SUM(l.credit-l.debit),0) FROM public.journal_entry_lines l WHERE l.journal_entry_id=v_existing_exp_alloc_je_id AND l.account_id=v_ap_coa_id AND l.supplier_id=v_exp.supplier_id) IS DISTINCT FROM v_settlement_amount
    THEN
      RAISE EXCEPTION 'Filed PPh: only an identical existing supplier settlement with exact open AP and bank evidence may be repaired';
    END IF;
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
  IF NOT v_filed_pph THEN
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

  END IF;

  IF v_filed_pph AND (SELECT to_jsonb(e) FROM public.finance_expenses e WHERE e.id=p_expense_id) IS DISTINCT FROM to_jsonb(v_exp) THEN
    RAISE EXCEPTION 'Filed expense changed during settlement repair';
  END IF;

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

