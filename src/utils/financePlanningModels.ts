/**
 * Native Finance Planning & Period-Close Calculation Models (Draft / Review Only).
 *
 * IMPORTANT:
 * - Pure deterministic integer-cent math (zero floating-point drift).
 * - Zero hardcoded business sample amounts or production IDs.
 * - Zero automatic GL posting or accounting-period locking.
 * - All generated entries are explicitly tagged `draftOnly: true`.
 */

export const PLANNING_KINDS = [
  'Asset',
  'Prepaid',
  'Accrual',
  'Budget',
  'Actual',
  'Cash in',
  'Cash out',
  'Opening cash',
] as const;

export type PlanningKind = (typeof PLANNING_KINDS)[number];

export type ForecastHorizon = '13_weeks' | '12_months';

export type CashForecastCategory =
  | 'opening'
  | 'ar_collection'
  | 'ap_supplier'
  | 'imports_duty'
  | 'expenses'
  | 'payroll_bpjs'
  | 'tax'
  | 'other';

export interface PlanningInputRow {
  kind: PlanningKind;
  reference: string;
  startMonth: string; // YYYY-MM
  amount: string | number; // IDR up to 2 decimal places, no thousands separators
  lifeMonths?: number; // 1..600 for Asset/Prepaid; 1 otherwise
  residualAmount?: string | number; // Asset only
  debitAccount?: string;
  creditAccount?: string;
  category?: CashForecastCategory;
  description?: string;
}

export interface DraftJournalLine {
  period: string; // YYYY-MM
  reference: string;
  entryType: 'Asset' | 'Prepaid' | 'Accrual' | 'Reversal';
  debitAccount: string;
  creditAccount: string;
  amountCents: number;
  amountFormatted: string;
  draftOnly: true;
}

export interface AssetDisposalInput {
  reference: string;
  cost: string | number;
  residualAmount?: string | number;
  accumulatedDepreciation: string | number;
  proceeds: string | number;
  disposalDate: string; // YYYY-MM-DD
  assetAccount: string;
  accumulatedDepAccount: string;
  proceedsAccount: string;
  gainLossAccount: string;
}

export interface AssetDisposalResult {
  reference: string;
  disposalDate: string;
  costCents: number;
  accumulatedDepreciationCents: number;
  carryingAmountCents: number;
  proceedsCents: number;
  gainLossCents: number; // positive = gain, negative = loss
  gainLossLabel: 'gain' | 'loss' | 'breakeven';
  draftOnly: true;
  lines: Array<{
    account: string;
    debitCents: number;
    creditCents: number;
    memo: string;
  }>;
}

export interface AccrualMatchResult {
  reference: string;
  period: string;
  accruedCents: number;
  actualInvoiceCents: number | null;
  varianceCents: number | null; // actual - accrued
  status: 'unmatched' | 'matched_exact' | 'matched_variance';
}

export interface BudgetComparisonRow {
  reference: string;
  period: string;
  budgetCents: number | null;
  actualCents: number | null;
  varianceCents: number | null; // actual - budget
  variancePct: number | null;
}

export interface BudgetYtdRow {
  reference: string;
  ytdBudgetCents: number | null;
  ytdActualCents: number | null;
  ytdVarianceCents: number | null;
  ytdVariancePct: number | null;
  monthsWithBudget: number;
  monthsWithActual: number;
}

export interface CashForecastPeriodRow {
  period: string; // YYYY-MM or W01..W13
  openingCents: number;
  inflowCents: number;
  outflowCents: number;
  netCents: number;
  closingCents: number;
}

export interface PlanningCalculationResult {
  period: string;
  drafts: DraftJournalLine[];
  budget: BudgetComparisonRow[];
  budgetYtd: BudgetYtdRow[];
  cashForecast: CashForecastPeriodRow[];
  missingOpeningCash: boolean;
  warnings: string[];
}

export interface MonthEndCloseItem {
  id: string;
  stepOrder: number;
  category: 'reconciliation' | 'subledger' | 'accruals' | 'tax' | 'review';
  title: string;
  description: string;
  status: 'pending' | 'in_progress' | 'signed_off' | 'invalidated';
  evidenceRef: string;
  reviewer: string;
  signedOffAt: string | null;
  sourceVersion: number;
  signedOffSourceVersion: number | null;
}

/** Excluded balance-sheet codes that must never be booked as depreciable fixed assets. */
export const NON_DEPRECIABLE_EXCLUDED_ACCOUNT_PREFIXES = ['111', '112', '113', '1310'] as const;

export function assertMonthFormat(s: string, offsetMonths = 0): string {
  if (!/^20\d\d-(0[1-9]|1[012])$/.test(String(s ?? ''))) {
    throw new Error('Use YYYY-MM from 2000 through 2099');
  }
  const d = new Date(`${s}-01T00:00:00.000Z`);
  d.setUTCMonth(d.getUTCMonth() + offsetMonths);
  return d.toISOString().slice(0, 7);
}

export function parseIdrToCents(value: string | number): number {
  const raw = String(value ?? '').trim();
  if (!/^-?\d{1,13}(\.\d{1,2})?$/.test(raw)) {
    throw new Error('Enter IDR without separators, up to two decimals');
  }
  const cents = Math.round(Number(raw) * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new Error('Amount outside safe range');
  }
  return cents;
}

export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) {
    throw new Error('Amount outside safe range');
  }
  return (cents / 100).toFixed(2);
}

export function formatIdrDisplay(cents: number | null | undefined): string {
  if (cents == null || !Number.isFinite(cents)) return '—';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents) / 100;
  return `${sign}Rp ${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function isExcludedFixedAssetAccount(accountCode: string): boolean {
  const code = String(accountCode ?? '').trim();
  return NON_DEPRECIABLE_EXCLUDED_ACCOUNT_PREFIXES.some(
    (prefix) => code === prefix || code.startsWith(prefix),
  );
}

/**
 * Core deterministic planner calculation engine.
 * Directly preserves exact integer-cent behavior across all 5 planning modules.
 */
export function calculateFinancePlan(
  rows: PlanningInputRow[],
  period: string,
  options?: {
    inflowMultiplier?: number;
    outflowMultiplier?: number;
    forecastMonths?: number;
  },
): PlanningCalculationResult {
  assertMonthFormat(period);
  const inflowMult = options?.inflowMultiplier ?? 1;
  const outflowMult = options?.outflowMultiplier ?? 1;
  const forecastMonths = Math.max(1, Math.min(24, options?.forecastMonths ?? 12));

  if (!Number.isFinite(inflowMult) || inflowMult < 0 || !Number.isFinite(outflowMult) || outflowMult < 0) {
    throw new Error('Scenario multipliers must be non-negative finite numbers');
  }

  const drafts: DraftJournalLine[] = [];
  const monthBudgetMap = new Map<string, [number | null, number | null]>();
  const ytdBudgetMap = new Map<
    string,
    { budget: number; actual: number; monthsBudget: number; monthsActual: number }
  >();
  const cashMonths: CashForecastPeriodRow[] = [];
  const seenKeys = new Set<string>();
  const openingByMonth = new Map<string, number>();
  const warnings: string[] = [];

  for (let i = 0; i < forecastMonths; i++) {
    cashMonths.push({
      period: assertMonthFormat(period, i),
      openingCents: 0,
      inflowCents: 0,
      outflowCents: 0,
      netCents: 0,
      closingCents: 0,
    });
  }

  const fiscalYearPrefix = period.slice(0, 4);

  for (const row of rows) {
    const { kind } = row;
    const ref = String(row.reference ?? '').trim();
    if (!PLANNING_KINDS.includes(kind) || !ref) {
      throw new Error('Check type, reference and required fields');
    }
    assertMonthFormat(row.startMonth);

    const key = JSON.stringify([kind, ref.toUpperCase(), row.startMonth]);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate monthly reference ${ref}`);
    }
    seenKeys.add(key);

    const valueCents = parseIdrToCents(row.amount);
    const residualCents = parseIdrToCents(row.residualAmount ?? 0);
    const life = Number(row.lifeMonths ?? 1);

    if (
      !Number.isInteger(life) ||
      life < 1 ||
      life > 600 ||
      residualCents < 0 ||
      residualCents > Math.max(0, valueCents) ||
      (kind !== 'Asset' && residualCents !== 0) ||
      (!['Asset', 'Prepaid'].includes(kind) && life !== 1)
    ) {
      throw new Error('Check months and residual value');
    }

    if (kind === 'Asset' || kind === 'Prepaid' || kind === 'Accrual') {
      const debit = String(row.debitAccount ?? '').trim();
      const credit = String(row.creditAccount ?? '').trim();
      if (valueCents <= residualCents || !debit || !credit || debit === credit) {
        throw new Error('Provide a positive base and distinct debit and credit accounts');
      }
      if (kind === 'Asset' && (isExcludedFixedAssetAccount(debit) || isExcludedFixedAssetAccount(credit))) {
        throw new Error(
          `Excluded account code (${debit}/${credit}): loans (1310) and liquid/working-capital accounts cannot be depreciated as fixed assets`,
        );
      }

      if (kind === 'Accrual') {
        drafts.push(
          {
            period: row.startMonth,
            reference: ref,
            entryType: 'Accrual',
            debitAccount: debit,
            creditAccount: credit,
            amountCents: valueCents,
            amountFormatted: formatCents(valueCents),
            draftOnly: true,
          },
          {
            period: assertMonthFormat(row.startMonth, 1),
            reference: ref,
            entryType: 'Reversal',
            debitAccount: credit,
            creditAccount: debit,
            amountCents: valueCents,
            amountFormatted: formatCents(valueCents),
            draftOnly: true,
          },
        );
      } else {
        const base = valueCents - residualCents;
        const baseShare = Math.floor(base / life);
        const remainder = base % life;
        for (let i = 0; i < life; i++) {
          const charge = baseShare + (i < remainder ? 1 : 0);
          if (charge > 0) {
            drafts.push({
              period: assertMonthFormat(row.startMonth, i),
              reference: ref,
              entryType: kind,
              debitAccount: debit,
              creditAccount: credit,
              amountCents: charge,
              amountFormatted: formatCents(charge),
              draftOnly: true,
            });
          }
        }
      }
    } else if (kind === 'Budget' || kind === 'Actual') {
      if (row.startMonth === period) {
        const entry = monthBudgetMap.get(ref) ?? [null, null];
        entry[kind === 'Budget' ? 0 : 1] = valueCents;
        monthBudgetMap.set(ref, entry);
      }
      if (row.startMonth.startsWith(`${fiscalYearPrefix}-`) && row.startMonth <= period) {
        const ytd = ytdBudgetMap.get(ref) ?? { budget: 0, actual: 0, monthsBudget: 0, monthsActual: 0 };
        if (kind === 'Budget') {
          ytd.budget += valueCents;
          ytd.monthsBudget += 1;
        } else {
          ytd.actual += valueCents;
          ytd.monthsActual += 1;
        }
        ytdBudgetMap.set(ref, ytd);
      }
    } else if (kind === 'Opening cash') {
      if (openingByMonth.has(row.startMonth)) {
        throw new Error('Use one combined opening cash balance per month');
      }
      openingByMonth.set(row.startMonth, valueCents);
    } else {
      // Cash in / Cash out
      if (valueCents < 0) {
        throw new Error('Use positive receipts and payments');
      }
      const bucket = cashMonths.find((x) => x.period === row.startMonth);
      if (bucket) {
        if (kind === 'Cash in') {
          bucket.inflowCents += Math.round(valueCents * inflowMult);
        } else {
          bucket.outflowCents += Math.round(valueCents * outflowMult);
        }
      }
    }
  }

  let runningCash = openingByMonth.get(period);
  let missingOpeningCash = false;
  if (runningCash === undefined) {
    missingOpeningCash = true;
    cashMonths.length = 0;
    warnings.push(`No opening cash balance defined for ${period}. Rolling cash forecast suppressed.`);
  } else {
    for (const m of cashMonths) {
      m.openingCents = runningCash;
      m.netCents = m.inflowCents - m.outflowCents;
      runningCash += m.netCents;
      formatCents(runningCash); // safe integer guard
      m.closingCents = runningCash;
    }
  }

  const budget: BudgetComparisonRow[] = Array.from(monthBudgetMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reference, [bVal, aVal]]) => {
      const varianceCents = bVal === null || aVal === null ? null : aVal - bVal;
      const variancePct =
        varianceCents === null || bVal === null || bVal === 0
          ? null
          : Math.round((varianceCents / Math.abs(bVal)) * 10000) / 100;
      return { reference, period, budgetCents: bVal, actualCents: aVal, varianceCents, variancePct };
    });

  const budgetYtd: BudgetYtdRow[] = Array.from(ytdBudgetMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reference, ytd]) => {
      const ytdBudgetCents = ytd.monthsBudget > 0 ? ytd.budget : null;
      const ytdActualCents = ytd.monthsActual > 0 ? ytd.actual : null;
      const ytdVarianceCents =
        ytdBudgetCents === null || ytdActualCents === null ? null : ytdActualCents - ytdBudgetCents;
      const ytdVariancePct =
        ytdVarianceCents === null || ytdBudgetCents === null || ytdBudgetCents === 0
          ? null
          : Math.round((ytdVarianceCents / Math.abs(ytdBudgetCents)) * 10000) / 100;
      return {
        reference,
        ytdBudgetCents,
        ytdActualCents,
        ytdVarianceCents,
        ytdVariancePct,
        monthsWithBudget: ytd.monthsBudget,
        monthsWithActual: ytd.monthsActual,
      };
    });

  drafts.sort((a, b) => a.period.localeCompare(b.period) || a.reference.localeCompare(b.reference));

  return { period, drafts, budget, budgetYtd, cashForecast: cashMonths, missingOpeningCash, warnings };
}

/**
 * Generates a balanced draft disposal entry (never posts automatically).
 */
export function calculateAssetDisposal(input: AssetDisposalInput): AssetDisposalResult {
  const ref = String(input.reference ?? '').trim();
  if (!ref) throw new Error('Asset disposal reference is required');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.disposalDate)) {
    throw new Error('Use YYYY-MM-DD disposal date');
  }
  const costCents = parseIdrToCents(input.cost);
  const residualCents = parseIdrToCents(input.residualAmount ?? 0);
  const accumulatedDepreciationCents = parseIdrToCents(input.accumulatedDepreciation);
  const proceedsCents = parseIdrToCents(input.proceeds);

  if (costCents <= 0 || residualCents < 0 || residualCents > costCents) {
    throw new Error('Invalid asset cost or residual value');
  }
  if (accumulatedDepreciationCents < 0 || accumulatedDepreciationCents > costCents) {
    throw new Error('Accumulated depreciation must be between 0 and asset cost');
  }
  if (proceedsCents < 0) {
    throw new Error('Disposal proceeds cannot be negative');
  }

  const carryingAmountCents = costCents - accumulatedDepreciationCents;
  const gainLossCents = proceedsCents - carryingAmountCents;
  const gainLossLabel: 'gain' | 'loss' | 'breakeven' =
    gainLossCents > 0 ? 'gain' : gainLossCents < 0 ? 'loss' : 'breakeven';

  const lines: AssetDisposalResult['lines'] = [];
  if (proceedsCents > 0) {
    lines.push({ account: input.proceedsAccount, debitCents: proceedsCents, creditCents: 0, memo: 'Disposal proceeds' });
  }
  if (accumulatedDepreciationCents > 0) {
    lines.push({
      account: input.accumulatedDepAccount,
      debitCents: accumulatedDepreciationCents,
      creditCents: 0,
      memo: 'Derecognize accumulated depreciation',
    });
  }
  lines.push({ account: input.assetAccount, debitCents: 0, creditCents: costCents, memo: 'Derecognize asset cost' });
  if (gainLossCents > 0) {
    lines.push({ account: input.gainLossAccount, debitCents: 0, creditCents: gainLossCents, memo: 'Gain on disposal' });
  } else if (gainLossCents < 0) {
    lines.push({
      account: input.gainLossAccount,
      debitCents: Math.abs(gainLossCents),
      creditCents: 0,
      memo: 'Loss on disposal',
    });
  }

  return {
    reference: ref,
    disposalDate: input.disposalDate,
    costCents,
    accumulatedDepreciationCents,
    carryingAmountCents,
    proceedsCents,
    gainLossCents,
    gainLossLabel,
    draftOnly: true,
    lines,
  };
}

/**
 * Matches an accrual draft against an actual supplier invoice without mutating either record.
 */
export function matchAccrualToInvoice(
  reference: string,
  period: string,
  accruedAmount: string | number,
  actualInvoiceAmount: string | number | null,
): AccrualMatchResult {
  const accruedCents = parseIdrToCents(accruedAmount);
  if (actualInvoiceAmount === null || String(actualInvoiceAmount).trim() === '') {
    return { reference, period, accruedCents, actualInvoiceCents: null, varianceCents: null, status: 'unmatched' };
  }
  const actualInvoiceCents = parseIdrToCents(actualInvoiceAmount);
  const varianceCents = actualInvoiceCents - accruedCents;
  return {
    reference,
    period,
    accruedCents,
    actualInvoiceCents,
    varianceCents,
    status: varianceCents === 0 ? 'matched_exact' : 'matched_variance',
  };
}

/**
 * Builds an optional 13-week rolling cash forecast starting from an explicit opening balance.
 */
export function calculate13WeekCashForecast(
  openingAmount: string | number,
  weeklyItems: Array<{ weekIndex: number; kind: 'Cash in' | 'Cash out'; amount: string | number }>,
  multipliers?: { inflowMultiplier?: number; outflowMultiplier?: number },
): CashForecastPeriodRow[] {
  const inflowMult = multipliers?.inflowMultiplier ?? 1;
  const outflowMult = multipliers?.outflowMultiplier ?? 1;
  let running = parseIdrToCents(openingAmount);
  const weeks: CashForecastPeriodRow[] = Array.from({ length: 13 }, (_, idx) => ({
    period: `W${String(idx + 1).padStart(2, '0')}`,
    openingCents: 0,
    inflowCents: 0,
    outflowCents: 0,
    netCents: 0,
    closingCents: 0,
  }));

  for (const item of weeklyItems) {
    if (!Number.isInteger(item.weekIndex) || item.weekIndex < 1 || item.weekIndex > 13) {
      throw new Error('Week index must be between 1 and 13');
    }
    const v = parseIdrToCents(item.amount);
    if (v < 0) throw new Error('Use positive receipts and payments');
    const slot = weeks[item.weekIndex - 1];
    if (item.kind === 'Cash in') slot.inflowCents += Math.round(v * inflowMult);
    else slot.outflowCents += Math.round(v * outflowMult);
  }

  for (const w of weeks) {
    w.openingCents = running;
    w.netCents = w.inflowCents - w.outflowCents;
    running += w.netCents;
    formatCents(running);
    w.closingCents = running;
  }
  return weeks;
}

/**
 * Re-evaluates Month-End Close checklist items:
 * Any signed-off item whose `sourceVersion` changed after sign-off is automatically invalidated.
 * Never locks accounting periods.
 */
export function evaluateCloseChecklist(items: MonthEndCloseItem[]): {
  items: MonthEndCloseItem[];
  total: number;
  signedOff: number;
  invalidated: number;
  readyForOwnerReview: boolean;
} {
  const next = items.map((item) => {
    if (
      item.status === 'signed_off' &&
      item.signedOffSourceVersion !== null &&
      item.sourceVersion > item.signedOffSourceVersion
    ) {
      return { ...item, status: 'invalidated' as const };
    }
    return item;
  });

  const total = next.length;
  const signedOff = next.filter((i) => i.status === 'signed_off').length;
  const invalidated = next.filter((i) => i.status === 'invalidated').length;
  return {
    items: next,
    total,
    signedOff,
    invalidated,
    readyForOwnerReview: total > 0 && signedOff === total && invalidated === 0,
  };
}

export function createDefaultCloseChecklist(): MonthEndCloseItem[] {
  return [
    {
      id: 'chk-bank-recon',
      stepOrder: 1,
      category: 'reconciliation',
      title: 'Bank Statement Reconciliation Review',
      description: 'Confirm all unmatched bank lines are categorized or documented as timing items.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
    {
      id: 'chk-ar-ap',
      stepOrder: 2,
      category: 'subledger',
      title: 'AR / AP Historical Control Reconciliation',
      description: 'Compare GL 1120 and 2110 against point-in-time subledger balances.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
    {
      id: 'chk-inv-cutoff',
      stepOrder: 3,
      category: 'subledger',
      title: 'Inventory & Unbilled Delivery Challans',
      description: 'Review physical batch stock, in-transit shipments, and unbilled DCs.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
    {
      id: 'chk-prepaid-dep',
      stepOrder: 4,
      category: 'accruals',
      title: 'Fixed Asset Depreciation & Prepaid Amortization',
      description: 'Review draft monthly depreciation and prepaid release schedules before manual posting.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
    {
      id: 'chk-accruals',
      stepOrder: 5,
      category: 'accruals',
      title: 'Expense Accruals & Next-Month Reversals',
      description: 'Verify accrued bills vs received supplier invoices and confirm draft reversals.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
    {
      id: 'chk-tax-faktur',
      stepOrder: 6,
      category: 'tax',
      title: 'PPN / PPh Tax Period & Faktur Register Check',
      description: 'Confirm Faktur Pajak period linkage, PPh slips, and payment evidence flags.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
    {
      id: 'chk-tb-fs',
      stepOrder: 7,
      category: 'review',
      title: 'Trial Balance, P&L, Balance Sheet & Cash Flow Review',
      description: 'Confirm zero unbalanced journals and review variance commentary prior to owner sign-off.',
      status: 'pending',
      evidenceRef: '',
      reviewer: '',
      signedOffAt: null,
      sourceVersion: 1,
      signedOffSourceVersion: null,
    },
  ];
}

/**
 * Neutralizes spreadsheet formula injection while leaving negative currency values intact.
 */
export function sanitizeCsvCell(v: unknown): string {
  let s = String(v ?? '');
  if (typeof v === 'string' && /^\s*[=+@\-\t\r]/.test(s) && !/^-[0-9]+\.\d\d$/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replaceAll('"', '""')}"`;
}

export function formatCsvRows(rows: unknown[][]): string {
  return rows.map((row) => row.map(sanitizeCsvCell).join(',')).join('\r\n');
}
