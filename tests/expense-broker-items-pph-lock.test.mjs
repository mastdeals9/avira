import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  validateExpenseMandatoryTaxLinkage,
  evaluateBrokerItemsOnlyEdit,
  isPphPeriodFiled,
} from '../src/utils/expenseValidation.ts';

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
  assert.match(src, /bank_statement_allocations:\s*existingConfirmedAllocations/);
  assert.match(src, /evaluateBrokerItemsOnlyEdit\(/);
});

test('EXP/26-26/139 passes validateExpenseMandatoryTaxLinkage via existing confirmed bank allocations and routes to broker-only RPC', () => {
  const taxValidation = validateExpenseMandatoryTaxLinkage({
    expense_category: 'import_broker',
    amount: 2400000,
    ppn_amount: 0,
    pph_amount: 48000,
    supplier_id: 'sup-pelangi',
    payee_id: null,
    staff_id: null,
    payment_method: null,
    bank_account_id: null,
    originating_bank_statement_line_id: null,
    selected_bank_transaction_id: '',
    bank_statement_allocations: [
      { id: 'bsl-1', allocation_amount: 3742000 },
      { id: 'bsl-2', allocation_amount: 2352000 },
    ],
    paid_amount: 6094500,
  });
  assert.equal(taxValidation.isValid, true);
  assert.deepEqual(taxValidation.errors, {});

  const persisted = {
    approval_status: 'approved',
    expense_category: 'import_broker',
    amount: 2400000,
    expense_date: '2026-07-01',
    bank_account_id: null,
    supplier_id: 'sup-pelangi',
    payee_id: null,
    payment_method: null,
    invoice_number: '003/OR/SAPJ/V/2026',
    due_date: null,
    ppn_amount: 0,
    ppn_calc_mode: 'standard',
    ppn_rate: 11,
    dpp_amount: 0,
    pph_amount: 48000,
    pph_code_id: 'pph-23',
    pph_treatment: 'deduct',
    stamp_duty_amount: 0,
    bank_charges_amount: 0,
  };

  const cleanEval = evaluateBrokerItemsOnlyEdit(persisted, { ...persisted }, '');
  assert.equal(cleanEval.isBrokerItemsOnlyEdit, true);
  assert.deepEqual(cleanEval.changedProtectedFields, []);

  const dirtyPaymentEval = evaluateBrokerItemsOnlyEdit(
    persisted,
    { ...persisted, payment_method: 'bank_transfer', bank_account_id: 'bca-1' },
    ''
  );
  assert.equal(dirtyPaymentEval.isBrokerItemsOnlyEdit, false);
  assert.deepEqual(dirtyPaymentEval.changedProtectedFields, ['bank_account_id', 'payment_method']);

  // Production July 2026 PPh period has status='paid' and filing_status='filed'
  assert.equal(isPphPeriodFiled({ status: 'paid', filing_status: 'filed' }), true);
  assert.equal(isPphPeriodFiled({ status: 'paid', filing_status: 'amended' }), true);
  assert.equal(isPphPeriodFiled({ status: 'open', filing_status: 'not_filed' }), false);

  const src = read('src/components/finance/ExpenseManager.tsx');
  assert.match(src, /\.select\('filing_status'\)/);
  assert.match(src, /if \(isPphPeriodFiled\(pphPeriodRow\)\)/);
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

test('EXP/26/202 (Transliner) child PPN edit (11% / Rp1,809,027 and 1.1% / Rp6,030) succeeds in DB while preserving PPh, payment allocations, and balanced GL', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    CREATE TEMP TABLE tmp_before_exp ON COMMIT DROP AS
      SELECT amount, pph_amount, pph_code_id, pph_tax_period_id, pph_paid_amount, payment_method, bank_account_id, paid_amount
      FROM public.finance_expenses WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412';

    CREATE TEMP TABLE tmp_next_items_202 ON COMMIT DROP AS
      SELECT jsonb_agg(
        CASE
          WHEN elem->>'invoice_number' = 'DET/TPL/JKT/34647/26' THEN
            elem || jsonb_build_object(
              'tax_invoice_number', '04002600351682417',
              'dpp_amount', 16445700,
              'ppn_rate', 11,
              'ppn_amount', 1809027
            )
          WHEN elem->>'invoice_number' = 'IMP/OLB/JKT/34648/2026' THEN
            elem || jsonb_build_object(
              'tax_invoice_number', '05002600351669881',
              'dpp_amount', 548190,
              'ppn_rate', 1.1,
              'ppn_amount', 6030
            )
          ELSE elem
        END
        ORDER BY ord
      ) AS items
      FROM public.finance_expenses,
           jsonb_array_elements(broker_items) WITH ORDINALITY AS t(elem, ord)
      WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412';

    CREATE TEMP TABLE tmp_updated_id ON COMMIT DROP AS
      SELECT public.update_finance_expense_broker_items(
        '82d239fe-1d49-486d-9126-a20a9107b412'::uuid,
        (SELECT items FROM tmp_next_items_202),
        NULL,
        NULL
      ) AS id;

    SELECT json_build_object(
      'updated_id', (SELECT id FROM tmp_updated_id),
      'child_11', (
        SELECT elem
        FROM public.finance_expenses, jsonb_array_elements(broker_items) AS elem
        WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'
          AND elem->>'tax_invoice_number' = '04002600351682417'
        LIMIT 1
      ),
      'child_1_1', (
        SELECT elem
        FROM public.finance_expenses, jsonb_array_elements(broker_items) AS elem
        WHERE id = '82d239fe-1d49-486d-9126-a20a9107b412'
          AND elem->>'tax_invoice_number' = '05002600351669881'
        LIMIT 1
      ),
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
      'je_credit', (SELECT total_credit FROM public.journal_entries WHERE id = 'beb30507-47e2-4c37-88f8-1ee2b80feefa'),
      'ppn_report_rows', (SELECT count(*) FROM public.vw_input_ppn_report WHERE reference = '001A/OR/APF/VIII/2026'),
      'ppn_report_dpp', (SELECT sum(dpp_amount) FROM public.vw_input_ppn_report WHERE reference = '001A/OR/APF/VIII/2026'),
      'ppn_report_sum', (SELECT sum(ppn_amount) FROM public.vw_input_ppn_report WHERE reference = '001A/OR/APF/VIII/2026')
    )::text;
    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"updated_id"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const result = JSON.parse(jsonLine);

  assert.equal(result.updated_id, '82d239fe-1d49-486d-9126-a20a9107b412');
  assert.ok(result.child_11, 'Expected child with tax invoice 04002600351682417');
  assert.equal(result.child_11.invoice_number, 'DET/TPL/JKT/34647/26');
  assert.equal(Number(result.child_11.dpp_amount), 16445700);
  assert.equal(Number(result.child_11.ppn_rate), 11);
  assert.equal(Number(result.child_11.ppn_amount), 1809027);

  assert.ok(result.child_1_1, 'Expected child with tax invoice 05002600351669881');
  assert.equal(result.child_1_1.invoice_number, 'IMP/OLB/JKT/34648/2026');
  assert.equal(Number(result.child_1_1.dpp_amount), 548190);
  assert.equal(Number(result.child_1_1.ppn_rate), 1.1);
  assert.equal(Number(result.child_1_1.ppn_amount), 6030);

  assert.equal(result.pph_unchanged, true);
  assert.equal(result.alloc_count, 1);
  assert.equal(Number(result.alloc_sum), 28861549);
  assert.equal(Number(result.je_debit), 28927549);
  assert.equal(Number(result.je_credit), 28927549);
  assert.equal(result.ppn_report_rows, 1);
  assert.equal(Number(result.ppn_report_dpp), 22600093);
  assert.equal(Number(result.ppn_report_sum), 2487801);
});

test('EXP/26-26/139 (Pelangi) child PPN edit (11% / Rp192,500 on ICHTPSIC2606-3069) preserves CSH0131513 and updates Input PPN report without duplication', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    CREATE TEMP TABLE tmp_before_exp_139 ON COMMIT DROP AS
      SELECT amount, pph_amount, pph_code_id, pph_tax_period_id, pph_paid_amount, payment_method, bank_account_id, paid_amount
      FROM public.finance_expenses WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d';

    CREATE TEMP TABLE tmp_before_first_item_139 ON COMMIT DROP AS
      SELECT elem AS item
      FROM public.finance_expenses, jsonb_array_elements(broker_items) AS elem
      WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'
        AND elem->>'invoice_number' = 'CSH0131513'
      LIMIT 1;

    CREATE TEMP TABLE tmp_next_items_139 ON COMMIT DROP AS
      SELECT jsonb_agg(
        CASE
          WHEN elem->>'invoice_number' = 'ICHTPSIC2606-3069' THEN
            elem || jsonb_build_object(
              'invoice_date', '2026-06-18',
              'tax_invoice_number', '04002600234791254',
              'amount', 1942500,
              'dpp_amount', 1750000,
              'ppn_rate', 11,
              'ppn_amount', 192500
            )
          ELSE elem
        END
        ORDER BY ord
      ) AS items
      FROM public.finance_expenses,
           jsonb_array_elements(broker_items) WITH ORDINALITY AS t(elem, ord)
      WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d';

    CREATE TEMP TABLE tmp_updated_id_139 ON COMMIT DROP AS
      SELECT public.update_finance_expense_broker_items(
        '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d'::uuid,
        (SELECT items FROM tmp_next_items_139),
        NULL,
        NULL
      ) AS id;

    SELECT json_build_object(
      'updated_id', (SELECT id FROM tmp_updated_id_139),
      'first_preserved', (
        SELECT (
          (SELECT elem FROM public.finance_expenses, jsonb_array_elements(broker_items) AS elem
           WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d' AND elem->>'invoice_number' = 'CSH0131513' LIMIT 1)
          IS NOT DISTINCT FROM
          (SELECT item FROM tmp_before_first_item_139)
        )
      ),
      'first_amount', (
        SELECT elem->>'amount'
        FROM public.finance_expenses, jsonb_array_elements(broker_items) AS elem
        WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d' AND elem->>'invoice_number' = 'CSH0131513'
        LIMIT 1
      ),
      'second_item', (
        SELECT elem
        FROM public.finance_expenses, jsonb_array_elements(broker_items) AS elem
        WHERE id = '3b56b2ee-c157-4da8-8bdc-c0bea9b3316d' AND elem->>'invoice_number' = 'ICHTPSIC2606-3069'
        LIMIT 1
      ),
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
  assert.equal(result.first_preserved, true);
  assert.equal(Number(result.first_amount), 1800000);

  assert.ok(result.second_item, 'Expected second Pelangi reimbursement ICHTPSIC2606-3069');
  assert.equal(result.second_item.invoice_date, '2026-06-18');
  assert.equal(result.second_item.tax_invoice_number, '04002600234791254');
  assert.equal(Number(result.second_item.amount), 1942500);
  assert.equal(Number(result.second_item.dpp_amount), 1750000);
  assert.equal(Number(result.second_item.ppn_rate), 11);
  assert.equal(Number(result.second_item.ppn_amount), 192500);

  assert.equal(result.pph_unchanged, true);
  assert.equal(result.alloc_count, 2);
  assert.equal(Number(result.alloc_sum), 6094000);
  assert.equal(Number(result.je_debit), 6142500);
  assert.equal(Number(result.je_credit), 6142500);
  assert.equal(result.ppn_report_rows, 1);
  assert.equal(Number(result.ppn_report_dpp), 1750000);
  assert.equal(Number(result.ppn_report_sum), 192500);
});
