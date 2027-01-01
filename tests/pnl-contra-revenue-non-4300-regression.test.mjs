import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { transformSync } from 'esbuild';

function loadFinancialReportModel() {
  const raw = fs.readFileSync('src/utils/financialReportModel.ts', 'utf8');
  const out = transformSync(raw, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const fn = new Function('exports', 'module', 'require', out.code);
  fn(mod.exports, mod, () => ({}));
  return mod.exports;
}

const { classifyPnLAccount, buildPnLModel } = loadFinancialReportModel();

test('classifyPnLAccount classifies a non-4300 contra_revenue account as sales_returns', () => {
  const cls = classifyPnLAccount({
    code: '4350',
    name: 'Customer Rebates & Allowances',
    account_type: 'contra_revenue',
    account_group: 'Revenue',
  });
  assert.equal(cls, 'sales_returns');
});

test('buildPnLModel deducts both 4300 and non-4300 contra_revenue accounts from net revenue and net income', () => {
  const periodTB = [
    { code: '4100', name: 'Product Sales', account_type: 'revenue', account_group: 'Revenue', debit: 0, credit: 10000000, balance: -10000000 },
    { code: '4300', name: 'Sales Returns', account_type: 'contra_revenue', account_group: 'Revenue', debit: 500000, credit: 0, balance: 500000 },
    { code: '4350', name: 'Volume Rebates', account_type: 'contra_revenue', account_group: 'Revenue', debit: 250000, credit: 0, balance: 250000 },
    { code: '5100', name: 'COGS', account_type: 'expense', account_group: 'COGS', debit: 6000000, credit: 0, balance: 6000000 },
    { code: '6400', name: 'Office Expenses', account_type: 'expense', account_group: 'Operating Expenses', debit: 1000000, credit: 0, balance: 1000000 },
  ];

  const pnl = buildPnLModel(periodTB);
  assert.equal(pnl.grossSales, 10000000, 'Gross sales must equal 4100 credit');
  assert.equal(pnl.contraRevenue, -750000, 'Contra revenue must include both 4300 (500k) and non-4300 contra_revenue 4350 (250k)');
  assert.equal(pnl.netRevenue, 9250000, 'Net revenue must be 10,000,000 - 750,000 = 9,250,000');
  assert.equal(pnl.grossProfit, 3250000, 'Gross profit must be 9,250,000 - 6,000,000 = 3,250,000');
  assert.equal(pnl.netProfit, 2250000, 'Net profit must be 3,250,000 - 1,000,000 = 2,250,000');
});
