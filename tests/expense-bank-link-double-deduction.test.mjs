import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function computePendingAllocation({ documentTotal, existingLinkedBankLines, selectedBankRemaining }) {
  const existingLinkedTotal = existingLinkedBankLines.reduce(
    (sum, line) =>
      sum +
      Number(
        line.payment_kind === 'pph23'
          ? 0
          : (line.allocation_amount ?? line.debit_amount ?? line.credit_amount ?? 0)
      ),
    0
  );
  const pendingDocumentOutstanding = Math.max(0, Number(documentTotal || 0) - existingLinkedTotal);
  const pendingAllocation = Math.min(Number(selectedBankRemaining || 0), pendingDocumentOutstanding);
  return {
    existingLinkedTotal,
    pendingDocumentOutstanding,
    pendingAllocation,
    pendingBankAfter: Math.max(0, Number(selectedBankRemaining || 0) - pendingAllocation),
    pendingDocumentAfter: Math.max(0, pendingDocumentOutstanding - pendingAllocation),
  };
}

test('1. EXP/26/178: existing Rp1,500,000 allocation deducted once -> outstanding Rp10,110,816 (not Rp8,610,816)', () => {
  const res = computePendingAllocation({
    documentTotal: 11610816,
    existingLinkedBankLines: [{ allocation_amount: 1500000, payment_kind: 'supplier' }],
    selectedBankRemaining: 10110816,
  });
  assert.equal(res.existingLinkedTotal, 1500000);
  assert.equal(res.pendingDocumentOutstanding, 10110816);
  assert.equal(res.pendingAllocation, 10110816);
  assert.equal(res.pendingBankAfter, 0);
  assert.equal(res.pendingDocumentAfter, 0);
});

test('2. Partial allocation leaves exact remaining balance on both document and bank', () => {
  const res = computePendingAllocation({
    documentTotal: 11610816,
    existingLinkedBankLines: [{ allocation_amount: 1500000 }],
    selectedBankRemaining: 4000000,
  });
  assert.equal(res.pendingDocumentOutstanding, 10110816);
  assert.equal(res.pendingAllocation, 4000000);
  assert.equal(res.pendingBankAfter, 0);
  assert.equal(res.pendingDocumentAfter, 6110816);
});

test('3. Multiple existing allocations are summed once and PPh23 lines are excluded from supplier outstanding', () => {
  const res = computePendingAllocation({
    documentTotal: 11610816,
    existingLinkedBankLines: [
      { allocation_amount: 1500000, payment_kind: 'supplier' },
      { allocation_amount: 2000000, payment_kind: 'supplier' },
      { allocation_amount: 250000, payment_kind: 'pph23' },
    ],
    selectedBankRemaining: 10000000,
  });
  assert.equal(res.existingLinkedTotal, 3500000);
  assert.equal(res.pendingDocumentOutstanding, 8110816);
  assert.equal(res.pendingAllocation, 8110816);
  assert.equal(res.pendingBankAfter, 1889184);
});

test('4. ExpenseManager passes full canonical cash payable (does not subtract editingAlreadyAllocated before BankTransactionLinkField)', () => {
  const src = read('src/components/finance/ExpenseManager.tsx');
  const idx = src.indexOf('<BankTransactionLinkField');
  assert.ok(idx > -1);
  const block = src.slice(idx, idx + 800);
  assert.match(block, /documentOutstanding=\{calculateCanonicalCashPayable\(/);
  assert.doesNotMatch(block, /documentOutstanding=\{\s*Math\.max\([\s\S]*editingAlreadyAllocated/);
});
