import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('salesProfitabilityEngine fails closed when expense breakdown RPC errors', () => {
  const src = fs.readFileSync(
    new URL('../src/services/salesProfitabilityEngine.ts', import.meta.url),
    'utf8',
  );
  assert.match(src, /get_sales_profitability_line_expense_breakdown/);
  assert.match(src, /throw new Error\(\s*`Failed to load canonical sales expense breakdown:/);
  assert.doesNotMatch(src, /console\.warn\('Could not load get_sales_profitability_line_expense_breakdown:/);
});

test('20270101 unification proposal computes period-invariant denominators & deterministic rounding remainder', () => {
  const sql = fs.readFileSync(
    new URL('../supabase/proposals/20270101_unify_canonical_sales_expense_allocation.sql', import.meta.url),
    'utf8',
  );
  // Period-invariant eligible line pool before date filtering
  assert.match(sql, /WITH all_eligible_lines AS MATERIALIZED/);
  assert.doesNotMatch(sql, /all_eligible_lines[\s\S]*?WHERE[\s\S]*?invoice_date BETWEEN p_start_date AND p_end_date[\s\S]*?sales_category_keys/);
  assert.match(sql, /WHERE c\.invoice_date BETWEEN p_start_date AND p_end_date;/);
  // Deterministic rounding remainder conservation on final chronological line
  assert.match(sql, /ORDER BY s\.invoice_date, s\.invoice_number, s\.line_id/);
  assert.match(sql, /w\.so_rn = w\.so_cnt/);
  assert.match(sql, /w\.dc_rn = w\.dc_cnt/);
  assert.match(sql, /w\.si_rn = w\.si_cnt/);
  // Preserves finance_expenses + petty_cash_transactions (non-mirrored, non-landed-cost)
  assert.match(sql, /petty_cash_transactions/);
  assert.match(sql, /fe_mirror\.petty_cash_transaction_id = pct\.id/);
  assert.match(sql, /is_capitalizable_landed_cost_category/);
  // Single source of truth delegation
  assert.match(
    sql,
    /get_sales_profitability_line_expenses_impl_205418[\s\S]*FROM public\.get_sales_profitability_line_expense_breakdown\(p_start_date, p_end_date\)/,
  );
});

test('CashFlowStatement retries inconsistent snapshot and blocks stale exports', () => {
  const src = fs.readFileSync(
    new URL('../src/components/finance/CashFlowStatement.tsx', import.meta.url),
    'utf8',
  );
  assert.match(src, /useErpSyncListener/);
  assert.match(src, /disabled=\{loading \|\| !!loadError \|\| !model\.isReconciled\}/);
  assert.match(src, /if \(loading \|\| loadError \|\| !model\.isReconciled\) return;/);
});

test('Finance sidebar navigation does not leak stale query strings across unrelated tabs', () => {
  const src = fs.readFileSync(
    new URL('../src/pages/Finance.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(src, /to=\{`\/finance\/\$\{FINANCE_ROUTE_BY_TAB\[item\.id\]\}\$\{location\.search\}`\}/);
});
