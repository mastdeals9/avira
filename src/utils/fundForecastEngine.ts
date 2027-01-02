export type FundHorizonDays = 7 | 15 | 30 | 60 | 90;

export const FUND_HORIZONS: FundHorizonDays[] = [7, 15, 30, 60, 90];

export type FundItemCategory =
  | 'customer_collection'
  | 'supplier_ap'
  | 'committed_po'
  | 'open_expense'
  | 'import_duty'
  | 'tax_obligation'
  | 'payroll'
  | 'recurring_expense'
  | 'petty_cash_replenishment';

export interface ScheduledFundItem {
  id: string;
  direction: 'inflow' | 'outflow';
  category: FundItemCategory;
  reference: string;
  counterparty: string;
  dueDate: string;
  dueDaysFromAsOf: number;
  amountIdr: number;
  isOverdue: boolean;
  isEstimatedDate?: boolean;
}

export interface PettyCashBookInput {
  bookId: string;
  bookName: string;
  currentBalanceIdr: number;
  expensesLast90dIdr: number;
  lookbackDays?: number;
}

export interface PettyCashPredictionRow {
  bookId: string;
  bookName: string;
  currentBalanceIdr: number;
  dailyBurnRateIdr: number;
  projected15dNeedIdr: number;
  projected30dNeedIdr: number;
  safetyBufferIdr: number;
  daysOfRunway: number | null;
  recommendedReplenishmentIdr: number;
}

export interface HorizonForecastRow {
  horizonDays: FundHorizonDays;
  label: string;
  openingLiquidIdr: number;
  expectedCollectionsIdr: number;
  supplierPaymentsIdr: number;
  importAndDutyIdr: number;
  taxObligationsIdr: number;
  payrollAndRecurringIdr: number;
  pettyCashReplenishmentIdr: number;
  totalOutflowsIdr: number;
  netCashFlowIdr: number;
  projectedClosingIdr: number;
  shortfallAgainstZeroIdr: number;
  shortfallAgainstBufferIdr: number;
  alertLevel: 'healthy' | 'warning' | 'critical';
}

export interface FundShortageAlert {
  horizonDays: FundHorizonDays;
  severity: 'critical' | 'warning';
  projectedClosingIdr: number;
  shortfallIdr: number;
  message: string;
  topDrivers: string[];
}

export interface DynamicFundForecastResult {
  asOfDate: string;
  openingBankBalanceIdr: number;
  openingPettyCashBalanceIdr: number;
  openingLiquidIdr: number;
  minimumSafetyBufferIdr: number;
  horizons: HorizonForecastRow[];
  pettyCashPredictions: PettyCashPredictionRow[];
  totalRecommendedReplenishmentIdr: number;
  shortageAlerts: FundShortageAlert[];
  collectionsSchedule: ScheduledFundItem[];
  outflowsSchedule: ScheduledFundItem[];
}

export interface DynamicFundForecastInput {
  asOfDate: string;
  openingBankBalanceIdr: number;
  pettyCashBooks: PettyCashBookInput[];
  scheduledItems: ScheduledFundItem[];
  minimumSafetyBufferIdr?: number;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export function diffDaysUtc(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.slice(0, 10).split('-').map(Number);
  const [ty, tm, td] = toIso.slice(0, 10).split('-').map(Number);
  const fromMs = Date.UTC(fy, (fm || 1) - 1, fd || 1);
  const toMs = Date.UTC(ty, (tm || 1) - 1, td || 1);
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function addDaysUtc(iso: string, days: number): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function computePettyCashPredictions(
  books: PettyCashBookInput[],
  defaultLookbackDays = 90,
): PettyCashPredictionRow[] {
  return books.map((b) => {
    const lookback = Math.max(1, Number(b.lookbackDays ?? defaultLookbackDays));
    const current = round2(b.currentBalanceIdr);
    const totalBurn = Math.max(0, Number(b.expensesLast90dIdr || 0));
    const dailyBurn = round2(totalBurn / lookback);
    const projected15dNeed = round2(dailyBurn * 15);
    const projected30dNeed = round2(dailyBurn * 30);
    // 7-day operational safety buffer
    const safetyBuffer = round2(dailyBurn * 7);
    const daysOfRunway = dailyBurn > 0.01 ? Math.max(0, Math.round((current / dailyBurn) * 10) / 10) : null;
    const rawTarget = projected15dNeed + safetyBuffer;
    const rawReplenish = Math.max(0, rawTarget - current);
    // Round up to nearest Rp 50,000 when replenishment is needed
    const recommendedReplenishment =
      rawReplenish > 0 ? Math.ceil(rawReplenish / 50000) * 50000 : 0;

    return {
      bookId: b.bookId,
      bookName: b.bookName,
      currentBalanceIdr: current,
      dailyBurnRateIdr: dailyBurn,
      projected15dNeedIdr: projected15dNeed,
      projected30dNeedIdr: projected30dNeed,
      safetyBufferIdr: safetyBuffer,
      daysOfRunway,
      recommendedReplenishmentIdr: recommendedReplenishment,
    };
  });
}

export function computeDynamicFundForecast(
  input: DynamicFundForecastInput,
): DynamicFundForecastResult {
  const openingBank = round2(input.openingBankBalanceIdr);
  const pettyCashPredictions = computePettyCashPredictions(input.pettyCashBooks);
  const openingPetty = round2(
    pettyCashPredictions.reduce((s, p) => s + p.currentBalanceIdr, 0),
  );
  const openingLiquid = round2(openingBank + openingPetty);
  const totalRecommendedReplenishment = round2(
    pettyCashPredictions.reduce((s, p) => s + p.recommendedReplenishmentIdr, 0),
  );

  const minimumSafetyBuffer = round2(
    input.minimumSafetyBufferIdr ??
      pettyCashPredictions.reduce((s, p) => s + p.safetyBufferIdr, 0),
  );

  const allItems = [...input.scheduledItems].sort(
    (a, b) => a.dueDaysFromAsOf - b.dueDaysFromAsOf || b.amountIdr - a.amountIdr,
  );

  const collectionsSchedule = allItems.filter((i) => i.direction === 'inflow');
  const outflowsSchedule = allItems.filter((i) => i.direction === 'outflow');

  const horizons: HorizonForecastRow[] = [];
  const shortageAlerts: FundShortageAlert[] = [];

  for (const h of FUND_HORIZONS) {
    const inScope = allItems.filter((i) => i.dueDaysFromAsOf <= h);

    const expectedCollections = round2(
      inScope
        .filter((i) => i.direction === 'inflow')
        .reduce((s, i) => s + i.amountIdr, 0),
    );
    const supplierPayments = round2(
      inScope
        .filter(
          (i) =>
            i.direction === 'outflow' &&
            (i.category === 'supplier_ap' ||
              i.category === 'committed_po' ||
              i.category === 'open_expense'),
        )
        .reduce((s, i) => s + i.amountIdr, 0),
    );
    const importAndDuty = round2(
      inScope
        .filter((i) => i.direction === 'outflow' && i.category === 'import_duty')
        .reduce((s, i) => s + i.amountIdr, 0),
    );
    const taxObligations = round2(
      inScope
        .filter((i) => i.direction === 'outflow' && i.category === 'tax_obligation')
        .reduce((s, i) => s + i.amountIdr, 0),
    );
    const payrollAndRecurring = round2(
      inScope
        .filter(
          (i) =>
            i.direction === 'outflow' &&
            (i.category === 'payroll' || i.category === 'recurring_expense'),
        )
        .reduce((s, i) => s + i.amountIdr, 0),
    );

    // Petty cash replenishment is an immediate (<=15d) cash buffer transfer if needed
    const pettyReplenish = h >= 7 ? totalRecommendedReplenishment : 0;

    const totalOutflows = round2(
      supplierPayments + importAndDuty + taxObligations + payrollAndRecurring + pettyReplenish,
    );
    const netCashFlow = round2(expectedCollections - totalOutflows);
    const projectedClosing = round2(openingLiquid + netCashFlow);
    const shortfallZero = projectedClosing < 0 ? round2(Math.abs(projectedClosing)) : 0;
    const shortfallBuffer =
      projectedClosing < minimumSafetyBuffer
        ? round2(minimumSafetyBuffer - projectedClosing)
        : 0;

    const alertLevel: HorizonForecastRow['alertLevel'] =
      projectedClosing < 0
        ? 'critical'
        : projectedClosing < minimumSafetyBuffer
          ? 'warning'
          : 'healthy';

    horizons.push({
      horizonDays: h,
      label: `Next ${h} Days`,
      openingLiquidIdr: openingLiquid,
      expectedCollectionsIdr: expectedCollections,
      supplierPaymentsIdr: supplierPayments,
      importAndDutyIdr: importAndDuty,
      taxObligationsIdr: taxObligations,
      payrollAndRecurringIdr: payrollAndRecurring,
      pettyCashReplenishmentIdr: pettyReplenish,
      totalOutflowsIdr: totalOutflows,
      netCashFlowIdr: netCashFlow,
      projectedClosingIdr: projectedClosing,
      shortfallAgainstZeroIdr: shortfallZero,
      shortfallAgainstBufferIdr: shortfallBuffer,
      alertLevel,
    });

    if (alertLevel !== 'healthy') {
      const driverMap = new Map<string, number>();
      if (supplierPayments > 0) driverMap.set('Supplier AP / PO / Expenses', supplierPayments);
      if (importAndDuty > 0) driverMap.set('Import & Duty', importAndDuty);
      if (taxObligations > 0) driverMap.set('Tax Obligations', taxObligations);
      if (payrollAndRecurring > 0) driverMap.set('Payroll & Recurring', payrollAndRecurring);
      if (pettyReplenish > 0) driverMap.set('Petty Cash Replenishment', pettyReplenish);

      const topDrivers = Array.from(driverMap.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k}: Rp ${v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`);

      shortageAlerts.push({
        horizonDays: h,
        severity: alertLevel,
        projectedClosingIdr: projectedClosing,
        shortfallIdr: alertLevel === 'critical' ? shortfallZero : shortfallBuffer,
        message:
          alertLevel === 'critical'
            ? `${h}-day projected cash deficit of Rp ${shortfallZero.toLocaleString('en-US', { maximumFractionDigits: 0 })}`
            : `${h}-day projected closing balance falls below safety buffer by Rp ${shortfallBuffer.toLocaleString('en-US', { maximumFractionDigits: 0 })}`,
        topDrivers,
      });
    }
  }

  return {
    asOfDate: input.asOfDate,
    openingBankBalanceIdr: openingBank,
    openingPettyCashBalanceIdr: openingPetty,
    openingLiquidIdr: openingLiquid,
    minimumSafetyBufferIdr: minimumSafetyBuffer,
    horizons,
    pettyCashPredictions,
    totalRecommendedReplenishmentIdr: totalRecommendedReplenishment,
    shortageAlerts,
    collectionsSchedule,
    outflowsSchedule,
  };
}
