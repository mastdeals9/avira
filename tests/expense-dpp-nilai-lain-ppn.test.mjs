import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  calculatePpnFromBase,
  validateDppNilaiLainPpn,
  detectExpenseTaxIntegrityIssues,
} from '../src/utils/taxCalculations.ts';

function getDbUrl() {
  if (process.env.SUPABASE_DB_URL) return process.env.SUPABASE_DB_URL;
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    const match = content.match(/^SUPABASE_DB_URL=(.+)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const expenseManagerPath = path.resolve(process.cwd(), 'src/components/finance/ExpenseManager.tsx');
const migrationPath = path.resolve(
  process.cwd(),
  'supabase/migrations/20261217130000_dpp_nilai_lain_input_ppn_and_metadata_rpc.sql'
);

test('1. Standard PPN calculation remains unchanged', () => {
  assert.equal(calculatePpnFromBase(1000000, 11), 110000);
  assert.equal(calculatePpnFromBase(185000000, 11), 20350000);
  const res = validateDppNilaiLainPpn({
    amount: 1000000,
    ppn_rate: 11,
    ppn_amount: 110000,
    ppn_calc_mode: 'standard',
  });
  assert.equal(res.isValid, true);
  assert.equal(res.expectedPpn, 110000);
});

test('2 & 3. DPP Nilai Lain uses explicit DPP and supports rates different from standard 11% (e.g. 12% on EXP/26/251)', () => {
  const res = validateDppNilaiLainPpn({
    amount: 185000000,
    dpp_amount: 169583333,
    ppn_rate: 12,
    ppn_amount: 20350000,
    ppn_calc_mode: 'dpp_nilai_lain',
    ppn_manual_override: false,
  });
  assert.equal(res.isValid, true);
  assert.equal(res.expectedPpn, 20350000);
  assert.equal(res.isWithinTolerance, true);

  const src = fs.readFileSync(expenseManagerPath, 'utf8');
  // Explicit PPN Rate selector rendered in DPP Nilai Lain mode
  assert.match(src, /label="PPN Rate %"/);
  // Switching to dpp_nilai_lain does NOT silently default dpp_amount to prev.amount
  assert.doesNotMatch(src, /mode === 'dpp_nilai_lain'[\s\S]{0,120}prev\.dpp_amount \|\| prev\.amount/);
});

test('4. Manual PPN override is preserved in validation and ExpenseManager', () => {
  const res = validateDppNilaiLainPpn({
    amount: 185000000,
    dpp_amount: 169583333,
    ppn_rate: 12,
    ppn_amount: 20350500,
    ppn_calc_mode: 'dpp_nilai_lain',
    ppn_manual_override: true,
  });
  assert.equal(res.isValid, true);
  assert.equal(res.isManualOverrideConfirmed, true);

  const unconfirmed = validateDppNilaiLainPpn({
    amount: 185000000,
    dpp_amount: 169583333,
    ppn_rate: 12,
    ppn_amount: 20350500,
    ppn_calc_mode: 'dpp_nilai_lain',
    ppn_manual_override: false,
  });
  assert.equal(unconfirmed.isValid, false);
  assert.match(unconfirmed.errors[0], /Confirm manual Faktur Pajak override/);
});

test('5. Editing and reopening an expense retains DPP, rate, mode, and routes metadata-only edits safely', () => {
  const src = fs.readFileSync(expenseManagerPath, 'utf8');
  assert.match(src, /dpp_amount:\s*expense\.dpp_amount \?\? 0/);
  assert.match(src, /ppn_rate:\s*expense\.ppn_rate \?\? 11/);
  assert.match(src, /ppn_calc_mode:\s*\(expense\.ppn_calc_mode \?\?/);
  assert.match(src, /update_finance_expense_tax_metadata/);
});

test('9 & 10. Tax-data integrity safeguard detects missing DPP Nilai Lain, DPP/PPN mismatch, report DPP mismatch, and missing supplier info', () => {
  const issues = detectExpenseTaxIntegrityIssues(
    [
      {
        id: 'e1',
        voucher_number: 'EXP/TEST/001',
        invoice_number: 'INV-001',
        expense_date: '2026-09-15',
        expense_category: 'warehouse_rent',
        approval_status: 'approved',
        amount: 1000000,
        dpp_amount: 0,
        ppn_rate: 12,
        ppn_amount: 120000,
        ppn_calc_mode: 'dpp_nilai_lain',
        supplier_id: 's1',
        supplier_name: 'PT Test',
        supplier_npwp: '0123456789012345',
      },
      {
        id: 'e2',
        voucher_number: 'EXP/TEST/002',
        invoice_number: 'INV-002',
        expense_date: '2026-09-16',
        expense_category: 'warehouse_rent',
        approval_status: 'approved',
        amount: 1000000,
        dpp_amount: 900000,
        ppn_rate: 12,
        ppn_amount: 150000,
        ppn_calc_mode: 'dpp_nilai_lain',
        ppn_manual_override: false,
        supplier_id: 's2',
        supplier_name: 'PT Mismatch',
        supplier_npwp: '0123456789012345',
      },
      {
        id: 'e3',
        voucher_number: 'EXP/TEST/003',
        invoice_number: 'INV-003',
        expense_date: '2026-09-17',
        expense_category: 'office_admin',
        approval_status: 'approved',
        amount: 1000000,
        dpp_amount: 1000000,
        ppn_rate: 11,
        ppn_amount: 110000,
        ppn_calc_mode: 'standard',
        supplier_id: null,
        supplier_name: null,
        supplier_npwp: null,
      },
    ],
    [
      {
        reference: 'INV-002',
        expense_date: '2026-09-16',
        supplier: 'PT Mismatch',
        supplier_npwp: '0123456789012345',
        dpp_amount: 1000000,
        ppn_amount: 150000,
      },
    ]
  );

  const types = issues.map((i) => `${i.voucher_number}:${i.error_type}`);
  assert.ok(types.includes('EXP/TEST/001:MISSING_DPP_NILAI_LAIN'));
  assert.ok(types.includes('EXP/TEST/002:DPP_PPN_MISMATCH'));
  assert.ok(types.includes('EXP/TEST/002:REPORT_DPP_MISMATCH'));
  assert.ok(types.includes('EXP/TEST/003:MISSING_SUPPLIER_OR_TAX_INFO'));
});

test('6, 7, 8, 11, 12, 13, 14. DB integration: vw_input_ppn_report & metadata-only RPC preserve payments, allocations, and balanced journals', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  assert.ok(fs.existsSync(migrationPath), 'Migration file must exist');

  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    CREATE TEMP TABLE tmp_before_251 ON COMMIT DROP AS
      SELECT amount, ppn_amount, pph_amount, paid_amount, payment_method, bank_account_id, supplier_id, approval_status
      FROM public.finance_expenses WHERE id = '051bfd46-784d-4686-b047-98a6cdf8b7f1';

    CREATE TEMP TABLE tmp_before_je_251 ON COMMIT DROP AS
      SELECT count(*) AS cnt, sum(total_debit) AS dr, sum(total_credit) AS cr
      FROM public.journal_entries
      WHERE reference_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1'
        AND is_posted = true AND NOT COALESCE(is_reversed, false);

    CREATE TEMP TABLE tmp_before_alloc_251 ON COMMIT DROP AS
      SELECT count(*) AS cnt, sum(allocation_amount) AS amt
      FROM public.bank_statement_allocations
      WHERE document_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1';

    CREATE TEMP TABLE tmp_rpc_res ON COMMIT DROP AS
      SELECT public.update_finance_expense_tax_metadata(
        '051bfd46-784d-4686-b047-98a6cdf8b7f1'::uuid,
        169583333,
        12,
        'dpp_nilai_lain',
        false
      ) AS id;

    SELECT json_build_object(
      'rpc_id', (SELECT id FROM tmp_rpc_res),
      'exp_251_dpp', (SELECT dpp_amount FROM public.finance_expenses WHERE id = '051bfd46-784d-4686-b047-98a6cdf8b7f1'),
      'exp_251_rate', (SELECT ppn_rate FROM public.finance_expenses WHERE id = '051bfd46-784d-4686-b047-98a6cdf8b7f1'),
      'exp_251_mode', (SELECT ppn_calc_mode FROM public.finance_expenses WHERE id = '051bfd46-784d-4686-b047-98a6cdf8b7f1'),
      'protected_unchanged', (
        SELECT (a.amount, a.ppn_amount, a.pph_amount, a.paid_amount, a.payment_method, a.bank_account_id, a.supplier_id, a.approval_status)
             IS NOT DISTINCT FROM
               (b.amount, b.ppn_amount, b.pph_amount, b.paid_amount, b.payment_method, b.bank_account_id, b.supplier_id, b.approval_status)
        FROM public.finance_expenses a, tmp_before_251 b
        WHERE a.id = '051bfd46-784d-4686-b047-98a6cdf8b7f1'
      ),
      'je_unchanged', (
        SELECT (SELECT count(*) FROM public.journal_entries WHERE reference_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1' AND is_posted = true AND NOT COALESCE(is_reversed, false)) = (SELECT cnt FROM tmp_before_je_251)
           AND (SELECT sum(total_debit) FROM public.journal_entries WHERE reference_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1' AND is_posted = true AND NOT COALESCE(is_reversed, false)) = (SELECT dr FROM tmp_before_je_251)
           AND (SELECT sum(total_credit) FROM public.journal_entries WHERE reference_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1' AND is_posted = true AND NOT COALESCE(is_reversed, false)) = (SELECT cr FROM tmp_before_je_251)
      ),
      'alloc_unchanged', (
        SELECT (SELECT count(*) FROM public.bank_statement_allocations WHERE document_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1') = (SELECT cnt FROM tmp_before_alloc_251)
           AND (SELECT sum(allocation_amount) FROM public.bank_statement_allocations WHERE document_id = '051bfd46-784d-4686-b047-98a6cdf8b7f1') = (SELECT amt FROM tmp_before_alloc_251)
      ),
      'report_251_dpp', (SELECT dpp_amount FROM public.vw_input_ppn_report WHERE reference = 'APF/001/2026'),
      'report_251_ppn', (SELECT ppn_amount FROM public.vw_input_ppn_report WHERE reference = 'APF/001/2026'),
      'report_168_dpp', (SELECT r.dpp_amount FROM public.vw_input_ppn_report r JOIN public.finance_expenses fe ON fe.voucher_number = 'EXP/26/168' AND r.reference = fe.voucher_number::varchar AND r.expense_date = fe.expense_date),
      'report_std_dpp', (SELECT dpp_amount FROM public.vw_input_ppn_report WHERE reference = 'SSM/251100490'),
      'report_broker_dpp', (SELECT dpp_amount FROM public.vw_input_ppn_report WHERE reference = '003/OR/SAPJ/V/2026')
    )::text;
    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"rpc_id"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const result = JSON.parse(jsonLine);

  assert.equal(result.rpc_id, '051bfd46-784d-4686-b047-98a6cdf8b7f1');
  assert.equal(Number(result.exp_251_dpp), 169583333);
  assert.equal(Number(result.exp_251_rate), 12);
  assert.equal(result.exp_251_mode, 'dpp_nilai_lain');
  assert.equal(result.protected_unchanged, true);
  assert.equal(result.je_unchanged, true);
  assert.equal(result.alloc_unchanged, true);
  assert.equal(Number(result.report_251_dpp), 169583333);
  assert.equal(Number(result.report_251_ppn), 20350000);
  assert.equal(Number(result.report_168_dpp), 362420);
  assert.equal(Number(result.report_std_dpp), 4684685);
  assert.equal(Number(result.report_broker_dpp), 0);
});
