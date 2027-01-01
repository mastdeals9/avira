import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computePpnSplit,
  computeSettlementWithBankCharges,
  deriveInclusiveGross,
  resolvePpnRate,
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

test('ExpenseManager renders compact [+ Add] [− Included] toggle beside PPN label and persists ppn_inclusive', () => {
  const src = fs.readFileSync(
    new URL('../src/components/finance/ExpenseManager.tsx', import.meta.url),
    'utf8',
  );
  assert.match(src, /function PpnInclusiveToggle/);
  assert.match(src, /\+ Add/);
  assert.match(src, /− Included/);
  assert.match(src, /computePpnSplit/);
  assert.match(src, /ppn_inclusive\?:\s*boolean\s*\|\s*null/);
  assert.match(src, /ppn_inclusive:\s*persistHeaderTax\s*\?\s*ppnInclusiveMode === 'inclusive'/);
  assert.match(src, /const isLoadedInclusive = expense\.ppn_inclusive === true/);
  assert.match(src, /deriveInclusiveGross\(expense\.amount, expense\.ppn_amount\)/);
  assert.match(src, /resolvePpnRate/);
  assert.equal(/ppn_rate\s*\|\|\s*11/.test(src), false, 'must not coerce explicit 0% rate to 11%');
});

test('resolvePpnRate preserves explicit 0% and defaults only null/undefined', () => {
  assert.equal(resolvePpnRate(0), 0);
  assert.equal(resolvePpnRate(12), 12);
  assert.equal(resolvePpnRate(null), 11);
  assert.equal(resolvePpnRate(undefined), 11);
  assert.equal(deriveInclusiveGross(365000, 40150), 405150);
  assert.equal(deriveInclusiveGross(405150, 0), 405150);
});

test('dynamic inclusive recalculation when rate, gross amount, or manual PPN changes', () => {
  const r11 = computePpnSplit({ enteredAmount: 405150, ratePct: resolvePpnRate(11), mode: 'inclusive' });
  assert.deepEqual({ base: r11.baseAmount, ppn: r11.ppnAmount }, { base: 365000, ppn: 40150 });

  const r0 = computePpnSplit({ enteredAmount: 405150, ratePct: resolvePpnRate(0), mode: 'inclusive' });
  assert.deepEqual({ base: r0.baseAmount, ppn: r0.ppnAmount }, { base: 405150, ppn: 0 });

  const r12 = computePpnSplit({ enteredAmount: 408800, ratePct: resolvePpnRate(12), mode: 'inclusive' });
  assert.deepEqual({ base: r12.baseAmount, ppn: r12.ppnAmount }, { base: 365000, ppn: 43800 });

  const manual = computePpnSplit({
    enteredAmount: 405150,
    ratePct: resolvePpnRate(11),
    mode: 'inclusive',
    manualPpnAmount: 40100,
  });
  assert.deepEqual({ base: manual.baseAmount, ppn: manual.ppnAmount }, { base: 365050, ppn: 40100 });
  assert.equal(manual.baseAmount + manual.ppnAmount, 405150);
});
