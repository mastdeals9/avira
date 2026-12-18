import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  resolveExpenseSupplierId,
  validateExpenseMandatoryTaxLinkage,
} from '../src/utils/expenseValidation.ts';
import { getCategoryFieldRules } from '../src/components/finance/categoryFieldRules.ts';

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

const TELKOM_SUPPLIER_ID = '03c395ba-99a8-4b18-83a2-5a913667e9a3';
const PLN_SUPPLIER_ID = '21cec90f-5a2a-415b-8562-fa65a54c647e';

test('1. Telkom Internet & Phone with PPN (and Outstanding/Pay Later) resolve supplier_id and pass tax linkage validation', () => {
  const rules = getCategoryFieldRules('internet_phone');
  assert.equal(rules.utility, 'show');
  assert.equal(rules.supplier, 'hide');

  // Even though rules.supplier === 'hide', utilitySupplierId resolves to Telkom supplier_id
  const supplierId = resolveExpenseSupplierId({
    isUtilityCategory: rules.utility === 'show',
    hideSupplierField: rules.supplier === 'hide',
    isPibExpense: false,
    showPayeeField: rules.payee === 'show',
    isIndividualProvider: false,
    utilitySupplierId: TELKOM_SUPPLIER_ID,
    formSupplierId: null,
  });
  assert.equal(supplierId, TELKOM_SUPPLIER_ID);

  // Outstanding / Pay Later with PPN must pass without requiring bank payment details
  const outstandingValidation = validateExpenseMandatoryTaxLinkage({
    expense_category: 'internet_phone',
    amount: 365000,
    ppn_amount: 40150,
    pph_amount: 0,
    supplier_id: supplierId,
    payee_id: null,
    staff_id: null,
    payment_method: 'outstanding',
    bank_account_id: null,
  });
  assert.equal(outstandingValidation.isValid, true);

  // Bank transfer with PPN & bank account passes
  const paidValidation = validateExpenseMandatoryTaxLinkage({
    expense_category: 'internet_phone',
    amount: 365000,
    ppn_amount: 40150,
    pph_amount: 0,
    supplier_id: supplierId,
    payee_id: null,
    staff_id: null,
    payment_method: 'bank_transfer',
    bank_account_id: 'bca-idr-1',
  });
  assert.equal(paidValidation.isValid, true);
});

test('2. PLN Electricity, PAM Water (no linked supplier), utility without PPN, and utility switching', () => {
  // PLN Electricity
  const plnSupplierId = resolveExpenseSupplierId({
    isUtilityCategory: true,
    hideSupplierField: true,
    isPibExpense: false,
    showPayeeField: false,
    isIndividualProvider: false,
    utilitySupplierId: PLN_SUPPLIER_ID,
    formSupplierId: null,
  });
  assert.equal(plnSupplierId, PLN_SUPPLIER_ID);

  // PAM Water with no linked supplier and no manual supplier -> null, passes without PPN/PPh
  const pamSupplierId = resolveExpenseSupplierId({
    isUtilityCategory: true,
    hideSupplierField: true,
    isPibExpense: false,
    showPayeeField: false,
    isIndividualProvider: false,
    utilitySupplierId: null,
    formSupplierId: null,
  });
  assert.equal(pamSupplierId, null);
  const pamNoTax = validateExpenseMandatoryTaxLinkage({
    expense_category: 'water',
    amount: 250000,
    ppn_amount: 0,
    pph_amount: 0,
    supplier_id: pamSupplierId,
    payment_method: 'outstanding',
  });
  assert.equal(pamNoTax.isValid, true);

  // PAM Water with manual supplier fallback -> preserves manual supplier
  const pamManualSupplierId = resolveExpenseSupplierId({
    isUtilityCategory: true,
    hideSupplierField: true,
    isPibExpense: false,
    showPayeeField: false,
    isIndividualProvider: false,
    utilitySupplierId: null,
    formSupplierId: 'manual-sup-1',
  });
  assert.equal(pamManualSupplierId, 'manual-sup-1');

  // ExpenseManager.tsx uses resolveExpenseSupplierId for both validation and payload
  const src = read('src/components/finance/ExpenseManager.tsx');
  const matches = src.match(/resolveExpenseSupplierId\(/g) || [];
  assert.equal(matches.length, 2);
});

test('3. DB integration (ROLLBACK): Telkom Internet, Telkom Phone, PLN, and PAM Water save with exact finance_utility_master.supplier_id', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    CREATE TEMP TABLE tmp_utl_results (
      label text,
      expected_supplier_id uuid,
      saved_supplier_id uuid
    ) ON COMMIT DROP;

    -- 1. Telkom Internet with PPN (Outstanding)
    WITH ins AS (
      INSERT INTO public.finance_expenses (
        voucher_number, expense_category, amount, ppn_amount, ppn_rate, ppn_calc_mode,
        expense_date, description, supplier_id, payment_method
      )
      SELECT
        'EXP/TEST/UTL-1', 'internet_phone', 365000, 40150, 11, 'standard',
        '2026-12-18', '[PT. TELKOM INDONESIA (PERSERO) · Dec 2026] Internet bill', u.supplier_id, NULL
      FROM public.finance_utility_master u
      WHERE u.id = '56f84fe6-160a-4209-87d6-b0e057ff559f'
      RETURNING supplier_id
    )
    INSERT INTO tmp_utl_results
    SELECT 'telkom_internet', u.supplier_id, ins.supplier_id
    FROM public.finance_utility_master u, ins
    WHERE u.id = '56f84fe6-160a-4209-87d6-b0e057ff559f';

    -- 2. Telkom Phone with PPN (Outstanding)
    WITH ins AS (
      INSERT INTO public.finance_expenses (
        voucher_number, expense_category, amount, ppn_amount, ppn_rate, ppn_calc_mode,
        expense_date, description, supplier_id, payment_method
      )
      SELECT
        'EXP/TEST/UTL-2', 'internet_phone', 150000, 16500, 11, 'standard',
        '2026-12-18', '[PT. TELKOM INDONESIA (PERSERO) · Dec 2026] Phone bill', u.supplier_id, NULL
      FROM public.finance_utility_master u
      WHERE u.id = '0df73ac6-9e92-420c-9dc1-554cddac266c'
      RETURNING supplier_id
    )
    INSERT INTO tmp_utl_results
    SELECT 'telkom_phone', u.supplier_id, ins.supplier_id
    FROM public.finance_utility_master u, ins
    WHERE u.id = '0df73ac6-9e92-420c-9dc1-554cddac266c';

    -- 3. PLN Electricity
    WITH ins AS (
      INSERT INTO public.finance_expenses (
        voucher_number, expense_category, amount, ppn_amount,
        expense_date, description, supplier_id, payment_method
      )
      SELECT
        'EXP/TEST/UTL-3', 'electricity', 1000000, 0,
        '2026-12-18', '[PT PLN (Persero) · Dec 2026] Electricity bill', u.supplier_id, NULL
      FROM public.finance_utility_master u
      WHERE u.id = '7e937858-0654-4d56-ade6-6156c958ee9a'
      RETURNING supplier_id
    )
    INSERT INTO tmp_utl_results
    SELECT 'pln_electricity', u.supplier_id, ins.supplier_id
    FROM public.finance_utility_master u, ins
    WHERE u.id = '7e937858-0654-4d56-ade6-6156c958ee9a';

    -- 4. PAM Water (no linked supplier, no PPN/PPh)
    WITH ins AS (
      INSERT INTO public.finance_expenses (
        voucher_number, expense_category, amount, ppn_amount,
        expense_date, description, supplier_id, payment_method
      )
      SELECT
        'EXP/TEST/UTL-4', 'water', 250000, 0,
        '2026-12-18', '[PT. PAM JAYA · Dec 2026] Water bill', u.supplier_id, NULL
      FROM public.finance_utility_master u
      WHERE u.id = '8c678a83-a967-476b-9e59-2db54d2ef1de'
      RETURNING supplier_id
    )
    INSERT INTO tmp_utl_results
    SELECT 'pam_water', u.supplier_id, ins.supplier_id
    FROM public.finance_utility_master u, ins
    WHERE u.id = '8c678a83-a967-476b-9e59-2db54d2ef1de';

    SELECT json_agg(row_to_json(t))::text FROM tmp_utl_results t;
    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.startsWith('['));
  assert.ok(jsonLine, `Expected JSON array from psql, got: ${out}`);
  const rows = JSON.parse(jsonLine);

  assert.equal(rows.length, 4);
  for (const r of rows) {
    assert.equal(r.saved_supplier_id, r.expected_supplier_id, `Mismatch for ${r.label}`);
  }
  const telkomNet = rows.find((r) => r.label === 'telkom_internet');
  const telkomPhone = rows.find((r) => r.label === 'telkom_phone');
  assert.equal(telkomNet.saved_supplier_id, TELKOM_SUPPLIER_ID);
  assert.equal(telkomPhone.saved_supplier_id, TELKOM_SUPPLIER_ID);
});

test('4. Acceptance test (screenshot values): Telkom Internet 405,150 + PPN 44,567 + Bank Charges 3,000 + Outstanding IDR passes both validation layers and persists in DB', { skip: !getDbUrl() }, () => {
  const resolvedSupplierId = resolveExpenseSupplierId({
    isUtilityCategory: true,
    hideSupplierField: true,
    isPibExpense: false,
    showPayeeField: false,
    isIndividualProvider: false,
    utilitySupplierId: TELKOM_SUPPLIER_ID,
    formSupplierId: TELKOM_SUPPLIER_ID,
  });
  assert.equal(resolvedSupplierId, TELKOM_SUPPLIER_ID);

  // Layer 1: ExpenseManager pre-save validation
  const layer1 = validateExpenseMandatoryTaxLinkage({
    expense_category: 'internet_phone',
    amount: 405150,
    ppn_amount: 44567,
    pph_amount: 0,
    supplier_id: resolvedSupplierId,
    payee_id: null,
    staff_id: null,
    payment_method: null,
    bank_account_id: null,
  });
  assert.equal(layer1.isValid, true);

  // Layer 2: saveFinanceExpense final payload validation
  const finalPayload = {
    expense_category: 'internet_phone',
    amount: 405150,
    ppn_amount: 44567,
    pph_amount: 0,
    bank_charges_amount: 3000,
    currency_code: 'IDR',
    supplier_id: resolvedSupplierId,
    payee_id: null,
    staff_id: null,
    payment_method: null,
    bank_account_id: null,
  };
  const layer2 = validateExpenseMandatoryTaxLinkage(finalPayload);
  assert.equal(layer2.isValid, true);

  // DB persistence verification inside ROLLBACK
  const dbUrl = getDbUrl();
  const sql = `
    BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    WITH ins AS (
      INSERT INTO public.finance_expenses (
        voucher_number, expense_category, amount, ppn_amount, ppn_rate, ppn_calc_mode,
        bank_charges_amount, currency_code, transaction_currency,
        expense_date, description, supplier_id, payment_method
      )
      SELECT
        'EXP/TEST/UTL-ACCEPT', 'internet_phone', 405150, 44567, 11, 'standard',
        3000, 'IDR', 'IDR',
        '2026-12-18', '[PT. TELKOM INDONESIA (PERSERO) · Dec 2026] Acceptance test', u.supplier_id, NULL
      FROM public.finance_utility_master u
      WHERE u.id = '56f84fe6-160a-4209-87d6-b0e057ff559f'
      RETURNING id, supplier_id, amount, ppn_amount, bank_charges_amount, currency_code, payment_method
    )
    SELECT row_to_json(ins)::text FROM ins;
    ROLLBACK;
  `;
  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"supplier_id"'));
  assert.ok(jsonLine, `Expected JSON row from psql, got: ${out}`);
  const row = JSON.parse(jsonLine);

  assert.equal(row.supplier_id, TELKOM_SUPPLIER_ID);
  assert.equal(Number(row.amount), 405150);
  assert.equal(Number(row.ppn_amount), 44567);
  assert.equal(Number(row.bank_charges_amount), 3000);
  assert.equal(row.currency_code, 'IDR');
  assert.equal(row.payment_method, null);
});
