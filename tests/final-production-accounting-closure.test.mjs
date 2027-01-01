import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;
const MIGRATION_PATH = 'supabase/migrations/20261130040000_final_production_accounting_closure.sql';

async function withRollbackClient(fn) {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('ROLLBACK');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

test('Closure invariants hold for Sections 2, 3, 4 inside ROLLBACK on local QA', async () => {
  const preClient = createLocalPgClient();
  await preClient.connect();
  const adminRow = (
    await preClient.query("SELECT id FROM user_profiles WHERE role = 'admin' LIMIT 1")
  ).rows[0];
  await preClient.end();
  assert.ok(adminRow?.id, 'Expected an admin user in user_profiles');

  await withRollbackClient(async (c) => {
    const t1 = Date.now();
    await c.query('SELECT * FROM vw_tax_period_status ORDER BY id');
    const msStatus = Date.now() - t1;
    const t2 = Date.now();
    await c.query('SELECT * FROM vw_outstanding_tax ORDER BY tax_period_id');
    const msOut = Date.now() - t2;

    assert.ok(msStatus < 1500, `vw_tax_period_status took ${msStatus}ms, expected < 1500ms`);
    assert.ok(msOut < 1000, `vw_outstanding_tax took ${msOut}ms, expected < 1000ms`);

    // Impersonate authenticated admin for RPC & trigger tests
    await c.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
    await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [adminRow.id]);

    // Section 2: Expense unlink -> link -> idempotent re-link (synthetic local QA fixture)
    const { rows: [ba] } = await c.query(`SELECT id FROM public.bank_accounts WHERE UPPER(currency) = 'IDR' LIMIT 1`);
    const { rows: [upload] } = await c.query(`
      INSERT INTO public.bank_statement_uploads (
        bank_account_id, upload_date, statement_period, statement_start_date, statement_end_date,
        currency, opening_balance, closing_balance, total_credits, total_debits, transaction_count,
        status, uploaded_by
      )
      VALUES ($1, CURRENT_DATE, '2026-11', '2026-11-01', '2026-11-30', 'IDR', 0, 0, 0, 142196038, 1, 'completed', $2)
      RETURNING id
    `, [ba.id, adminRow.id]);
    const { rows: [bslRow] } = await c.query(`
      INSERT INTO public.bank_statement_lines (
        upload_id, bank_account_id, transaction_date, description, reference,
        debit_amount, credit_amount, running_balance, statement_balance, currency,
        reconciliation_status, payment_kind
      )
      VALUES ($1, $2, '2026-11-20', 'QA Closing Relink Test', 'QA/RELINK/221', 142196038, 0, 500000000, 500000000, 'IDR', 'unmatched', 'unclassified')
      RETURNING id
    `, [upload.id, ba.id]);
    const { rows: [expRow] } = await c.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type,
        amount, dpp_amount, ppn_amount, bank_account_id, approval_status, description, created_by
      )
      VALUES ('EXP/QA/CLOSING-221', '2026-11-20', 'freight_import', 'import', 142196038, 142196038, 0, $1, 'approved', 'QA Closing Relink', $2)
      RETURNING id
    `, [ba.id, adminRow.id]);
    const expId = expRow.id;
    const bankLineId = bslRow.id;

    const relink1 = (
      await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [
        bankLineId,
        expId,
      ])
    ).rows[0].res;
    const { rows: allocsLinked } = await c.query('SELECT id FROM bank_statement_allocations WHERE bank_statement_line_id = $1', [bankLineId]);
    assert.equal(allocsLinked.length, 1);
    await c.query('SELECT public.unmatch_bank_statement_allocation($1)', [allocsLinked[0].id]);
    await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [bankLineId, expId]);
    const relink2 = (
      await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [
        bankLineId,
        expId,
      ])
    ).rows[0].res;
    assert.equal(relink2.status, 'already_linked');

    const activePayJEs = (
      await c.query(
        `SELECT count(*)::int AS cnt FROM journal_entries
          WHERE source_module = 'expense_payment'
            AND reference_id = $1
            AND is_posted = true
            AND NOT COALESCE(is_reversed, false)
            AND NOT COALESCE(is_cancelled, false)`,
        [expId]
      )
    ).rows[0].cnt;
    assert.equal(activePayJEs, 1, `Expected 1 active payment JE, got ${activePayJEs}`);
    assert.ok(relink1.journal_entry_id, 'Expected valid journal_entry_id from link_bank_statement_line');

    // Section 3: PIB BM edit auto-reverses active customs_duty_adjustment journal
    const {
      rows: [tmpContainer],
    } = await c.query(`
      INSERT INTO import_containers (container_ref, import_date, status)
      VALUES ('TEST-CNT-ROLLBACK', '2026-11-15', 'draft')
      RETURNING id
    `);
    const {
      rows: [pibExp],
    } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, import_container_id, amount, pib_bm_amount, pib_ppn_amount, pib_pph_amount,
        expense_date, description, approval_status, payment_method
      ) VALUES (
        'pib_import', $1, 141563613, 36446575, 85650988, 19466050,
        '2026-11-15', 'TEST PIB ROLLBACK', 'approved', 'bank_transfer'
      ) RETURNING id
    `, [tmpContainer.id]);
    const {
      rows: [dutyAcc],
    } = await c.query("SELECT public.get_expense_account_id('duty_customs') AS id");
    const {
      rows: [apAcc],
    } = await c.query("SELECT id FROM chart_of_accounts WHERE code = '2110' LIMIT 1");
    const {
      rows: [adjJe],
    } = await c.query(
      `INSERT INTO journal_entries (
         entry_number, entry_date, source_module, reference_id, reference_number,
         description, total_debit, total_credit, is_posted, is_reversed, is_cancelled
       ) VALUES (
         'JE-TEST-ADJ-1', '2026-11-15', 'customs_duty_adjustment', $1, 'TEST-DUTY-ADJ',
         'Test duty adj', 632425, 632425, true, false, false
       ) RETURNING id`,
      [pibExp.id]
    );
    await c.query(
      `INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, description)
       VALUES ($1, 1, $2, 632425, 0, 'Duty adj'), ($1, 2, $3, 0, 632425, 'AP')`,
      [adjJe.id, dutyAcc.id, apAcc.id]
    );
    await c.query('UPDATE finance_expenses SET amount = 142196038, pib_bm_amount = 37079000 WHERE id = $1', [
      pibExp.id,
    ]);
    const {
      rows: [adjAfter],
    } = await c.query('SELECT is_reversed, reversed_by_id FROM journal_entries WHERE id = $1', [adjJe.id]);
    assert.equal(adjAfter.is_reversed, true, 'Superseded customs_duty_adjustment must be auto-reversed');
    assert.ok(adjAfter.reversed_by_id, 'Reversal journal ID must be linked');

    // Section 4: Metadata edit on historical paid tax expense without payment_method
    const { rows: [sup] } = await c.query(`SELECT id FROM public.suppliers LIMIT 1`);
    const { rows: [metaExp] } = await c.query(`
      INSERT INTO finance_expenses (
        voucher_number, expense_date, expense_category, expense_type, supplier_id,
        amount, dpp_amount, ppn_amount, approval_status, payment_method, description, created_by
      ) VALUES (
        'EXP/QA/META-NULL', '2026-11-15', 'bank_charges', 'general', $2,
        5200000, 5200000, 572000, 'pending_approval', 'bank_transfer', 'QA paid null method', $1
      ) RETURNING id
    `, [adminRow.id, sup.id]);
    await c.query(`SELECT public.approve_finance_expense($1::uuid, $2::uuid)`, [metaExp.id, adminRow.id]);
    await c.query(`SET LOCAL app.finance_metadata_repair = 'on'`);
    await c.query(`UPDATE finance_expenses SET paid_amount = 5200000, payment_method = NULL WHERE id = $1`, [metaExp.id]);
    await c.query(`SET LOCAL app.finance_metadata_repair = 'off'`);
    await c.query(
      "UPDATE finance_expenses SET description = description || ' [meta]' WHERE id = $1",
      [metaExp.id]
    );
    await assert.rejects(
      () => c.query("UPDATE finance_expenses SET paid_amount = 5200001 WHERE id = $1", [metaExp.id]),
      /Please select a valid payment method for this paid expense\./
    );
  });
});

test('Live production ledger & closure invariants hold (read-only)', async () => {
  const c = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await c.connect();
  try {
    const {
      rows: [summaryRow],
    } = await c.query("SELECT public.get_sales_profitability_summary('2025-01-29', '2026-11-29') AS summary");
    const summary = summaryRow.summary.company;
    assert.ok(['RECONCILED', 'UNRESOLVED'].includes(summary.certification_status));
    assert.ok(Math.abs(Number(summary.gl_cogs_variance)) <= 5);

    const {
      rows: [exp221],
    } = await c.query(
      "SELECT amount, pib_bm_amount, paid_amount FROM finance_expenses WHERE id = 'c0682356-2f3c-478b-be86-0c07e07c9c5b'"
    );
    assert.equal(Number(exp221.amount), 142196038);
    assert.equal(Number(exp221.pib_bm_amount), 37079000);
    assert.equal(Number(exp221.paid_amount), 142196038);

    const {
      rows: [ppn],
    } = await c.query(
      "SELECT count(*)::int AS total_rows, count(*) FILTER (WHERE supplier IS NULL OR btrim(supplier) = '')::int AS missing_cnt FROM vw_input_ppn_report"
    );
    assert.equal(ppn.missing_cnt, 0, 'All Input PPN rows must have supplier resolved');

    const {
      rows: [openPi],
    } = await c.query(`
      SELECT count(*) FILTER (WHERE invoice_number <> 'E0000290/2627')::int AS cnt,
             round(sum(total_amount - COALESCE(paid_amount, 0)) FILTER (WHERE invoice_number <> 'E0000290/2627'), 2) AS open_usd
      FROM purchase_invoices
      WHERE currency = 'USD'
        AND COALESCE(total_amount, 0) - COALESCE(paid_amount, 0) > 0.01
        AND status NOT IN ('cancelled', 'draft')
    `);
    assert.equal(openPi.cnt, 9);
    assert.equal(Number(openPi.open_usd), 339355.88);
  } finally {
    await c.end();
  }
});
