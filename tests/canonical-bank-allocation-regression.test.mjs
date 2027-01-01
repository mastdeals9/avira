import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getQaFnDef,
  getUnbalancedJournalCount,
} from './helpers/localQaDb.mjs';
import { canonicalBankReconciliationStatus } from '../src/utils/taxCalculations.ts';

test('canonicalBankReconciliationStatus enforces exact matched, partial, and unmatched thresholds', () => {
  // Unmatched
  assert.equal(canonicalBankReconciliationStatus(1_000_000, 0), 'unmatched');
  assert.equal(canonicalBankReconciliationStatus(1_000_000, 0.004), 'unmatched');

  // Partially reconciled
  assert.equal(canonicalBankReconciliationStatus(1_000_000, 400_000), 'partially_reconciled');
  assert.equal(canonicalBankReconciliationStatus(1_000_000, 999_000), 'partially_reconciled');

  // Fully matched (exact & within 0.01 rounding tolerance)
  assert.equal(canonicalBankReconciliationStatus(1_000_000, 1_000_000), 'matched');
  assert.equal(canonicalBankReconciliationStatus(1_000_000, 999_999.995), 'matched');

  // Negative/zero bank line stays unmatched
  assert.equal(canonicalBankReconciliationStatus(0, 0), 'unmatched');
});

test('deployed link_bank_statement_line enforces remaining bank and document caps', () => {
  const fnDef = getQaFnDef('private.link_bank_statement_line_impl_177862(uuid,text,uuid,text,numeric)');
  assert.match(fnDef, /Allocation exceeds remaining bank amount/i);
  assert.match(fnDef, /Allocation exceeds document outstanding amount/i);
  assert.match(fnDef, /bank_statement_allocations/i);
  assert.equal(getUnbalancedJournalCount(), 0, 'Local QA must have zero unbalanced active journals');
});
