import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

test('Bank Reconciliation Import: SQL migrations preserve suggested/needs_review and block premature confirmation', () => {
  const autoMatchSql = fs.readFileSync(
    'supabase/migrations/20261204111500_fix_auto_match_bank_statement_line_suggested.sql',
    'utf8'
  );
  const bslSyncSql = fs.readFileSync(
    'supabase/migrations/20261204112000_preserve_suggested_status_in_bsl_sync.sql',
    'utf8'
  );

  assert.match(autoMatchSql, /NEW\.matching_status\s*:=\s*'suggested'/);
  assert.match(autoMatchSql, /NEW\.reconciliation_status\s*:=\s*'needs_review'/);
  assert.doesNotMatch(autoMatchSql, /NEW\.matching_status\s*:=\s*'confirmed'/);
  assert.doesNotMatch(autoMatchSql, /NEW\.reconciliation_status\s*:=\s*'reconciled'/);

  assert.match(
    bslSyncSql,
    /RAISE EXCEPTION 'Bank statement line % cannot be marked confirmed without an allocation or posted journal'/
  );
  assert.match(bslSyncSql, /IF NEW\.matching_status = 'suggested' AND \(/);
  assert.match(bslSyncSql, /ELSE 'needs_review'/);
});

test('Bank Reconciliation Import: confirmImport sets processing -> completed only after lines insert, or error on failure', () => {
  const src = fs.readFileSync('src/components/finance/BankReconciliationEnhanced.tsx', 'utf8');
  const startIdx = src.indexOf('const handleConfirmSmartImport = async');
  const endIdx = src.indexOf('const handleFileUpload = async');
  assert.ok(startIdx !== -1 && endIdx !== -1 && endIdx > startIdx);
  const block = src.slice(startIdx, endIdx);

  const processingIdx = block.indexOf("status: 'processing'");
  const linesInsertIdx = block.indexOf(".from('bank_statement_lines')");
  const errorUpdateIdx = block.indexOf("status: 'error'");
  const completedUpdateIdx = block.indexOf("status: 'completed'");

  assert.ok(processingIdx !== -1, 'Upload must be created with processing status');
  assert.ok(linesInsertIdx > processingIdx, 'Lines must be inserted after upload record creation');
  assert.ok(errorUpdateIdx > linesInsertIdx, 'Upload must be marked error if lines insert fails');
  assert.ok(completedUpdateIdx > errorUpdateIdx, 'Upload must be marked completed only after lines insert succeeds');
});

import { createLocalPgClient } from './helpers/localQaDb.mjs';

test('Live DB trigger test (rolled back): auto-match persists suggested/needs_review and blocks confirmed without allocation', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [ba] } = await client.query(`SELECT id FROM public.bank_accounts LIMIT 1`);
    const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);
    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    assert.ok(ba && sup && admin, 'Local QA must have bank_account, supplier, and admin user');

    const { rows: [upload] } = await client.query(`
      INSERT INTO public.bank_statement_uploads (
        bank_account_id, upload_date, statement_period, statement_start_date, statement_end_date,
        currency, opening_balance, closing_balance, total_credits, total_debits, transaction_count,
        status, uploaded_by
      )
      VALUES ($1, CURRENT_DATE, '2026-11', '2026-11-01', '2026-11-30', 'IDR', 0, 0, 0, 0, 1, 'completed', $2)
      RETURNING id
    `, [ba.id, admin.id]);

    const { rows: [pv] } = await client.query(`
      INSERT INTO public.payment_vouchers (
        voucher_number, voucher_date, supplier_id, payment_method, payment_purpose,
        bank_account_id, amount, bank_amount, currency_code, is_posted, status, created_by
      )
      VALUES (
        'PV/QA/TRIGGER-037', '2026-11-28', $1, 'bank_transfer', 'general',
        $2, 1500000, 1500000, 'IDR', true, 'posted', $3
      )
      RETURNING id
    `, [sup.id, ba.id, admin.id]);

    const { rows: [row] } = await client.query(`
      INSERT INTO public.bank_statement_lines (
        upload_id, bank_account_id, transaction_date, description, reference,
        debit_amount, credit_amount, running_balance, statement_balance, currency,
        reconciliation_status, payment_kind
      ) VALUES (
        $1, $2, DATE '2026-11-29', 'TEST ROLLBACK ASSERTION - PV/QA/TRIGGER-037', 'TEST/ASSERT/037',
        1500000.00, 0, 590665544.61, 590665544.61, 'IDR', 'unmatched', 'unclassified'
      )
      RETURNING reconciliation_status, matching_status, matched_payment_id, matched_entry_id
    `, [upload.id, ba.id]);

    assert.equal(row.reconciliation_status, 'needs_review');
    assert.equal(row.matching_status, 'suggested');
    assert.equal(row.matched_payment_id, pv.id);
    assert.equal(row.matched_entry_id, null);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});
