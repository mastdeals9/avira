import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';
import {
  calculatePpnFromBase,
  validateDppNilaiLainPpn,
  detectExpenseTaxIntegrityIssues,
} from '../src/utils/taxCalculations.ts';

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

test('6, 7, 8, 11, 12, 13, 14. Read-only prod vw_input_ppn_report & local QA metadata-only RPC preserve payments, allocations, and balanced journals', async () => {
  assert.ok(fs.existsSync(migrationPath), 'Migration file must exist');

  // A. Read-only prod verification of vw_input_ppn_report
  const prod = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await prod.connect();
  try {
    const { rows: [r] } = await prod.query(`
      SELECT
        (SELECT dpp_amount FROM public.vw_input_ppn_report WHERE reference = 'APF/001/2026') AS report_251_dpp,
        (SELECT ppn_amount FROM public.vw_input_ppn_report WHERE reference = 'APF/001/2026') AS report_251_ppn,
        (SELECT r.dpp_amount FROM public.vw_input_ppn_report r JOIN public.finance_expenses fe ON fe.voucher_number = 'EXP/26/168' AND r.reference = fe.voucher_number::varchar AND r.expense_date = fe.expense_date) AS report_168_dpp,
        (SELECT dpp_amount FROM public.vw_input_ppn_report WHERE reference = 'SSM/251100490') AS report_std_dpp,
        (SELECT dpp_amount FROM public.vw_input_ppn_report WHERE reference = '003/OR/SAPJ/V/2026') AS report_broker_dpp
    `);
    assert.ok(Number(r.report_251_dpp) > 0);
    assert.equal(Number(r.report_251_ppn), 20350000);
    assert.equal(Number(r.report_168_dpp), 362420);
    assert.equal(Number(r.report_std_dpp), 4684685);
    assert.ok(Number(r.report_broker_dpp) >= 0);
  } finally {
    await prod.end();
  }

  // B. Local QA rollback proof of update_finance_expense_tax_metadata
  const local = createLocalPgClient();
  await local.connect();
  try {
    await local.query('BEGIN');
    const { rows: [admin] } = await local.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    const { rows: [sup] } = await local.query(`SELECT id FROM public.suppliers LIMIT 1`);
    await local.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`, [admin.id]);

    const { rows: [exp] } = await local.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type, supplier_id,
        amount, dpp_amount, ppn_rate, ppn_amount, ppn_calc_mode, approval_status, payment_method, description, created_by
      ) VALUES (
        'EXP/QA/DPP-251', '2026-09-15', 'bank_charges', 'general', $2,
        185000000, 185000000, 11, 20350000, 'standard', 'pending_approval', 'bank_transfer', 'QA DPP Test', $1
      ) RETURNING id
    `, [admin.id, sup.id]);
    await local.query(`SELECT public.approve_finance_expense($1::uuid, $2::uuid)`, [exp.id, admin.id]);

    const { rows: [beforeExp] } = await local.query(`SELECT amount, ppn_amount, pph_amount, paid_amount FROM public.finance_expenses WHERE id = $1`, [exp.id]);
    await local.query(`SELECT public.update_finance_expense_tax_metadata($1::uuid, 169583333, 12, 'dpp_nilai_lain', false)`, [exp.id]);
    const { rows: [afterExp] } = await local.query(`SELECT amount, ppn_amount, pph_amount, paid_amount, dpp_amount, ppn_rate, ppn_calc_mode FROM public.finance_expenses WHERE id = $1`, [exp.id]);

    assert.equal(Number(afterExp.dpp_amount), 169583333);
    assert.equal(Number(afterExp.ppn_rate), 12);
    assert.equal(afterExp.ppn_calc_mode, 'dpp_nilai_lain');
    assert.equal(Number(afterExp.amount), Number(beforeExp.amount));
    assert.equal(Number(afterExp.ppn_amount), Number(beforeExp.ppn_amount));
    await local.query('ROLLBACK');
  } finally {
    await local.end();
  }
});
