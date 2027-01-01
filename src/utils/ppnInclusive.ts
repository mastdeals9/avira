/**
 * Pure PPN Inclusive / Exclusive calculation helper.
 *
 * Invariants:
 * - PPN is ALWAYS non-negative (>= 0).
 * - Bank charges are NEVER included in the PPN base calculation.
 * - Toggling between exclusive (+ Add) and inclusive (− Included) derives base & PPN
 *   deterministically from the uncompounded entered amount so repeated toggles
 *   can never compound tax.
 */

export type PpnInclusiveMode = 'exclusive' | 'inclusive';

export interface PpnSplitResult {
  mode: PpnInclusiveMode;
  enteredAmount: number;
  baseAmount: number;
  ppnAmount: number;
  ratePct: number;
}

const roundIdr = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Nullish-safe PPN rate resolver.
 * Explicit 0% MUST remain 0% (never use `rate || 11`).
 */
export function resolvePpnRate(
  rate: number | null | undefined,
  fallback = 11,
): number {
  if (rate === null || rate === undefined) return fallback;
  const n = Number(rate);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/**
 * Reconstructs the visible gross amount for a saved inclusive expense from
 * its canonical base amount and positive PPN amount.
 */
export function deriveInclusiveGross(
  baseAmount: number | null | undefined,
  ppnAmount: number | null | undefined,
): number {
  const base = Math.max(0, Number(baseAmount) || 0);
  const ppn = Math.max(0, Number(ppnAmount) || 0);
  return roundIdr(base + ppn);
}

/**
 * Computes `{ baseAmount, ppnAmount }` from an entered amount and rate (%).
 *
 * Example (EXP/26/441):
 *   enteredAmount = 405150, ratePct = 11, mode = 'inclusive'
 *   -> baseAmount = 365000, ppnAmount = 40150 (never negative)
 *   + bankCharges 3000 -> settlement = 408150
 */
export function computePpnSplit(params: {
  enteredAmount: number;
  ratePct: number;
  mode: PpnInclusiveMode;
  manualPpnAmount?: number | null;
}): PpnSplitResult {
  const entered = Math.max(0, roundIdr(params.enteredAmount));
  const rate = Math.max(0, Number(params.ratePct) || 0);

  if (params.manualPpnAmount != null && Number.isFinite(Number(params.manualPpnAmount))) {
    const manualPpn = Math.max(0, roundIdr(Number(params.manualPpnAmount)));
    if (params.mode === 'inclusive') {
      const base = Math.max(0, Math.round(entered - manualPpn));
      return {
        mode: 'inclusive',
        enteredAmount: entered,
        baseAmount: base,
        ppnAmount: Math.max(0, Math.round(entered - base)),
        ratePct: rate,
      };
    }
    return {
      mode: 'exclusive',
      enteredAmount: entered,
      baseAmount: entered,
      ppnAmount: manualPpn,
      ratePct: rate,
    };
  }

  if (rate <= 0 || entered <= 0) {
    return {
      mode: params.mode,
      enteredAmount: entered,
      baseAmount: entered,
      ppnAmount: 0,
      ratePct: rate,
    };
  }

  if (params.mode === 'inclusive') {
    const base = Math.round(entered / (1 + rate / 100));
    const ppn = Math.max(0, Math.round(entered - base));
    return {
      mode: 'inclusive',
      enteredAmount: entered,
      baseAmount: base,
      ppnAmount: ppn,
      ratePct: rate,
    };
  }

  const ppn = Math.max(0, Math.round((entered * rate) / 100));
  return {
    mode: 'exclusive',
    enteredAmount: entered,
    baseAmount: entered,
    ppnAmount: ppn,
    ratePct: rate,
  };
}

/**
 * Computes total cash settlement keeping bank charges strictly outside PPN.
 */
export function computeSettlementWithBankCharges(params: {
  baseAmount: number;
  ppnAmount: number;
  bankCharges: number;
  pphAmount?: number;
  pphTreatment?: 'deduct' | 'add';
  stampDuty?: number;
}): number {
  const base = Math.max(0, Number(params.baseAmount) || 0);
  const ppn = Math.max(0, Number(params.ppnAmount) || 0);
  const bank = Math.max(0, Number(params.bankCharges) || 0);
  const stamp = Math.max(0, Number(params.stampDuty) || 0);
  const pph = Math.max(0, Number(params.pphAmount) || 0);
  const pphDelta = params.pphTreatment === 'add' ? pph : -pph;
  return Math.round((base + ppn + stamp + pphDelta + bank) * 100) / 100;
}
