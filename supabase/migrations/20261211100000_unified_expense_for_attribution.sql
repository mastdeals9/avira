-- Migration: 20261211100000_unified_expense_for_attribution.sql
-- Additive, nullable "Expense For" attribution fields on finance_expenses and
-- petty_cash_transactions, plus save_finance_expense / edit_approved_finance_expense_atomic
-- support. Historical rows remain NULL (Not Recorded) and existing accounting/custody
-- columns (supplier_id, staff_id, payee_id, paid_to, paid_by_staff_id, etc.) are untouched.

BEGIN;

-- 1. Additive columns on finance_expenses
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

-- 2. Additive columns on petty_cash_transactions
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

-- 3. Update save_finance_expense to persist expense_for_* while preserving all existing guards & logic
CREATE OR REPLACE FUNCTION public.save_finance_expense(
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
  v_date date;
  v_rate numeric;
  v_currency text;
  v_bank_id uuid;
  v_bank_currency text;
  v_docs text[];
  v_orig_line_id uuid;
  v_pph_treatment text;
  v_ppn_amt numeric;
  v_pph_amt numeric;
  v_cat text;
  v_sup_id uuid;
  v_payee_id uuid;
  v_staff_id uuid;
  v_pay_method text;
  v_expense_for_type text;
  v_expense_for_staff_id uuid;
  v_expense_for_department text;
BEGIN
  PERFORM public._sec_check_finance_role();

  v_date := COALESCE(NULLIF(p_payload->>'expense_date', '')::date, CURRENT_DATE);
  v_rate := COALESCE(NULLIF(p_payload->>'exchange_rate', '')::numeric, 1.0);
  v_currency := COALESCE(NULLIF(p_payload->>'currency_code', ''), 'IDR');
  v_bank_id := NULLIF(p_payload->>'bank_account_id', '')::uuid;
  v_orig_line_id := NULLIF(p_payload->>'originating_bank_statement_line_id', '')::uuid;
  v_pph_treatment := COALESCE(NULLIF(p_payload->>'pph_treatment', ''), 'deduct');
  v_cat := COALESCE(p_payload->>'expense_category', '');
  v_ppn_amt := COALESCE(NULLIF(p_payload->>'ppn_amount', '')::numeric, 0);
  v_pph_amt := COALESCE(NULLIF(p_payload->>'pph_amount', '')::numeric, 0);
  v_sup_id := NULLIF(p_payload->>'supplier_id', '')::uuid;
  v_payee_id := NULLIF(p_payload->>'payee_id', '')::uuid;
  v_staff_id := NULLIF(p_payload->>'staff_id', '')::uuid;
  v_pay_method := NULLIF(p_payload->>'payment_method', '');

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

  IF v_pph_treatment NOT IN ('deduct', 'add') THEN
    v_pph_treatment := 'deduct';
  END IF;

  -- Mandatory validation for tax expenses
  IF (v_ppn_amt > 0 OR v_pph_amt > 0) AND v_cat <> 'pib_import' THEN
    IF v_sup_id IS NULL AND v_payee_id IS NULL AND v_staff_id IS NULL THEN
      RAISE EXCEPTION 'Please select a Supplier/Payee and complete the required payment details before saving this tax expense.'
        USING ERRCODE = 'check_violation';
    END IF;

    -- If marked as paid, require valid payment details
    IF (v_pay_method IS NOT NULL AND v_pay_method <> 'outstanding')
       OR COALESCE(NULLIF(p_payload->>'paid_amount', '')::numeric, 0) > 0.01 THEN
      IF v_pay_method IS NULL OR v_pay_method = 'outstanding' THEN
        RAISE EXCEPTION 'Please select a valid payment method for this paid expense.'
          USING ERRCODE = 'check_violation';
      END IF;

      IF v_pay_method = 'bank_transfer'
         AND v_bank_id IS NULL
         AND v_orig_line_id IS NULL
         AND (p_expense_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.bank_statement_allocations WHERE document_id = p_expense_id)) THEN
        RAISE EXCEPTION 'Please select a valid payment account for this paid expense.'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  IF v_bank_id IS NOT NULL THEN
    SELECT currency INTO v_bank_currency FROM public.bank_accounts WHERE id = v_bank_id;
  END IF;

  IF v_bank_currency IS NOT NULL AND v_currency <> v_bank_currency THEN
    RAISE EXCEPTION 'Expense currency % does not match selected bank currency %', v_currency, v_bank_currency;
  END IF;

  SELECT COALESCE(array_agg(value), ARRAY[]::text[]) INTO v_docs
    FROM jsonb_array_elements_text(COALESCE(p_payload->'document_urls', '[]'::jsonb));

  IF p_expense_id IS NULL THEN
    INSERT INTO public.finance_expenses (
      voucher_number, expense_category, expense_type, amount, expense_date, description,
      batch_id, import_container_id, delivery_challan_id, payment_method, bank_account_id,
      payment_reference, paid_by, document_urls, supplier_id, staff_id, payee_id,
      expense_for_type, expense_for_staff_id, expense_for_department,
      linked_sales_invoice_id, pph_calculation_regime, pph_dpp_ratio, pph_dpp_amount,
      pph_rate, is_tax_manual_override, invoice_number, due_date, broker_items,
      pib_bm_amount, pib_ppn_amount, pib_pph_amount, ppn_amount, ppn_manual_override,
      ppn_calc_mode, dpp_amount, ppn_rate, pph_amount, pph_code_id, pph_treatment,
      stamp_duty_amount, fixed_asset_account_id, bank_charges_amount, approval_status,
      created_by, currency_code, transaction_currency, functional_currency, exchange_rate,
      bank_account_currency, payment_currency, sales_order_allocations,
      originating_bank_statement_line_id
    ) VALUES (
      public.next_expense_voucher_number(v_date), v_cat,
      COALESCE(NULLIF(p_payload->>'expense_type',''), 'admin'), (p_payload->>'amount')::numeric,
      v_date, NULLIF(p_payload->>'description',''), NULLIF(p_payload->>'batch_id','')::uuid,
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
      v_orig_line_id
    ) RETURNING id INTO v_id;
  ELSE
    IF EXISTS (SELECT 1 FROM public.finance_expenses WHERE id=p_expense_id AND approval_status='approved') THEN
      RAISE EXCEPTION 'This expense is posted. Cancel Posting first to make changes.';
    END IF;
    UPDATE public.finance_expenses SET
      expense_category=v_cat, expense_type=COALESCE(NULLIF(p_payload->>'expense_type',''),'admin'),
      amount=(p_payload->>'amount')::numeric, expense_date=v_date, description=NULLIF(p_payload->>'description',''),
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
      originating_bank_statement_line_id=COALESCE(v_orig_line_id, originating_bank_statement_line_id)
    WHERE id=p_expense_id RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.save_finance_expense(uuid, jsonb) TO authenticated, service_role;

-- 4. Update edit_approved_finance_expense_atomic to also persist expense_for_*
CREATE OR REPLACE FUNCTION public.edit_approved_finance_expense_atomic(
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

  UPDATE public.finance_expenses SET
    expense_category=p_payload->>'expense_category',
    expense_type=COALESCE(NULLIF(p_payload->>'expense_type',''),v_exp.expense_type,'general'),
    amount=(p_payload->>'amount')::numeric,
    expense_date=v_date,
    description=NULLIF(p_payload->>'description',''),
    batch_id=NULLIF(p_payload->>'batch_id','')::uuid,
    import_container_id=NULLIF(p_payload->>'import_container_id','')::uuid,
    delivery_challan_id=NULLIF(p_payload->>'delivery_challan_id','')::uuid,
    payment_method=NULLIF(p_payload->>'payment_method',''),
    bank_account_id=v_bank_id,
    payment_reference=NULLIF(p_payload->>'payment_reference',''),
    paid_by=CASE WHEN NULLIF(p_payload->>'payment_method','') IN('cash','petty_cash') THEN 'cash' WHEN v_bank_id IS NOT NULL THEN 'bank' ELSE NULL END,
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

  RETURN p_expense_id;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.edit_approved_finance_expense_atomic(uuid, jsonb, uuid, numeric) TO authenticated, service_role;

COMMIT;
