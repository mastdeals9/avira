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
  assert.match(src, /ppn_calc_mode/);
  assert.match(src, /Allowance Period/);
  assert.match(src, /Activity Period/);
  assert.match(src, /ExpenseForSelector/);
  assert.match(src, /expense_for_filter/);
  assert.match(src, /grid-cols-1 md:grid-cols-2 items-start gap-(?:2\.5|3)/);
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

test('SQL migration 20261211100000 updates private impls only, preserves public wrappers, and passes all 11 Postgres regression checks', () => {
  const fwd = readSrc('supabase/migrations_archive/local_only_legacy/20261211100000_unified_expense_for_attribution.sql');
  const rb = readSrc('supabase/migrations_archive/local_only_legacy/20261211100000_unified_expense_for_attribution.rollback.sql');

  // Must modify private.*_impl_*, never replace public.* wrappers
  assert.match(fwd, /CREATE OR REPLACE FUNCTION private\.save_finance_expense_impl_170836/);
  assert.match(fwd, /CREATE OR REPLACE FUNCTION private\.edit_approved_finance_expense_atomic_impl_181265/);
  assert.doesNotMatch(fwd, /CREATE OR REPLACE FUNCTION public\.save_finance_expense/);
  assert.doesNotMatch(fwd, /CREATE OR REPLACE FUNCTION public\.edit_approved_finance_expense_atomic/);
  assert.match(fwd, /REFERENCES public\.finance_staff_master\(id\) ON DELETE RESTRICT/);
  assert.doesNotMatch(fwd, /ON DELETE SET NULL/);
  assert.match(fwd, /PERFORM public\._sec_check_finance_role\(\);/);
  assert.match(fwd, /PERFORM public\.recalculate_expense_payment_state\(p_expense_id\);/);
  assert.match(fwd, /PERFORM set_config\('app\.expense_atomic_bank_link', 'on', true\);/);
  assert.match(rb, /DROP COLUMN IF EXISTS expense_for_type/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_private_rpc_'));
  const port = '55435';
  try {
    execFileSync('initdb', ['-D', tmpDir, '-A', 'trust', '-U', 'postgres'], { stdio: 'ignore' });
    execFileSync('pg_ctl', ['-D', tmpDir, '-o', `-k ${tmpDir} -p ${port}`, '-l', path.join(tmpDir, 'pg.log'), 'start'], { stdio: 'ignore' });

    const runSql = (sql, extraArgs = []) =>
      execFileSync('psql', ['-h', tmpDir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', ...extraArgs], {
        input: sql,
        encoding: 'utf8',
      });

    // Provision realistic production schema + private/public wrapper architecture
    runSql(`
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS private;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '22222222-2222-2222-2222-222222222222'::uuid $$;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;

      CREATE TABLE public.finance_staff_master (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), full_name text NOT NULL, department text, status text DEFAULT 'active');
      CREATE TABLE public.bank_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), currency text DEFAULT 'IDR');
      CREATE TABLE public.bank_statement_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bank_account_id uuid);
      CREATE TABLE public.bank_statement_allocations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_type text, document_id uuid, payment_kind text, bank_statement_line_id uuid, allocation_amount numeric);
      CREATE TABLE public.journal_entries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_module text, reference_id uuid, reference_number text, is_posted boolean, is_reversed boolean, entry_date date, created_at timestamptz DEFAULT now());
      CREATE TABLE public.accounting_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), start_date date, end_date date, status text);
      CREATE TABLE public.bpjs_monthly_registers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), period_year integer, period_month integer);
      CREATE TABLE public.bpjs_monthly_register_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), register_id uuid, staff_id uuid);
      CREATE TABLE public.rpc_call_log (fn_name text, arg_id uuid, ctx text);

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

      CREATE FUNCTION public._sec_check_finance_role() RETURNS void LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;
      CREATE FUNCTION public.calculate_staff_salary(p_staff_id uuid, p_date date, p_gross numeric) RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('bpjs_amount', 125000) $$;
      CREATE FUNCTION public.link_bank_statement_line(p_line uuid, p_doc_type text, p_doc_id uuid, p_kind text, p_amt numeric) RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO public.rpc_call_log VALUES ('link_bank_statement_line', p_doc_id, current_setting('app.expense_atomic_bank_link', true));
        INSERT INTO public.bank_statement_allocations (document_type, document_id, payment_kind, bank_statement_line_id, allocation_amount)
          VALUES (p_doc_type, p_doc_id, p_kind, p_line, COALESCE(p_amt, 100000));
      END $$;
      CREATE FUNCTION public.recalculate_expense_payment_state(p_exp_id uuid) RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO public.rpc_call_log VALUES ('recalculate_expense_payment_state', p_exp_id, current_setting('app.expense_atomic_bank_link', true));
      END $$;

      -- Existing lightweight public SQL wrappers (exact production pattern)
      CREATE FUNCTION private.save_finance_expense_impl_170836(p_expense_id uuid DEFAULT NULL::uuid, p_payload jsonb DEFAULT '{}'::jsonb) RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
      CREATE FUNCTION private.edit_approved_finance_expense_atomic_impl_181265(p_expense_id uuid, p_payload jsonb, p_bank_statement_line_id uuid DEFAULT NULL::uuid, p_allocation_amount numeric DEFAULT NULL::numeric) RETURNS uuid LANGUAGE sql AS $$ SELECT p_expense_id $$;
      CREATE FUNCTION public.save_finance_expense(p_expense_id uuid DEFAULT NULL::uuid, p_payload jsonb DEFAULT '{}'::jsonb)
        RETURNS uuid LANGUAGE sql SET search_path TO 'public, pg_temp'
        AS $w$SELECT private.save_finance_expense_impl_170836($1::uuid, $2::jsonb)$w$;
      CREATE FUNCTION public.edit_approved_finance_expense_atomic(p_expense_id uuid, p_payload jsonb, p_bank_statement_line_id uuid DEFAULT NULL::uuid, p_allocation_amount numeric DEFAULT NULL::numeric)
        RETURNS uuid LANGUAGE sql SET search_path TO 'public, pg_temp'
        AS $w$SELECT private.edit_approved_finance_expense_atomic_impl_181265($1::uuid, $2::jsonb, $3::uuid, $4::numeric)$w$;

      INSERT INTO public.finance_staff_master (id, full_name, department) VALUES
        ('11111111-1111-1111-1111-111111111111', 'Jon Aditya', 'Sales & Marketing'),
        ('33333333-3333-3333-3333-333333333333', 'Coleen Vanessa', 'Accounts'),
        ('44444444-4444-4444-4444-444444444444', 'Sandi Prasetyo', 'Office Boy');
      INSERT INTO public.bpjs_monthly_registers VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 2026, 12);
      INSERT INTO public.bpjs_monthly_register_items VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '33333333-3333-3333-3333-333333333333');
      INSERT INTO public.bank_accounts VALUES ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'IDR');
      INSERT INTO public.bank_statement_lines VALUES ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'cccccccc-cccc-cccc-cccc-cccccccccccc');
    `);

    execFileSync('psql', ['-h', tmpDir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', path.join(ROOT, 'supabase/migrations_archive/local_only_legacy/20261211100000_unified_expense_for_attribution.sql')], { stdio: 'ignore' });

    const out = runSql(`
      -- 1 & 2. Salary save via public wrapper retains payroll period month/year + BPJS calc + BPJS register item
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'salary', 'amount', 5000000, 'description', '[Coleen Vanessa · Dec-26] Monthly salary',
        'staff_id', '33333333-3333-3333-3333-333333333333',
        'expense_for_type', 'employee', 'expense_for_staff_id', '33333333-3333-3333-3333-333333333333'
      ));

      -- 3. USD expense retains transaction_currency & exchange_rate
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'travel', 'amount', 100, 'transaction_currency', 'USD', 'exchange_rate', 16200,
        'expense_for_type', 'employee', 'expense_for_staff_id', '11111111-1111-1111-1111-111111111111'
      ));

      -- 4. Zero amount & missing category rejected with exact validation error (never swallowing test's own exception)
      DO $$
      DECLARE
        v_rejected boolean := false;
        v_msg text;
      BEGIN
        BEGIN
          PERFORM public.save_finance_expense(NULL, jsonb_build_object('expense_category', 'travel', 'amount', 0));
        EXCEPTION WHEN OTHERS THEN
          GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
          IF v_msg LIKE '%Expense amount must be greater than zero%' THEN
            v_rejected := true;
          ELSE
            RAISE EXCEPTION 'Unexpected zero-amount error: %', v_msg;
          END IF;
        END;
        IF NOT v_rejected THEN
          RAISE EXCEPTION 'Expected zero amount rejection';
        END IF;
      END $$;

      DO $$
      DECLARE
        v_rejected boolean := false;
        v_msg text;
      BEGIN
        BEGIN
          PERFORM public.save_finance_expense(NULL, jsonb_build_object('expense_category', '', 'amount', 1000));
        EXCEPTION WHEN OTHERS THEN
          GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
          IF v_msg LIKE '%Expense category is required%' THEN
            v_rejected := true;
          ELSE
            RAISE EXCEPTION 'Unexpected missing-category error: %', v_msg;
          END IF;
        END;
        IF NOT v_rejected THEN
          RAISE EXCEPTION 'Expected missing category rejection';
        END IF;
      END $$;

      -- 5, 6, 7. Normal Finance Expense + Department + General
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'office_supplies', 'amount', 75000,
        'expense_for_type', 'department', 'expense_for_department', 'Accounts'
      ));
      SELECT public.save_finance_expense(NULL, jsonb_build_object(
        'expense_category', 'office_supplies', 'amount', 50000,
        'expense_for_type', 'general'
      ));

      -- 8 & 9. Approved edit preserves bank linkage, derives bank_account_id, toggles atomic context, and calls recalculate_expense_payment_state
      DO $$
      DECLARE
        v_id uuid;
      BEGIN
        SELECT id INTO v_id FROM public.finance_expenses WHERE expense_category = 'office_supplies' AND expense_for_type = 'general' LIMIT 1;
        UPDATE public.finance_expenses SET approval_status = 'approved' WHERE id = v_id;
        INSERT INTO public.journal_entries (source_module, reference_id, is_posted, is_reversed, entry_date) VALUES ('expense', v_id, true, false, CURRENT_DATE);
        PERFORM public.edit_approved_finance_expense_atomic(
          v_id,
          jsonb_build_object('expense_category', 'office_supplies', 'amount', 50000, 'expense_for_type', 'department', 'expense_for_department', 'Sales & Marketing'),
          'dddddddd-dddd-dddd-dddd-dddddddddddd'::uuid,
          50000
        );
      END $$;

      -- 10. Actual Petty Cash Cash Out (Employee, Department, General, Manual Paid By) & Cash In (no Expense For)
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount, paid_by, paid_by_staff_id, paid_by_staff_name, expense_for_type, expense_for_staff_id, expense_for_department)
        VALUES ('99999999-9999-9999-9999-999999999999', 'expense', 35000, 'cash', '44444444-4444-4444-4444-444444444444', 'Sandi Prasetyo', 'employee', '44444444-4444-4444-4444-444444444444', 'Office Boy');
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount, paid_by, paid_by_staff_id, paid_by_staff_name, expense_for_type, expense_for_department)
        VALUES ('99999999-9999-9999-9999-999999999999', 'expense', 40000, 'cash', NULL, 'Courier Pak Budi', 'department', 'Accounts');
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount, paid_by, paid_by_staff_id, paid_by_staff_name, expense_for_type)
        VALUES ('99999999-9999-9999-9999-999999999999', 'expense', 25000, 'cash', NULL, 'Manual Runner', 'general');
      INSERT INTO public.petty_cash_transactions (petty_cash_book_id, transaction_type, amount)
        VALUES ('99999999-9999-9999-9999-999999999999', 'withdraw', 500000);

      -- 11. ON DELETE RESTRICT verified on BOTH finance_expenses (1111...) and petty_cash_transactions (4444...), while deactivation succeeds
      DO $$
      DECLARE
        v_blocked boolean := false;
      BEGIN
        BEGIN
          DELETE FROM public.finance_staff_master WHERE id = '11111111-1111-1111-1111-111111111111';
        EXCEPTION WHEN restrict_violation THEN
          v_blocked := true;
        END;
        IF NOT v_blocked THEN
          RAISE EXCEPTION 'Expected ON DELETE RESTRICT for finance_expenses reference';
        END IF;
      END $$;

      DO $$
      DECLARE
        v_blocked boolean := false;
      BEGIN
        BEGIN
          DELETE FROM public.finance_staff_master WHERE id = '44444444-4444-4444-4444-444444444444';
        EXCEPTION WHEN restrict_violation THEN
          v_blocked := true;
        END;
        IF NOT v_blocked THEN
          RAISE EXCEPTION 'Expected ON DELETE RESTRICT for petty_cash_transactions reference';
        END IF;
      END $$;

      UPDATE public.finance_staff_master SET status = 'inactive' WHERE id IN ('11111111-1111-1111-1111-111111111111', '44444444-4444-4444-4444-444444444444');

      SELECT 'SALARY_OK=' || count(*) FROM public.finance_expenses
       WHERE expense_category = 'salary' AND payroll_period_month = 12 AND payroll_period_year = 2026
         AND bpjs_employee_deduction = 125000 AND bpjs_register_item_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
         AND expense_for_type = 'employee' AND expense_for_staff_id = '33333333-3333-3333-3333-333333333333';
      SELECT 'USD_OK=' || count(*) FROM public.finance_expenses
       WHERE expense_category = 'travel' AND transaction_currency = 'USD' AND exchange_rate = 16200 AND expense_for_department = 'Sales & Marketing';
      SELECT 'APPROVED_EDIT_BANK_OK=' || count(*) FROM public.finance_expenses
       WHERE bank_account_id = 'cccccccc-cccc-cccc-cccc-cccccccccccc' AND paid_by = 'bank' AND expense_for_type = 'department' AND expense_for_department = 'Sales & Marketing';
      SELECT 'PC_EMP_OK=' || count(*) FROM public.petty_cash_transactions
       WHERE transaction_type = 'expense' AND petty_cash_book_id = '99999999-9999-9999-9999-999999999999'
         AND expense_for_type = 'employee' AND expense_for_staff_id = '44444444-4444-4444-4444-444444444444' AND expense_for_department = 'Office Boy';
      SELECT 'PC_MANUAL_PAID_BY_OK=' || count(*) FROM public.petty_cash_transactions
       WHERE transaction_type = 'expense' AND paid_by_staff_id IS NULL AND paid_by_staff_name = 'Courier Pak Budi' AND expense_for_type = 'department';
      SELECT 'PC_CASH_IN_NO_ATTR_OK=' || count(*) FROM public.petty_cash_transactions
       WHERE transaction_type = 'withdraw' AND expense_for_type IS NULL;
      SELECT 'STAFF_DEACTIVATED_OK=' || count(*) FROM public.finance_staff_master WHERE status = 'inactive';
      SELECT 'LINK_CALLS=' || count(*) FROM public.rpc_call_log WHERE fn_name = 'link_bank_statement_line' AND ctx = 'on';
      SELECT 'RECALC_CALLS=' || count(*) FROM public.rpc_call_log WHERE fn_name = 'recalculate_expense_payment_state' AND ctx = 'on';
      SELECT 'ATOMIC_CTX_RESET=' || COALESCE(NULLIF(current_setting('app.expense_atomic_bank_link', true), ''), 'off');
      SELECT 'SAVE_WRAPPER_LANG=' || l.lanname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='public' AND p.proname='save_finance_expense';
      SELECT 'EDIT_WRAPPER_LANG=' || l.lanname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='public' AND p.proname='edit_approved_finance_expense_atomic';
    `, ['-At']);

    assert.match(out, /SALARY_OK=1/);
    assert.match(out, /USD_OK=1/);
    assert.match(out, /APPROVED_EDIT_BANK_OK=1/);
    assert.match(out, /PC_EMP_OK=1/);
    assert.match(out, /PC_MANUAL_PAID_BY_OK=1/);
    assert.match(out, /PC_CASH_IN_NO_ATTR_OK=1/);
    assert.match(out, /STAFF_DEACTIVATED_OK=2/);
    assert.match(out, /LINK_CALLS=1/);
    assert.match(out, /RECALC_CALLS=1/);
    assert.match(out, /ATOMIC_CTX_RESET=off/);
    assert.match(out, /SAVE_WRAPPER_LANG=sql/);
    assert.match(out, /EDIT_WRAPPER_LANG=sql/);

    // 12. Complete rollback restores pre-migration private impls AND removes columns, and both public wrappers still work
    execFileSync('psql', ['-h', tmpDir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', path.join(ROOT, 'supabase/migrations_archive/local_only_legacy/20261211100000_unified_expense_for_attribution.rollback.sql')], { stdio: 'ignore' });
    const postRollback = runSql(`
      SELECT 'ROLLBACK_REMAINING=' || count(*) FROM information_schema.columns
       WHERE table_schema='public' AND table_name IN ('finance_expenses','petty_cash_transactions') AND column_name LIKE 'expense_for_%';

      -- Call both public wrappers AFTER rollback to confirm pre-migration salary/BPJS & approved bank-edit work
      DO $$
      DECLARE
        v_sal_id uuid;
        v_edit_id uuid;
      BEGIN
        v_sal_id := public.save_finance_expense(NULL, jsonb_build_object(
          'expense_category', 'salary', 'amount', 4000000, 'description', '[Coleen Vanessa · Dec-26] Post-rollback salary',
          'staff_id', '33333333-3333-3333-3333-333333333333'
        ));
        UPDATE public.finance_expenses SET approval_status = 'approved' WHERE id = v_sal_id;
        INSERT INTO public.journal_entries (source_module, reference_id, is_posted, is_reversed, entry_date) VALUES ('expense', v_sal_id, true, false, CURRENT_DATE);
        v_edit_id := public.edit_approved_finance_expense_atomic(
          v_sal_id,
          jsonb_build_object('expense_category', 'salary', 'amount', 4000000, 'description', '[Coleen Vanessa · Dec-26] Post-rollback salary', 'staff_id', '33333333-3333-3333-3333-333333333333'),
          'dddddddd-dddd-dddd-dddd-dddddddddddd'::uuid,
          4000000
        );
        IF v_edit_id IS NULL THEN RAISE EXCEPTION 'Post-rollback edit failed'; END IF;
      END $$;
      SELECT 'POST_ROLLBACK_SALARY_OK=' || count(*) FROM public.finance_expenses
       WHERE description = '[Coleen Vanessa · Dec-26] Post-rollback salary'
         AND payroll_period_month = 12 AND payroll_period_year = 2026 AND bpjs_employee_deduction = 125000
         AND bank_account_id = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    `, ['-At']);
    assert.match(postRollback, /ROLLBACK_REMAINING=0/);
    assert.match(postRollback, /POST_ROLLBACK_SALARY_OK=1/);
  } finally {
    try { execFileSync('pg_ctl', ['-D', tmpDir, '-m', 'immediate', 'stop'], { stdio: 'ignore' }); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
