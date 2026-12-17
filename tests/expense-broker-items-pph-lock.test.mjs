import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function getDbUrl() {
  if (process.env.SUPABASE_DB_URL) return process.env.SUPABASE_DB_URL;
  const envPath = path.join(root, '.env');
  if (!fs.existsSync(envPath)) return null;
  const line = fs
    .readFileSync(envPath, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('SUPABASE_DB_URL='));
  return line ? line.slice('SUPABASE_DB_URL='.length).trim().replace(/^["']|["']$/g, '') : null;
}

test('ExpenseManager preserves persisted payment_method/bank_account_id on edit and routes broker-items-only edits to update_finance_expense_broker_items', () => {
  const src = read('src/components/finance/ExpenseManager.tsx');

  assert.match(src, /isBrokerItemsOnlyEdit/);
  assert.match(src, /update_finance_expense_broker_items/);
  assert.match(
    src,
    /const effectiveBankAccountId = openBankLink\s*\?\s*\(reconciledBankInfo\?\.bank_account_id \|\| expense\.bank_account_id \|\| ''\)\s*:\s*\(expense\.bank_account_id \|\| ''\)/
  );
  assert.match(
    src,
    /const effectivePaymentMethod = openBankLink\s*\?\s*'bank_transfer'\s*:\s*expense\.payment_method/
  );
});

test('Migration defines secure public/private update_finance_expense_broker_items RPC without touching protected PPh/payment fields', () => {
  const mig = read('supabase/migrations/20261217110000_update_finance_expense_broker_items_rpc.sql');

  assert.match(mig, /PERFORM public\._sec_check_finance_role\(\);/);
  assert.match(mig, /v_exp\.approval_status <> 'approved'/);
  assert.match(mig, /v_exp\.expense_category <> 'import_broker'/);
  assert.match(mig, /SET broker_items = NULLIF\(p_broker_items, 'null'::jsonb\)/);
  assert.doesNotMatch(mig, /SET[\s\S]*pph_amount|pph_code_id|pph_tax_period_id|payment_method|bank_account_id|paid_amount/);
});

test('EXP/26/202 child PPN edit via update_finance_expense_broker_items succeeds in DB while preserving PPh, payment allocations, and balanced GL', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    WITH before_exp AS (
      SELECT pph_amount, pph_code_id, pph_tax_period_id, pph_paid_amount, payment_method, bank_account_id, paid_amount
      FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'
    ),
    updated AS (
      SELECT public.update_finance_expense_broker_items(
        '82d239fe-1d49-486d-9126-a20a9107b412'::uuid,
        jsonb_set(
          (SELECT broker_items FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'),
          '{0,ppn_amount}',
          '100000'::jsonb
        ),
        NULL,
        NULL
      ) AS id
    )
    SELECT json_build_object(
      'updated_id', (SELECT id FROM updated),
      'pph_unchanged', (
        SELECT (a.pph_amount, a.pph_code_id, a.pph_tax_period_id, a.pph_paid_amount, a.payment_method, a.bank_account_id, a.paid_amount)
             IS NOT DISTINCT FROM
               (b.pph_amount, b.pph_code_id, b.pph_tax_period_id, b.pph_paid_amount, b.payment_method, b.bank_account_id, b.paid_amount)
        FROM public.finance_expenses a, before_exp b
        WHERE a.id = '82d239fe-1d49-486d-9126-a20a9107b412'
      ),
      'alloc_count', (SELECT count(*) FROM public.bank_statement_allocations WHERE document_id = '82d239fe-1d49-486d-9126-a20a9107b412'),
      'alloc_sum', (SELECT sum(allocation_amount) FROM public.bank_statement_allocations WHERE document_id = '82d239fe-1d49-486d-9126-a20a9107b412'),
      'je_debit', (SELECT total_debit FROM public.journal_entries WHERE id = 'beb30507-47e2-4c37-88f8-1ee2b80feefa'),
      'je_credit', (SELECT total_credit FROM public.journal_entries WHERE id = 'beb30507-47e2-4c37-88f8-1ee2b80feefa'),
      'ppn_line_debit', (
        SELECT sum(jel.debit)
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = 'beb30507-47e2-4c37-88f8-1ee2b80feefa' AND coa.code = '1150'
      )
    )::text;
    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], {
    encoding: 'utf8',
  });
  const jsonLine = out
    .trim()
    .split('\n')
    .find((l) => l.includes('"updated_id"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const result = JSON.parse(jsonLine);

  assert.equal(result.updated_id, '82d239fe-1d49-486d-9126-a20a9107b412');
  assert.equal(result.pph_unchanged, true);
  assert.equal(result.alloc_count, 1);
  assert.equal(Number(result.alloc_sum), 28861549);
  assert.equal(Number(result.je_debit), 28927549);
  assert.equal(Number(result.je_credit), 28927549);
  assert.ok(Number(result.ppn_line_debit) > 0);
});
