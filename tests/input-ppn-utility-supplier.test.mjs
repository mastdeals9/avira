import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';
import { resolveExpenseSupplierId } from '../src/utils/expenseValidation.ts';

test('1. ExpenseManager & TaxReportsPanel structural guards: utility supplier_id persisted, PIB clears supplier, TaxReportsPanel flags missing supplier', () => {
  const expSrc = fs.readFileSync('src/components/finance/ExpenseManager.tsx', 'utf8');
  assert.match(expSrc, /resolveExpenseSupplierId\(\{[\s\S]*isUtilityCategory:\s*rules\.utility === 'show'[\s\S]*utilitySupplierId:\s*selectedUtilityRecord\?\.supplier_id \|\| null/);

  assert.equal(
    resolveExpenseSupplierId({
      isUtilityCategory: true,
      hideSupplierField: true,
      isPibExpense: false,
      showPayeeField: false,
      isIndividualProvider: false,
      utilitySupplierId: 'sup-telkom',
      formSupplierId: 'sup-other',
    }),
    'sup-telkom'
  );
  assert.equal(
    resolveExpenseSupplierId({
      isUtilityCategory: false,
      hideSupplierField: false,
      isPibExpense: true,
      showPayeeField: false,
      isIndividualProvider: false,
      utilitySupplierId: null,
      formSupplierId: 'sup-other',
    }),
    null
  );

  const taxSrc = fs.readFileSync('src/components/finance/tax/TaxReportsPanel.tsx', 'utf8');
  assert.match(taxSrc, /Missing Statutory Payee \/ Supplier \(PIB Import\)/);
  assert.match(taxSrc, /Missing Supplier Relationship/);
  assert.match(taxSrc, /'Supplier NPWP'/);
});

test('2A. Production read-only: 19 Telkom expenses resolved in vw_input_ppn_report, PLN/PAM not falsely mapped, PIBs independent', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // A. Telkom supplier & utility master links
    const { rows: [telkom] } = await client.query(`
      SELECT id, company_name, npwp FROM public.suppliers
      WHERE company_name = 'PT. TELKOM INDONESIA (PERSERO)'
    `);
    assert.ok(telkom);
    assert.equal(telkom.npwp, null);

    const { rows: telkomUtils } = await client.query(`
      SELECT id, utility_type, supplier_id
      FROM public.finance_utility_master
      WHERE provider_name = 'PT. TELKOM INDONESIA (PERSERO)'
    `);
    assert.equal(telkomUtils.length, 2);
    assert.ok(telkomUtils.every((u) => u.supplier_id === telkom.id));

    // B. PLN and PAM Jaya must NOT be mapped to "PLN - Water"
    const { rows: otherUtils } = await client.query(`
      SELECT um.provider_name, um.supplier_id, s.company_name
      FROM public.finance_utility_master um
      LEFT JOIN public.suppliers s ON s.id = um.supplier_id
      WHERE um.provider_name IN ('PT PLN (Persero)', 'PT. PAM JAYA')
    `);
    assert.equal(otherUtils.length, 2);
    assert.ok(otherUtils.every((u) => u.company_name !== 'PLN - Water'));

    // C. All 19 historical Telkom vouchers (including EXP/26/139 & EXP/26/318) have supplier_id = telkom.id
    const telkomVouchers = [
      'EXP/26/023', 'EXP/26/024', 'EXP/26/097', 'EXP/26/098', 'EXP/26/139',
      'EXP/26/140', 'EXP/26/168', 'EXP/26/169', 'EXP/26-26/020', 'EXP/26-26/021',
      'EXP/26-26/055', 'EXP/26-26/056', 'EXP/26-26/103', 'EXP/26-26/104',
      'EXP/26/233', 'EXP/26/234', 'EXP/26/261', 'EXP/26/262', 'EXP/26/318',
    ];
    const { rows: telkomExps } = await client.query(`
      SELECT voucher_number, supplier_id FROM public.finance_expenses
      WHERE voucher_number = ANY($1::text[])
    `, [telkomVouchers]);
    assert.equal(telkomExps.length, 19);
    assert.ok(telkomExps.every((e) => e.supplier_id === telkom.id));

    // D. vw_input_ppn_report rows with supplier = '-' / NULL are exclusively PIB Import rows (including EXP/26/221 and EXP/26/392)
    const { rows: nullInView } = await client.query(`
      SELECT document_type, reference, supplier
      FROM public.vw_input_ppn_report
      WHERE supplier = '-' OR supplier IS NULL
      ORDER BY reference
    `);
    assert.ok(nullInView.length >= 2);
    assert.ok(nullInView.every((r) => r.document_type === 'PIB Import'));
    const refs = new Set(nullInView.map((r) => r.reference));
    assert.ok(refs.has('EXP/26/221'));
    assert.ok(refs.has('EXP/26/392'));
  } finally {
    await client.end();
  }
});

test('2B. Local QA rollback-safe: create -> edit -> change utility supplier lifecycle', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [adminProfile] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    if (adminProfile) {
      await client.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`,
        [adminProfile.id]
      );
    }

    let { rows: sups } = await client.query(`SELECT id FROM public.suppliers LIMIT 2`);
    if (sups.length < 2) {
      const { rows: [newSup] } = await client.query(`
        INSERT INTO public.suppliers (company_name, supplier_type)
        VALUES ('QA Synthetic Utility Supplier', 'local')
        RETURNING id
      `);
      sups = [...sups, newSup];
    }
    assert.ok(sups.length >= 2, 'Local QA must have at least 2 suppliers');
    const [telkom, otherSup] = sups;

    const { rows: [createdExp] } = await client.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type,
        amount, dpp_amount, ppn_amount, supplier_id, payment_method, approval_status, description
      ) VALUES (
        'EXP/TEST/TELKOM-999', '2026-11-29', 'internet_phone', 'general',
        365000, 365000, 40150, $1, NULL, 'pending_approval', '[PT. TELKOM INDONESIA (PERSERO)] Test internet'
      )
      RETURNING id, supplier_id
    `, [telkom.id]);
    assert.equal(createdExp.supplier_id, telkom.id);

    // Edit description only -> supplier_id remains telkom.id
    const { rows: [editedExp] } = await client.query(`
      UPDATE public.finance_expenses
         SET description = '[PT. TELKOM INDONESIA (PERSERO)] Test internet edited'
       WHERE id = $1
      RETURNING supplier_id
    `, [createdExp.id]);
    assert.equal(editedExp.supplier_id, telkom.id);

    // Change utility supplier -> updates supplier_id cleanly
    const { rows: [changedExp] } = await client.query(`
      UPDATE public.finance_expenses
         SET supplier_id = $2
       WHERE id = $1
      RETURNING supplier_id
    `, [createdExp.id, otherSup.id]);
    assert.equal(changedExp.supplier_id, otherSup.id);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
