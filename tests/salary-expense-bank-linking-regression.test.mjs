import test from 'node:test';
import assert from 'node:assert/strict';
import { getQaFnDef } from './helpers/localQaDb.mjs';
import { calculateCanonicalCashPayable, calculateExpenseTotals } from '../src/utils/taxCalculations.ts';

test('salary expense with advance and PPh computes exact canonical cash payable', () => {
  const salaryExpense = {
    expense_category: 'salary',
    amount: 5_000_000,
    ppn_amount: 0,
    pph_amount: 250_000,
    stamp_duty_amount: 0,
    bank_charges_amount: 2_500,
  };
  const totals = calculateExpenseTotals(salaryExpense);
  assert.equal(totals.amount, 5_000_000);
  assert.equal(totals.pphAmount, 250_000);
  assert.equal(totals.bankChargesAmount, 2_500);
  assert.equal(totals.settlementAmount, 4_752_500);
  assert.equal(calculateCanonicalCashPayable(salaryExpense), 4_752_500);
});

test('allocation amount guard treats null, zero, and sub-cent values as unallocated (null)', () => {
  const normalizeAllocation = (bankLineId, amount) =>
    bankLineId && amount && amount > 0.01 ? amount : null;

  assert.equal(normalizeAllocation('line-1', 0), null);
  assert.equal(normalizeAllocation('line-1', 0.005), null);
  assert.equal(normalizeAllocation('line-1', undefined), null);
  assert.equal(normalizeAllocation('', 100_000), null);
  assert.equal(normalizeAllocation('line-1', 100_000), 100_000);
});

test('deployed salary advance & expense bank-linking DB guards remain active', () => {
  const recalcDef = getQaFnDef('private.recalculate_expense_payment_state_impl_167649(uuid)');
  const linkDef = getQaFnDef('private.link_bank_statement_line_impl_177862(uuid,text,uuid,text,numeric)');
  assert.match(recalcDef, /salary_advance_applications/i);
  assert.match(recalcDef, /voucher_allocations/i);
  assert.match(recalcDef, /bank_statement_allocations/i);
  assert.match(linkDef, /Allocation exceeds remaining bank amount/i);
  assert.match(linkDef, /Allocation exceeds document outstanding amount/i);
});
