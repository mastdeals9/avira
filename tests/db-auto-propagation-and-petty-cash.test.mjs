import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLocalPgClient } from './helpers/localQaDb.mjs';

const MIGRATION_PATH =
  'supabase/migrations/20261129132847_fix_auto_layer_propagation_and_unlinked_sales_petty_cash.sql';

test('1. Migration file exists and contains both Defect 1 and Defect 2 fixes', () => {
  const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.sync_batch_cost_summary_from_layers/);
  assert.match(sql, /PERFORM public\.propagate_batch_cost_change\(p_batch_id\)/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.get_sales_profitability_summary/);
  assert.match(sql, /pct\.delivery_challan_id IS NULL/);
  assert.match(sql, /unallocated_sales_expense_items/);
});

test('2. Rollback-safe integration on local QA: ordinary layer edit auto-propagates & unlinked sales petty cash included without mirror double-count', async () => {
  const client = createLocalPgClient();
  await client.connect();

  try {
    await client.query('BEGIN');

    await client.query(`
      INSERT INTO public.accounting_periods (fiscal_year, period_month, start_date, end_date, status)
      VALUES (2027, 1, '2027-01-01', '2027-01-31', 'open')
      ON CONFLICT (fiscal_year, period_month) DO UPDATE SET status = 'open'
    `);
    await client.query(`UPDATE public.accounting_periods SET status = 'open'`);

    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    await client.query(
      `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`,
      [admin.id]
    );
    const { rows: [coa] } = await client.query(`SELECT coa_account_id FROM public.expense_categories WHERE coa_account_id IS NOT NULL LIMIT 1`);
    await client.query(`
      INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
      VALUES ('delivery_sales', 'Delivery & Sales', 'sales', 'exempt', $1, true, true)
      ON CONFLICT (category_key) DO NOTHING
    `, [coa.coa_account_id]);

    let { rows: [book] } = await client.query('SELECT id FROM public.petty_cash_books LIMIT 1');
    if (!book) {
      const ins = await client.query(
        `INSERT INTO public.petty_cash_books (name, custodian_id, float_amount, current_balance, is_active) VALUES ('QA PC Book', $1, 5000000, 5000000, true) RETURNING id`,
        [admin.id]
      );
      book = ins.rows[0];
    }

    // (a) Approved unlinked sales petty cash on 2026-11-15 -> included in 1-20 Nov, excluded in 1-10 Nov
    await client.query(
      `INSERT INTO public.petty_cash_transactions
         (petty_cash_book_id, transaction_number, transaction_date, transaction_type, expense_category, amount, description, approval_status)
       VALUES
         ($1, 'PC-TEST-UNLINKED-01', '2026-11-15', 'expense', 'delivery_sales', 123000, 'Test unlinked sales PC', 'approved'),
         ($1, 'PC-TEST-REJECTED-01', '2026-11-15', 'expense', 'delivery_sales', 99000, 'Test rejected sales PC', 'rejected')`,
      [book.id]
    );

    const { rows: [nov20] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01'::date, '2026-11-20'::date) AS s"
    );
    const nov20Refs = (nov20.s.company.unallocated_sales_expense_items || []).map((i) => i.reference_number);
    assert.ok(nov20Refs.includes('PC-TEST-UNLINKED-01'), 'Approved unlinked PC must be included in 1-20 Nov');
    assert.ok(!nov20Refs.includes('PC-TEST-REJECTED-01'), 'Rejected PC must be excluded');

    const { rows: [nov10] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01'::date, '2026-11-10'::date) AS s"
    );
    const nov10Refs = (nov10.s.company.unallocated_sales_expense_items || []).map((i) => i.reference_number);
    assert.ok(!nov10Refs.includes('PC-TEST-UNLINKED-01'), 'Date boundary 1-10 Nov must exclude 2026-11-15 PC');

    // (b) Mirror record (finance_expense_id NOT NULL) must NOT be included
    const { rows: [anyFe] } = await client.query('SELECT id FROM public.finance_expenses LIMIT 1');
    if (anyFe) {
      await client.query(
        `INSERT INTO public.petty_cash_transactions
           (petty_cash_book_id, transaction_number, transaction_date, transaction_type, expense_category, amount, description, approval_status, finance_expense_id)
         VALUES
           ($1, 'PC-TEST-MIRROR-01', '2026-11-15', 'expense', 'delivery_sales', 77000, 'Test FE mirror', 'approved', $2)`,
        [book.id, anyFe.id]
      );
      const { rows: [nov20Mirror] } = await client.query(
        "SELECT public.get_sales_profitability_summary('2026-11-01'::date, '2026-11-20'::date) AS s"
      );
      const mirrorRefs = (nov20Mirror.s.company.unallocated_sales_expense_items || []).map((i) => i.reference_number);
      assert.ok(!mirrorRefs.includes('PC-TEST-MIRROR-01'), 'FE mirror PC must NOT be double-counted');
    }

    // Ordinary UPDATE on purchase_batch_cost_layers (+100/kg) auto-propagates without manual propagate_batch_cost_change()
    const { rows: [target] } = await client.query(`
      SELECT pbcl.id AS layer_id, pbcl.batch_id,
             pbcl.final_functional_unit_cost, b.cost_per_unit,
             sii.id AS sii_id, sii.cogs_unit_cost
      FROM public.purchase_batch_cost_layers pbcl
      JOIN public.batches b ON b.id = pbcl.batch_id
      JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
      LIMIT 1
    `);
    assert.ok(target, 'Local QA must have a seeded batch cost layer linked to a sales invoice item');

    const newLayerUnit = Number(target.final_functional_unit_cost) + 100;
    await client.query(
      'UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = $1 WHERE id = $2',
      [newLayerUnit, target.layer_id]
    );

    const { rows: [batchAfter] } = await client.query(
      'SELECT cost_per_unit FROM public.batches WHERE id = $1',
      [target.batch_id]
    );
    const { rows: [siiAfter] } = await client.query(
      'SELECT cogs_unit_cost, cogs_total_cost FROM public.sales_invoice_items WHERE id = $1',
      [target.sii_id]
    );

    assert.equal(Number(batchAfter.cost_per_unit), Number(target.cost_per_unit) + 100);
    assert.equal(Number(siiAfter.cogs_unit_cost), Number(target.cogs_unit_cost) + 100);

    // Repeat identical layer update -> idempotent, zero duplicate adjustments
    await client.query(
      'UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = $1 WHERE id = $2',
      [newLayerUnit, target.layer_id]
    );
    const { rows: [siiAfterRepeat] } = await client.query(
      'SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1',
      [target.sii_id]
    );
    assert.equal(Number(siiAfterRepeat.cogs_total_cost), Number(siiAfter.cogs_total_cost));

    await client.query('ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
});
