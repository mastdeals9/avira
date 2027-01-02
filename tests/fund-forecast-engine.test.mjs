import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  computeDynamicFundForecast,
  computePettyCashPredictions,
  FUND_HORIZONS,
} from '../src/utils/fundForecastEngine.ts';

test('Petty cash consumption prediction & recommended replenishment calculates 90d burn rate and 15d+7d buffer', () => {
  const predictions = computePettyCashPredictions([
    {
      bookId: 'book-1',
      bookName: 'Main Petty Cash',
      currentBalanceIdr: 500_000,
      expensesLast90dIdr: 9_000_000, // 100,000 / day
      lookbackDays: 90,
    },
    {
      bookId: 'book-2',
      bookName: 'Reserve Petty Cash',
      currentBalanceIdr: 5_000_000,
      expensesLast90dIdr: 900_000, // 10,000 / day
      lookbackDays: 90,
    },
  ]);

  assert.equal(predictions.length, 2);
  // Book 1: 100k/day -> 15d=1.5M + 7d=700k = 2.2M target - 500k current = 1.7M replenish; runway = 5 days
  assert.equal(predictions[0].dailyBurnRateIdr, 100_000);
  assert.equal(predictions[0].projected15dNeedIdr, 1_500_000);
  assert.equal(predictions[0].safetyBufferIdr, 700_000);
  assert.equal(predictions[0].daysOfRunway, 5);
  assert.equal(predictions[0].recommendedReplenishmentIdr, 1_700_000);

  // Book 2: 10k/day -> 220k target < 5M current -> 0 replenish; runway = 500 days
  assert.equal(predictions[1].dailyBurnRateIdr, 10_000);
  assert.equal(predictions[1].recommendedReplenishmentIdr, 0);
  assert.equal(predictions[1].daysOfRunway, 500);
});

test('Dynamic 7/15/30/60/90-day fund requirement forecast buckets collections, suppliers, import/duty, tax, payroll and flags shortage alerts', () => {
  const result = computeDynamicFundForecast({
    asOfDate: '2027-01-02',
    openingBankBalanceIdr: 10_000_000,
    pettyCashBooks: [
      {
        bookId: 'pc-1',
        bookName: 'Office Cash',
        currentBalanceIdr: 1_000_000,
        expensesLast90dIdr: 9_000_000, // 100k/day -> target 2.2M -> replenish 1.2M
      },
    ],
    scheduledItems: [
      {
        id: 'ar-1',
        direction: 'inflow',
        category: 'customer_collection',
        reference: 'SAPJ-27-001',
        counterparty: 'PT Alpha',
        dueDate: '2027-01-07',
        dueDaysFromAsOf: 5,
        amountIdr: 8_000_000,
        isOverdue: false,
      },
      {
        id: 'ap-1',
        direction: 'outflow',
        category: 'supplier_ap',
        reference: 'PINV-1',
        counterparty: 'Supplier A',
        dueDate: '2027-01-12',
        dueDaysFromAsOf: 10,
        amountIdr: 15_000_000,
        isOverdue: false,
      },
      {
        id: 'imp-1',
        direction: 'outflow',
        category: 'import_duty',
        reference: 'CONT-01',
        counterparty: 'PIB Customs Duty',
        dueDate: '2027-01-22',
        dueDaysFromAsOf: 20,
        amountIdr: 12_000_000,
        isOverdue: false,
      },
      {
        id: 'tax-1',
        direction: 'outflow',
        category: 'tax_obligation',
        reference: 'PPN 2026-12',
        counterparty: 'DJP',
        dueDate: '2027-02-15',
        dueDaysFromAsOf: 44,
        amountIdr: 5_000_000,
        isOverdue: false,
      },
      {
        id: 'pay-1',
        direction: 'outflow',
        category: 'payroll',
        reference: 'Payroll Feb',
        counterparty: 'Staff',
        dueDate: '2027-02-26',
        dueDaysFromAsOf: 55,
        amountIdr: 20_000_000,
        isOverdue: false,
      },
      {
        id: 'ar-2',
        direction: 'inflow',
        category: 'customer_collection',
        reference: 'SAPJ-27-002',
        counterparty: 'PT Beta',
        dueDate: '2027-03-18',
        dueDaysFromAsOf: 75,
        amountIdr: 50_000_000,
        isOverdue: false,
      },
    ],
  });

  assert.deepEqual(
    result.horizons.map((h) => h.horizonDays),
    FUND_HORIZONS,
  );
  assert.equal(result.openingLiquidIdr, 11_000_000);
  assert.equal(result.totalRecommendedReplenishmentIdr, 1_200_000);

  // 7d: opening 11M + 8M collection - 1.2M PC replenish = 17.8M (healthy)
  const h7 = result.horizons.find((h) => h.horizonDays === 7);
  assert.equal(h7?.projectedClosingIdr, 17_800_000);
  assert.equal(h7?.alertLevel, 'healthy');

  // 15d: 17.8M - 15M supplier = 2.8M (healthy, above 700k buffer)
  const h15 = result.horizons.find((h) => h.horizonDays === 15);
  assert.equal(h15?.projectedClosingIdr, 2_800_000);
  assert.equal(h15?.alertLevel, 'healthy');

  // 30d: 2.8M - 12M import/duty = -9.2M (critical shortage!)
  const h30 = result.horizons.find((h) => h.horizonDays === 30);
  assert.equal(h30?.projectedClosingIdr, -9_200_000);
  assert.equal(h30?.shortfallAgainstZeroIdr, 9_200_000);
  assert.equal(h30?.alertLevel, 'critical');

  // 60d: -9.2M - 5M tax - 20M payroll = -34.2M (critical shortage!)
  const h60 = result.horizons.find((h) => h.horizonDays === 60);
  assert.equal(h60?.projectedClosingIdr, -34_200_000);
  assert.equal(h60?.alertLevel, 'critical');

  // 90d: -34.2M + 50M ar-2 = +15.8M (recovers to healthy!)
  const h90 = result.horizons.find((h) => h.horizonDays === 90);
  assert.equal(h90?.projectedClosingIdr, 15_800_000);
  assert.equal(h90?.alertLevel, 'healthy');

  assert.equal(result.shortageAlerts.length, 2);
  assert.equal(result.shortageAlerts[0].horizonDays, 30);
  assert.equal(result.shortageAlerts[1].horizonDays, 60);
});

test('FinancePlanningSuite & financePlanningService wire dynamic 7-90d forecast, shortage alerts, and petty cash prediction', () => {
  const suiteSrc = readFileSync(
    new URL('../src/components/finance/planning/FinancePlanningSuite.tsx', import.meta.url),
    'utf8',
  );
  const svcSrc = readFileSync(
    new URL('../src/utils/financePlanningService.ts', import.meta.url),
    'utf8',
  );

  assert.match(svcSrc, /export async function fetchDynamicFundForecast\(/);
  assert.match(svcSrc, /import_cost_estimates/);
  assert.match(svcSrc, /petty_cash_transactions/);
  assert.match(suiteSrc, /7 \/ 15 \/ 30 \/ 60 \/ 90 Days/);
  assert.match(suiteSrc, /Projected Fund Shortage Alerts/);
  assert.match(suiteSrc, /Petty Cash Consumption Prediction/);
  assert.match(suiteSrc, /Expected Customer Collections/);
});
