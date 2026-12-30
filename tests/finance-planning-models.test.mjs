import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import {
  calculate13WeekCashForecast,
  calculateAssetDisposal,
  calculateFinancePlan,
  createDefaultCloseChecklist,
  evaluateCloseChecklist,
  formatCsvRows,
  matchAccrualToInvoice,
} from '../src/utils/financePlanningModels.ts';

const P = '2026-12';
const assetRow = {
  kind: 'Asset',
  reference: 'Machine',
  startMonth: P,
  amount: '110',
  lifeMonths: 3,
  residualAmount: '10',
  debitAccount: '6150',
  creditAccount: '1290',
};

test('residual and year rollover distribute exact cent remainder', () => {
  const res = calculateFinancePlan([assetRow], P);
  assert.deepEqual(
    res.drafts.map((d) => [d.period, d.amountCents]),
    [
      ['2026-12', 3334],
      ['2027-01', 3333],
      ['2027-02', 3333],
    ],
  );
  assert.equal(res.drafts.every((d) => d.draftOnly === true), true);
});

test('prepaid exact cent conservation across 1..600 months', () => {
  for (let n = 1; n <= 600; n++) {
    const res = calculateFinancePlan(
      [
        {
          kind: 'Prepaid',
          reference: 'rent',
          startMonth: P,
          amount: '23456.78',
          lifeMonths: n,
          debitAccount: '6110',
          creditAccount: '1150',
        },
      ],
      P,
    );
    const total = res.drafts.reduce((sum, d) => sum + d.amountCents, 0);
    assert.equal(total, 2345678);
  }
});

test('accrual generates matching next-month reversal draft', () => {
  const res = calculateFinancePlan(
    [
      {
        kind: 'Accrual',
        reference: 'utilities',
        startMonth: P,
        amount: '25',
        debitAccount: '6120',
        creditAccount: '2190',
      },
    ],
    P,
  );
  assert.equal(res.drafts.length, 2);
  assert.deepEqual(
    [res.drafts[1].period, res.drafts[1].entryType, res.drafts[1].debitAccount, res.drafts[1].creditAccount, res.drafts[1].amountCents],
    ['2027-01', 'Reversal', '2190', '6120', 2500],
  );
});

test('budget vs actual computes variance and YTD accurately', () => {
  const res = calculateFinancePlan(
    [
      { kind: 'Budget', reference: 'Travel', startMonth: '2026-11', amount: '10' },
      { kind: 'Actual', reference: 'Travel', startMonth: '2026-11', amount: '8' },
      { kind: 'Budget', reference: 'Travel', startMonth: P, amount: '5' },
      { kind: 'Actual', reference: 'Travel', startMonth: P, amount: '2' },
    ],
    P,
  );
  assert.equal(res.budget[0].budgetCents, 500);
  assert.equal(res.budget[0].actualCents, 200);
  assert.equal(res.budget[0].varianceCents, -300);
  assert.equal(res.budget[0].variancePct, -60);
  assert.equal(res.budgetYtd[0].ytdBudgetCents, 1500);
  assert.equal(res.budgetYtd[0].ytdActualCents, 1000);
  assert.equal(res.budgetYtd[0].ytdVarianceCents, -500);
});

test('missing actual never fabricates zero variance', () => {
  const res = calculateFinancePlan([{ kind: 'Budget', reference: 'Rent', startMonth: P, amount: '5' }], P);
  assert.equal(res.budget[0].actualCents, null);
  assert.equal(res.budget[0].varianceCents, null);
  assert.equal(res.budget[0].variancePct, null);
});

test('rolling 12-month cash forecast handles rollover and missing opening', () => {
  const res = calculateFinancePlan(
    [
      { kind: 'Opening cash', reference: 'Open', startMonth: P, amount: '10' },
      { kind: 'Cash out', reference: 'Bill', startMonth: P, amount: '12' },
      { kind: 'Cash in', reference: 'AR', startMonth: '2027-01', amount: '1' },
    ],
    P,
  );
  assert.deepEqual(
    [res.cashForecast[1].period, res.cashForecast[1].openingCents, res.cashForecast[1].inflowCents, res.cashForecast[1].outflowCents, res.cashForecast[1].closingCents],
    ['2027-01', -200, 100, 0, -100],
  );
  assert.equal(calculateFinancePlan([], P).missingOpeningCash, true);
  assert.equal(calculateFinancePlan([], P).cashForecast.length, 0);
});

test('13-week forecast applies scenario multipliers accurately', () => {
  const weeks = calculate13WeekCashForecast(
    '100',
    [
      { weekIndex: 1, kind: 'Cash in', amount: '50' },
      { weekIndex: 2, kind: 'Cash out', amount: '20' },
    ],
    { inflowMultiplier: 0.8, outflowMultiplier: 1.1 },
  );
  assert.equal(weeks.length, 13);
  assert.equal(weeks[0].closingCents, 14000);
  assert.equal(weeks[1].closingCents, 11800);
});

test('rejects duplicate, invalid month, and excluded loan account 1310 on fixed assets', () => {
  assert.throws(() => calculateFinancePlan([assetRow, assetRow], P), /Duplicate/);
  assert.throws(() => calculateFinancePlan([{ kind: 'Actual', reference: 'q', startMonth: '2026-13', amount: '5' }], P));
  assert.throws(
    () =>
      calculateFinancePlan(
        [{ ...assetRow, reference: 'LoanBad', debitAccount: '1310', creditAccount: '111101' }],
        P,
      ),
    /Excluded account code/,
  );
});

test('asset disposal computes balanced gain/loss draft entries', () => {
  const res = calculateAssetDisposal({
    reference: 'FA-01',
    cost: '1000',
    accumulatedDepreciation: '600',
    proceeds: '550',
    disposalDate: '2026-12-30',
    assetAccount: '1210',
    accumulatedDepAccount: '1290',
    proceedsAccount: '111101',
    gainLossAccount: '7900',
  });
  assert.equal(res.carryingAmountCents, 40000);
  assert.equal(res.gainLossCents, 15000);
  assert.equal(res.gainLossLabel, 'gain');
  const dr = res.lines.reduce((s, l) => s + l.debitCents, 0);
  const cr = res.lines.reduce((s, l) => s + l.creditCents, 0);
  assert.equal(dr, cr);
});

test('accrual invoice matching reports exact match, variance, and unmatched', () => {
  assert.equal(matchAccrualToInvoice('A1', P, '100', null).status, 'unmatched');
  assert.equal(matchAccrualToInvoice('A1', P, '100', '100.00').status, 'matched_exact');
  const variance = matchAccrualToInvoice('A1', P, '100', '112.50');
  assert.equal(variance.status, 'matched_variance');
  assert.equal(variance.varianceCents, 1250);
});

test('month-end close invalidates sign-off when sourceVersion advances', () => {
  const items = createDefaultCloseChecklist();
  items[0].status = 'signed_off';
  items[0].signedOffSourceVersion = 1;
  items[0].sourceVersion = 2;
  const evaluated = evaluateCloseChecklist(items);
  assert.equal(evaluated.items[0].status, 'invalidated');
  assert.equal(evaluated.invalidated, 1);
  assert.equal(evaluated.readyForOwnerReview, false);
});

test('CSV export neutralizes formula injection while preserving negative amounts', () => {
  assert.equal(formatCsvRows([['=1', 'a"b', '-12.34']]), `"'=1","a""b","-12.34"`);
});

test('explicit finance.planning denial overrides inherited balance_sheet access', async () => {
  const permSrc = fs.readFileSync(new URL('../src/utils/permissions.ts', import.meta.url), 'utf8');
  const match = permSrc.match(/export function canInheritPlanningFromBalanceSheet[\s\S]*?\n\}/);
  assert.ok(match, 'canInheritPlanningFromBalanceSheet should exist in src/utils/permissions.ts');
  const transpiled = ts.transpileModule(match[0], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { canInheritPlanningFromBalanceSheet } = await import(
    `data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`
  );
  const denied = new Map([
    ['finance.balance_sheet', { key: 'finance.balance_sheet', allowed: true, source: 'inherited' }],
    ['finance.planning', { key: 'finance.planning', allowed: false, source: 'custom_deny' }],
  ]);
  assert.equal(canInheritPlanningFromBalanceSheet(denied, true), false);
  const noExplicit = new Map([
    ['finance.balance_sheet', { key: 'finance.balance_sheet', allowed: true, source: 'inherited' }],
  ]);
  assert.equal(canInheritPlanningFromBalanceSheet(noExplicit, true), true);
  assert.equal(canInheritPlanningFromBalanceSheet(noExplicit, false), false);
});

test('FinancePlanningSuite eliminates localStorage and wires OCC + live GL/cash/audit', () => {
  const uiSrc = fs.readFileSync(
    new URL('../src/components/finance/planning/FinancePlanningSuite.tsx', import.meta.url),
    'utf8',
  );
  const svcSrc = fs.readFileSync(
    new URL('../src/utils/financePlanningService.ts', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(uiSrc, /window\.localStorage|localStorage\.getItem|localStorage\.setItem/);
  assert.doesNotMatch(svcSrc, /window\.localStorage|localStorage\.getItem|localStorage\.setItem/);
  assert.match(svcSrc, /\.eq\('row_version',\s*(?:item\.|row\.)rowVersion\)/);
  assert.match(svcSrc, /invoicedByPoId/);
  assert.match(svcSrc, /finance_planning_audit_log/);
  assert.match(uiSrc, /signedOffSourceSignature !== liveSig/);
});

test('SQL proposals enforce temporal receipt date guard, OCC row_version, and append-only audit log', () => {
  const invSql = fs.readFileSync(
    new URL('../supabase/proposals/20261230_fix_inventory_operational_physical_ledger.sql', import.meta.url),
    'utf8',
  );
  const planSql = fs.readFileSync(
    new URL('../supabase/proposals/20261230_finance_planning_modules.sql', import.meta.url),
    'utf8',
  );
  assert.match(invSql, /tx_receipts/);
  assert.match(invSql, /partial_receipt/);
  assert.match(invSql, /purchase_invoice_receiving/);
  assert.match(invSql, /tx_dispatches/);
  assert.match(invSql, /legacy_dc_deliveries/);
  assert.match(invSql, /delivery_challan_reversal/);
  assert.doesNotMatch(invSql, /MAX\(it\.transaction_date\)/);
  assert.doesNotMatch(invSql, /SAPJ-26-057|SAPJ-26-066|EX\/PG\/26-27\/M014/);
  assert.match(planSql, /finance_planning_audit_log/);
  assert.match(planSql, /user_permission_overrides/);
  assert.match(planSql, /tg_finance_planning_version_and_audit/);
  assert.match(planSql, /signed_off_source_signature/);
  assert.match(planSql, /REVOKE UPDATE, DELETE ON public\.finance_planning_audit_log FROM authenticated/);
});

test('financePlanningService uses authoritative schema columns, pagination, tax/PPh deductions, and strict FX', async () => {
  const svcSrc = fs.readFileSync(
    new URL('../src/utils/financePlanningService.ts', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(svcSrc, /select\([^)]*updated_at[^)]*\)\s*\.gte\('entry_date'/);
  assert.doesNotMatch(svcSrc, /bank_statement_lines[\s\S]{0,120}\.status\b/);
  assert.match(svcSrc, /reconciliation_status/);
  assert.match(svcSrc, /posted_at, created_at, cancelled_at/);
  assert.match(svcSrc, /readAllRows/);
  assert.match(svcSrc, /tax_payments/);
  assert.match(svcSrc, /pph_treatment/);

  const match = svcSrc.match(/export function convertToIdrStrict[\s\S]*?\n\}/);
  assert.ok(match, 'convertToIdrStrict must exist');
  const transpiled = ts.transpileModule(match[0], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { convertToIdrStrict } = await import(
    `data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`
  );
  assert.equal(convertToIdrStrict(1000, 'IDR', null), 1000);
  assert.equal(convertToIdrStrict(100, 'USD', null), null);
  assert.equal(convertToIdrStrict(100, 'USD', 0), null);
  assert.equal(convertToIdrStrict(100, 'USD', 16250), 1625000);
});
