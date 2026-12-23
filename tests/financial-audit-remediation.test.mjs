import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

test('FinanceExceptionCorrectionDashboard is strictly read-only on mount (no auto repair RPC)', () => {
  const src = readFileSync('src/components/finance/FinanceExceptionCorrectionDashboard.tsx', 'utf8');
  // Must NOT invoke repair_all_posted_fund_transfers inside useEffect
  const effects = src.match(/useEffect\([\s\S]*?\}\s*,\s*\[[^\]]*\]\);/g) || [];
  for (const eff of effects) {
    assert.doesNotMatch(eff, /repair_all_posted_fund_transfers/);
  }
  // Must require explicit user confirmation before manual repair
  assert.match(src, /window\.confirm\(/);
  assert.match(src, /handleRunFundTransferRepair/);
});

test('Financial integrity safeguard migration is read-only/forward-only and denies anon', () => {
  const sql = readFileSync('supabase/migrations/20261223200000_financial_audit_integrity_controls.sql', 'utf8');
  assert.match(sql, /NOT VALID/);
  assert.match(sql, /statement_start_date >= DATE '2000-01-01'/);
  assert.match(sql, /CREATE OR REPLACE VIEW public\.vw_financial_integrity_exceptions/);
  assert.match(sql, /REVOKE ALL ON public\.vw_financial_integrity_exceptions FROM PUBLIC, anon/);
  // Never mutates historical journals or relocks periods
  assert.doesNotMatch(sql, /UPDATE\s+public\.journal_entries|DELETE\s+FROM\s+public\.journal_entries|tax_periods|batch_cost/i);
});
