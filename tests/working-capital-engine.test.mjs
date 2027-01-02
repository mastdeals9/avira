import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildWorkingCapitalReport,
  calculateEffectiveUsdIdrRate,
  calculateWorkingCapitalRequest,
  formatIdrCode,
  formatUsdCode,
} from '../src/utils/workingCapitalEngine.ts';

test('Working Capital monthly report: opening carry-forward, multi-rate USD receipts, split allocations, PPh/PPN/BPJS/capex/deposits, deduplication & internal transfer exclusion', () => {
  assert.equal(calculateEffectiveUsdIdrRate(1000, 16250000), 16250);
  assert.equal(formatIdrCode(16250000), 'IDR 16,250,000');
  assert.equal(formatUsdCode(1000), 'USD 1,000.00');
  assert.doesNotMatch(formatIdrCode(1000), /Rp|INR/);
  assert.doesNotMatch(formatUsdCode(100), /Rp|INR/);

  const report = buildWorkingCapitalReport({
    startDate: '2026-02-01',
    endDate: '2026-02-28',
    displayUsdIdrRate: 16200,
    receipts: [
      // Jan 2026 receipt -> carried forward into Feb opening balance
      {
        id: 'rc-jan',
        receiptDate: '2026-01-15',
        sender: 'Partner India',
        fundCode: 'office_operating',
        usdAmount: 2000,
        exchangeRate: 16000,
        idrReceived: 32_000_000,
        bankChargesIdr: 0,
      },
      // Two Feb 2026 USD remittances at different historical rates
      {
        id: 'rc-feb-1',
        receiptDate: '2026-02-03',
        sender: 'Partner India',
        fundCode: 'office_operating',
        usdAmount: 1000,
        exchangeRate: 16100,
        idrReceived: 16_100_000,
        bankChargesIdr: 50_000,
      },
      {
        id: 'rc-feb-2',
        receiptDate: '2026-02-18',
        sender: 'Partner India',
        fundCode: 'office_operating',
        usdAmount: 1500,
        exchangeRate: 16300,
        idrReceived: 24_450_000,
        bankChargesIdr: 0,
      },
    ],
    overrides: [
      // Mixed office + Bizpark warehouse split on exp-split
      { sourceType: 'expense', sourceId: 'exp-split', fundCode: 'office_operating', allocatedIdr: 1_200_000 },
      { sourceType: 'expense', sourceId: 'exp-split', fundCode: 'warehouse_bizpark', allocatedIdr: 800_000 },
    ],
    events: [
      // Jan 2026 office expense -> reduces Feb opening balance from 32M to 27M
      {
        sourceType: 'expense',
        sourceId: 'exp-jan',
        date: '2026-01-20',
        subject: 'Jan Payroll',
        direction: 'debit',
        amountIdr: 5_000_000,
        expenseCategory: 'salary',
        taxClassification: 'operating',
      },
      // Feb split expense (Office 1.2M + Warehouse 0.8M)
      {
        sourceType: 'expense',
        sourceId: 'exp-split',
        date: '2026-02-05',
        subject: 'Shared Electricity & Facility',
        direction: 'debit',
        amountIdr: 2_000_000,
        expenseCategory: 'electricity',
        taxClassification: 'operating',
      },
      // Duplicate of exp-split -> must be ignored!
      {
        sourceType: 'expense',
        sourceId: 'exp-split',
        date: '2026-02-05',
        subject: 'Duplicate Shared Electricity',
        direction: 'debit',
        amountIdr: 2_000_000,
        expenseCategory: 'electricity',
        taxClassification: 'operating',
      },
      // Internal petty cash replenishment -> must be ignored!
      {
        sourceType: 'petty_cash',
        sourceId: 'pc-replenish',
        date: '2026-02-06',
        subject: 'Bank to Petty Cash Transfer',
        direction: 'debit',
        amountIdr: 3_000_000,
        taxClassification: 'operating',
        isInternalTransfer: true,
      },
      // Unpaid accrual -> must be ignored from utilisation!
      {
        sourceType: 'expense',
        sourceId: 'exp-unpaid',
        date: '2026-02-07',
        subject: 'Unpaid Accrued Bill',
        direction: 'debit',
        amountIdr: 9_000_000,
        expenseCategory: 'office_admin',
        taxClassification: 'operating',
        isUnpaidAccrual: true,
      },
      // PPh21 & BPJS cash payments -> included in Office Operating
      {
        sourceType: 'tax_payment',
        sourceId: 'tp-pph21',
        date: '2026-02-10',
        subject: 'PPh21 Remittance',
        direction: 'debit',
        amountIdr: 750_000,
        expenseCategory: 'tax_pph',
        taxClassification: 'withheld_deduction',
      },
      {
        sourceType: 'tax_payment',
        sourceId: 'tp-bpjs',
        date: '2026-02-11',
        subject: 'BPJS Kesehatan',
        direction: 'debit',
        amountIdr: 450_000,
        expenseCategory: 'bpjs',
        taxClassification: 'bpjs_contribution',
      },
      // Refund / reversal -> credits Office Operating
      {
        sourceType: 'expense',
        sourceId: 'exp-refund',
        date: '2026-02-12',
        subject: 'Vendor Refund',
        direction: 'credit',
        amountIdr: 200_000,
        expenseCategory: 'office_admin',
        taxClassification: 'refund_reversal',
      },
      // Capital purchase -> Office Renovation
      {
        sourceType: 'expense',
        sourceId: 'exp-capex',
        date: '2026-02-14',
        subject: 'Office Laptop Purchase',
        direction: 'debit',
        amountIdr: 12_000_000,
        expenseCategory: 'fixed_asset',
        taxClassification: 'capital_purchase',
      },
      // Import duty / PPN -> Product / Import / Logistics
      {
        sourceType: 'tax_payment',
        sourceId: 'tp-pib',
        date: '2026-02-15',
        subject: 'PIB Import Duty & PPN',
        direction: 'debit',
        amountIdr: 8_500_000,
        expenseCategory: 'pib_import',
        taxClassification: 'recoverable_ppn',
      },
    ],
  });

  const office = report.fundSummaries.find((f) => f.fundCode === 'office_operating');
  const warehouse = report.fundSummaries.find((f) => f.fundCode === 'warehouse_bizpark');
  const reno = report.fundSummaries.find((f) => f.fundCode === 'office_renovation');
  const imp = report.fundSummaries.find((f) => f.fundCode === 'product_import_logistics');

  // Office Operating: opening 32M - 5M = 27M; credits = 16.1M + 24.45M + 0.2M = 40.75M (USD 2,500 + 0.2M/16200)
  // debits = 50k (fee) + 1.2M (split) + 750k (PPh21) + 450k (BPJS) = 2,450,000
  // closing = 27M + 40.75M - 2.45M = 65,300,000
  assert.equal(office?.openingBalanceIdr, 27_000_000);
  assert.equal(office?.totalCreditsIdr, 40_750_000);
  assert.equal(office?.totalDebitsIdr, 2_450_000);
  assert.equal(office?.closingBalanceIdr, 65_300_000);
  assert.equal(office?.receiptsInPeriod.length, 2);

  // Warehouse Bizpark: split 800,000
  assert.equal(warehouse?.totalDebitsIdr, 800_000);
  assert.equal(warehouse?.closingBalanceIdr, -800_000);

  // Office Renovation: capex 12,000,000
  assert.equal(reno?.totalDebitsIdr, 12_000_000);

  // Product / Import / Logistics: PIB 8,500,000
  assert.equal(imp?.totalDebitsIdr, 8_500_000);

  // Running balance check on last row of Office Operating
  const lastRow = office?.rows[office.rows.length - 1];
  assert.equal(lastRow?.balanceIdr, 65_300_000);
});

test('Working Capital Request calculates IDR & USD correctly', () => {
  const req = calculateWorkingCapitalRequest({
    fundCode: 'office_operating',
    currentBalanceIdr: -2_000_000,
    upcomingUnpaidObligationsIdr: 5_000_000,
    predictedFutureExpensesIdr: 20_000_000,
    safetyBufferIdr: 3_000_000,
    confirmedFutureReceiptsIdr: 10_000_000,
    expectedUsdIdrRate: 16000,
  });
  // Need = -(-2M) + 5M + 20M + 3M - 10M = 20M IDR -> 1,250 USD
  assert.equal(req.recommendedIdr, 20_000_000);
  assert.equal(req.adjustedIdr, 20_000_000);
  assert.equal(req.requestedUsd, 1250);
});

test('UI routing, export currency rules (IDR/USD, no Rp/INR), and SQL proposal contracts hold', () => {
  const financeSrc = readFileSync(new URL('../src/pages/Finance.tsx', import.meta.url), 'utf8');
  const caSrc = readFileSync(new URL('../src/components/finance/CAReports.tsx', import.meta.url), 'utf8');
  const exportSrc = readFileSync(new URL('../src/utils/workingCapitalExport.ts', import.meta.url), 'utf8');
  const sqlSrc = readFileSync(new URL('../scripts/proposals/20270102_06_working_capital_fund_utilisation.sql', import.meta.url), 'utf8');

  assert.match(financeSrc, /working_capital:\s*'working-capital'/);
  assert.match(financeSrc, /WorkingCapitalReport/);
  assert.match(caSrc, /onOpenWorkingCapital/);
  assert.match(exportSrc, /PT\. SHUBHAM ANZEN PHARMA JAYA/);
  assert.match(exportSrc, /CREDIT \(IDR\)/);
  assert.doesNotMatch(exportSrc, /\bINR\b/);
  assert.match(sqlSrc, /working_capital_funds/);
  assert.match(sqlSrc, /working_capital_receipts/);
  assert.match(sqlSrc, /working_capital_allocations/);
});
