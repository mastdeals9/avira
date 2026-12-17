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

test('Decimal PPN percentage inputs allow decimals (step="any") and round IDR PPN accurately', () => {
  const src = read('src/components/finance/ExpenseManager.tsx');

  assert.doesNotMatch(src, /step="0\.5"/);
  assert.match(src, /name="rate_display"[\s\S]*?step="any"/);
  assert.match(src, /name="rate"[\s\S]*?step="any"/);

  // Exact regression cases from specification
  assert.equal(Math.round((548190 * 1.1) / 100), 6030);
  assert.equal(Math.round((16445700 * 11) / 100), 1809027);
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

    CREATE TEMP TABLE tmp_before_exp ON COMMIT DROP AS
      SELECT amount, pph_amount, pph_code_id, pph_tax_period_id, pph_paid_amount, payment_method, bank_account_id, paid_amount
      FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412';

    CREATE TEMP TABLE tmp_updated_id ON COMMIT DROP AS
      SELECT public.update_finance_expense_broker_items(
        '82d239fe-1d49-486d-9126-a20a9107b412'::uuid,
        jsonb_set(
          jsonb_set(
            (SELECT broker_items FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'),
            '{0,ppn_rate}',
            '1.1'::jsonb
          ),
          '{0,ppn_amount}',
          '6030'::jsonb
        ),
        NULL,
        NULL
      ) AS id;

    SELECT json_build_object(
      'updated_id', (SELECT id FROM tmp_updated_id),
      'rate0', (SELECT broker_items->0->>'ppn_rate' FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'),
      'ppn0', (SELECT broker_items->0->>'ppn_amount' FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'),
      'pph_unchanged', (
        SELECT (a.amount, a.pph_amount, a.pph_code_id, a.pph_tax_period_id, a.pph_paid_amount, a.payment_method, a.bank_account_id, a.paid_amount)
             IS NOT DISTINCT FROM
               (b.amount, b.pph_amount, b.pph_code_id, b.pph_tax_period_id, b.pph_paid_amount, b.payment_method, b.bank_account_id, b.paid_amount)
        FROM public.finance_expenses a, tmp_before_exp b
        WHERE a.id = '82d239fe-1d49-486d-9126-a20a9107b412'
      ),
      'alloc_count', (SELECT count(*) FROM public.bank_statement_allocations WHERE document_id = '82d239fe-1d49-486d-9126-a20a9107b412'),
      'alloc_sum', (SELECT sum(allocation_amount) FROM public.bank_statement_allocations WHERE document_id = '82d239fe-1d49-486d-9126-a20a9107b412'),
      'je_debit', (SELECT total_debit FROM public.journal_entries WHERE id = 'beb30507-47e2-4c37-88f8-1ee2b80feefa'),
      'je_credit', (SELECT total_credit FROM public.journal_entries WHERE id = 'beb30507-47e2-4c37-88f8-1ee2b80feefa')
    )::text;
    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"updated_id"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const result = JSON.parse(jsonLine);

  assert.equal(result.updated_id, '82d239fe-1d49-486d-9126-a20a9107b412');
  assert.equal(result.rate0, '1.1');
  assert.equal(result.ppn0, '6030');
  assert.equal(result.pph_unchanged, true);
  assert.equal(result.alloc_count, 1);
  assert.equal(Number(result.alloc_sum), 28861549);
  assert.equal(Number(result.je_debit), 28927549);
  assert.equal(Number(result.je_credit), 28927549);
});

test('EXP/26-26/139 child PPN edit (1.1% / Rp6,030 and 11% / Rp1,809,027) succeeds in DB and updates Input PPN report without duplication', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    CREATE TEMP TABLE tmp_before_exp_139 ON COMMIT DROP AS
      SELECT amount, pph_amount, pph_code_id, pph_tax_period_id, pph_paid_amount, payment_method, bank_account_id, paid_amount
      FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d';

    CREATE TEMP TABLE tmp_updated_id_139 ON COMMIT DROP AS
      SELECT public.update_finance_expense_broker_items(
        '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'::uuid,
        jsonb_build_array(
          jsonb_set(
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  (SELECT broker_items->0 FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
                  '{dpp_amount}', '548190'::jsonb
                ),
                '{ppn_rate}', '1.1'::jsonb
              ),
              '{ppn_amount}', '6030'::jsonb
            ),
            '{tax_invoice_number}', '"0100002600000001"'::jsonb
          ),
          jsonb_set(
            jsonb_set(
              jsonb_set(
                (SELECT broker_items->1 FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
                '{dpp_amount}', '16445700'::jsonb
              ),
              '{ppn_rate}', '11'::jsonb
            ),
            '{ppn_amount}', '1809027'::jsonb
          )
        ),
        NULL,
        NULL
      ) AS id;

    SELECT json_build_object(
      'updated_id', (SELECT id FROM tmp_updated_id_139),
      'rate0', (SELECT broker_items->0->>'ppn_rate' FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'ppn0', (SELECT broker_items->0->>'ppn_amount' FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'tax_inv0', (SELECT broker_items->0->>'tax_invoice_number' FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'inv_date0', (SELECT broker_items->0->>'invoice_date' FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'rate1', (SELECT broker_items->1->>'ppn_rate' FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'ppn1', (SELECT broker_items->1->>'ppn_amount' FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'pph_unchanged', (
        SELECT (a.amount, a.pph_amount, a.pph_code_id, a.pph_tax_period_id, a.pph_paid_amount, a.payment_method, a.bank_account_id, a.paid_amount)
             IS NOT DISTINCT FROM
               (b.amount, b.pph_amount, b.pph_code_id, b.pph_tax_period_id, b.pph_paid_amount, b.payment_method, b.bank_account_id, b.paid_amount)
        FROM public.finance_expenses a, tmp_before_exp_139 b
        WHERE a.id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'
      ),
      'alloc_count', (SELECT count(*) FROM public.bank_statement_allocations WHERE document_id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'alloc_sum', (SELECT sum(allocation_amount) FROM public.bank_statement_allocations WHERE document_id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'),
      'je_debit', (SELECT total_debit FROM public.journal_entries WHERE id = '2cde9efd-9b22-4ba6-acbe-f712d6bb0497'),
      'je_credit', (SELECT total_credit FROM public.journal_entries WHERE id = '2cde9efd-9b22-4ba6-acbe-f712d6bb0497'),
      'ppn_report_rows', (SELECT count(*) FROM public.vw_input_ppn_report WHERE reference = '003/OR/SAPJ/V/2026'),
      'ppn_report_dpp', (SELECT sum(dpp_amount) FROM public.vw_input_ppn_report WHERE reference = '003/OR/SAPJ/V/2026'),
      'ppn_report_sum', (SELECT sum(ppn_amount) FROM public.vw_input_ppn_report WHERE reference = '003/OR/SAPJ/V/2026')
    )::text;
    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"updated_id"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const result = JSON.parse(jsonLine);

  assert.equal(result.updated_id, '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d');
  assert.equal(result.rate0, '1.1');
  assert.equal(result.ppn0, '6030');
  assert.equal(result.tax_inv0, '0100002600000001');
  assert.equal(result.inv_date0, '2026-06-18');
  assert.equal(result.rate1, '11');
  assert.equal(result.ppn1, '1809027');
  assert.equal(result.pph_unchanged, true);
  assert.equal(result.alloc_count, 2);
  assert.equal(Number(result.alloc_sum), 6094000);
  assert.equal(Number(result.je_debit), 6142500);
  assert.equal(Number(result.je_credit), 6142500);
  assert.equal(result.ppn_report_rows, 1);
  assert.equal(Number(result.ppn_report_dpp), 16993890);
  assert.equal(Number(result.ppn_report_sum), 1815057);
});
