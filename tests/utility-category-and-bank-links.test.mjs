import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { transformSync } from 'esbuild';
import { createProdReadOnlyClient } from './helpers/localQaDb.mjs';

function loadTsModule(filePath) {
  const abs = fs.realpathSync(filePath);
  const raw = fs.readFileSync(abs, 'utf8');
  const out = transformSync(raw, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const fn = new Function('exports', 'module', 'require', out.code);
  fn(mod.exports, mod, () => ({}));
  return mod.exports;
}

const categoryRules = loadTsModule('src/components/finance/categoryFieldRules.ts');
const expenseBankLinks = loadTsModule('src/utils/expenseBankLinks.ts');
const expenseManagerSrc = fs.readFileSync('src/components/finance/ExpenseManager.tsx', 'utf8');
const bankFieldSrc = fs.readFileSync('src/components/finance/BankTransactionLinkField.tsx', 'utf8');

test('1-3. Utility provider types map to active posting categories and never to inactive utilities parent', () => {
  assert.equal(categoryRules.resolveUtilityExpenseCategory('electricity'), 'electricity');
  assert.equal(categoryRules.resolveUtilityExpenseCategory('water'), 'water');
  assert.equal(categoryRules.resolveUtilityExpenseCategory('internet'), 'internet_phone');
  assert.equal(categoryRules.resolveUtilityExpenseCategory('phone'), 'internet_phone');
  assert.equal(categoryRules.resolveUtilityExpenseCategory('gas_future_type'), null);

  // Source guards: ExpenseManager preserves utility category on handleSupplierSelect and blocks 'utilities' default
  assert.match(expenseManagerSrc, /preserveUtilityCategory:\s*true/);
  assert.match(expenseManagerSrc, /sup\.default_expense_category !== 'utilities'/);
  assert.doesNotMatch(
    expenseManagerSrc,
    /does not have a linked supplier in Utility Master\. Please link a supplier before saving\./
  );
});

test('4-8. Confirmed vs suggested vs manually unlinked bank statement classification', () => {
  const suggestedLine = {
    id: 'a3b66f7f-6e7d-49d6-9c08-f768d10353c3',
    debit_amount: 1001750,
    credit_amount: 0,
    allocation_id: null,
    matching_status: 'suggested',
    reconciliation_status: 'needs_review',
    matched_at: null,
    matched_by: null,
    manually_unlinked: false,
  };
  const confirmedDirectLine = {
    id: 'line-confirmed-direct',
    debit_amount: 500000,
    credit_amount: 0,
    allocation_id: null,
    matching_status: 'confirmed',
    reconciliation_status: 'matched',
    matched_at: '2026-12-10T01:00:00Z',
    matched_by: 'user-1',
    manually_unlinked: false,
  };
  const confirmedCanonicalAlloc = {
    id: 'line-alloc',
    raw_line_id: 'line-alloc',
    allocation_id: 'alloc-001',
    allocation_amount: 1000000,
    debit_amount: 1001750,
    credit_amount: 0,
    matching_status: 'confirmed',
    reconciliation_status: 'matched',
    manually_unlinked: false,
  };
  const rejectedUnlinkedLine = {
    id: 'line-unlinked',
    debit_amount: 30000,
    credit_amount: 0,
    allocation_id: null,
    matching_status: 'suggested',
    reconciliation_status: 'needs_review',
    manually_unlinked: true,
  };

  assert.equal(expenseBankLinks.isConfirmedExpenseBankLink(suggestedLine), false);
  assert.equal(expenseBankLinks.isSuggestedExpenseBankMatch(suggestedLine), true);
  assert.equal(expenseBankLinks.isConfirmedExpenseBankLink(confirmedDirectLine), true);
  assert.equal(expenseBankLinks.isConfirmedExpenseBankLink(confirmedCanonicalAlloc), true);
  assert.equal(expenseBankLinks.isConfirmedExpenseBankLink(rejectedUnlinkedLine), false);
  assert.equal(expenseBankLinks.isSuggestedExpenseBankMatch(rejectedUnlinkedLine), false);

  const partitioned = expenseBankLinks.partitionExpenseBankLinks([
    suggestedLine,
    confirmedDirectLine,
    confirmedCanonicalAlloc,
    rejectedUnlinkedLine,
  ]);
  assert.equal(partitioned.confirmed.length, 2);
  assert.equal(partitioned.suggested.length, 1);
  assert.equal(partitioned.suggested[0].id, suggestedLine.id);

  // Confirming a canonical allocation moves it into confirmed (1 allocation, 0 suggested)
  const afterConfirm = expenseBankLinks.partitionExpenseBankLinks([
    suggestedLine,
    {
      ...suggestedLine,
      raw_line_id: suggestedLine.id,
      allocation_id: 'alloc-new-1',
      allocation_amount: 1000000,
      matching_status: 'confirmed',
      reconciliation_status: 'matched',
    },
  ]);
  assert.equal(afterConfirm.confirmed.length, 1);
  assert.equal(afterConfirm.suggested.length, 0);
  assert.equal(afterConfirm.confirmed[0].allocation_id, 'alloc-new-1');
});

test('9. Source guards: handleEdit, handleApproveExpense, and BankTransactionLinkField separate suggested vs confirmed', () => {
  // handleEdit only reads confirmed links for payment_method / bank_account_id
  assert.match(expenseManagerSrc, /const confirmedBankLinks = partitionExpenseBankLinks\(freshBankLinks \|\| \[\]\)\.confirmed;/);
  // handleApproveExpense filters linkedLines through isConfirmedExpenseBankLink before auto-allocating
  assert.match(expenseManagerSrc, /const confirmedLines = \(linkedLines \|\| \[\]\)\.filter\(\(line: any\) =>\s*isConfirmedExpenseBankLink\(line\)/);
  // BankTransactionLinkField renders amber Suggested Bank Match — Awaiting Confirmation section
  assert.match(bankFieldSrc, /Suggested Bank Match — Awaiting Confirmation/);
  assert.match(bankFieldSrc, /Confirm Match/);
  assert.match(bankFieldSrc, /Reject/);
});

test('10. Live Production Verification (read-only): EXP/26/416 and EXP/26/415 categories & bank link partitioning', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    const { rows: exps } = await client.query(
      `SELECT id, voucher_number, expense_category, paid_amount, payment_method, bank_account_id
       FROM finance_expenses WHERE voucher_number IN ('EXP/26/415', 'EXP/26/416') ORDER BY voucher_number`
    );
    assert.equal(exps.length, 2);
    assert.equal(exps[0].voucher_number, 'EXP/26/415');
    assert.equal(exps[0].expense_category, 'bank_charges');
    assert.ok(Number(exps[0].paid_amount) >= 0);
    assert.equal(exps[1].voucher_number, 'EXP/26/416');
    assert.equal(exps[1].expense_category, 'electricity');
    assert.ok(Number(exps[1].paid_amount) >= 0);

    const { rows: bsls } = await client.query(
      `SELECT id, matched_expense_id, matching_status, reconciliation_status, manually_unlinked
       FROM bank_statement_lines WHERE matched_expense_id = ANY($1::uuid[])`,
      [exps.map((e) => e.id)]
    );
    assert.ok(bsls.length >= 1);
    const partitioned = expenseBankLinks.partitionExpenseBankLinks(bsls);
    assert.equal(partitioned.confirmed.length + partitioned.suggested.length, bsls.length);
  } finally {
    await client.end();
  }
});
