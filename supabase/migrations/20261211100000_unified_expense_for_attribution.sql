-- Migration: 20261211100000_unified_expense_for_attribution.sql
-- Additive, nullable "Expense For" attribution fields on finance_expenses and
-- petty_cash_transactions, plus private.save_finance_expense_impl_170836 and
-- private.edit_approved_finance_expense_atomic_impl_181265 support.
-- Public SQL wrappers (public.save_finance_expense, public.edit_approved_finance_expense_atomic)
-- are preserved untouched. Historical rows remain NULL (Not Recorded).

BEGIN;

-- 1. Additive columns on finance_expenses (ON DELETE RESTRICT preserves historical attribution)
ALTER TABLE public.finance_expenses
  ADD COLUMN IF NOT EXISTS expense_for_type text,
  ADD COLUMN IF NOT EXISTS expense_for_staff_id uuid REFERENCES public.finance_staff_master(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS expense_for_department text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'finance_expenses_expense_for_consistency_check'
      AND conrelid = 'public.finance_expenses'::regclass
  ) THEN
    ALTER TABLE public.finance_expenses
      ADD CONSTRAINT finance_expenses_expense_for_consistency_check CHECK (
        (expense_for_type IS NULL AND expense_for_staff_id IS NULL AND expense_for_department IS NULL)
        OR (expense_for_type = 'employee' AND expense_for_staff_id IS NOT NULL)
        OR (expense_for_type = 'department' AND expense_for_staff_id IS NULL AND NULLIF(btrim(expense_for_department), '') IS NOT NULL)
        OR (expense_for_type = 'general' AND expense_for_staff_id IS NULL AND expense_for_department IS NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_finance_expenses_expense_for_type
  ON public.finance_expenses (expense_for_type)
  WHERE expense_for_type IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_finance_expenses_expense_for_staff_id
  ON public.finance_expenses (expense_for_staff_id)
  WHERE expense_for_staff_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_finance_expenses_expense_for_department
  ON public.finance_expenses (expense_for_department)
  WHERE expense_for_department IS NOT NULL;

-- 2. Additive columns on petty_cash_transactions (ON DELETE RESTRICT preserves historical attribution)
ALTER TABLE public.petty_cash_transactions
  ADD COLUMN IF NOT EXISTS expense_for_type text,
  ADD COLUMN IF NOT EXISTS expense_for_staff_id uuid REFERENCES public.finance_staff_master(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS expense_for_department text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'petty_cash_transactions_expense_for_consistency_check'
      AND conrelid = 'public.petty_cash_transactions'::regclass
  ) THEN
    ALTER TABLE public.petty_cash_transactions
      ADD CONSTRAINT petty_cash_transactions_expense_for_consistency_check CHECK (
        (expense_for_type IS NULL AND expense_for_staff_id IS NULL AND expense_for_department IS NULL)
        OR (expense_for_type = 'employee' AND expense_for_staff_id IS NOT NULL)
        OR (expense_for_type = 'department' AND expense_for_staff_id IS NULL AND NULLIF(btrim(expense_for_department), '') IS NOT NULL)
        OR (expense_for_type = 'general' AND expense_for_staff_id IS NULL AND expense_for_department IS NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_petty_cash_transactions_expense_for_type
  ON public.petty_cash_transactions (expense_for_type)
  WHERE expense_for_type IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_petty_cash_transactions_expense_for_staff_id
  ON public.petty_cash_transactions (expense_for_staff_id)
  WHERE expense_for_staff_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_petty_cash_transactions_expense_for_department
  ON public.petty_cash_transactions (expense_for_department)
  WHERE expense_for_department IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_petty_cash_transactions_book_id
  ON public.petty_cash_transactions (petty_cash_book_id)
  WHERE petty_cash_book_id IS NOT NULL;

-- 3. Update private.save_finance_expense_impl_170836 (preserving all existing production logic)
CREATE OR REPLACE FUNCTION private.save_finance_expense_impl_170836(
  p_expense_id uuid DEFAULT NULL::uuid,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_id uuid;
  v_orig_line_id uuid;
  v_date date;
  v_cat text;
  v_pay_method text;
  v_bank_id uuid;
  v_bank_currency text;
  v_currency text;
  v_rate numeric;
  v_docs text[];
  v_sup_id uuid;
  v_staff_id uuid;
  v_payee_id uuid;
  v_ppn_amt numeric;
  v_pph_amt numeric;
  v_pph_treatment text;
  v_bpjs_ded numeric;
  v_bpjs_item_id uuid;
  v_p_month integer;
  v_p_year integer;
  v_desc text;
  v_month_match text[];
  v_expense_for_type text;
  v_expense_for_staff_id uuid;
  v_expense_for_department text;
BEGIN
  PERFORM public._sec_check_finance_role();

  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF COALESCE((p_payload->>'amount')::numeric, 0) <= 0 THEN
    RAISE EXCEPTION 'Expense amount must be greater than zero';
  END IF;

  v_cat := p_payload->>'expense_category';
  IF v_cat IS NULL OR v_cat = '' THEN
    RAISE EXCEPTION 'Expense category is required';
  END IF;

  v_date := COALESCE((p_payload->>'expense_date')::date, CURRENT_DATE);
  v_pay_method := NULLIF(p_payload->>'payment_method', '');
  v_bank_id := NULLIF(p_payload->>'bank_account_id', '')::uuid;

  IF v_bank_id IS NOT NULL THEN
    SELECT currency INTO v_bank_currency FROM public.bank_accounts WHERE id = v_bank_id;
    IF v_bank_currency IS NULL THEN
      RAISE EXCEPTION 'Selected bank account does not exist';
    END IF;
  END IF;

  v_currency := COALESCE(NULLIF(p_payload->>'transaction_currency', ''), v_bank_currency, 'IDR');
  IF v_currency = 'USD' THEN
    v_rate := COALESCE((p_payload->>'exchange_rate')::numeric, 1);
    IF v_rate <= 1 THEN
      RAISE EXCEPTION 'A valid USD rate greater than 1 is required';
    END IF;
  ELSE
    v_currency := 'IDR';
    v_rate := 1;
  END IF;

  IF p_payload ? 'document_urls' THEN
    SELECT COALESCE(array_agg(elem::text), ARRAY[]::text[])
      INTO v_docs
      FROM jsonb_array_elements_text(p_payload->'document_urls') AS elem;
  ELSE
    v_docs := ARRAY[]::text[];
  END IF;

  v_sup_id := NULLIF(p_payload->>'supplier_id', '')::uuid;
  v_staff_id := NULLIF(p_payload->>'staff_id', '')::uuid;
  v_payee_id := NULLIF(p_payload->>'payee_id', '')::uuid;

  v_expense_for_type := NULLIF(btrim(COALESCE(p_payload->>'expense_for_type', '')), '');
  v_expense_for_staff_id := NULLIF(p_payload->>'expense_for_staff_id', '')::uuid;
  v_expense_for_department := NULLIF(btrim(COALESCE(p_payload->>'expense_for_department', '')), '');

  IF v_expense_for_type = 'employee' THEN
    IF v_expense_for_staff_id IS NOT NULL AND v_expense_for_department IS NULL THEN
      SELECT NULLIF(btrim(department), '') INTO v_expense_for_department
        FROM public.finance_staff_master
       WHERE id = v_expense_for_staff_id;
    END IF;
  ELSIF v_expense_for_type = 'department' THEN
    v_expense_for_staff_id := NULL;
  ELSIF v_expense_for_type = 'general' THEN
    v_expense_for_staff_id := NULL;
    v_expense_for_department := NULL;
  ELSE
    v_expense_for_type := NULL;
    v_expense_for_staff_id := NULL;
    v_expense_for_department := NULL;
  END IF;

  v_ppn_amt := COALESCE(NULLIF(p_payload->>'ppn_amount', '')::numeric, 0);
  v_pph_amt := COALESCE(NULLIF(p_payload->>'pph_amount', '')::numeric, 0);
  v_pph_treatment := COALESCE(NULLIF(p_payload->>'pph_treatment', ''), 'deduct');

  -- Salary and BPJS period handling
  v_bpjs_ded := COALESCE(NULLIF(p_payload->>'bpjs_employee_deduction', '')::numeric, 0);
  v_bpjs_item_id := NULLIF(p_payload->>'bpjs_register_item_id', '')::uuid;
  v_p_month := NULLIF(p_payload->>'payroll_period_month', '')::integer;
  v_p_year := NULLIF(p_payload->>'payroll_period_year', '')::integer;
  v_desc := NULLIF(p_payload->>'description', '');

  IF v_cat = 'salary' THEN
    -- Parse payroll period if missing
    IF v_p_month IS NULL OR v_p_year IS NULL THEN
      IF v_desc ~ '·\s*([A-Za-z]{3})-(\d{2})' THEN
        v_month_match := regexp_matches(v_desc, '·\s*([A-Za-z]{3})-(\d{2})');
        v_p_year := 2000 + v_month_match[2]::integer;
        v_p_month := CASE lower(v_month_match[1])
          WHEN 'jan' THEN 1 WHEN 'feb' THEN 2 WHEN 'mar' THEN 3 WHEN 'apr' THEN 4
          WHEN 'may' THEN 5 WHEN 'jun' THEN 6 WHEN 'jul' THEN 7 WHEN 'aug' THEN 8
          WHEN 'sep' THEN 9 WHEN 'oct' THEN 10 WHEN 'nov' THEN 11 WHEN 'dec' THEN 12
          ELSE EXTRACT(MONTH FROM v_date)::integer
        END;
      ELSE
        v_p_year := EXTRACT(YEAR FROM v_date)::integer;
        v_p_month := EXTRACT(MONTH FROM v_date)::integer;
      END IF;
    END IF;

    -- Derive BPJS deduction from Staff Master if not provided
    IF v_bpjs_ded = 0 AND v_staff_id IS NOT NULL THEN
      DECLARE
        v_sal_calc jsonb;
      BEGIN
        v_sal_calc := public.calculate_staff_salary(v_staff_id, v_date, (p_payload->>'amount')::numeric);
        v_bpjs_ded := COALESCE((v_sal_calc->>'bpjs_amount')::numeric, 0);
      EXCEPTION WHEN OTHERS THEN
        v_bpjs_ded := 0;
      END;
    END IF;

    -- Link BPJS register item if not explicitly passed
    IF v_bpjs_item_id IS NULL AND v_staff_id IS NOT NULL AND v_p_year IS NOT NULL AND v_p_month IS NOT NULL THEN
      SELECT ri.id INTO v_bpjs_item_id
        FROM public.bpjs_monthly_register_items ri
        JOIN public.bpjs_monthly_registers r ON r.id = ri.register_id
       WHERE ri.staff_id = v_staff_id
         AND r.period_year = v_p_year
         AND r.period_month = v_p_month
       LIMIT 1;
    END IF;
  END IF;

  v_orig_line_id := NULLIF(p_payload->>'originating_bank_statement_line_id', '')::uuid;

  IF p_expense_id IS NULL THEN
    INSERT INTO public.finance_expenses (
      expense_category, expense_type, amount, expense_date, description, batch_id,
      import_container_id, delivery_challan_id,
      payment_method, bank_account_id, payment_reference,
      paid_by, document_urls,
      supplier_id, staff_id, payee_id,
      expense_for_type, expense_for_staff_id, expense_for_department,
      linked_sales_invoice_id,
      pph_calculation_regime,
      pph_dpp_ratio,
      pph_dpp_amount,
      pph_rate,
      is_tax_manual_override,
      invoice_number, due_date,
      broker_items, pib_bm_amount,
      pib_ppn_amount, pib_pph_amount,
      ppn_amount, ppn_manual_override,
      ppn_calc_mode, dpp_amount,
      ppn_rate, pph_amount,
      pph_code_id, pph_treatment,
      stamp_duty_amount,
      fixed_asset_account_id,
      bank_charges_amount,
      approval_status,
      created_by,
      currency_code, transaction_currency, functional_currency, exchange_rate, bank_account_currency, payment_currency,
      sales_order_allocations,
      originating_bank_statement_line_id,
      bpjs_employee_deduction,
      bpjs_register_item_id,
      payroll_period_month,
      payroll_period_year
    ) VALUES (
      v_cat, COALESCE(NULLIF(p_payload->>'expense_type',''),'admin'),
      (p_payload->>'amount')::numeric, v_date, v_desc, NULLIF(p_payload->>'batch_id','')::uuid,
      NULLIF(p_payload->>'import_container_id','')::uuid, NULLIF(p_payload->>'delivery_challan_id','')::uuid,
      v_pay_method, v_bank_id, NULLIF(p_payload->>'payment_reference',''),
      NULLIF(p_payload->>'paid_by',''), NULLIF(v_docs, ARRAY[]::text[]),
      v_sup_id, v_staff_id, v_payee_id,
      v_expense_for_type, v_expense_for_staff_id, v_expense_for_department,
      NULLIF(p_payload->>'linked_sales_invoice_id', '')::uuid,
      NULLIF(p_payload->>'pph_calculation_regime', ''),
      NULLIF(p_payload->>'pph_dpp_ratio', '')::numeric,
      NULLIF(p_payload->>'pph_dpp_amount', '')::numeric,
      NULLIF(p_payload->>'pph_rate', '')::numeric,
      COALESCE((p_payload->>'is_tax_manual_override')::boolean, false),
      NULLIF(p_payload->>'invoice_number',''), NULLIF(p_payload->>'due_date','')::date,
      NULLIF(p_payload->'broker_items','null'::jsonb), NULLIF(p_payload->>'pib_bm_amount','')::numeric,
      NULLIF(p_payload->>'pib_ppn_amount','')::numeric, NULLIF(p_payload->>'pib_pph_amount','')::numeric,
      v_ppn_amt, COALESCE((p_payload->>'ppn_manual_override')::boolean,false),
      COALESCE(NULLIF(p_payload->>'ppn_calc_mode',''),'standard'), NULLIF(p_payload->>'dpp_amount','')::numeric,
      COALESCE(NULLIF(p_payload->>'ppn_rate','')::numeric,11), v_pph_amt,
      NULLIF(p_payload->>'pph_code_id','')::uuid, v_pph_treatment,
      COALESCE(NULLIF(p_payload->>'stamp_duty_amount','')::numeric,0),
      NULLIF(p_payload->>'fixed_asset_account_id','')::uuid,
      COALESCE(NULLIF(p_payload->>'bank_charges_amount','')::numeric,0),
      COALESCE(NULLIF(p_payload->>'approval_status',''),'pending_approval'),
      COALESCE(NULLIF(p_payload->>'created_by','')::uuid, auth.uid()),
      v_currency, v_currency, 'IDR', v_rate, COALESCE(v_bank_currency,v_currency), v_currency,
      COALESCE(p_payload->'sales_order_allocations', '[]'::jsonb),
      v_orig_line_id,
      v_bpjs_ded,
      v_bpjs_item_id,
      v_p_month,
      v_p_year
    ) RETURNING id INTO v_id;
  ELSE
    IF EXISTS (SELECT 1 FROM public.finance_expenses WHERE id=p_expense_id AND approval_status='approved') THEN
      RAISE EXCEPTION 'This expense is posted. Cancel Posting first to make changes.';
    END IF;
    UPDATE public.finance_expenses SET
      expense_category=v_cat, expense_type=COALESCE(NULLIF(p_payload->>'expense_type',''),'admin'),
      amount=(p_payload->>'amount')::numeric, expense_date=v_date, description=v_desc,
      batch_id=NULLIF(p_payload->>'batch_id','')::uuid, import_container_id=NULLIF(p_payload->>'import_container_id','')::uuid,
      delivery_challan_id=NULLIF(p_payload->>'delivery_challan_id','')::uuid,
      payment_method=v_pay_method, bank_account_id=v_bank_id,
      payment_reference=NULLIF(p_payload->>'payment_reference',''), paid_by=NULLIF(p_payload->>'paid_by',''),
      document_urls=NULLIF(v_docs,ARRAY[]::text[]), supplier_id=v_sup_id,
      staff_id=v_staff_id, payee_id=v_payee_id,
      expense_for_type=v_expense_for_type,
      expense_for_staff_id=v_expense_for_staff_id,
      expense_for_department=v_expense_for_department,
      linked_sales_invoice_id=NULLIF(p_payload->>'linked_sales_invoice_id', '')::uuid,
      pph_calculation_regime=NULLIF(p_payload->>'pph_calculation_regime', ''),
      pph_dpp_ratio=NULLIF(p_payload->>'pph_dpp_ratio', '')::numeric,
      pph_dpp_amount=NULLIF(p_payload->>'pph_dpp_amount', '')::numeric,
      pph_rate=NULLIF(p_payload->>'pph_rate', '')::numeric,
      is_tax_manual_override=COALESCE((p_payload->>'is_tax_manual_override')::boolean, false),
      invoice_number=NULLIF(p_payload->>'invoice_number',''),
      due_date=NULLIF(p_payload->>'due_date','')::date, broker_items=NULLIF(p_payload->'broker_items','null'::jsonb),
      pib_bm_amount=NULLIF(p_payload->>'pib_bm_amount','')::numeric,
      pib_ppn_amount=NULLIF(p_payload->>'pib_ppn_amount','')::numeric,
      pib_pph_amount=NULLIF(p_payload->>'pib_pph_amount','')::numeric,
      ppn_amount=v_ppn_amt,
      ppn_manual_override=COALESCE((p_payload->>'ppn_manual_override')::boolean,false),
      ppn_calc_mode=COALESCE(NULLIF(p_payload->>'ppn_calc_mode',''),'standard'),
      dpp_amount=NULLIF(p_payload->>'dpp_amount','')::numeric, ppn_rate=COALESCE(NULLIF(p_payload->>'ppn_rate','')::numeric,11),
      pph_amount=v_pph_amt, pph_code_id=NULLIF(p_payload->>'pph_code_id','')::uuid,
      pph_treatment=v_pph_treatment,
      stamp_duty_amount=COALESCE(NULLIF(p_payload->>'stamp_duty_amount','')::numeric,0),
      fixed_asset_account_id=NULLIF(p_payload->>'fixed_asset_account_id','')::uuid,
      bank_charges_amount=COALESCE(NULLIF(p_payload->>'bank_charges_amount','')::numeric,0),
      currency_code=v_currency, transaction_currency=v_currency, functional_currency='IDR', exchange_rate=v_rate,
      bank_account_currency=COALESCE(v_bank_currency,v_currency), payment_currency=v_currency,
      sales_order_allocations=COALESCE(p_payload->'sales_order_allocations', '[]'::jsonb),
      originating_bank_statement_line_id=COALESCE(v_orig_line_id, originating_bank_statement_line_id),
      bpjs_employee_deduction=v_bpjs_ded,
      bpjs_register_item_id=v_bpjs_item_id,
      payroll_period_month=v_p_month,
      payroll_period_year=v_p_year
    WHERE id=p_expense_id RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$function$;

-- 4. Update private.edit_approved_finance_expense_atomic_impl_181265 (preserving all existing production logic)
CREATE OR REPLACE FUNCTION private.edit_approved_finance_expense_atomic_impl_181265(
  p_expense_id uuid,
  p_payload jsonb,
  p_bank_statement_line_id uuid DEFAULT NULL::uuid,
  p_allocation_amount numeric DEFAULT NULL::numeric
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%rowtype;
  v_journal_id uuid;
  v_journal_count integer;
  v_date date;
  v_bank_id uuid;
  v_bank_currency text;
  v_currency text;
  v_rate numeric;
  v_docs text[];
  v_period_status text;
  v_effective_allocation numeric;
  v_bpjs_ded numeric;
  v_bpjs_item_id uuid;
  v_p_month integer;
  v_p_year integer;
  v_same_selected_count integer;
  v_selected_amount numeric;
  v_payment_method text;
  v_paid_by text;
  v_expense_for_type text;
  v_expense_for_staff_id uuid;
  v_expense_for_department text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public._sec_check_finance_role();
  SELECT * INTO v_exp FROM public.finance_expenses WHERE id=p_expense_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Expense not found'; END IF;
  IF v_exp.approval_status<>'approved' THEN RAISE EXCEPTION 'Approved expense edit requires an approved expense'; END IF;

  SELECT count(*),(array_agg(id ORDER BY created_at DESC,id DESC))[1]
    INTO v_journal_count,v_journal_id
    FROM public.journal_entries
   WHERE source_module IN('expense','expenses')
     AND (reference_id=p_expense_id OR reference_number='EXP-'||p_expense_id::text)
     AND is_posted=true AND NOT COALESCE(is_reversed,false);
  IF v_journal_count<>1 THEN RAISE EXCEPTION 'Approved expense must have exactly one active effective journal'; END IF;
  PERFORM 1 FROM public.journal_entries WHERE id=v_journal_id FOR UPDATE;

  SELECT ap.status INTO v_period_status
    FROM public.journal_entries je
    LEFT JOIN public.accounting_periods ap
      ON ap.start_date<=je.entry_date AND ap.end_date>=je.entry_date
   WHERE je.id=v_journal_id
   ORDER BY ap.start_date DESC LIMIT 1;
  IF v_period_status IS NOT NULL AND v_period_status<>'open' THEN
    RAISE EXCEPTION 'Cannot edit approved expense in a closed accounting period';
  END IF;

  IF COALESCE((p_payload->>'amount')::numeric,0)<=0 THEN RAISE EXCEPTION 'Expense amount must be greater than zero'; END IF;
  IF NULLIF(p_payload->>'expense_category','') IS NULL THEN RAISE EXCEPTION 'Expense category is required'; END IF;
  v_date:=COALESCE((p_payload->>'expense_date')::date,current_date);
  v_bank_id:=NULLIF(p_payload->>'bank_account_id','')::uuid;

  -- Derive bank account from statement line if not supplied in payload
  IF v_bank_id IS NULL AND p_bank_statement_line_id IS NOT NULL THEN
    SELECT bank_account_id INTO v_bank_id FROM public.bank_statement_lines WHERE id = p_bank_statement_line_id;
  END IF;

  IF v_bank_id IS NOT NULL THEN
    SELECT currency INTO v_bank_currency FROM public.bank_accounts WHERE id=v_bank_id;
    IF v_bank_currency IS NULL THEN RAISE EXCEPTION 'Selected bank account does not exist'; END IF;
  END IF;

  v_currency:=COALESCE(NULLIF(p_payload->>'transaction_currency',''),v_bank_currency,v_exp.transaction_currency,'IDR');
  IF v_currency='USD' THEN
    v_rate:=COALESCE((p_payload->>'exchange_rate')::numeric,v_exp.exchange_rate,1);
    IF v_rate<=1 THEN RAISE EXCEPTION 'A valid USD rate greater than 1 is required'; END IF;
  ELSE
    v_currency:='IDR';
    v_rate:=1;
  END IF;

  IF p_payload ? 'document_urls' THEN
    SELECT COALESCE(array_agg(elem::text),ARRAY[]::text[])
      INTO v_docs
      FROM jsonb_array_elements_text(p_payload->'document_urls') AS elem;
  ELSE
    v_docs:=v_exp.document_urls;
  END IF;

  v_bpjs_ded := COALESCE(NULLIF(p_payload->>'bpjs_employee_deduction','')::numeric, v_exp.bpjs_employee_deduction, 0);
  v_bpjs_item_id := COALESCE(NULLIF(p_payload->>'bpjs_register_item_id','')::uuid, v_exp.bpjs_register_item_id);
  v_p_month := COALESCE(NULLIF(p_payload->>'payroll_period_month','')::integer, v_exp.payroll_period_month);
  v_p_year := COALESCE(NULLIF(p_payload->>'payroll_period_year','')::integer, v_exp.payroll_period_year);

  IF p_payload ? 'expense_for_type' THEN
    v_expense_for_type := NULLIF(btrim(COALESCE(p_payload->>'expense_for_type', '')), '');
    v_expense_for_staff_id := NULLIF(p_payload->>'expense_for_staff_id', '')::uuid;
    v_expense_for_department := NULLIF(btrim(COALESCE(p_payload->>'expense_for_department', '')), '');
    IF v_expense_for_type = 'employee' THEN
      IF v_expense_for_staff_id IS NOT NULL AND v_expense_for_department IS NULL THEN
        SELECT NULLIF(btrim(department), '') INTO v_expense_for_department
          FROM public.finance_staff_master
         WHERE id = v_expense_for_staff_id;
      END IF;
    ELSIF v_expense_for_type = 'department' THEN
      v_expense_for_staff_id := NULL;
    ELSIF v_expense_for_type = 'general' THEN
      v_expense_for_staff_id := NULL;
      v_expense_for_department := NULL;
    ELSE
      v_expense_for_type := NULL;
      v_expense_for_staff_id := NULL;
      v_expense_for_department := NULL;
    END IF;
  ELSE
    v_expense_for_type := v_exp.expense_for_type;
    v_expense_for_staff_id := v_exp.expense_for_staff_id;
    v_expense_for_department := v_exp.expense_for_department;
  END IF;

  v_payment_method := COALESCE(NULLIF(p_payload->>'payment_method',''), CASE WHEN p_bank_statement_line_id IS NOT NULL THEN 'bank_transfer' ELSE NULL END);
  v_paid_by := CASE
    WHEN v_payment_method IN('cash','petty_cash') THEN 'cash'
    WHEN v_bank_id IS NOT NULL OR p_bank_statement_line_id IS NOT NULL THEN 'bank'
    ELSE NULL
  END;

  -- CRITICAL: Activate atomic bank link context to allow trg_normalize_unlinked_expense_payment to retain bank payment info
  PERFORM set_config('app.expense_atomic_bank_link', 'on', true);

  UPDATE public.finance_expenses SET
    expense_category=p_payload->>'expense_category',
    expense_type=COALESCE(NULLIF(p_payload->>'expense_type',''),v_exp.expense_type,'general'),
    amount=(p_payload->>'amount')::numeric,
    expense_date=v_date,
    description=NULLIF(p_payload->>'description',''),
    batch_id=NULLIF(p_payload->>'batch_id','')::uuid,
    import_container_id=NULLIF(p_payload->>'import_container_id','')::uuid,
    delivery_challan_id=NULLIF(p_payload->>'delivery_challan_id','')::uuid,
    payment_method=v_payment_method,
    bank_account_id=v_bank_id,
    payment_reference=NULLIF(p_payload->>'payment_reference',''),
    paid_by=v_paid_by,
    document_urls=v_docs,
    supplier_id=NULLIF(p_payload->>'supplier_id','')::uuid,
    staff_id=NULLIF(p_payload->>'staff_id','')::uuid,
    payee_id=NULLIF(p_payload->>'payee_id','')::uuid,
    expense_for_type=v_expense_for_type,
    expense_for_staff_id=v_expense_for_staff_id,
    expense_for_department=v_expense_for_department,
    invoice_number=NULLIF(p_payload->>'invoice_number',''),
    due_date=NULLIF(p_payload->>'due_date','')::date,
    broker_items=NULLIF(p_payload->'broker_items','null'::jsonb),
    pib_bm_amount=NULLIF(p_payload->>'pib_bm_amount','')::numeric,
    pib_ppn_amount=NULLIF(p_payload->>'pib_ppn_amount','')::numeric,
    pib_pph_amount=NULLIF(p_payload->>'pib_pph_amount','')::numeric,
    ppn_amount=COALESCE(NULLIF(p_payload->>'ppn_amount','')::numeric,0),
    ppn_manual_override=COALESCE((p_payload->>'ppn_manual_override')::boolean,false),
    ppn_calc_mode=COALESCE(NULLIF(p_payload->>'ppn_calc_mode',''),'standard'),
    dpp_amount=NULLIF(p_payload->>'dpp_amount','')::numeric,
    ppn_rate=COALESCE(NULLIF(p_payload->>'ppn_rate','')::numeric,11),
    pph_amount=COALESCE(NULLIF(p_payload->>'pph_amount','')::numeric,0),
    pph_code_id=NULLIF(p_payload->>'pph_code_id','')::uuid,
    pph_treatment=COALESCE(NULLIF(p_payload->>'pph_treatment',''),'deduct'),
    stamp_duty_amount=COALESCE(NULLIF(p_payload->>'stamp_duty_amount','')::numeric,0),
    fixed_asset_account_id=NULLIF(p_payload->>'fixed_asset_account_id','')::uuid,
    bank_charges_amount=COALESCE(NULLIF(p_payload->>'bank_charges_amount','')::numeric,0),
    currency_code=v_currency,
    transaction_currency=v_currency,
    functional_currency='IDR',
    exchange_rate=v_rate,
    bank_account_currency=COALESCE(v_bank_currency,v_currency),
    payment_currency=v_currency,
    sales_order_allocations=COALESCE(p_payload->'sales_order_allocations','[]'::jsonb),
    bpjs_employee_deduction=v_bpjs_ded,
    bpjs_register_item_id=v_bpjs_item_id,
    payroll_period_month=v_p_month,
    payroll_period_year=v_p_year
  WHERE id=p_expense_id;

  v_effective_allocation := CASE WHEN COALESCE(p_allocation_amount, 0) > 0.01 THEN p_allocation_amount ELSE NULL END;

  SELECT count(*), max(allocation_amount)
    INTO v_same_selected_count, v_selected_amount
    FROM public.bank_statement_allocations
   WHERE document_type = 'expense' AND document_id = p_expense_id AND payment_kind = 'supplier'
     AND bank_statement_line_id = p_bank_statement_line_id;

  IF p_bank_statement_line_id IS NOT NULL AND v_same_selected_count = 0 THEN
    PERFORM public.link_bank_statement_line(
      p_bank_statement_line_id, 'expense', p_expense_id, 'supplier', v_effective_allocation);
  ELSIF p_bank_statement_line_id IS NOT NULL
     AND v_effective_allocation IS NOT NULL
     AND abs(COALESCE(v_selected_amount, 0) - v_effective_allocation) > 0.01 THEN
    RAISE EXCEPTION 'Change an existing bank allocation through unlink/relink so other payments remain intact';
  END IF;

  PERFORM public.recalculate_expense_payment_state(p_expense_id);
  PERFORM set_config('app.expense_atomic_bank_link', 'off', true);

  RETURN p_expense_id;
END;
$function$;

COMMIT;
