import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

function loadTsModule(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`);
}

const { computeDaysPastDue, classifyAgeingBucket } = await loadTsModule(
  new URL('../src/utils/historicalAgeing.ts', import.meta.url),
);

test('future-due invoices return negative days and Not Yet Due bucket (never Due Today)', () => {
  const d = computeDaysPastDue('2027-01-15', '2026-12-30');
  assert.equal(d, -16);
  assert.equal(classifyAgeingBucket(d), 'not_yet_due');
});

test('missing/blank/invalid due_date returns null and Due Date Missing bucket (never Due Today)', () => {
  assert.equal(computeDaysPastDue(null, '2026-12-30'), null);
  assert.equal(computeDaysPastDue(undefined, '2026-12-30'), null);
  assert.equal(computeDaysPastDue('', '2026-12-30'), null);
  assert.equal(computeDaysPastDue('not-a-date', '2026-12-30'), null);
  assert.equal(classifyAgeingBucket(null), 'due_date_missing');
  assert.equal(classifyAgeingBucket(NaN), 'due_date_missing');
});

test('explicit finance.cash_flow denial takes precedence over inherited finance.balance_sheet access', async () => {
  const permSrc = fs.readFileSync(
    new URL('../src/utils/permissions.ts', import.meta.url),
    'utf8',
  );
  const fnMatch = permSrc.match(/export function canInheritCashFlowFromBalanceSheet[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'canInheritCashFlowFromBalanceSheet must be exported from src/utils/permissions.ts');
  const transpiled = ts.transpileModule(fnMatch[0], {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { canInheritCashFlowFromBalanceSheet } = await import(
    `data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`
  );
  const deniedMap = new Map([
    ['finance.balance_sheet', { allowed: true, source: 'role' }],
    ['finance.cash_flow', { allowed: false, source: 'user_override' }],
  ]);
  const allowedOverrideMap = new Map([
    ['finance.balance_sheet', { allowed: true, source: 'role' }],
    ['finance.cash_flow', { allowed: true, source: 'user_override' }],
  ]);
  const legacyRoleMap = new Map([
    ['finance.balance_sheet', { allowed: true, source: 'role' }],
  ]);
  assert.equal(canInheritCashFlowFromBalanceSheet(deniedMap, true), false);
  assert.equal(canInheritCashFlowFromBalanceSheet(allowedOverrideMap, true), true);
  assert.equal(canInheritCashFlowFromBalanceSheet(legacyRoleMap, true), true);
  assert.equal(canInheritCashFlowFromBalanceSheet(legacyRoleMap, false), false);

  const financeSrc = fs.readFileSync(
    new URL('../src/pages/Finance.tsx', import.meta.url),
    'utf8',
  );
  assert.match(financeSrc, /canInheritCashFlowFromBalanceSheet\(effectivePermissions,\s*tabs\.has\('balance_sheet'\)\)/);
});

test('AgeingReport hides AR KPIs and empty-state when loadError exists', () => {
  const src = fs.readFileSync(
    new URL('../src/pages/reports/AgeingReport.tsx', import.meta.url),
    'utf8',
  );
  assert.match(src, /!isHistoricalAp && !loadError/);
  assert.match(src, /Due Date Missing/);
});

test('non-overlapping ageing bucket boundaries cover all integers cleanly', () => {
  assert.equal(classifyAgeingBucket(-1), 'not_yet_due');
  assert.equal(classifyAgeingBucket(0), 'due_today');
  assert.equal(classifyAgeingBucket(1), 'days_1_30');
  assert.equal(classifyAgeingBucket(30), 'days_1_30');
  assert.equal(classifyAgeingBucket(31), 'days_31_60');
  assert.equal(classifyAgeingBucket(60), 'days_31_60');
  assert.equal(classifyAgeingBucket(61), 'days_61_90');
  assert.equal(classifyAgeingBucket(90), 'days_61_90');
  assert.equal(classifyAgeingBucket(91), 'days_91_plus');
});

test('permissionCatalog registers finance.cash_flow alongside finance.balance_sheet', () => {
  const src = fs.readFileSync(
    new URL('../src/utils/permissionCatalog.ts', import.meta.url),
    'utf8',
  );
  const matches = src.match(/finance\.cash_flow/g) || [];
  assert.ok(matches.length >= 2, 'Expected finance.cash_flow in catalog and default role set');
});

test('AgeingReport resolves customer/supplier names and separates AP state from AR empty state', () => {
  const src = fs.readFileSync(
    new URL('../src/pages/reports/AgeingReport.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(src.includes('customer_name: r.customer_id'), false);
  assert.match(src, /from\('customers'\)/);
  assert.match(src, /from\('suppliers'\)/);
  assert.match(src, /computeDaysPastDue/);
  assert.match(src, /!isHistoricalAp/);
});
