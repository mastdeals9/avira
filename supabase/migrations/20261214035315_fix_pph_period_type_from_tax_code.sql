-- Make salary PPh21 recognition deterministic, order-independent, and safe across
-- multi-installment payments, reversals, edits, source replacements, and salary
-- advance settlements. Non-salary proportional allocation rules remain unchanged.

CREATE OR REPLACE FUNCTION public.sync_expense_pph_allocation(
    p_expense_id uuid,
    p_payment_source text,
    p_payment_event_id uuid,
    p_payment_date date,
    p_payment_amount numeric,
    p_is_reversed boolean DEFAULT false,
    p_source_id uuid DEFAULT NULL,
    p_notes text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_expense RECORD;
    v_cash_payable NUMERIC;
    v_pph_total NUMERIC;
    v_tax_period_id UUID;
    v_expense_tax_type TEXT;
    v_pph_share NUMERIC;
    v_cum_prior_pph NUMERIC := 0;
    v_cum_prior_paid NUMERIC := 0;
    v_total_active_paid NUMERIC := 0;
    v_advance_applied NUMERIC := 0;
    v_is_settled BOOLEAN := false;
    v_winner_id UUID;
    v_alloc_id UUID;
    v_year INT;
    v_month INT;
    v_effective_event_id UUID;
    v_source_valid BOOLEAN := false;
BEGIN
    IF p_payment_source NOT IN ('direct_payment', 'bank_statement_allocation', 'voucher_allocation', 'petty_cash', 'cash') THEN
        RAISE EXCEPTION 'Invalid payment source: %', p_payment_source;
    END IF;

    IF p_payment_date IS NULL THEN
        RAISE EXCEPTION 'Payment date is mandatory for PPh allocation';
    END IF;

    v_effective_event_id := COALESCE(p_payment_event_id, p_source_id);
    IF v_effective_event_id IS NULL THEN
        RAISE EXCEPTION 'Payment event identity (UUID) is mandatory for PPh allocation';
    END IF;

    SELECT * INTO v_expense FROM public.finance_expenses WHERE id = p_expense_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Expense % not found for PPh allocation', p_expense_id;
    END IF;

    v_pph_total := COALESCE(v_expense.pph_amount, 0);
    IF v_pph_total <= 0 THEN
        RETURN NULL;
    END IF;

    IF p_payment_source = 'bank_statement_allocation' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.bank_statement_allocations
            WHERE id = v_effective_event_id AND document_id = p_expense_id
        ) INTO v_source_valid;
        IF NOT v_source_valid THEN
            RAISE EXCEPTION 'Bank statement allocation % not found or does not belong to expense %', v_effective_event_id, p_expense_id;
        END IF;
    ELSIF p_payment_source = 'voucher_allocation' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.voucher_allocations
            WHERE id = v_effective_event_id AND finance_expense_id = p_expense_id
        ) INTO v_source_valid;
        IF NOT v_source_valid THEN
            RAISE EXCEPTION 'Voucher allocation % not found or does not belong to expense %', v_effective_event_id, p_expense_id;
        END IF;
    ELSIF p_payment_source = 'petty_cash' THEN
        SELECT EXISTS (
            SELECT 1 FROM public.petty_cash_transactions
            WHERE id = v_effective_event_id AND finance_expense_id = p_expense_id
        ) INTO v_source_valid;
        IF NOT v_source_valid THEN
            RAISE EXCEPTION 'Petty cash transaction % not found or does not belong to expense %', v_effective_event_id, p_expense_id;
        END IF;
    ELSIF p_payment_source IN ('cash', 'direct_payment') THEN
        IF p_payment_amount <= 0 AND NOT p_is_reversed THEN
            RAISE EXCEPTION 'Cash payment amount must be greater than zero';
        END IF;
    END IF;

    -- Use the same canonical payable as expense payment validation, including
    -- PPh treatment and employee BPJS deductions.
    v_cash_payable := COALESCE(public.calculate_finance_expense_payable(p_expense_id), 0);
    IF v_cash_payable <= 0.01 THEN
        v_cash_payable := v_expense.amount;
    END IF;

    v_year := EXTRACT(YEAR FROM p_payment_date);
    v_month := EXTRACT(MONTH FROM p_payment_date);

    -- The tax classification comes from the selected tax code, not from
    -- pph_treatment. Values such as 'add' and 'deduct' describe cash treatment only.
    SELECT tc.tax_type
      INTO v_expense_tax_type
      FROM public.tax_codes tc
     WHERE tc.id = v_expense.pph_code_id;

    IF v_expense_tax_type IS NULL THEN
        RAISE EXCEPTION 'Expense % has no valid PPh tax code/type', p_expense_id;
    END IF;

    SELECT tp.id
      INTO v_tax_period_id
      FROM public.tax_periods tp
     WHERE tp.fiscal_year = v_year
       AND tp.period_month = v_month
       AND tp.tax_type = v_expense_tax_type
     LIMIT 1;

    IF v_tax_period_id IS NULL THEN
        RAISE EXCEPTION 'No % tax period found for payment date %', v_expense_tax_type, p_payment_date;
    END IF;

    -- Salary expenses: deterministic expense-level full-withholding reconciliation
    IF v_expense.expense_category = 'salary' THEN
        IF p_is_reversed THEN
            INSERT INTO public.finance_expense_pph_allocations (
                expense_id, tax_period_id, payment_source, payment_event_id, source_id,
                payment_date, payment_amount, recognized_pph_amount, is_reversed, notes
            ) VALUES (
                p_expense_id, v_tax_period_id, p_payment_source, v_effective_event_id, p_source_id,
                p_payment_date, 0, 0, true, COALESCE(p_notes, 'Payment reversed')
            )
            ON CONFLICT (expense_id, payment_source, payment_event_id)
            DO UPDATE SET
                is_reversed = true,
                recognized_pph_amount = 0,
                payment_amount = 0,
                notes = EXCLUDED.notes,
                updated_at = now()
            RETURNING id INTO v_alloc_id;
        ELSE
            INSERT INTO public.finance_expense_pph_allocations (
                expense_id, tax_period_id, payment_source, payment_event_id, source_id,
                payment_date, payment_amount, recognized_pph_amount, is_reversed, notes
            ) VALUES (
                p_expense_id, v_tax_period_id, p_payment_source, v_effective_event_id, p_source_id,
                p_payment_date, p_payment_amount, 0, false, COALESCE(p_notes, 'Auto-synced payment allocation')
            )
            ON CONFLICT (expense_id, payment_source, payment_event_id)
            DO UPDATE SET
                tax_period_id = EXCLUDED.tax_period_id,
                payment_date = EXCLUDED.payment_date,
                payment_amount = EXCLUDED.payment_amount,
                is_reversed = false,
                notes = EXCLUDED.notes,
                updated_at = now()
            RETURNING id INTO v_alloc_id;
        END IF;

        -- Sum all active cash/bank/voucher/petty-cash payments + posted salary advance offsets
        SELECT COALESCE(SUM(payment_amount), 0)
          INTO v_total_active_paid
          FROM public.finance_expense_pph_allocations
         WHERE expense_id = p_expense_id
           AND is_reversed = false;

        SELECT COALESCE(SUM(saa.applied_amount), 0)
          INTO v_advance_applied
          FROM public.salary_advance_applications saa
          LEFT JOIN public.payment_vouchers pv ON pv.id = saa.settlement_payment_voucher_id
          LEFT JOIN public.journal_entries je ON je.id = saa.settlement_journal_entry_id
         WHERE saa.salary_expense_id = p_expense_id
           AND (
             (saa.settlement_payment_voucher_id IS NOT NULL AND pv.status = 'posted')
             OR (saa.settlement_journal_entry_id IS NOT NULL AND je.is_posted = true AND COALESCE(je.is_reversed, false) = false AND COALESCE(je.is_cancelled, false) = false)
           );

        v_is_settled := (v_total_active_paid + v_advance_applied) >= (v_cash_payable - 0.01);

        SELECT id
          INTO v_winner_id
          FROM public.finance_expense_pph_allocations
         WHERE expense_id = p_expense_id
           AND is_reversed = false
         ORDER BY payment_date DESC, created_at DESC, id DESC
         LIMIT 1;

        UPDATE public.finance_expense_pph_allocations
           SET recognized_pph_amount = CASE
                 WHEN v_is_settled AND id = v_winner_id THEN v_pph_total
                 ELSE 0
               END,
               updated_at = now()
         WHERE expense_id = p_expense_id
           AND is_reversed = false
           AND recognized_pph_amount IS DISTINCT FROM (
             CASE WHEN v_is_settled AND id = v_winner_id THEN v_pph_total ELSE 0 END
           );

        IF v_winner_id IS NOT NULL THEN
            UPDATE public.finance_expenses
               SET pph_tax_period_id = (
                     SELECT tax_period_id FROM public.finance_expense_pph_allocations WHERE id = v_winner_id
                   )
             WHERE id = p_expense_id
               AND pph_tax_period_id IS NULL;
        END IF;

        RETURN v_alloc_id;
    END IF;

    -- Non-salary expenses: preserve existing proportional allocation behavior
    IF p_is_reversed THEN
        INSERT INTO public.finance_expense_pph_allocations (
            expense_id, tax_period_id, payment_source, payment_event_id, source_id,
            payment_date, payment_amount, recognized_pph_amount, is_reversed, notes
        ) VALUES (
            p_expense_id, v_tax_period_id, p_payment_source, v_effective_event_id, p_source_id,
            p_payment_date, 0, 0, true, COALESCE(p_notes, 'Payment reversed')
        )
        ON CONFLICT (expense_id, payment_source, payment_event_id)
        DO UPDATE SET
            is_reversed = true,
            recognized_pph_amount = 0,
            payment_amount = 0,
            notes = EXCLUDED.notes,
            updated_at = now()
        RETURNING id INTO v_alloc_id;

        RETURN v_alloc_id;
    END IF;

    SELECT
        COALESCE(SUM(recognized_pph_amount), 0),
        COALESCE(SUM(payment_amount), 0)
    INTO v_cum_prior_pph, v_cum_prior_paid
    FROM public.finance_expense_pph_allocations
    WHERE expense_id = p_expense_id
      AND is_reversed = false
      AND (payment_event_id IS DISTINCT FROM v_effective_event_id OR payment_source IS DISTINCT FROM p_payment_source);

    IF (v_cum_prior_paid + p_payment_amount) >= (v_cash_payable - 0.01) THEN
        v_pph_share := GREATEST(0, v_pph_total - v_cum_prior_pph);
    ELSE
        v_pph_share := LEAST(
            GREATEST(0, v_pph_total - v_cum_prior_pph),
            ROUND(v_pph_total * (p_payment_amount / v_cash_payable))
        );
    END IF;

    INSERT INTO public.finance_expense_pph_allocations (
        expense_id, tax_period_id, payment_source, payment_event_id, source_id,
        payment_date, payment_amount, recognized_pph_amount, is_reversed, notes
    ) VALUES (
        p_expense_id, v_tax_period_id, p_payment_source, v_effective_event_id, p_source_id,
        p_payment_date, p_payment_amount, v_pph_share, false, COALESCE(p_notes, 'Auto-synced payment allocation')
    )
    ON CONFLICT (expense_id, payment_source, payment_event_id)
    DO UPDATE SET
        tax_period_id = EXCLUDED.tax_period_id,
        payment_date = EXCLUDED.payment_date,
        payment_amount = EXCLUDED.payment_amount,
        recognized_pph_amount = EXCLUDED.recognized_pph_amount,
        is_reversed = false,
        notes = EXCLUDED.notes,
        updated_at = now()
    RETURNING id INTO v_alloc_id;

    IF v_cum_prior_paid <= 0.01 THEN
        UPDATE public.finance_expenses
        SET pph_tax_period_id = v_tax_period_id
        WHERE id = p_expense_id
          AND (pph_tax_period_id IS NULL OR pph_tax_period_id = v_tax_period_id);
    END IF;

    RETURN v_alloc_id;
END;
$function$;


-- Correct the two verified 2026 PPh23 allocation period links. Their source
-- voucher/tax code and withholding amounts remain unchanged.
DO $$
DECLARE
  v_rows integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.tax_periods
    WHERE id = '3adac177-dd90-48b9-afff-1546c25098b7'
      AND fiscal_year = 2026 AND period_month = 11
      AND tax_type = 'PPh23' AND status = 'open'
      AND filing_status <> 'filed' AND filed_at IS NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM public.tax_periods
    WHERE id = '0a87aa35-e4f6-4dfc-b141-b5e9f7816505'
      AND fiscal_year = 2026 AND period_month = 12
      AND tax_type = 'PPh23' AND status = 'open'
      AND filing_status <> 'filed' AND filed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Expected open November and December 2026 PPh23 periods were not found';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.finance_expense_pph_allocations a
    JOIN public.finance_expenses e ON e.id = a.expense_id
    JOIN public.tax_codes tc ON tc.id = e.pph_code_id
    WHERE a.id = '7978573b-34cf-4a63-9c79-1b9181ed6262'
      AND e.voucher_number = 'EXP/26/345'
      AND e.pph_amount = 18000
      AND tc.tax_type = 'PPh23'
      AND a.tax_period_id = 'bfc9d875-2df8-4999-9800-1ab920b105eb'
      AND a.payment_date = DATE '2026-11-13'
      AND a.payment_amount = 981000
      AND a.recognized_pph_amount = 18000
      AND a.is_reversed = false
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.finance_expense_pph_allocations a
    JOIN public.finance_expenses e ON e.id = a.expense_id
    JOIN public.tax_codes tc ON tc.id = e.pph_code_id
    WHERE a.id = '67df9ef3-dcdb-402e-b009-90ba998ae5b5'
      AND e.voucher_number = 'EXP/26/410'
      AND e.pph_amount = 140000
      AND tc.tax_type = 'PPh23'
      AND a.tax_period_id = '37db292d-a705-42a4-adb6-fa628b5894b8'
      AND a.payment_date = DATE '2026-12-03'
      AND a.payment_amount = 6860000
      AND a.recognized_pph_amount = 140000
      AND a.is_reversed = false
  ) THEN
    RAISE EXCEPTION 'The verified PPh23 source allocations no longer match the expected records; refusing historical correction';
  END IF;

  UPDATE public.finance_expense_pph_allocations
     SET tax_period_id = CASE id
       WHEN '7978573b-34cf-4a63-9c79-1b9181ed6262'::uuid THEN '3adac177-dd90-48b9-afff-1546c25098b7'::uuid
       WHEN '67df9ef3-dcdb-402e-b009-90ba998ae5b5'::uuid THEN '0a87aa35-e4f6-4dfc-b141-b5e9f7816505'::uuid
     END,
     updated_at = now()
   WHERE id IN (
     '7978573b-34cf-4a63-9c79-1b9181ed6262'::uuid,
     '67df9ef3-dcdb-402e-b009-90ba998ae5b5'::uuid
   );
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 2 THEN
    RAISE EXCEPTION 'Expected to reassign exactly two PPh23 allocations; updated %', v_rows;
  END IF;

  UPDATE public.finance_expenses
     SET pph_tax_period_id = CASE id
       WHEN 'a5c3e13e-66a6-48bc-be77-e56819fec117'::uuid THEN '3adac177-dd90-48b9-afff-1546c25098b7'::uuid
       WHEN 'e1c284b6-c5ad-4c66-b162-365f5a3c70b9'::uuid THEN '0a87aa35-e4f6-4dfc-b141-b5e9f7816505'::uuid
     END
   WHERE id IN (
     'a5c3e13e-66a6-48bc-be77-e56819fec117'::uuid,
     'e1c284b6-c5ad-4c66-b162-365f5a3c70b9'::uuid
   )
     AND pph_code_id = 'adfd1da6-deb0-4a37-b120-f6a8838de544'::uuid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 2 THEN
    RAISE EXCEPTION 'Expected to align exactly two expense PPh period references; updated %', v_rows;
  END IF;

  -- Recompute both source and destination period totals. The tax amount itself
  -- and all payment amount/date/source fields remain unchanged.
  PERFORM public.compute_period_ppn('bfc9d875-2df8-4999-9800-1ab920b105eb'::uuid);
  PERFORM public.compute_period_ppn('37db292d-a705-42a4-adb6-fa628b5894b8'::uuid);
  PERFORM public.compute_period_ppn('3adac177-dd90-48b9-afff-1546c25098b7'::uuid);
  PERFORM public.compute_period_ppn('0a87aa35-e4f6-4dfc-b141-b5e9f7816505'::uuid);
END $$;

