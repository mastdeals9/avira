import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readSrc = (rel) => fs.readFileSync(path.resolve(rel), 'utf8');

test('TaxReportsPanel: faktur_register handles NULL tax_period_id and monthly_summary formats headers', () => {
  const src = readSrc('src/components/finance/tax/TaxReportsPanel.tsx');

  assert.match(src, /tax_period_id\.is\.null,issue_date\.gte/, 'faktur_register must include NULL tax_period_id rows via issue_date');
  assert.match(src, /'Period Link':\s*r\.tax_period_id\s*\?\s*'Assigned'\s*:\s*'Unassigned Period'/, 'must expose period linkage transparently');
  assert.match(src, /if \(k === 'fiscal_year' \|\| k === 'period_month'\) continue;/, 'monthly_summary must hide raw fiscal_year/period_month keys');
  assert.match(src, /month:\s*'Period'/, 'monthly_summary must rename raw month key to Period');
});

test('Migration 20261230153900 excludes cancelled journals deterministically', () => {
  const sql = readSrc('supabase/migrations/20261230153900_ca_active_journals_exclude_cancelled.sql');

  assert.match(sql, /NOT COALESCE\(je\.is_cancelled,\s*false\)/, 'must exclude cancelled journals');
  assert.match(sql, /ORDER BY je\.entry_date,\s*je\.entry_number,\s*je\.id,\s*jel\.line_number,\s*jel\.id/, 'must order deterministically');
});

test('Inventory ledger proposal fixes PROD-0004 reversal double-count and PROD-0008 in-transit batch', () => {
  const sql = readSrc('supabase/proposals/20261230_fix_inventory_operational_physical_ledger.sql');

  assert.match(sql, /'delivery_challan_reversal'::text/, 'must exclude delivery_challan_reversal from canonical adjustments');
  assert.match(sql, /COALESCE\(b\.current_stock,\s*0::numeric\)\s*>\s*0::numeric/, 'must exclude unreceived zero-stock in-transit batches');
});
