-- Correct PPh allocation to use the canonical expense payable and recognize
-- salary PPh in one full amount on the final salary payment. Salary cash may be
-- settled in installments; the salary's PPh withholding amount is not prorated.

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

    IF v_expense.expense_category = 'salary' THEN
        -- Salary PPh is one complete withholding amount. Recognize it only on
        -- the payment event that completes the canonical net salary payable.
        IF (v_cum_prior_paid + p_payment_amount) >= (v_cash_payable - 0.01) THEN
            v_pph_share := GREATEST(0, v_pph_total - v_cum_prior_pph);
        ELSE
            v_pph_share := 0;
        END IF;
    ELSIF (v_cum_prior_paid + p_payment_amount) >= (v_cash_payable - 0.01) THEN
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

DO $$
DECLARE
  updated_rows integer;
BEGIN
  UPDATE public.finance_expense_pph_allocations
     SET recognized_pph_amount = CASE
       WHEN id = '1ca9cfc9-b680-45eb-a50a-a19442d511d2'::uuid THEN 0
       WHEN id = '4b7a89b1-2c11-4055-809b-5871342dff93'::uuid THEN 127500
       ELSE recognized_pph_amount
     END,
     updated_at = now()
   WHERE expense_id = '96eecab4-14e0-4f48-b167-68336a09f30f'::uuid
     AND id IN (
       '1ca9cfc9-b680-45eb-a50a-a19442d511d2'::uuid,
       '4b7a89b1-2c11-4055-809b-5871342dff93'::uuid
     )
     AND tax_period_id = '37db292d-a705-42a4-adb6-fa628b5894b8'::uuid
     AND is_reversed = false;

  GET DIAGNOSTICS updated_rows = ROW_COUNT;
  IF updated_rows <> 2 THEN
    RAISE EXCEPTION 'Expected to correct exactly two Nia salary PPh allocation rows; updated %', updated_rows;
  END IF;
END $$;

SELECT public.compute_period_ppn('37db292d-a705-42a4-adb6-fa628b5894b8'::uuid);
