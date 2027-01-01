import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { getLocalQaDbUrl } from './helpers/localQaDb.mjs';
import { isCapitalizableLandedCostCategory } from '../src/utils/landedCost.ts';
import {
  ELIGIBLE_RECLASSIFY_CATEGORY_SET,
  computeEstimatedCostTotals,
  getActualAccountingClassification,
  settleMatchingEstimate,
} from '../src/utils/estimatedLandedCost.ts';

const labelOf = (c) => ({
  staff_welfare: 'Staff Welfare',
  ppn_import: 'PPN Import',
  pph_import: 'PPh Import',
  office: 'Office',
}[c] || c);

test('staff_welfare stays globally non-capitalizable and ineligible for global toggle', () => {
  assert.equal(isCapitalizableLandedCostCategory('staff_welfare'), false);
  assert.equal(ELIGIBLE_RECLASSIFY_CATEGORY_SET.has('staff_welfare'), false);
  assert.equal(ELIGIBLE_RECLASSIFY_CATEGORY_SET.has('loading_import'), true);
});

test('actual accounting classification labels never mislabel non-5410 categories as P&L 5410', () => {
  const welfare = getActualAccountingClassification('staff_welfare', false, labelOf);
  assert.ok(!welfare.badge.includes('5410'), welfare.badge);
  assert.ok(welfare.badge.includes('Staff Welfare'), welfare.badge);

  const ppn = getActualAccountingClassification('ppn_import', false, labelOf);
  assert.ok(ppn.badge.includes('1150') && !ppn.badge.includes('5410'), ppn.badge);

  const pph = getActualAccountingClassification('pph_import', false, labelOf);
  assert.ok(pph.badge.includes('1155') && !pph.badge.includes('5410'), pph.badge);

  const bpom = getActualAccountingClassification('bpom_ski_fees', false, labelOf);
  assert.ok(bpom.badge.includes('5410'), bpom.badge);

  const office = getActualAccountingClassification('office', false, labelOf);
  assert.ok(!office.badge.includes('5410') && office.badge.includes('Office'), office.badge);
});

test('targeted estimate settlement settles ONLY matching estimate, supports partial settlement & excludes PIB', () => {
  const entries = [
    { id: 'e1', container_id: 'c1', entry_type: 'estimated_broker', label: 'Broker est', amount: 10_000_000, settled_amount: 0 },
    { id: 'e2', container_id: 'c1', entry_type: 'estimated_other', label: 'Port est', amount: 3_000_000, settled_amount: 0 },
    { id: 'e3', container_id: 'c1', entry_type: 'actual_other', label: 'Local cash', amount: 500_000, settled_amount: 0 },
  ];

  // Unapproved broker invoice settles nothing
  const pending = settleMatchingEstimate(entries, {
    id: 'exp-p', expense_category: 'import_broker', amount: 4_000_000, approval_status: 'pending',
  });
  assert.equal(pending.amountSettled, 0);

  // PIB customs duty is tracked separately and never settles estimates
  const pib = settleMatchingEstimate(entries, {
    id: 'exp-pib', expense_category: 'pib_import', amount: 15_000_000, approval_status: 'approved',
  });
  assert.equal(pib.matchedType, null);
  assert.equal(pib.amountSettled, 0);

  // Partial broker invoice settles ONLY estimated_broker (4M of 10M), leaving other estimates untouched
  const partial = settleMatchingEstimate(entries, {
    id: 'exp-1', voucher_number: 'EXP/TEST/001', expense_category: 'import_broker', amount: 4_000_000, approval_status: 'approved',
  });
  assert.equal(partial.matchedType, 'estimated_broker');
  assert.equal(partial.amountSettled, 4_000_000);
  const totals = computeEstimatedCostTotals(partial.updatedEntries);
  assert.equal(totals.estimatedBrokerOutstanding, 6_000_000);
  assert.equal(totals.estimatedOtherOutstanding, 3_000_000);
  assert.equal(totals.actualOtherTotal, 500_000);
  assert.equal(totals.settledEstimateTotal, 4_000_000);
});

test('DB ROLLBACK: controlled PC-QA-074 reclassification enforces Finance auth, reason, eligibility, audit & duplicate guard', () => {
  const localUrl = getLocalQaDbUrl();
  const sql = `
BEGIN;

DO $$
DECLARE
  v_coa_id uuid;
  v_ic_id uuid;
  v_book_id uuid;
  v_pc_id uuid;
  v_admin_uid uuid;
  v_sales_uid uuid;
  v_res jsonb;
  v_audit_cnt int;
  v_fake_exp_id uuid;
BEGIN
  SELECT id INTO v_admin_uid FROM public.user_profiles WHERE is_active = true AND role = 'admin' LIMIT 1;
  SELECT coa_account_id INTO v_coa_id FROM public.expense_categories WHERE coa_account_id IS NOT NULL LIMIT 1;

  INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
  VALUES
    ('staff_welfare', 'Staff Welfare', 'admin', 'exempt', v_coa_id, true, true),
    ('loading_import', 'Loading & Unloading (Import)', 'import', 'exempt', v_coa_id, true, true),
    ('other_import', 'Other Import Costs', 'import', 'exempt', v_coa_id, true, true)
  ON CONFLICT (category_key) DO NOTHING;

  SELECT id INTO v_book_id FROM public.petty_cash_books LIMIT 1;
  IF v_book_id IS NULL THEN
    INSERT INTO public.petty_cash_books (name, custodian_id, float_amount, current_balance, is_active)
    VALUES ('QA Book', v_admin_uid, 5000000, 5000000, true)
    RETURNING id INTO v_book_id;
  END IF;

  INSERT INTO public.import_containers (container_ref, import_date, import_invoice_value, exchange_rate)
  VALUES ('CONT-QA-074', '2026-11-10', 10000, 16000)
  RETURNING id INTO v_ic_id;

  INSERT INTO public.petty_cash_transactions (
    petty_cash_book_id, transaction_number, transaction_date, transaction_type,
    expense_category, amount, description, approval_status, import_container_id, created_by
  )
  VALUES (
    v_book_id, 'PC-QA-202611-074', '2026-11-15', 'expense',
    'staff_welfare', 50000, 'Coolie drink test', 'approved', v_ic_id, v_admin_uid
  )
  RETURNING id INTO v_pc_id;

  SELECT id INTO v_sales_uid FROM public.user_profiles WHERE is_active = true AND role = 'sales'
   AND NOT public.user_has_permission('module.finance', id) LIMIT 1;

  -- 1. Unauthorized sales user denied
  IF v_sales_uid IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_sales_uid, 'role', 'authenticated')::text, true);
    BEGIN
      PERFORM public.reclassify_import_petty_cash_cost(v_pc_id, 'loading_import', 'test', true);
      RAISE EXCEPTION 'Sales user should have been blocked';
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END IF;

  -- 2. Authorized admin checks
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_uid, 'role', 'authenticated')::text, true);

  -- Blank reason blocked
  BEGIN
    PERFORM public.reclassify_import_petty_cash_cost(v_pc_id, 'loading_import', '   ', true);
    RAISE EXCEPTION 'Blank reason should be blocked';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  -- Non-eligible category (staff_welfare) blocked
  BEGIN
    PERFORM public.reclassify_import_petty_cash_cost(v_pc_id, 'staff_welfare', 'keep welfare', true);
    RAISE EXCEPTION 'staff_welfare must not be eligible';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  -- Valid individual reclassification succeeds + writes audit log
  v_res := public.reclassify_import_petty_cash_cost(v_pc_id, 'loading_import', 'Coolie unloading drink directly for container', true);
  IF (v_res->>'ok')::boolean IS NOT TRUE OR (v_res->>'new_category') <> 'loading_import' THEN
    RAISE EXCEPTION 'Unexpected reclassify result: %', v_res;
  END IF;

  SELECT COUNT(*) INTO v_audit_cnt FROM public.cost_classification_audit_log WHERE source_id = v_pc_id AND previous_category = 'staff_welfare' AND new_category = 'loading_import';
  IF v_audit_cnt <> 1 THEN
    RAISE EXCEPTION 'Expected 1 audit record, got %', v_audit_cnt;
  END IF;

  -- Duplicate guard when finance_expense_id is linked
  SELECT id INTO v_fake_exp_id FROM public.finance_expenses LIMIT 1;
  IF v_fake_exp_id IS NOT NULL THEN
    UPDATE public.petty_cash_transactions SET finance_expense_id = v_fake_exp_id WHERE id = v_pc_id;
    BEGIN
      PERFORM public.reclassify_import_petty_cash_cost(v_pc_id, 'other_import', 'should block dup', true);
      RAISE EXCEPTION 'Linked petty cash duplicate guard should have fired';
    EXCEPTION WHEN unique_violation THEN
      NULL;
    END;
  END IF;
END $$;
ROLLBACK;
`;
  try {
    execFileSync('psql', [localUrl, '-v', 'ON_ERROR_STOP=1'], { input: sql, stdio: 'pipe' });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr) : '';
    throw new Error(`psql ROLLBACK test failed:\n${stderr.slice(0, 1200)}`);
  }
});
