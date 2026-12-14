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

    SELECT id INTO v_tax_period_id
    FROM public.tax_periods
    WHERE fiscal_year = v_year
      AND period_month = v_month
      AND (
          (v_expense.pph_treatment = 'pph21' AND tax_type = 'PPh21')
          OR (v_expense.pph_treatment = 'pph23' AND tax_type = 'PPh23')
          OR (v_expense.pph_treatment = 'pph4_2' AND tax_type = 'PPh4_2')
          OR (v_expense.pph_treatment = 'pph_unifikasi' AND tax_type = 'PPh_Unifikasi')
          OR (tax_type IN ('PPh21', 'PPh23', 'PPh_Unifikasi'))
      )
    ORDER BY CASE WHEN tax_type = 'PPh_Unifikasi' THEN 2 ELSE 1 END
    LIMIT 1;

    IF v_tax_period_id IS NULL THEN
        SELECT id INTO v_tax_period_id
        FROM public.tax_periods
        WHERE fiscal_year = v_year AND period_month = v_month
        LIMIT 1;
    END IF;

    IF v_tax_period_id IS NULL THEN
        RAISE EXCEPTION 'No tax period found for date %', p_payment_date;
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
