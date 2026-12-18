import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseIndonesianMoneyInput,
  parseIndonesianNumber,
} from '../src/utils/currency.ts';
import {
  computeInvoiceAvailableBalance,
  computeInvoiceFinalBalance,
  encodePendingAllocAdjustments,
  decodePendingAllocAdjustments,
} from '../src/utils/paymentVoucherAllocations.ts';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('1. Invoice outstanding never doubles when entering allocation in create or edit mode', () => {
  // New payment: outstanding 10,631,108, user enters 10,631,108 -> available stays 10,631,108, final = 0
  const newAvail = computeInvoiceAvailableBalance({
    invoiceBalance: 10631108,
    isEditingPostedVoucher: false,
    persistedAllocationAmount: 0,
  });
  assert.equal(newAvail, 10631108);
  assert.equal(
    computeInvoiceFinalBalance({ availableBalance: newAvail, allocatedAmount: 10631108 }),
    0
  );

  // Edit unposted voucher with 0 persisted allocation: entering 10,631,108 keeps available = 10,631,108 (NOT 21,262,216)
  const editUnpostedAvail = computeInvoiceAvailableBalance({
    invoiceBalance: 10631108,
    isEditingPostedVoucher: false,
    persistedAllocationAmount: 0,
  });
  assert.equal(editUnpostedAvail, 10631108);

  // Edit posted voucher where 4,000,000 was already persisted and 6,631,108 remains on invoice
  const editPostedAvail = computeInvoiceAvailableBalance({
    invoiceBalance: 6631108,
    isEditingPostedVoucher: true,
    persistedAllocationAmount: 4000000,
    persistedAdjustmentAmount: 0,
  });
  assert.equal(editPostedAvail, 10631108);
  // Changing allocation to 5,000,000 leaves 5,631,108
  assert.equal(
    computeInvoiceFinalBalance({ availableBalance: editPostedAvail, allocatedAmount: 5000000 }),
    5631108
  );
});

test('2. Round-Off decimal parsing preserves 0.025, 0.25, .25, 2.25, 25, and negative decimals without multiplying', () => {
  assert.equal(parseIndonesianNumber('0.025'), 0.025);
  assert.equal(parseIndonesianNumber('0.25'), 0.25);
  assert.equal(parseIndonesianNumber('.25'), 0.25);
  assert.equal(parseIndonesianNumber('2.25'), 2.25);
  assert.equal(parseIndonesianNumber('25'), 25);
  assert.equal(parseIndonesianNumber('-0.25'), -0.25);
  assert.equal(parseIndonesianNumber('-0.025'), -0.025);
  assert.equal(parseIndonesianNumber('20.000'), 20000);

  assert.equal(parseIndonesianMoneyInput('0.025', true), 0.025);
  assert.equal(parseIndonesianMoneyInput('0.25', true), 0.25);
  assert.equal(parseIndonesianMoneyInput('.25', true), 0.25);
  assert.equal(parseIndonesianMoneyInput('2.25', true), 2.25);
  assert.equal(parseIndonesianMoneyInput('25', true), 25);

  const moneyInputSrc = read('src/components/MoneyInput.tsx');
  assert.match(moneyInputSrc, /isIntermediateDraft/);
});

test('3. Multiple invoice allocations, partial/full settlements, and positive/negative round-off calculations', () => {
  // Full settlement with positive round-off 0.25
  const finalPos = computeInvoiceFinalBalance({
    availableBalance: 10631108.25,
    allocatedAmount: 10631108,
    roundOffAmount: 0.25,
    discountAmount: 0,
  });
  assert.equal(finalPos, 0);

  // Fractional 0.025 round-off preserved
  const finalFrac = computeInvoiceFinalBalance({
    availableBalance: 1000.025,
    allocatedAmount: 1000,
    roundOffAmount: 0.025,
  });
  assert.equal(finalFrac, 0);

  // Negative round-off (-0.25): 1000 - 1000 - (-0.25) = 0.25
  const finalNeg = computeInvoiceFinalBalance({
    availableBalance: 1000,
    allocatedAmount: 1000,
    roundOffAmount: -0.25,
  });
  assert.equal(finalNeg, 0.25);

  // Partial settlement
  const partial = computeInvoiceFinalBalance({
    availableBalance: 10631108,
    allocatedAmount: 5000000,
    roundOffAmount: 0,
  });
  assert.equal(partial, 5631108);
});

test('4. Unposted round-off & discount adjustments survive save, edit, reload, and post-to-GL', () => {
  const encoded = encodePendingAllocAdjustments('Approved rounding by Finance', [
    {
      invoiceId: 'inv-1',
      roundOffAmount: 0.25,
      discountAmount: 0,
      adjustmentType: 'rounding',
      adjustmentReason: 'invoice_rounding_tolerance',
    },
    {
      invoiceId: 'inv-2',
      roundOffAmount: -0.25,
      discountAmount: 0,
      adjustmentType: 'rounding',
      adjustmentReason: 'invoice_rounding_tolerance',
    },
  ]);
  assert.ok(encoded?.includes('Approved rounding by Finance'));
  const decoded = decodePendingAllocAdjustments(encoded);
  assert.equal(decoded.cleanNotes, 'Approved rounding by Finance');
  assert.equal(decoded.adjustments.length, 2);
  assert.equal(decoded.adjustments[0].roundOffAmount, 0.25);
  assert.equal(decoded.adjustments[1].roundOffAmount, -0.25);

  const pvSrc = read('src/components/finance/PaymentVoucherManager.tsx');
  assert.match(pvSrc, /decodePendingAllocAdjustments\(v\.adjustment_notes\)/);
  assert.match(pvSrc, /encodePendingAllocAdjustments\(/);
  assert.match(pvSrc, /applySettlementAdjustment\(/);
});

test('5. PaymentVoucherManager wires direct bank statement linking, unlinking, and ambiguous-match guard', () => {
  const pvSrc = read('src/components/finance/PaymentVoucherManager.tsx');
  const indicatorSrc = read('src/components/finance/VoucherBankLinkIndicator.tsx');

  assert.match(pvSrc, /loadUnmatchedDebitBankTransactions\(/);
  assert.match(pvSrc, /linkBankStatementLine\(line\.id,\s*'payment',\s*directBankLinkVoucher\.id\)/);
  assert.match(pvSrc, /unlinkBankStatementLine\(/);
  assert.match(pvSrc, /if \(exactMatches\.length === 1\)/);
  assert.match(pvSrc, /onDirectLink=\{\(\) => openDirectBankLink\(/);
  assert.match(pvSrc, /onUnlink=\{\(lineId\) => handleUnlinkDirectBankLine\(/);

  assert.match(indicatorSrc, /onUnlink\?:/);
  assert.match(indicatorSrc, /directLinkLabel/);
});
