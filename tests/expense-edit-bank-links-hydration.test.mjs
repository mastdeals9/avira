import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isConfirmedExpenseBankLink,
  normalizeExpenseBankLinks,
  partitionExpenseBankLinks,
} from '../src/utils/expenseBankLinks.ts';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('1. Canonical bank allocations supersede legacy matched_expense_id mirror without double counting', () => {
  const rows = [
    // Legacy mirror row for the same bank statement line
    {
      id: 'line-1',
      raw_line_id: 'line-1',
      allocation_id: null,
      allocation_amount: 15273502,
      debit_amount: 15273502,
      matching_status: 'confirmed',
      reconciliation_status: 'matched',
      manually_unlinked: false,
    },
    // Canonical allocation row for EXP/26/177
    {
      id: 'line-1',
      raw_line_id: 'line-1',
      allocation_id: 'alloc-1',
      allocation_amount: 15273502,
      debit_amount: 15273502,
      matching_status: 'confirmed',
      reconciliation_status: 'matched',
      manually_unlinked: false,
    },
  ];

  const normalized = normalizeExpenseBankLinks(rows);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].allocation_id, 'alloc-1');
  assert.equal(normalized[0].allocation_amount, 15273502);
  assert.equal(isConfirmedExpenseBankLink(normalized[0]), true);
});

test('2. Multiple canonical allocations on distinct bank lines are preserved separately', () => {
  const rows = [
    {
      id: 'line-a',
      raw_line_id: 'line-a',
      allocation_id: 'alloc-a',
      allocation_amount: 8000000,
      debit_amount: 10000000,
      matching_status: 'confirmed',
      reconciliation_status: 'partially_reconciled',
    },
    {
      id: 'line-b',
      raw_line_id: 'line-b',
      allocation_id: 'alloc-b',
      allocation_amount: 5773502,
      debit_amount: 5773502,
      matching_status: 'confirmed',
      reconciliation_status: 'matched',
    },
  ];

  const { confirmed, suggested } = partitionExpenseBankLinks(rows);
  assert.equal(confirmed.length, 2);
  assert.equal(suggested.length, 0);
  const totalBankAllocated = confirmed.reduce((sum, r) => sum + Number(r.allocation_amount || 0), 0);
  assert.equal(totalBankAllocated, 13773502);
});

test('3. Legacy direct link without canonical allocation remains visible and confirmed', () => {
  const rows = [
    {
      id: 'legacy-1',
      raw_line_id: 'legacy-1',
      allocation_id: null,
      allocation_amount: 1000000,
      debit_amount: 1000000,
      matching_status: 'confirmed',
      reconciliation_status: 'matched',
      manually_unlinked: false,
    },
  ];
  const { confirmed } = partitionExpenseBankLinks(rows);
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].allocation_id, null);
  assert.equal(confirmed[0].allocation_amount, 1000000);
});

test('4. EXP/26/177 arithmetic: corrected payable 14,273,002 with PV 499,500 leaves 13,773,502 for bank', () => {
  const correctedPayable = 14273002;
  const pvAllocation = 499500;
  const currentBankAllocation = 15273502;
  const currentTotalPaid = currentBankAllocation + pvAllocation;
  assert.equal(currentTotalPaid, 15773002);
  const excessBankAmount = currentTotalPaid - correctedPayable;
  assert.equal(excessBankAmount, 1500000);
  const targetBankAllocation = correctedPayable - pvAllocation;
  assert.equal(targetBankAllocation, 13773502);
});

test('5. ExpenseManager handleEdit hydrates canonical bank links via fetchExpenseBankLinks', () => {
  const src = read('src/components/finance/ExpenseManager.tsx');
  const editStart = src.indexOf('const handleEdit = async');
  assert.ok(editStart > -1);
  const editSlice = src.slice(editStart, editStart + 3000);
  assert.match(editSlice, /await fetchExpenseBankLinks\(expense\.id\)/);
  assert.match(editSlice, /bank_statement_lines:\s*freshBankLinks/);
  assert.match(editSlice, /expense\.bank_account_id \|\| reconciledBankInfo\?\.bank_account_id/);
  assert.match(editSlice, /expense\.payment_method \|\| \(reconciledBankInfo \? 'bank_transfer' : null\)/);
  assert.match(src, /await unlinkBankStatementAllocation\(line\.allocation_id\)/);
  assert.match(src, /await unlinkBankTransaction\(lineId\)/);
});
