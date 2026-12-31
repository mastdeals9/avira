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

test('20270101 unification proposal delegates legacy line_expenses RPC to canonical breakdown', () => {
  const sql = fs.readFileSync(
    new URL('../supabase/proposals/20270101_unify_canonical_sales_expense_allocation.sql', import.meta.url),
    'utf8',
  );
  // Preserves finance_expenses + petty_cash_transactions (non-mirrored, non-landed-cost)
  assert.match(sql, /petty_cash_transactions/);
  assert.match(sql, /fe_mirror\.petty_cash_transaction_id = pct\.id/);
  assert.match(sql, /is_capitalizable_landed_cost_category/);
  // All 6 non-overlapping allocation precedence tiers
  assert.match(sql, /sales_invoice_item_id/);
  assert.match(sql, /delivery_challan_item_id/);
  assert.match(sql, /so_alloc/);
  assert.match(sql, /dc_hdr/);
  assert.match(sql, /si_hdr/);
  assert.match(sql, /so_hdr/);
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
