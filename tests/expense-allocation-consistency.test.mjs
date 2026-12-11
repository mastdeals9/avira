import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const ROOT = process.cwd();

function findPgBin() {
  const candidates = [
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@15/bin',
    '/opt/homebrew/opt/postgresql/bin',
    '/usr/local/opt/postgresql@16/bin',
    '/usr/local/bin',
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'pg_ctl'))) {
      return dir;
    }
  }
  return '';
}

test('ExpenseManager uses canonical calculateCanonicalCashPayable and non-double-counted editingAlreadyAllocated', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/components/finance/ExpenseManager.tsx'), 'utf8');
  assert.match(src, /const docPayable = calculateCanonicalCashPayable\(\{ \.\.\.editingExpense, \.\.\.expenseData \}\);/);
  assert.match(src, /const docOutstanding = Math\.max\(0, docPayable - editingAlreadyAllocated\);/);
  assert.equal(src.includes('resolveDbDocumentSettlementTotal'), false);
});

test('Migration 20261211180000 passes all 10 supplier & PPh23 bank allocation regression scenarios against PostgreSQL', (t) => {
  const pgBin = findPgBin();
  if (!pgBin) {
    t.skip('Local PostgreSQL binaries not installed');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-alloc-pg-'));
  const dataDir = path.join(tmpDir, 'data');
  const port = 55439;
  const psqlBin = path.join(pgBin, 'psql');
  const initdbBin = path.join(pgBin, 'initdb');
  const pgCtlBin = path.join(pgBin, 'pg_ctl');

  const runPsql = (sql) =>
    execFileSync(psqlBin, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atc', sql], {
      encoding: 'utf8',
    });

  try {
    execFileSync(initdbBin, ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8'], { stdio: 'ignore' });
    execFileSync(pgCtlBin, ['-D', dataDir, '-l', path.join(tmpDir, 'pg.log'), '-o', `-p ${port} -k ${tmpDir}`, 'start'], {
      stdio: 'ignore',
    });

    runPsql(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS private;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '22222222-2222-2222-2222-222222222222'::uuid $$;
      CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT 'authenticated'::text $$;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;

      CREATE TABLE public.chart_of_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE, name text);
      INSERT INTO public.chart_of_accounts (id, code, name) VALUES
        ('aaaa0000-0000-0000-0000-000000002110', '2110', 'Accounts Payable'),
        ('aaaa0000-0000-0000-0000-000000002131', '2131', 'PPh 23 Payable'),
        ('aaaa0000-0000-0000-0000-000000001101', '1101', 'BCA IDR'),
        ('aaaa0000-0000-0000-0000-000000001102', '1102', 'Petty Cash');

      CREATE TABLE public.bank_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), currency text, coa_id uuid, alias text, bank_name text);
      INSERT INTO public.bank_accounts VALUES
        ('bbbb0000-0000-0000-0000-000000000001', 'IDR', 'aaaa0000-0000-0000-0000-000000001101', 'BCA IDR', 'BCA Bank');

      CREATE TABLE public.accounting_periods (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), start_date date, end_date date, status text);
      INSERT INTO public.accounting_periods VALUES (gen_random_uuid(), '2026-01-01', '2026-12-31', 'open');

      CREATE TABLE public.finance_expenses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        voucher_number text,
        expense_category text,
        amount numeric DEFAULT 0,
        ppn_amount numeric DEFAULT 0,
        pph_amount numeric DEFAULT 0,
        pph_treatment text DEFAULT 'deduct',
        stamp_duty_amount numeric DEFAULT 0,
        bank_charges_amount numeric DEFAULT 0,
        bpjs_employee_deduction numeric DEFAULT 0,
        broker_items jsonb,
        settlement_amount numeric DEFAULT 0,
        paid_amount numeric DEFAULT 0,
        payment_status text DEFAULT 'unpaid',
        approval_status text DEFAULT 'approved',
        transaction_currency text DEFAULT 'IDR',
        currency_code text DEFAULT 'IDR',
        functional_currency text DEFAULT 'IDR',
        exchange_rate numeric DEFAULT 1,
        description text,
        expense_date date DEFAULT '2026-12-08',
        supplier_id uuid,
        payee_id uuid,
        staff_id uuid
      );

      CREATE TABLE public.bank_statement_lines (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bank_account_id uuid,
        transaction_date date DEFAULT '2026-12-08',
        description text,
        debit_amount numeric DEFAULT 0,
        credit_amount numeric DEFAULT 0,
        reference text,
        matched_entry_id uuid,
        matched_payment_id uuid,
        matched_expense_id uuid,
        payment_kind text,
        matching_status text,
        reconciliation_status text,
        matched_at timestamptz,
        matched_by uuid,
        manually_unlinked boolean DEFAULT false
      );

      CREATE TABLE public.payment_vouchers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        is_posted boolean DEFAULT false,
        payment_purpose text DEFAULT 'general',
        journal_entry_id uuid
      );

      CREATE TABLE public.voucher_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        payment_voucher_id uuid,
        finance_expense_id uuid,
        allocated_amount numeric DEFAULT 0,
        payment_kind text DEFAULT 'supplier'
      );

      CREATE TABLE public.salary_advance_applications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        salary_expense_id uuid,
        applied_amount numeric DEFAULT 0,
        settlement_payment_voucher_id uuid,
        settlement_journal_entry_id uuid
      );

      CREATE TABLE public.bank_statement_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bank_statement_line_id uuid,
        document_type text,
        document_id uuid,
        journal_entry_id uuid,
        allocation_amount numeric,
        payment_kind text,
        created_at timestamptz DEFAULT now(),
        created_by uuid
      );

      CREATE TABLE public.journal_entries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        entry_number text,
        entry_date date,
        period_id uuid,
        source_module text,
        reference_id uuid,
        reference_number text,
        description text,
        total_debit numeric,
        total_credit numeric,
        currency_code text DEFAULT 'IDR',
        transaction_currency text DEFAULT 'IDR',
        functional_currency text DEFAULT 'IDR',
        exchange_rate numeric DEFAULT 1,
        amounts_are_functional boolean DEFAULT true,
        is_posted boolean DEFAULT true,
        is_reversed boolean DEFAULT false,
        is_cancelled boolean DEFAULT false,
        posted_by uuid,
        posted_at timestamptz,
        created_at timestamptz DEFAULT now(),
        created_by uuid
      );

      CREATE TABLE public.journal_entry_lines (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        journal_entry_id uuid,
        line_number integer,
        account_id uuid,
        debit numeric DEFAULT 0,
        credit numeric DEFAULT 0,
        transaction_debit numeric DEFAULT 0,
        transaction_credit numeric DEFAULT 0,
        currency_code text DEFAULT 'IDR',
        transaction_currency text DEFAULT 'IDR',
        functional_currency text DEFAULT 'IDR',
        exchange_rate numeric DEFAULT 1,
        description text,
        supplier_id uuid,
        staff_id uuid
      );

      CREATE FUNCTION public._sec_check_finance_role() RETURNS void LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;
      CREATE FUNCTION public.broker_reimbursement_line_total(item jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT COALESCE((item->>'amount')::numeric, 0) $$;
      CREATE FUNCTION public.calculate_finance_expense_payable(p_expense_id uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
        SELECT GREATEST(
          CASE
            WHEN fe.expense_category = 'import_broker' THEN
              COALESCE(fe.amount, 0) + COALESCE(fe.stamp_duty_amount, 0) + COALESCE(fe.bank_charges_amount, 0)
              - CASE WHEN COALESCE(fe.pph_treatment, 'deduct') = 'add' THEN 0 ELSE COALESCE(fe.pph_amount, 0) END
              - COALESCE(fe.bpjs_employee_deduction, 0)
            ELSE
              COALESCE(fe.amount, 0) + COALESCE(fe.ppn_amount, 0)
              - CASE WHEN COALESCE(fe.pph_treatment, 'deduct') = 'add' THEN 0 ELSE COALESCE(fe.pph_amount, 0) END
              + COALESCE(fe.stamp_duty_amount, 0) + COALESCE(fe.bank_charges_amount, 0)
              - COALESCE(fe.bpjs_employee_deduction, 0)
          END, 0)
        FROM public.finance_expenses fe WHERE fe.id = p_expense_id;
      $$;
      CREATE FUNCTION public.next_journal_entry_number() RETURNS text LANGUAGE sql AS $$ SELECT 'JE-TEST-' || gen_random_uuid()::text $$;
      CREATE FUNCTION public.sync_bank_line_allocation_owner(p_line uuid) RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
      CREATE FUNCTION public.refresh_bank_statement_allocation_status(p_line uuid) RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
      CREATE FUNCTION public.recalculate_expense_payment_state(p_exp uuid) RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE public.finance_expenses fe
           SET paid_amount = COALESCE((SELECT sum(allocation_amount) FROM public.bank_statement_allocations WHERE document_type='expense' AND document_id=p_exp AND payment_kind='supplier'), 0)
         WHERE fe.id = p_exp;
      END $$;
    `);

    const migrationSql = fs.readFileSync(
      path.join(ROOT, 'supabase/migrations/20261211182135_fix_link_bank_statement_line_expense_payable.sql'),
      'utf8'
    );
    execFileSync(psqlBin, ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], {
      input: migrationSql,
      encoding: 'utf8',
    });

    const out = runPsql(`
      DO $$
      DECLARE
        v_res jsonb;
        v_cnt integer;
        v_err text;
        v_rejected boolean;
      BEGIN
        -- Seed posted expense journals required by reconciliation guard
        INSERT INTO public.journal_entries (source_module, reference_id, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES
          ('expense', 'e0000000-0000-0000-0000-000000000416', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000002', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000003', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000004', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000005', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000006', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000007', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000009', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000010', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000011', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000012', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000013', '2026-12-08', true, false, false),
          ('expense', 'e0000000-0000-0000-0000-000000000014', '2026-12-08', true, false, false);

        -- 1. EXP/26/416: 1,000,000 + 1,750 bank charges, stale settlement_amount = 1,000,000 -> 1,001,750 allowed
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, bank_charges_amount, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000416', 'EXP/26/416', 'electricity', 1000000, 1750, 1000000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount, description)
        VALUES ('b0000000-0000-0000-0000-000000000416', 'bbbb0000-0000-0000-0000-000000000001', 1001750, 'PLN');

        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000416', 'expense', 'e0000000-0000-0000-0000-000000000416', 'supplier', 1001750);
        IF (v_res->>'allocation_amount')::numeric <> 1001750 THEN
          RAISE EXCEPTION 'Expected 1001750, got %', v_res->>'allocation_amount';
        END IF;

        -- 6 & 7. Idempotent repeat / re-edit of same linked bank line
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000416', 'expense', 'e0000000-0000-0000-0000-000000000416', 'supplier', 1001750);
        IF v_res->>'status' <> 'already_linked' THEN RAISE EXCEPTION 'Expected already_linked'; END IF;
        SELECT count(*) INTO v_cnt FROM public.bank_statement_allocations WHERE document_id = 'e0000000-0000-0000-0000-000000000416';
        IF v_cnt <> 1 THEN RAISE EXCEPTION 'Duplicate allocation created: %', v_cnt; END IF;

        -- 2. PPN + Bank Charges (1,000,000 + 110,000 + 1,750 = 1,111,750)
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, ppn_amount, bank_charges_amount, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000002', 'EXP/26/002', 'other', 1000000, 110000, 1750, 1110000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000002', 'bbbb0000-0000-0000-0000-000000000001', 1111750);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000002', 'expense', 'e0000000-0000-0000-0000-000000000002', 'supplier', 1111750);
        IF (v_res->>'allocation_amount')::numeric <> 1111750 THEN RAISE EXCEPTION 'PPN+BC mismatch'; END IF;

        -- 3 & 8. PPh deduction + separate PPh 23 allocation
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, pph_amount, pph_treatment, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000003', 'EXP/26/003', 'other', 1000000, 20000, 'deduct', 980000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000003', 'bbbb0000-0000-0000-0000-000000000001', 980000),
               ('b0000000-0000-0000-0000-000000000033', 'bbbb0000-0000-0000-0000-000000000001', 20000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000003', 'expense', 'e0000000-0000-0000-0000-000000000003', 'supplier', 980000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000033', 'expense', 'e0000000-0000-0000-0000-000000000003', 'pph23', 20000);
        IF (v_res->>'payment_kind') <> 'pph23' OR (v_res->>'allocation_amount')::numeric <> 20000 THEN RAISE EXCEPTION 'PPh23 mismatch'; END IF;

        -- 4. BPJS deduction (4,000,000 - 125,000 = 3,875,000)
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, bpjs_employee_deduction, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000004', 'EXP/26/004', 'salary', 4000000, 125000, 4000000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000004', 'bbbb0000-0000-0000-0000-000000000001', 3875000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000004', 'expense', 'e0000000-0000-0000-0000-000000000004', 'supplier', 3875000);
        IF (v_res->>'allocation_amount')::numeric <> 3875000 THEN RAISE EXCEPTION 'BPJS mismatch'; END IF;

        -- 5 & 9 & 10. Partial payments, bank < doc, doc < bank, and over-allocation rejection
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, bank_charges_amount, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000005', 'EXP/26/005', 'electricity', 1000000, 1750, 1000000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000005', 'bbbb0000-0000-0000-0000-000000000001', 400000),
               ('b0000000-0000-0000-0000-000000000055', 'bbbb0000-0000-0000-0000-000000000001', 1500000);
        -- Bank smaller than doc (400,000 < 1,001,750) -> allocates 400,000
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000005', 'expense', 'e0000000-0000-0000-0000-000000000005', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 400000 THEN RAISE EXCEPTION 'Partial1 mismatch'; END IF;
        -- Doc remaining (601,750) smaller than bank (1,500,000) -> allocates 601,750
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000055', 'expense', 'e0000000-0000-0000-0000-000000000005', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 601750 THEN RAISE EXCEPTION 'Partial2 mismatch'; END IF;

        -- Over-allocation rejected
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000056', 'bbbb0000-0000-0000-0000-000000000001', 100);
        v_rejected := false;
        BEGIN
          PERFORM private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000056', 'expense', 'e0000000-0000-0000-0000-000000000005', 'supplier', 10);
        EXCEPTION WHEN OTHERS THEN
          GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
          IF v_err = 'Allocation exceeds document outstanding amount' THEN
            v_rejected := true;
          ELSE
            RAISE EXCEPTION 'Unexpected error: %', v_err;
          END IF;
        END;
        IF NOT v_rejected THEN RAISE EXCEPTION 'Over-allocation was not rejected'; END IF;

        -- 11. PPh addition (pph_treatment = 'add': payable = 1,000,000, not 980,000)
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, pph_amount, pph_treatment, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000006', 'EXP/26/006', 'other', 1000000, 20000, 'add', 1000000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000006', 'bbbb0000-0000-0000-0000-000000000001', 1000000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000006', 'expense', 'e0000000-0000-0000-0000-000000000006', 'supplier', 1000000);
        IF (v_res->>'allocation_amount')::numeric <> 1000000 THEN RAISE EXCEPTION 'PPh add mismatch'; END IF;

        -- 12. Independently posted Payment Voucher + PV/bank deduplication + bank remaining validation
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount, bank_charges_amount, settlement_amount)
        VALUES ('e0000000-0000-0000-0000-000000000007', 'EXP/26/007', 'electricity', 1000000, 1750, 1000000);
        INSERT INTO public.journal_entries (id, source_module, reference_id, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('99990000-0000-0000-0000-000000000001', 'payment_voucher', 'e0000000-0000-0000-0000-000000000007', '2026-12-08', true, false, false);
        INSERT INTO public.payment_vouchers (id, is_posted, payment_purpose, journal_entry_id)
        VALUES ('88880000-0000-0000-0000-000000000001', true, 'general', '99990000-0000-0000-0000-000000000001');
        INSERT INTO public.voucher_allocations (payment_voucher_id, finance_expense_id, allocated_amount, payment_kind)
        VALUES ('88880000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000007', 400000, 'supplier');
        -- Corresponding bank allocation sharing the same PV journal_entry_id must NOT double-count 400,000!
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000070', 'bbbb0000-0000-0000-0000-000000000001', 400000),
               ('b0000000-0000-0000-0000-000000000071', 'bbbb0000-0000-0000-0000-000000000001', 700000);
        INSERT INTO public.bank_statement_allocations (bank_statement_line_id, document_type, document_id, journal_entry_id, allocation_amount, payment_kind)
        VALUES ('b0000000-0000-0000-0000-000000000070', 'expense', 'e0000000-0000-0000-0000-000000000007', '99990000-0000-0000-0000-000000000001', 400000, 'supplier');
        -- Remaining payable is 1,001,750 - 400,000 = 601,750 (NOT 201,750)
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000071', 'expense', 'e0000000-0000-0000-0000-000000000007', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 601750 THEN RAISE EXCEPTION 'PV dedup mismatch: got %', v_res->>'allocation_amount'; END IF;

        -- Bank remaining amount validation (line 71 has 98,250 remaining; requesting 100,000 must fail)
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000008', 'EXP/26/008', 'other', 500000);
        INSERT INTO public.journal_entries (source_module, reference_id, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('expense', 'e0000000-0000-0000-0000-000000000008', '2026-12-08', true, false, false);
        v_rejected := false;
        BEGIN
          PERFORM private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000071', 'expense', 'e0000000-0000-0000-0000-000000000008', 'supplier', 100000);
        EXCEPTION WHEN OTHERS THEN
          GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
          IF v_err = 'Allocation exceeds remaining bank amount' THEN v_rejected := true;
          ELSE RAISE EXCEPTION 'Unexpected bank error: %', v_err;
          END IF;
        END;
        IF NOT v_rejected THEN RAISE EXCEPTION 'Bank over-allocation was not rejected'; END IF;

        -- 13a. Posted salary-advance settlement (via posted PV) reduces outstanding correctly
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000009', 'EXP/26/009', 'salary', 4000000);
        INSERT INTO public.payment_vouchers (id, is_posted, payment_purpose)
        VALUES ('88880000-0000-0000-0000-000000000009', true, 'salary_advance_settlement'),
               ('88880000-0000-0000-0000-000000000099', false, 'salary_advance_settlement');
        INSERT INTO public.salary_advance_applications (salary_expense_id, applied_amount, settlement_payment_voucher_id)
        VALUES ('e0000000-0000-0000-0000-000000000009', 1000000, '88880000-0000-0000-0000-000000000009'),
               -- Unposted salary advance must be excluded!
               ('e0000000-0000-0000-0000-000000000009', 500000, '88880000-0000-0000-0000-000000000099');
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000009', 'bbbb0000-0000-0000-0000-000000000001', 4000000);
        -- Remaining = 4,000,000 - 1,000,000 = 3,000,000 (unposted 500,000 excluded)
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000009', 'expense', 'e0000000-0000-0000-0000-000000000009', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 3000000 THEN RAISE EXCEPTION 'Salary advance PV mismatch: got %', v_res->>'allocation_amount'; END IF;

        -- 13b. Salary-advance settlement through a posted, non-reversed, non-cancelled journal entry
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000010', 'EXP/26/010', 'salary', 3000000);
        INSERT INTO public.journal_entries (id, source_module, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('99990000-0000-0000-0000-000000000010', 'salary_advance_settlement', '2026-12-08', true, false, false),
               ('99990000-0000-0000-0000-000000000101', 'salary_advance_settlement', '2026-12-08', true, true, false);
        INSERT INTO public.salary_advance_applications (salary_expense_id, applied_amount, settlement_journal_entry_id)
        VALUES ('e0000000-0000-0000-0000-000000000010', 750000, '99990000-0000-0000-0000-000000000010'),
               -- Reversed JE must be excluded
               ('e0000000-0000-0000-0000-000000000010', 250000, '99990000-0000-0000-0000-000000000101');
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000010', 'bbbb0000-0000-0000-0000-000000000001', 3000000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000010', 'expense', 'e0000000-0000-0000-0000-000000000010', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 2250000 THEN RAISE EXCEPTION 'Salary advance JE mismatch: got %', v_res->>'allocation_amount'; END IF;

        -- 14a. Legacy cash expense journal credit to account 1101 reduces outstanding
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000011', 'EXP/26/011', 'other', 1000000);
        INSERT INTO public.journal_entries (id, source_module, reference_id, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('99990000-0000-0000-0000-000000000011', 'expense', 'e0000000-0000-0000-0000-000000000011', '2026-12-08', true, false, false);
        INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, credit)
        VALUES ('99990000-0000-0000-0000-000000000011', 'aaaa0000-0000-0000-0000-000000001101', 300000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000011', 'bbbb0000-0000-0000-0000-000000000001', 1000000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000011', 'expense', 'e0000000-0000-0000-0000-000000000011', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 700000 THEN RAISE EXCEPTION 'Legacy 1101 mismatch: got %', v_res->>'allocation_amount'; END IF;

        -- 14b. Legacy cash expense journal credit to account 1102 reduces outstanding & repeat does not duplicate
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000012', 'EXP/26/012', 'other', 800000);
        INSERT INTO public.journal_entries (id, source_module, reference_id, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('99990000-0000-0000-0000-000000000012', 'expenses', 'e0000000-0000-0000-0000-000000000012', '2026-12-08', true, false, false);
        INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, credit)
        VALUES ('99990000-0000-0000-0000-000000000012', 'aaaa0000-0000-0000-0000-000000001102', 200000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000012', 'bbbb0000-0000-0000-0000-000000000001', 800000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000012', 'expense', 'e0000000-0000-0000-0000-000000000012', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 600000 THEN RAISE EXCEPTION 'Legacy 1102 mismatch: got %', v_res->>'allocation_amount'; END IF;
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000012', 'expense', 'e0000000-0000-0000-0000-000000000012', 'supplier', 600000);
        IF v_res->>'status' <> 'already_linked' THEN RAISE EXCEPTION 'Repeat 1102 expected already_linked'; END IF;
        SELECT count(*) INTO v_cnt FROM public.bank_statement_allocations WHERE document_id = 'e0000000-0000-0000-0000-000000000012';
        IF v_cnt <> 1 THEN RAISE EXCEPTION 'Repeat 1102 duplicated allocation: %', v_cnt; END IF;

        -- 15a. Cancelled salary-settlement journal entry is excluded from paid amounts
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000013', 'EXP/26/013', 'salary', 2000000);
        INSERT INTO public.journal_entries (id, source_module, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('99990000-0000-0000-0000-000000000013', 'salary_advance_settlement', '2026-12-08', true, false, true);
        INSERT INTO public.salary_advance_applications (salary_expense_id, applied_amount, settlement_journal_entry_id)
        VALUES ('e0000000-0000-0000-0000-000000000013', 500000, '99990000-0000-0000-0000-000000000013');
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000013', 'bbbb0000-0000-0000-0000-000000000001', 2000000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000013', 'expense', 'e0000000-0000-0000-0000-000000000013', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 2000000 THEN RAISE EXCEPTION 'Cancelled salary JE should be excluded, got %', v_res->>'allocation_amount'; END IF;

        -- 15b. Cancelled legacy cash expense journal is excluded from paid amounts
        INSERT INTO public.finance_expenses (id, voucher_number, expense_category, amount)
        VALUES ('e0000000-0000-0000-0000-000000000014', 'EXP/26/014', 'other', 900000);
        INSERT INTO public.journal_entries (id, source_module, reference_id, entry_date, is_posted, is_reversed, is_cancelled)
        VALUES ('99990000-0000-0000-0000-000000000014', 'expense', 'e0000000-0000-0000-0000-000000000014', '2026-12-08', true, false, true);
        INSERT INTO public.journal_entry_lines (journal_entry_id, account_id, credit)
        VALUES ('99990000-0000-0000-0000-000000000014', 'aaaa0000-0000-0000-0000-000000001101', 400000);
        INSERT INTO public.bank_statement_lines (id, bank_account_id, debit_amount)
        VALUES ('b0000000-0000-0000-0000-000000000014', 'bbbb0000-0000-0000-0000-000000000001', 900000);
        v_res := private.link_bank_statement_line_impl_177862('b0000000-0000-0000-0000-000000000014', 'expense', 'e0000000-0000-0000-0000-000000000014', 'supplier', NULL);
        IF (v_res->>'allocation_amount')::numeric <> 900000 THEN RAISE EXCEPTION 'Cancelled legacy cash JE should be excluded, got %', v_res->>'allocation_amount'; END IF;
      END $$;
      SELECT 'ALLOC_TESTS_OK';
    `);
    assert.match(out, /ALLOC_TESTS_OK/);
  } finally {
    try {
      execFileSync(pgCtlBin, ['-D', dataDir, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
