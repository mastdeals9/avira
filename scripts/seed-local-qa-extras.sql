-- ============================================================================
-- Deterministic Local QA Extra Fixtures (STRICTLY LOCALHOST QA ONLY)
-- Idempotent seed covering CoA 5200, expense categories, and baseline BSL row
-- required by local transactional Finance regression tests.
-- Run ONLY against 127.0.0.1:54322 (never production).
-- ============================================================================

INSERT INTO public.chart_of_accounts (code, name, account_type, is_active, is_header)
VALUES ('5200', 'Import Duty & Customs Expense', 'expense', true, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.chart_of_accounts (code, name, account_type, is_active, is_header)
VALUES
  ('1310', 'Loans Receivable - Related Party', 'asset', true, false),
  ('2105', 'Director Loan Payable', 'liability', true, false),
  ('2210', 'Bank Loans Payable', 'liability', true, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
SELECT 'professional_services', 'Professional Services', 'admin', 'standard', id, true, true
FROM public.chart_of_accounts WHERE code = '6400'
ON CONFLICT (category_key) DO NOTHING;

INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
SELECT 'electricity', 'Electricity', 'admin', 'standard', id, true, true
FROM public.chart_of_accounts WHERE code = '6400'
ON CONFLICT (category_key) DO NOTHING;

DO $$
DECLARE
  v_ba uuid;
  v_admin uuid;
  v_upload uuid := '00000000-0000-4000-9000-000000000101';
  v_line uuid := '00000000-0000-4000-9000-000000000201';
BEGIN
  SELECT id INTO v_ba FROM public.bank_accounts WHERE is_active = true AND coa_id IS NOT NULL AND currency = 'IDR' LIMIT 1;
  SELECT id INTO v_admin FROM public.user_profiles WHERE role = 'admin' LIMIT 1;
  IF v_ba IS NULL OR v_admin IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO public.bank_statement_uploads (
    id, bank_account_id, upload_date, statement_period, statement_start_date, statement_end_date,
    currency, opening_balance, closing_balance, total_credits, total_debits, transaction_count, status, uploaded_by
  ) VALUES (
    v_upload, v_ba, '2026-12-31', '2026-12', '2026-12-01', '2026-12-31',
    'IDR', 500000000, 483000000, 0, 17000000, 1, 'completed', v_admin
  ) ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.bank_statement_lines (
    id, upload_id, bank_account_id, transaction_date, description, reference, debit_amount, credit_amount, currency, matching_status, created_by
  ) VALUES (
    v_line, v_upload, v_ba, '2026-12-20', 'QA baseline bank statement line', 'QA-BSL-001', 1000000, 0, 'IDR', 'unmatched', v_admin
  ) ON CONFLICT (id) DO NOTHING;
END $$;
