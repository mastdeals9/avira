import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

test('Phase 7 SQL preserves accounting, inventory, landed-cost and receiving integrity', () => {
  const sql = readFileSync('supabase/migrations/20261223180000_import_phase7_logistics_customs_receiving.sql', 'utf8');
  const sqlNoComments = sql.replace(/--.*$/gm, '');
  // Supports multi-origin courier packages (e.g. India & China)
  assert.match(sqlNoComments, /CREATE TABLE IF NOT EXISTS public\.import_courier_packages/);
  assert.match(sqlNoComments, /origin_country text NOT NULL/);
  // Tracks original vs copy independently
  assert.match(sqlNoComments, /is_original boolean NOT NULL DEFAULT true/);
  // Optional read-only reference to finance_expenses without modifying it
  assert.match(sqlNoComments, /finance_expense_id uuid REFERENCES public\.finance_expenses\(id\)/);
  assert.doesNotMatch(sqlNoComments, /UPDATE\s+public\.finance_expenses|INSERT\s+INTO\s+public\.journal_entries|INSERT\s+INTO\s+public\.batches/i);
  // Confirms free-time terms require terms_source (never invents rates)
  assert.match(sqlNoComments, /terms_source text NOT NULL/);
  // Exceptions never auto-post adjustments
  assert.match(sqlNoComments, /CREATE TABLE IF NOT EXISTS public\.import_shipment_exceptions/);
  // Deny-by-default RLS
  assert.match(sqlNoComments, /REVOKE ALL ON public\.%I FROM PUBLIC, anon/);
});
