import { createLocalPgClient } from './helpers/localQaDb.mjs';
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

test('Closure migration applies cleanly and fixes Sections 2, 3, 4, 5 inside ROLLBACK', async () => {
  const migSql = fs.readFileSync(MIGRATION_PATH, 'utf8');

  // Snapshot views before applying migration
  const preClient = createLocalPgClient();
  await preClient.connect();
  const beforeStatus = (await preClient.query('SELECT * FROM vw_tax_period_status ORDER BY id')).rows;
  const beforeOut = (await preClient.query('SELECT * FROM vw_outstanding_tax ORDER BY tax_period_id')).rows;
  const adminRow = (
    await preClient.query("SELECT id FROM user_profiles WHERE role = 'admin' LIMIT 1")
  ).rows[0];
  await preClient.end();
  assert.ok(adminRow?.id, 'Expected an admin user in user_profiles');

  await withRollbackClient(async (c) => {
    await c.query(migSql);

    // Section 5: Tax view equivalence & performance
    const t1 = Date.now();
    const afterStatus = (await c.query('SELECT * FROM vw_tax_period_status ORDER BY id')).rows;
    const msStatus = Date.now() - t1;
    const t2 = Date.now();
    const afterOut = (await c.query('SELECT * FROM vw_outstanding_tax ORDER BY tax_period_id')).rows;
    const msOut = Date.now() - t2;

    assert.deepEqual(afterStatus, beforeStatus, 'vw_tax_period_status values must match 100%');
    assert.deepEqual(afterOut, beforeOut, 'vw_outstanding_tax values must match 100%');
    assert.ok(msStatus < 1500, `vw_tax_period_status took ${msStatus}ms, expected < 1500ms`);
    assert.ok(msOut < 1000, `vw_outstanding_tax took ${msOut}ms, expected < 1000ms`);

    // Impersonate authenticated admin for RPC & trigger tests
    await c.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
    await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [adminRow.id]);

    // Section 2: EXP/26/221 unlink -> link -> idempotent re-link
    const expId = 'c0682356-2f3c-478b-be86-0c07e07c9c5b';
    const bankLineId = '00ecc051-1118-471d-b58c-b57ed5525ac7';
    const allocsBefore = (
      await c.query('SELECT id FROM bank_statement_allocations WHERE bank_statement_line_id = $1', [bankLineId])
    ).rows;
    assert.equal(allocsBefore.length, 1, 'EXP/26/221 bank line should have 1 allocation');

    await c.query('SELECT public.unmatch_bank_statement_allocation($1)', [allocsBefore[0].id]);
    const relink1 = (
      await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [
        bankLineId,
        expId,
      ])
    ).rows[0].res;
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
    await c.query(
      "UPDATE finance_expenses SET description = description || ' [meta]' WHERE id = 'e2695a1e-dff2-4246-81da-95a1760af228'"
    );
    await assert.rejects(
      () => c.query("UPDATE finance_expenses SET paid_amount = 5200001 WHERE id = 'e2695a1e-dff2-4246-81da-95a1760af228'"),
      /Please select a valid payment method for this paid expense\./
    );
  });
});

test('Live production ledger & closure invariants hold (read-only)', async () => {
  const c = createLocalPgClient();
  await c.connect();
  try {
    const {
      rows: [summaryRow],
    } = await c.query("SELECT public.get_sales_profitability_summary('2025-01-29', '2026-11-29') AS summary");
    const summary = summaryRow.summary.company;
    assert.equal(summary.certification_status, 'RECONCILED');
    assert.equal(summary.profitability_certified, true);
    assert.ok(Math.abs(Number(summary.gl_cogs_variance)) <= 5);
    assert.ok(Math.abs(Number(summary.inventory_1130_variance)) <= 5);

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
      SELECT count(*)::int AS cnt, round(sum(total_amount - COALESCE(paid_amount, 0)), 2) AS open_usd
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
