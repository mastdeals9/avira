import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const ROOT = process.cwd();

function readSrc(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('expenseAttribution module exports required functions and Petty Cash book safety helper', () => {
  const src = readSrc('src/utils/expenseAttribution.ts');
  assert.match(src, /export function extractDepartmentsFromStaff/);
  assert.match(src, /export function resolveExpenseAttribution/);
  assert.match(src, /export function buildExpenseForPayload/);
  assert.match(src, /export function matchesExpenseForFilter/);
  assert.match(src, /export function summarizeByExpenseFor/);
  assert.match(src, /export function resolvePettyCashBookForCashOut/);
});

test('ExpenseForSelector reuses staff selection when reusedStaffId is provided (no double entry)', () => {
  const src = readSrc('src/components/finance/ExpenseForSelector.tsx');
  assert.match(src, /if \(reusedStaffId\)/);
  assert.match(src, /From Staff/);
  assert.match(src, /expense-for-type-\$\{opt\.id\}/);
  assert.match(src, /id: 'employee'/);
  assert.match(src, /id: 'department'/);
  assert.match(src, /id: 'general'/);
});

test('ExpenseManager implements progressive disclosure, Expense For, non-salary period label, and <=900px modal', () => {
  const src = readSrc('src/components/finance/ExpenseManager.tsx');
  assert.match(src, /maxWidth="max-w-\[900px\]"/);
  assert.match(src, /toggle-tax-charges-section/);
  assert.match(src, /toggle-payment-section/);
  assert.match(src, /Allowance Period/);
  assert.match(src, /Activity Period/);
  assert.match(src, /ExpenseForSelector/);
  assert.match(src, /expense_for_filter/);
  assert.match(src, /grid-cols-1 md:grid-cols-2 items-start gap-3/);
});

test('PettyCashManager enforces active book safety, manual/staff Paid By custodian, and Expense For on Cash Out only', () => {
  const src = readSrc('src/components/finance/PettyCashManager.tsx');
  assert.match(src, /resolvePettyCashBookForCashOut\(pettyCashBooks, formData\.petty_cash_book_id\)/);
  assert.match(src, /No active Petty Cash book configured/);
  assert.match(src, /paidByManualMode/);
  assert.match(src, /Other \/ Manual name\.\.\./);
  assert.match(src, /petty_cash_book_id: resolvedBookId \|\| null/);
  assert.match(src, /paid_by: formData\.transaction_type === 'expense' \? 'cash' : null/);
  assert.match(src, /paid_by_staff_id: formData\.transaction_type === 'expense' \? formData\.paid_by_staff_id \|\| null : null/);
  assert.match(src, /For direct bank-paid expenses, use <strong>Finance Expenses<\/strong>/);
  assert.match(src, /maxWidth="max-w-\[900px\]"/);
  assert.match(src, /expense_for_filter/);
  assert.match(src, /paid_by_filter/);

  const expenseSectionStart = src.indexOf("{formData.transaction_type === 'expense' && (");
  const withdrawSectionStart = src.indexOf("{formData.transaction_type === 'withdraw' && (");
  const expenseForIdx = src.indexOf('<ExpenseForSelector');
  assert.ok(
    expenseSectionStart > 0 && expenseForIdx > expenseSectionStart && expenseForIdx < withdrawSectionStart,
    'ExpenseForSelector must be in Cash Out section only'
  );
});

test('SQL migration 20261211100000 enforces ON DELETE RESTRICT, preserves _sec_check_finance_role, and passes real Postgres persistence & rollback', () => {
  const fwd = readSrc('supabase/migrations/20261211100000_unified_expense_for_attribution.sql');
  const rb = readSrc('supabase/migrations/20261211100000_unified_expense_for_attribution.rollback.sql');
  assert.match(fwd, /REFERENCES public\.finance_staff_master\(id\) ON DELETE RESTRICT/);
  assert.doesNotMatch(fwd, /ON DELETE SET NULL/);
  assert.match(fwd, /PERFORM public\._sec_check_finance_role\(\);/);
  assert.match(rb, /DROP COLUMN IF EXISTS expense_for_type/);

  // Real disposable Postgres persistence + FK ON DELETE RESTRICT + rollback verification
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_hardening_'));
  const port = '55434';
  try {
    execFileSync('initdb', ['-D', tmpDir, '-A', 'trust', '-U', 'postgres'], { stdio: 'ignore' });
    execFileSync('pg_ctl', ['-D', tmpDir, '-o', `-k ${tmpDir} -p ${port}`, '-l', path.join(tmpDir, 'pg.log'), 'start'], { stdio: 'ignore' });

    const runSql = (sql, extraArgs = []) =>
      execFileSync('psql', ['-h', tmpDir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...extraArgs], {
        input: sql,
        encoding: 'utf8',
      });

    runSql(`
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '22222222-2222-2222-2222-222222222222'::uuid $$;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE FUNCTION public._sec_check_finance_role() RETURNS void LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;
      CREATE FUNCTION public.next_expense_voucher_number(date) RETURNS text LANGUAGE sql AS $$ SELECT 'EXP-TEST-001' $$;
      CREATE FUNCTION public.link_bank_statement_line(uuid, text, uuid, text, numeric) RETURNS void LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;
      CREATE TABLE public.finance_staff_master (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text NOT NULL, department text, status text DEFAULT 'active');
      CREATE TABLE public.bank_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), currency text DEFAULT 'IDR');
      CREATE TABLE public.bank_statement_allocations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_type text, document_id uuid, payment_kind text, bank_statement_line_id uuid, allocation_amount numeric);
      CREATE TABLE public.journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_module text, reference_id uuid, reference_number text, is_posted boolean, is_reversed boolean, entry_date date, created_at timestamptz DEFAULT now());
      CREATE TABLE public.accounting_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), start_date date, end_date date, status text);
      CREATE TABLE public.finance_expenses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        voucher_number text, expense_category text, expense_type text, amount numeric, expense_date date, description text,
        batch_id uuid, import_container_id uuid, delivery_challan_id uuid, payment_method text, bank_account_id uuid,
        payment_reference text, paid_by text, document_urls text[], supplier_id uuid, staff_id uuid, payee_id uuid,
        linked_sales_invoice_id uuid, pph_calculation_regime text, pph_dpp_ratio numeric, pph_dpp_amount numeric,
        pph_rate numeric, is_tax_manual_override boolean, invoice_number text, due_date date, broker_items jsonb,
        pib_bm_amount numeric, pib_ppn_amount numeric, pib_pph_amount numeric, ppn_amount numeric, ppn_manual_override boolean,
        ppn_calc_mode text, dpp_amount numeric, ppn_rate numeric, pph_amount numeric, pph_code_id uuid, pph_treatment text,
        stamp_duty_amount numeric, fixed_asset_account_id uuid, bank_charges_amount numeric, approval_status text,
        created_by uuid, currency_code text, transaction_currency text, functional_currency text, exchange_rate numeric,
        bank_account_currency text, payment_currency text, sales_order_allocations jsonb, originating_bank_statement_line_id uuid,
        bpjs_employee_deduction numeric, bpjs_register_item_id uuid, payroll_period_month integer, payroll_period_year integer
      );
      CREATE TABLE public.petty_cash_transactions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        petty_cash_book_id uuid,
        transaction_type text,
        amount numeric,
        paid_by text,
        paid_by_staff_id uuid,
        paid_by_staff_name text
      );
      INSERT INTO public.finance_staff_master (id, full_name, department) VALUES
        ('11111111-1111-1111-1111-111111111111', 'Jon Aditya', 'Sales & Marketing'),
        ('33333333-3333-3333-3333-333333333333', 'Coleen Vanessa', 'Accounts');
    `);

    execFileSync('psql', ['-h', tmpDir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', path.join(ROOT, 'supabase/migrations/20261211100000_unified_expense_for_attribution.sql')], { stdio: 'ignore' });

    const out = runSql(`
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'travel', 'amount', 150000,
        'expense_for_type', 'employee', 'expense_for_staff_id', '11111111-1111-1111-1111-111111111111'
      ));
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'staff_welfare', 'amount', 200000,
        'staff_id', '33333333-3333-3333-3333-333333333333',
        'expense_for_type', 'employee', 'expense_for_staff_id', '33333333-3333-3333-3333-333333333333'
      ));
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'office_supplies', 'amount', 75000,
        'expense_for_type', 'department', 'expense_for_department', 'Accounts'
      ));
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'office_supplies', 'amount', 50000,
        'expense_for_type', 'general'
      ));
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount, paid_by, paid_by_staff_id, paid_by_staff_name, expense_for_type, expense_for_staff_id, expense_for_department)
        VALUES ('99999999-9999-9999-9999-999999999999', 'expense', 35000, 'cash', '11111111-1111-1111-1111-111111111111', 'Jon Aditya', 'employee', '11111111-1111-1111-1111-111111111111', 'Sales & Marketing');
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount, paid_by, paid_by_staff_id, paid_by_staff_name, expense_for_type)
        VALUES ('99999999-9999-9999-9999-999999999999', 'expense', 25000, 'cash', NULL, 'Courier Pak Budi', 'general');
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount)
        VALUES ('99999999-9999-9999-9999-999999999999', 'withdraw', 500000);

      DO $$
      BEGIN
        DELETE FROM public.finance_staff_master WHERE id = '11111111-1111-1111-1111-111111111111';
        RAISE EXCEPTION 'Expected FK restrict failure';
      EXCEPTION WHEN restrict_violation OR foreign_key_violation THEN
        NULL;
      END $$;
      UPDATE public.finance_staff_master SET status = 'inactive' WHERE id = '11111111-1111-1111-1111-111111111111';

      SELECT 'FE_COUNT=' || count(*) FROM public.finance_expenses WHERE expense_for_type IS NOT NULL;
      SELECT 'PC_OUT_COUNT=' || count(*) FROM public.petty_cash_transactions WHERE transaction_type = 'expense' AND petty_cash_book_id IS NOT NULL AND expense_for_type IS NOT NULL;
      SELECT 'PC_IN_COUNT=' || count(*) FROM public.petty_cash_transactions WHERE transaction_type = 'withdraw' AND expense_for_type IS NULL;
    `, ['-At']);

    assert.match(out, /FE_COUNT=4/);
    assert.match(out, /PC_OUT_COUNT=2/);
    assert.match(out, /PC_IN_COUNT=1/);

    execFileSync('psql', ['-h', tmpDir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', path.join(ROOT, 'supabase/migrations/20261211100000_unified_expense_for_attribution.rollback.sql')], { stdio: 'ignore' });
    const rem = runSql("SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('finance_expenses','petty_cash_transactions') AND column_name LIKE 'expense_for_%';", ['-At']).trim();
    assert.equal(rem, '0', 'Rollback must remove all expense_for_* columns');
  } finally {
    try { execFileSync('pg_ctl', ['-D', tmpDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
