import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createLocalPgClient } from './helpers/localQaDb.mjs';

fs.mkdirSync('node_modules/.cache', { recursive: true });
execFileSync('npx', [
  'esbuild',
  'src/components/finance/bankTransactionLinking.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--packages=external',
  '--outfile=node_modules/.cache/bank_linking_test.mjs',
]);

const { isAvailableTransaction, canonicalBankReconciliationStatus } = await import(
  '../node_modules/.cache/bank_linking_test.mjs'
);

test('1. isAvailableTransaction allows manually_unlinked and unrecorded lines for manual relinking', () => {
  // Exact reproduction case: BCA IDR 06/08/2026 IDR 142,196,038 (manually_unlinked = true, unmatched)
  assert.equal(
    isAvailableTransaction({
      id: '00ecc051-1118-471d-b58c-b57ed5525ac7',
      transaction_date: '2026-08-06',
      description: 'BYR VIA E-BANKING 06/08 95051 PENERIMAAN NEGARA 640260805810981',
      debit_amount: 142196038,
      credit_amount: 0,
      bank_account_id: 'bfe79829-07d1-48ed-8965-ff9d367d758e',
      reconciliation_status: 'unmatched',
      manually_unlinked: true,
      allocatedAmount: 0,
      remainingAmount: 142196038,
    }),
    true
  );

  // Unrecorded status must remain available
  assert.equal(
    isAvailableTransaction({
      id: 'line-unrecorded',
      transaction_date: '2026-08-06',
      description: 'Unrecorded deposit',
      debit_amount: 0,
      credit_amount: 5000000,
      bank_account_id: 'bank-1',
      reconciliation_status: 'unrecorded',
      manually_unlinked: false,
      allocatedAmount: 0,
      remainingAmount: 5000000,
    }),
    true
  );

  // Credit line that was manually unlinked must remain available for receipt linking
  assert.equal(
    isAvailableTransaction({
      id: 'line-credit-unlinked',
      transaction_date: '2026-08-07',
      description: 'Customer receipt credit',
      debit_amount: 0,
      credit_amount: 25000000,
      bank_account_id: 'bank-1',
      reconciliation_status: 'unmatched',
      manually_unlinked: true,
      allocatedAmount: 0,
      remainingAmount: 25000000,
    }),
    true
  );

  // Fully matched or direct recorded lines are excluded
  assert.equal(
    isAvailableTransaction({
      id: 'line-matched',
      transaction_date: '2026-08-08',
      description: 'Matched line',
      debit_amount: 1000000,
      credit_amount: 0,
      bank_account_id: 'bank-1',
      reconciliation_status: 'matched',
      manually_unlinked: false,
      allocatedAmount: 1000000,
      remainingAmount: 0,
    }),
    false
  );
  assert.equal(
    isAvailableTransaction({
      id: 'line-recorded',
      transaction_date: '2026-08-08',
      description: 'Recorded line',
      debit_amount: 1000000,
      credit_amount: 0,
      bank_account_id: 'bank-1',
      reconciliation_status: 'recorded',
      manually_unlinked: false,
      allocatedAmount: 0,
      remainingAmount: 1000000,
    }),
    false
  );
});

test('2. BankTransactionLinkField supports date, debit/credit amount, narration, and reference search without truncating', () => {
  const src = fs.readFileSync('src/components/finance/BankTransactionLinkField.tsx', 'utf8');
  assert.match(src, /line\.credit_amount/);
  assert.match(src, /line\.debit_amount/);
  assert.match(src, /line\.reference/);
  assert.match(src, /line\.description/);
  assert.match(src, /line\.transaction_date/);
  assert.doesNotMatch(src, /candidates\.slice\(0,\s*12\)/);
});

test('3. Rollback-safe DB E2E: link -> unlink -> eligible for relink -> relink (Expense debit & Receipt credit)', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');

    // Set local JWT context for _sec_check_finance_role() inside rollback-only transaction
    const { rows: [adminProfile] } = await client.query(`
      SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1
    `);
    if (adminProfile) {
      await client.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`,
        [adminProfile.id]
      );
    }

    const { rows: [ba] } = await client.query(`SELECT id FROM public.bank_accounts LIMIT 1`);
    assert.ok(ba, 'Local QA must have a bank_account');

    const { rows: [upload] } = await client.query(`
      INSERT INTO public.bank_statement_uploads (
        bank_account_id, upload_date, statement_period, statement_start_date, statement_end_date,
        currency, opening_balance, closing_balance, total_credits, total_debits, transaction_count,
        status, uploaded_by
      )
      VALUES ($1, CURRENT_DATE, '2026-11', '2026-11-01', '2026-11-30', 'IDR', 0, 0, 0, 142196038, 1, 'completed', $2)
      RETURNING id
    `, [ba.id, adminProfile.id]);

    const { rows: [bslBefore] } = await client.query(`
      INSERT INTO public.bank_statement_lines (
        upload_id, bank_account_id, transaction_date, description, reference,
        debit_amount, credit_amount, running_balance, statement_balance, currency,
        reconciliation_status, payment_kind
      )
      VALUES (
        $1, $2, '2026-11-20', 'QA Relink Test Debit', 'QA/RELINK/01',
        142196038, 0, 500000000, 500000000, 'IDR', 'unmatched', 'unclassified'
      )
      RETURNING id, bank_account_id, transaction_date::text, debit_amount::numeric, credit_amount::numeric,
                description, reference, reconciliation_status, manually_unlinked
    `, [upload.id, ba.id]);

    const { rows: [expBefore] } = await client.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type,
        amount, dpp_amount, ppn_amount, bank_account_id, approval_status, description
      )
      VALUES (
        'EXP/QA/RELINK-221', '2026-11-20', 'freight_import', 'import',
        142196038, 142196038, 0, $1, 'approved', 'QA Relink Test Expense'
      )
      RETURNING id, voucher_number, bank_account_id, amount::numeric, paid_amount::numeric, approval_status
    `, [ba.id]);

    assert.ok(bslBefore);
    assert.ok(expBefore);
    assert.equal(bslBefore.bank_account_id, expBefore.bank_account_id);
    assert.equal(Number(bslBefore.debit_amount), 142196038);
    assert.equal(isAvailableTransaction({ ...bslBefore, allocatedAmount: 0, remainingAmount: 142196038 }), true);

    const { rows: [{ cnt: bslCountBefore }] } = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.bank_statement_lines`);
    const { rows: [{ cnt: expCountBefore }] } = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.finance_expenses`);

    // B. Link unmatched statement line to EXP/26/221
    await client.query(
      `SELECT public.link_bank_statement_line($1::uuid, 'expense', $2::uuid, 'supplier', 142196038)`,
      [bslBefore.id, expBefore.id]
    );
    const { rows: [bslLinked] } = await client.query(`
      SELECT reconciliation_status, manually_unlinked, matched_expense_id
      FROM public.bank_statement_lines WHERE id = $1
    `, [bslBefore.id]);
    assert.equal(bslLinked.reconciliation_status, 'matched');
    assert.equal(bslLinked.manually_unlinked, false);
    assert.equal(bslLinked.matched_expense_id, expBefore.id);
    assert.equal(
      isAvailableTransaction({ ...bslBefore, ...bslLinked, allocatedAmount: 142196038, remainingAmount: 0 }),
      false
    );

    // C. Unlink that same transaction
    await client.query(`SELECT public.unmatch_bank_line($1::uuid)`, [bslBefore.id]);
    const { rows: [bslUnlinked] } = await client.query(`
      SELECT reconciliation_status, manually_unlinked, matched_expense_id
      FROM public.bank_statement_lines WHERE id = $1
    `, [bslBefore.id]);
    assert.equal(bslUnlinked.reconciliation_status, 'unmatched');
    assert.equal(bslUnlinked.matched_expense_id, null);
    // Confirm it is immediately eligible for relinking again!
    assert.equal(
      isAvailableTransaction({ ...bslBefore, ...bslUnlinked, allocatedAmount: 0, remainingAmount: 142196038 }),
      true
    );

    // D. Relink it successfully
    await client.query(
      `SELECT public.link_bank_statement_line($1::uuid, 'expense', $2::uuid, 'supplier', 142196038)`,
      [bslBefore.id, expBefore.id]
    );
    const { rows: [bslRelinked] } = await client.query(`
      SELECT reconciliation_status, manually_unlinked, matched_expense_id
      FROM public.bank_statement_lines WHERE id = $1
    `, [bslBefore.id]);
    assert.equal(bslRelinked.reconciliation_status, 'matched');
    assert.equal(bslRelinked.matched_expense_id, expBefore.id);

    // E. Repeat link -> unlink -> eligible -> relink for a credit statement line & posted receipt voucher
    const { rows: [creditPair] } = await client.query(`
      SELECT bsl.id AS bank_line_id, bsl.credit_amount::numeric AS credit_amount,
             bsl.bank_account_id, rv.id AS receipt_id
      FROM public.bank_statement_lines bsl
      JOIN public.receipt_vouchers rv ON rv.bank_account_id = bsl.bank_account_id
       AND ABS(rv.amount - bsl.credit_amount) <= 0.01
      WHERE bsl.credit_amount > 0
        AND bsl.reconciliation_status = 'unmatched'
        AND rv.is_posted = true
        AND NOT EXISTS (
          SELECT 1 FROM public.bank_statement_allocations bsa
          WHERE bsa.bank_statement_line_id = bsl.id
        )
      LIMIT 1
    `);
    if (creditPair) {
      await client.query(
        `SELECT public.link_bank_statement_line($1::uuid, 'receipt', $2::uuid, 'customer', $3::numeric)`,
        [creditPair.bank_line_id, creditPair.receipt_id, creditPair.credit_amount]
      );
      await client.query(`SELECT public.unmatch_bank_line($1::uuid)`, [creditPair.bank_line_id]);
      const { rows: [credUnlinked] } = await client.query(`
        SELECT id, transaction_date::text, debit_amount::numeric, credit_amount::numeric,
               bank_account_id, reconciliation_status, manually_unlinked
        FROM public.bank_statement_lines WHERE id = $1
      `, [creditPair.bank_line_id]);
      assert.equal(
        isAvailableTransaction({
          ...credUnlinked,
          allocatedAmount: 0,
          remainingAmount: Number(creditPair.credit_amount),
        }),
        true
      );
      await client.query(
        `SELECT public.link_bank_statement_line($1::uuid, 'receipt', $2::uuid, 'customer', $3::numeric)`,
        [creditPair.bank_line_id, creditPair.receipt_id, creditPair.credit_amount]
      );
    }

    // F. Confirm no duplicate bank statement lines or expense vouchers were created
    const { rows: [{ cnt: bslCountAfter }] } = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.bank_statement_lines`);
    const { rows: [{ cnt: expCountAfter }] } = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.finance_expenses`);
    assert.equal(bslCountAfter, bslCountBefore);
    assert.equal(expCountAfter, expCountBefore);

    assert.equal(canonicalBankReconciliationStatus(142196038, 0), 'unmatched');
    assert.equal(canonicalBankReconciliationStatus(142196038, 142196038), 'matched');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});
