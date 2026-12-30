import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readSrc = (rel) => fs.readFileSync(path.resolve(rel), 'utf8');

test('Independent reconciliation proposal removes circular AP/AR self-comparison', () => {
  const sql = readSrc('supabase/proposals/20261230_independent_control_account_reconciliation.sql');

  // Independent subledgers must be called
  assert.match(sql, /public\.get_historical_ar_balances\(p_as_of_date\)/, 'AR must use independent historical AR subledger');
  assert.match(sql, /public\.get_historical_ap_balances\(p_as_of_date\)/, 'AP supplier must use independent historical AP subledger');
  assert.match(sql, /public\.inventory_gl_valuation_reconciliation/, 'Inventory must compare GL 1130 against physical/in-transit valuation');

  // Non-supplier AP categories must never be hardcoded reconciled against themselves
  assert.match(sql, /'breakdown_only'::text/, 'non-supplier GL categories must be marked breakdown_only');
  assert.doesNotMatch(sql, /v_ap_payee,\s*v_ap_payee,\s*0::numeric,\s*'reconciled'/, 'must not self-compare payee liabilities');
  assert.doesNotMatch(sql, /v_ap_statutory,\s*v_ap_statutory,\s*0::numeric,\s*'reconciled'/, 'must not self-compare statutory liabilities');
  assert.doesNotMatch(sql, /v_ap_other,\s*v_ap_other,\s*0::numeric,\s*'reconciled'/, 'must not self-compare other liabilities');

  // Historical FX conversion must use invoice's own exchange_rate (never today's rate)
  assert.match(sql, /pi\.exchange_rate/, 'USD AP must use historical invoice exchange_rate');

  // Historical cutoff guard: never compare past GL 1130 to current-state view
  assert.match(sql, /p_as_of_date\s*=\s*CURRENT_DATE/, 'inventory reconciliation must guard historical cutoffs');
  assert.match(sql, /'historical_gl_only'::text/, 'past cutoff inventory must return historical_gl_only');
});

test('IntegrityMonitor classifies RED, AMBER, and INFORMATIONAL checks with drill-downs', () => {
  const src = readSrc('src/components/finance/IntegrityMonitor.tsx');

  assert.match(src, /RED — Confirmed Defect/, 'must classify confirmed defects as RED');
  assert.match(src, /AMBER — Review \/ Pending Action/, 'must classify pending review items as AMBER');
  assert.match(src, /INFORMATIONAL — Ongoing Work/, 'must classify ongoing bank recon as INFORMATIONAL');
  assert.match(src, /pi_missing_fx/, 'must check USD purchase invoices missing FX rate');
  assert.match(src, /pi_missing_due_date/, 'must check AP invoices missing due date');
  assert.match(src, /si_missing_due_date/, 'must check AR invoices missing due date');
  assert.match(src, /unmatched_bank_lines/, 'must surface unmatched bank lines as informational');
});
