-- Bank Matching Completion:
-- 1. Allow multi-payment expenses across multiple confirmed bank statement lines
--    (bank_statement_allocations already enforces per-line & overallocation uniqueness).
-- 2. Repair the 5 older confirmed bank lines whose allocations pointed to expense-recognition
--    journals (Dr 65xx / Cr 2110) by creating their missing bank-settlement journals (Dr 2110 / Cr 111101)
--    and repointing bank_statement_allocations.journal_entry_id & bank_statement_lines.matched_entry_id.
-- 3. Confirm the 6 October suggested lines already linked to JE2610-0125..0232.

DROP INDEX IF EXISTS public.idx_bank_stmt_unique_confirmed_expense;

DO $$
DECLARE
  v_line RECORD;
  v_coa_2110 uuid;
  v_coa_111101 uuid;
  v_period_id uuid;
  v_entry_num text;
  v_je_id uuid;
  v_maker_id uuid := '87d975a9-2a46-49a5-9014-f244d1140aba';
  v_oct_id uuid;
BEGIN
  SELECT id INTO v_coa_2110 FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1;
  SELECT id INTO v_coa_111101 FROM public.chart_of_accounts WHERE code = '111101' LIMIT 1;

  -- Repair the 5 older confirmed bank lines linked to recognition JEs instead of 111101 settlement JEs
  FOR v_line IN
    SELECT bsl.id AS bsl_id,
           bsl.transaction_date,
           bsl.debit_amount,
           bsl.reference,
           bsa.id AS alloc_id,
           bsa.document_id AS expense_id,
           fe.voucher_number,
           fe.supplier_id
    FROM public.bank_statement_lines bsl
    JOIN public.bank_statement_allocations bsa ON bsa.bank_statement_line_id = bsl.id
    JOIN public.journal_entries je ON je.id = bsa.journal_entry_id
    JOIN public.finance_expenses fe ON fe.id = bsa.document_id
    WHERE bsl.id IN (
      '9859c8e1-60ec-4994-b5e8-5b5f46b42891',
      'fa1fb5f8-fa91-4a8b-b160-7cf6f3ef0e63',
      '286f0e75-fb02-4903-a329-6e0b8c741a21',
      '0590d35f-94ec-488f-8137-2d08b0646456',
      'eb0e8c05-0ba1-46b6-8ea3-84dc5d6c0c6d'
    )
      AND je.source_module IN ('expense', 'expenses')
  LOOP
    SELECT id INTO v_je_id
      FROM public.journal_entries
     WHERE source_module = 'expense_payment'
       AND reference_number = 'EXP-PAY-' || v_line.alloc_id::text
       AND is_posted = true
       AND NOT COALESCE(is_reversed, false)
     LIMIT 1;

    IF v_je_id IS NULL THEN
      SELECT id INTO v_period_id
        FROM public.accounting_periods
       WHERE v_line.transaction_date BETWEEN start_date AND end_date
       ORDER BY start_date DESC LIMIT 1;

      v_entry_num := public.next_journal_entry_number();

      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id,
        reference_number, description, total_debit, total_credit, is_posted,
        is_reversed, posted_by, posted_at, created_by, transaction_currency,
        functional_currency, exchange_rate, amounts_are_functional
      ) VALUES (
        v_entry_num, v_line.transaction_date, v_period_id, 'expense_payment', v_line.expense_id,
        'EXP-PAY-' || v_line.alloc_id::text,
        'Bank reconciliation settlement for ' || COALESCE(v_line.voucher_number, 'expense') || ' (Statement ' || COALESCE(v_line.reference, v_line.bsl_id::text) || ')',
        v_line.debit_amount, v_line.debit_amount, true, false, v_maker_id, now(), v_maker_id,
        'IDR', 'IDR', 1, true
      ) RETURNING id INTO v_je_id;

      INSERT INTO public.journal_entry_lines (
        journal_entry_id, line_number, account_id, description, debit, credit,
        transaction_currency, transaction_debit, transaction_credit, functional_currency,
        exchange_rate, supplier_id
      ) VALUES
        (v_je_id, 1, v_coa_2110, 'Expense settlement - ' || COALESCE(v_line.voucher_number, ''), v_line.debit_amount, 0,
         'IDR', v_line.debit_amount, 0, 'IDR', 1, v_line.supplier_id),
        (v_je_id, 2, v_coa_111101, 'Bank payment - ' || COALESCE(v_line.voucher_number, ''), 0, v_line.debit_amount,
         'IDR', 0, v_line.debit_amount, 'IDR', 1, v_line.supplier_id);
    END IF;

    UPDATE public.bank_statement_allocations
       SET journal_entry_id = v_je_id
     WHERE id = v_line.alloc_id
       AND journal_entry_id IS DISTINCT FROM v_je_id;

    UPDATE public.bank_statement_lines
       SET matched_entry_id = v_je_id
     WHERE id = v_line.bsl_id
       AND matched_entry_id IS DISTINCT FROM v_je_id;
  END LOOP;

  -- Confirm the 6 October suggested lines already linked to JE2610-0125..0232
  FOREACH v_oct_id IN ARRAY ARRAY[
    '39d0af57-0f8c-496c-a70a-0400932f412c'::uuid,
    'ef23d695-bb85-457d-811e-150eb0ac62ce'::uuid,
    'b6f4316a-76d7-4748-a936-d043b7c8ad09'::uuid,
    '571f13d0-ed94-4ff2-91b0-a340f3b629ec'::uuid,
    'bf932e93-f3f7-4f25-84d0-1d69639b96b6'::uuid,
    '7d151577-b890-4610-bc26-47e6ee4bc7ba'::uuid
  ] LOOP
    IF EXISTS (SELECT 1 FROM public.bank_statement_lines WHERE id = v_oct_id AND matching_status = 'suggested') THEN
      PERFORM public.confirm_bank_match(v_oct_id, v_maker_id);
    END IF;
  END LOOP;
END $$;
