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
  ('2210', 'Bank Loans Payable', 'liability', true, false),
  ('1155', 'Prepaid Import PPh 22', 'asset', true, false),
  ('5110', 'Import Duty & BM Expense', 'expense', true, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
SELECT 'professional_services', 'Professional Services', 'admin', 'standard', id, true, true
FROM public.chart_of_accounts WHERE code = '6400'
ON CONFLICT (category_key) DO NOTHING;

INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
SELECT 'electricity', 'Electricity', 'admin', 'standard', id, true, true
FROM public.chart_of_accounts WHERE code = '6400'
ON CONFLICT (category_key) DO NOTHING;

-- Import & landed-cost expense categories required by local QA regression tests
INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
SELECT v.k, v.n, 'import', 'standard', (SELECT id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1), true, true
FROM (VALUES
  ('freight_import', 'Freight Import'),
  ('loading_import', 'Loading Import'),
  ('import_broker', 'Import Broker'),
  ('bpom_ski_fees', 'BPOM / SKI Fees'),
  ('pib_import', 'PIB Import'),
  ('clearing_forwarding', 'Clearing & Forwarding'),
  ('port_charges', 'Port Charges'),
  ('transport_import', 'Transport Import')
) AS v(k, n)
ON CONFLICT (category_key) DO NOTHING;

-- Open accounting periods covering 2026-01 through 2027-02 for local QA regression tests
INSERT INTO public.accounting_periods (fiscal_year, period_month, start_date, end_date, status)
SELECT EXTRACT(YEAR FROM d)::int,
       EXTRACT(MONTH FROM d)::int,
       d::date,
       (d + INTERVAL '1 month - 1 day')::date,
       'open'
FROM generate_series('2026-01-01'::date, '2027-02-01'::date, '1 month') AS d
WHERE NOT EXISTS (
  SELECT 1 FROM public.accounting_periods ap
  WHERE ap.fiscal_year = EXTRACT(YEAR FROM d)::int
    AND ap.period_month = EXTRACT(MONTH FROM d)::int
);

-- Common operating expense categories required by local QA regression tests
INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
SELECT v.k, v.n, v.t, 'standard', (SELECT id FROM public.chart_of_accounts WHERE code = '6400' LIMIT 1), true, true
FROM (VALUES
  ('office_supplies', 'Office Supplies', 'admin'),
  ('water', 'Water Utility', 'admin'),
  ('telephone', 'Telephone Utility', 'admin'),
  ('salaries_wages', 'Salaries & Wages', 'admin'),
  ('bpjs_health', 'BPJS Kesehatan', 'admin'),
  ('bpjs_tk', 'BPJS Ketenagakerjaan', 'admin'),
  ('rent', 'Office Rent', 'admin'),
  ('travel', 'Travel & Transport', 'admin'),
  ('marketing_advertising', 'Marketing & Advertising', 'admin')
) AS v(k, n, t)
ON CONFLICT (category_key) DO NOTHING;

-- PIB import accounting component mappings used by auto_post_expense_accounting()
INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
VALUES
  ('duty_customs', 'Import Duty & Customs', 'import', 'exempt', (SELECT id FROM public.chart_of_accounts WHERE code = '5200' LIMIT 1), true, true),
  ('ppn_import', 'PPN Import (Input VAT)', 'import', 'exempt', (SELECT id FROM public.chart_of_accounts WHERE code = '1150' LIMIT 1), true, true),
  ('pph_import', 'Prepaid PPh 22 Import', 'import', 'exempt', (SELECT id FROM public.chart_of_accounts WHERE code = '1155' LIMIT 1), true, true)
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
