import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computePpnSplit,
  computeSettlementWithBankCharges,
} from '../src/utils/ppnInclusive.ts';

test('EXP/26/441 exact inclusive calculation keeps PPN positive and bank charges separate', () => {
  const split = computePpnSplit({
    enteredAmount: 405150,
    ratePct: 11,
    mode: 'inclusive',
  });
  assert.equal(split.baseAmount, 365000);
  assert.equal(split.ppnAmount, 40150);
  assert.ok(split.ppnAmount >= 0);

  const settlement = computeSettlementWithBankCharges({
    baseAmount: split.baseAmount,
    ppnAmount: split.ppnAmount,
    bankCharges: 3000,
    pphAmount: 0,
    pphTreatment: 'deduct',
  });
  assert.equal(settlement, 408150);
  assert.equal(settlement - 408150, 0); // paid 408150 -> outstanding 0
});

test('exclusive (+ Add) preserves existing calculation behavior', () => {
  const split = computePpnSplit({
    enteredAmount: 365000,
    ratePct: 11,
    mode: 'exclusive',
  });
  assert.equal(split.baseAmount, 365000);
  assert.equal(split.ppnAmount, 40150);
});

test('repeated toggling between + Add and − Included never compounds tax', () => {
  const entered = 405150;
  let last = computePpnSplit({ enteredAmount: entered, ratePct: 11, mode: 'inclusive' });
  for (let i = 0; i < 20; i++) {
    const excl = computePpnSplit({ enteredAmount: entered, ratePct: 11, mode: 'exclusive' });
    assert.equal(excl.baseAmount, 405150);
    const incl = computePpnSplit({ enteredAmount: entered, ratePct: 11, mode: 'inclusive' });
    assert.equal(incl.baseAmount, 365000);
    assert.equal(incl.ppnAmount, 40150);
    last = incl;
  }
  assert.equal(last.baseAmount + last.ppnAmount, entered);
});

test('manual Faktur Pajak override works in inclusive mode and never creates negative PPN', () => {
  const manual = computePpnSplit({
    enteredAmount: 405150,
    ratePct: 11,
    mode: 'inclusive',
    manualPpnAmount: 40000,
  });
  assert.equal(manual.baseAmount, 365150);
  assert.equal(manual.ppnAmount, 40000);

  const negGuard = computePpnSplit({
    enteredAmount: 405150,
    ratePct: 11,
    mode: 'inclusive',
    manualPpnAmount: -500,
  });
  assert.equal(negGuard.ppnAmount, 0);
});

test('0% rate leaves base intact and PPN zero', () => {
  const z = computePpnSplit({ enteredAmount: 405150, ratePct: 0, mode: 'inclusive' });
  assert.equal(z.baseAmount, 405150);
  assert.equal(z.ppnAmount, 0);
});

test('ExpenseManager renders compact [+ Add] [− Included] toggle beside PPN label', () => {
  const src = fs.readFileSync(
    new URL('../src/components/finance/ExpenseManager.tsx', import.meta.url),
    'utf8',
  );
  assert.match(src, /function PpnInclusiveToggle/);
  assert.match(src, /\+ Add/);
  assert.match(src, /− Included/);
  assert.match(src, /computePpnSplit/);
});
