import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';

const { Client } = pg;
const TEST_DIR = '/tmp/anzen_disposable_salary_pph_pg';
const TEST_PORT = 54397;

function runCmd(cmd) {
  return execSync(cmd, { stdio: 'pipe' }).toString();
}

test('PphRegisterPanel renders one salary source-document row per voucher and hides zero-value allocations', () => {
  const panelSrc = readFileSync(resolve('src/components/finance/tax/PphRegisterPanel.tsx'), 'utf8');
  assert.match(panelSrc, /if \(recognizedPph <= 0\) continue;/);
  assert.match(panelSrc, /const seenSalaryExpenseIds = new Set<string>\(\);/);
  assert.match(panelSrc, /if \(isSalary\) \{\s*if \(seenSalaryExpenseIds\.has\(r\.id\)\) continue;\s*seenSalaryExpenseIds\.add\(r\.id\);\s*\}/);
});

test('All 15 salary PPh full-withholding scenarios + Nia EXP/26/405 fixture in real PostgreSQL', async () => {
  if (existsSync(TEST_DIR)) {
    try {
      runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} stop -m immediate`);
    } catch (_) {}
    rmSync(TEST_DIR, { recursive: true, force: true });
  }

  runCmd(`/usr/local/bin/initdb -D ${TEST_DIR} --no-locale -E UTF8`);
  runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} -o "-p ${TEST_PORT}" -l ${TEST_DIR}/logfile start`);

  const client = new Client({
    host: 'localhost',
    port: TEST_PORT,
    user: process.env.USER || 'postgres',
    database: 'postgres',
  });
  await client.connect();

  try {
    const migrationSql = readFileSync(
      resolve('supabase/migrations/20261214100000_deterministic_salary_pph_recognition.sql'),
      'utf8'
    );

    await client.query(`
      CREATE TABLE public.tax_codes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        code text NOT NULL,
        tax_type text NOT NULL
      );

      CREATE TABLE public.tax_periods (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        fiscal_year int NOT NULL,
        period_month int NOT NULL,
        tax_type text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        filing_status text NOT NULL DEFAULT 'open',
        pph_total numeric(18,2) NOT NULL DEFAULT 0,
        pph_paid_total numeric(18,2) NOT NULL DEFAULT 0
      );

      CREATE TABLE public.finance_expenses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        voucher_number text,
        expense_category text NOT NULL,
        amount numeric(18,2) NOT NULL,
        ppn_amount numeric(18,2) NOT NULL DEFAULT 0,
        pph_code_id uuid REFERENCES public.tax_codes(id),
        pph_amount numeric(18,2) NOT NULL DEFAULT 0,
        pph_treatment text DEFAULT 'deduct',
        stamp_duty_amount numeric(18,2) NOT NULL DEFAULT 0,
        bank_charges_amount numeric(18,2) NOT NULL DEFAULT 0,
        bpjs_employee_deduction numeric(18,2) NOT NULL DEFAULT 0,
        broker_items jsonb,
        pph_tax_period_id uuid REFERENCES public.tax_periods(id)
      );

      CREATE TABLE public.bank_statement_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id uuid NOT NULL REFERENCES public.finance_expenses(id)
      );

      CREATE TABLE public.payment_vouchers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        status text NOT NULL DEFAULT 'posted'
      );

      CREATE TABLE public.voucher_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        finance_expense_id uuid NOT NULL REFERENCES public.finance_expenses(id)
      );

      CREATE TABLE public.petty_cash_transactions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        finance_expense_id uuid NOT NULL REFERENCES public.finance_expenses(id)
      );

      CREATE TABLE public.journal_entries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        is_posted boolean NOT NULL DEFAULT true,
        is_reversed boolean NOT NULL DEFAULT false,
        is_cancelled boolean NOT NULL DEFAULT false
      );

      CREATE TABLE public.salary_advance_applications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        advance_payment_voucher_id uuid,
        salary_expense_id uuid REFERENCES public.finance_expenses(id),
        settlement_payment_voucher_id uuid REFERENCES public.payment_vouchers(id),
        applied_amount numeric(18,2) NOT NULL,
        applied_at timestamptz DEFAULT now(),
        settlement_journal_entry_id uuid REFERENCES public.journal_entries(id)
      );

      CREATE TABLE public.finance_expense_pph_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        expense_id uuid NOT NULL REFERENCES public.finance_expenses(id),
        tax_period_id uuid NOT NULL REFERENCES public.tax_periods(id),
        payment_source text NOT NULL,
        payment_event_id uuid NOT NULL,
        source_id uuid,
        payment_date date NOT NULL,
        payment_amount numeric(18,2) NOT NULL,
        recognized_pph_amount numeric(18,2) NOT NULL DEFAULT 0,
        is_reversed boolean NOT NULL DEFAULT false,
        notes text,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(),
        UNIQUE (expense_id, payment_source, payment_event_id)
      );

      CREATE OR REPLACE FUNCTION public.broker_reimbursement_line_total(item jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT 0::numeric; $$;

      CREATE OR REPLACE FUNCTION public.calculate_finance_expense_payable(p_expense_id uuid)
      RETURNS numeric LANGUAGE sql STABLE AS $$
        SELECT GREATEST(
          COALESCE(fe.amount, 0)
          + COALESCE(fe.ppn_amount, 0)
          - CASE WHEN COALESCE(fe.pph_treatment, 'deduct') = 'add' THEN 0 ELSE COALESCE(fe.pph_amount, 0) END
          + COALESCE(fe.stamp_duty_amount, 0)
          + COALESCE(fe.bank_charges_amount, 0)
          - COALESCE(fe.bpjs_employee_deduction, 0),
          0
        ) FROM public.finance_expenses fe WHERE fe.id = p_expense_id;
      $$;
    `);

    await client.query(migrationSql);

    const taxCodePph21 = 'cccccccc-cccc-cccc-cccc-cccccccccc21';
    const taxCodePph23 = 'cccccccc-cccc-cccc-cccc-cccccccccc23';
    const periodDec = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
    const periodDecPph23 = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2';
    const periodNovPph21Only = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa3';
    await client.query(`
      INSERT INTO public.tax_codes (id, code, tax_type) VALUES
        ('${taxCodePph21}', 'PPh21', 'PPh21'),
        ('${taxCodePph23}', 'PPh23_2%', 'PPh23');
      INSERT INTO public.tax_periods (id, fiscal_year, period_month, tax_type) VALUES
        ('${periodDec}', 2026, 12, 'PPh21'),
        ('${periodDecPph23}', 2026, 12, 'PPh23'),
        ('${periodNovPph21Only}', 2026, 11, 'PPh21');
    `);

    const getSummary = async (expId) => {
      const res = await client.query(`
        SELECT
          COUNT(*) FILTER (WHERE is_reversed = false AND recognized_pph_amount > 0)::int AS non_zero_rows,
          COALESCE(SUM(recognized_pph_amount) FILTER (WHERE is_reversed = false), 0)::numeric AS total_pph,
          COALESCE(SUM(payment_amount) FILTER (WHERE is_reversed = false), 0)::numeric AS total_paid
        FROM public.finance_expense_pph_allocations
        WHERE expense_id = '${expId}';
      `);
      return {
        nonZeroRows: res.rows[0].non_zero_rows,
        totalPph: Number(res.rows[0].total_pph),
        totalPaid: Number(res.rows[0].total_paid),
      };
    };

    const mkSalary = async (voucher, treatment = 'add', bpjs = 170000, pph = 127500, amount = 8500000) => {
      const res = await client.query(`
        INSERT INTO public.finance_expenses (voucher_number, expense_category, pph_code_id, amount, pph_amount, pph_treatment, bpjs_employee_deduction)
        VALUES ('${voucher}', 'salary', '${taxCodePph21}', ${amount}, ${pph}, '${treatment}', ${bpjs})
        RETURNING id;
      `);
      return res.rows[0].id;
    };

    const mkBankAlloc = async (expId) => {
      const res = await client.query(`INSERT INTO public.bank_statement_allocations (document_id) VALUES ('${expId}') RETURNING id;`);
      return res.rows[0].id;
    };

    const mkVoucherAlloc = async (expId) => {
      const res = await client.query(`INSERT INTO public.voucher_allocations (finance_expense_id) VALUES ('${expId}') RETURNING id;`);
      return res.rows[0].id;
    };

    // 1. Salary paid in one transfer -> full PPh once
    {
      const exp = await mkSalary('EXP/26/405-1');
      const b1 = await mkBankAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8330000)`);
      const s = await getSummary(exp);
      assert.deepEqual(s, { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
    }

    // 2 & 10 & 12. Nia fixture: 2 transfers (8,202,500 + 127,500), add treatment, BPJS 170,000 -> 127,500 once
    {
      const nia = await mkSalary('EXP/26/405', 'add', 170000, 127500, 8500000);
      const b1 = await mkBankAlloc(nia);
      const b2 = await mkBankAlloc(nia);
      await client.query(`SELECT public.sync_expense_pph_allocation('${nia}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8202500)`);
      // 5. Partial payment followed by final payment: no partial PPh after first transfer
      assert.deepEqual(await getSummary(nia), { nonZeroRows: 0, totalPph: 0, totalPaid: 8202500 });

      await client.query(`SELECT public.sync_expense_pph_allocation('${nia}', 'bank_statement_allocation', '${b2}', '2026-12-01', 127500)`);
      assert.deepEqual(await getSummary(nia), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });

      // 15. PPh remittance remains separate from recognition
      const tp = await client.query(`SELECT pph_paid_total FROM public.tax_periods WHERE id = '${periodDec}'`);
      assert.equal(Number(tp.rows[0].pph_paid_total), 0);
    }

    // 3. Three transfers (3,000,000 + 3,000,000 + 2,330,000) -> 127,500 once
    {
      const exp = await mkSalary('EXP/26/405-3');
      const b1 = await mkBankAlloc(exp);
      const b2 = await mkBankAlloc(exp);
      const b3 = await mkBankAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 3000000)`);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b2}', '2026-12-02', 3000000)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 0, totalPph: 0, totalPaid: 6000000 });
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b3}', '2026-12-03', 2330000)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
    }

    // 4. Out-of-order transfers (Dec 5 processed before Dec 1) -> 127,500 once
    {
      const exp = await mkSalary('EXP/26/405-4');
      const bLate = await mkBankAlloc(exp);
      const bEarly = await mkBankAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${bLate}', '2026-12-05', 127500)`);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${bEarly}', '2026-12-01', 8202500)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
    }

    // 6 & 7. Reversal + editing earlier payment
    {
      const exp = await mkSalary('EXP/26/405-6');
      const b1 = await mkBankAlloc(exp);
      const b2 = await mkBankAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8202500)`);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b2}', '2026-12-02', 127500)`);
      // Edit b1 upward to full 8,330,000 -> still 127,500 once
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8330000)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8457500 });
      // Reverse b2 (which previously held attribution) -> attribution moves safely to b1, never lost!
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b2}', '2026-12-02', 0, true)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
      // Reverse b1 -> unpaid, drops to 0
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 0, true)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 0, totalPph: 0, totalPaid: 0 });
    }

    // 8. Bank allocation replaced by voucher allocation -> no duplicate
    {
      const exp = await mkSalary('EXP/26/405-8');
      const b1 = await mkBankAlloc(exp);
      const v1 = await mkVoucherAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8330000)`);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 0, true)`);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'voucher_allocation', '${v1}', '2026-12-02', 8330000)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
    }

    // 9. Salary advance offset (2,000,000 posted PV + 6,330,000 bank) -> full PPh 127,500
    {
      const exp = await mkSalary('EXP/26/405-9');
      const pv = await client.query(`INSERT INTO public.payment_vouchers (status) VALUES ('posted') RETURNING id;`);
      await client.query(`
        INSERT INTO public.salary_advance_applications (salary_expense_id, settlement_payment_voucher_id, applied_amount)
        VALUES ('${exp}', '${pv.rows[0].id}', 2000000);
      `);
      const b1 = await mkBankAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 6330000)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 6330000 });
    }

    // 11. Salary with pph_treatment = 'deduct' (payable = 8,500,000 - 127,500 - 170,000 = 8,202,500)
    {
      const exp = await mkSalary('EXP/26/405-11', 'deduct', 170000, 127500, 8500000);
      const b1 = await mkBankAlloc(exp);
      await client.query(`SELECT public.sync_expense_pph_allocation('${exp}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8202500)`);
      assert.deepEqual(await getSummary(exp), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8202500 });
    }

    // 13. Multiple salary vouchers for same employee -> each gets its own full PPh once
    {
      const e1 = await mkSalary('EXP/26/405-13A');
      const e2 = await mkSalary('EXP/26/405-13B');
      const b1 = await mkBankAlloc(e1);
      const b2 = await mkBankAlloc(e2);
      await client.query(`SELECT public.sync_expense_pph_allocation('${e1}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8330000)`);
      await client.query(`SELECT public.sync_expense_pph_allocation('${e2}', 'bank_statement_allocation', '${b2}', '2026-12-15', 8330000)`);
      assert.deepEqual(await getSummary(e1), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
      assert.deepEqual(await getSummary(e2), { nonZeroRows: 1, totalPph: 127500, totalPaid: 8330000 });
    }

    // 14. Non-salary PPh23 expense with pph_treatment = 'deduct' preserves proportional allocation AND routes strictly to PPh23 period
    {
      const nonSalRes = await client.query(`
        INSERT INTO public.finance_expenses (voucher_number, expense_category, pph_code_id, amount, pph_amount, pph_treatment)
        VALUES ('EXP/26/999', 'professional_fees', '${taxCodePph23}', 10000000, 200000, 'deduct')
        RETURNING id;
      `);
      const nonSal = nonSalRes.rows[0].id;
      const b1 = await mkBankAlloc(nonSal);
      await client.query(`SELECT public.sync_expense_pph_allocation('${nonSal}', 'bank_statement_allocation', '${b1}', '2026-12-01', 4900000)`);
      assert.deepEqual(await getSummary(nonSal), { nonZeroRows: 1, totalPph: 100000, totalPaid: 4900000 });
      const allocPeriod = await client.query(`SELECT tax_period_id FROM public.finance_expense_pph_allocations WHERE expense_id = '${nonSal}'`);
      assert.equal(allocPeriod.rows[0].tax_period_id, periodDecPph23, 'PPh23 deduct expense must route to PPh23 period, never PPh21');

      // Missing PPh23 period for Nov 2026 must fail instead of falling back to Nov 2026 PPh21
      const bMiss = await mkBankAlloc(nonSal);
      await assert.rejects(
        client.query(`SELECT public.sync_expense_pph_allocation('${nonSal}', 'bank_statement_allocation', '${bMiss}', '2026-11-15', 4900000)`),
        /No PPh23 tax period found for payment date 2026-11-15/
      );
    }

    // 16. PPh21 expense with pph_treatment = 'deduct' routes strictly to PPh21 period (also verify 20261214035315 migration file)
    {
      const salDeduct = await mkSalary('EXP/26/405-16', 'deduct', 170000, 127500, 8500000);
      const b1 = await mkBankAlloc(salDeduct);
      await client.query(`SELECT public.sync_expense_pph_allocation('${salDeduct}', 'bank_statement_allocation', '${b1}', '2026-12-01', 8202500)`);
      const allocPeriod = await client.query(`SELECT tax_period_id FROM public.finance_expense_pph_allocations WHERE expense_id = '${salDeduct}'`);
      assert.equal(allocPeriod.rows[0].tax_period_id, periodDec, 'PPh21 deduct expense must route to PPh21 period');

      const m20261214035315 = readFileSync(
        resolve('supabase/migrations/20261214035315_fix_pph_period_type_from_tax_code.sql'),
        'utf8'
      );
      assert.match(m20261214035315, /SELECT tc\.tax_type\s+INTO v_expense_tax_type/);
      assert.match(m20261214035315, /EXP\/26\/345/);
      assert.match(m20261214035315, /EXP\/26\/410/);
    }
  } finally {
    await client.end().catch(() => {});
    try {
      runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} stop -m immediate`);
    } catch (_) {}
    rmSync(TEST_DIR, { recursive: true, force: true });
  }
});
