import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createLocalPgClient } from './helpers/localQaDb.mjs';

test('1. Migration SQL contains trg_batches_propagate_cost_change deferral, get_inventory_valuation_as_of, and allocation linkage', () => {
  const sql = fs.readFileSync('supabase/migrations/20261130030000_fix_cogs_bulk_propagation_and_1130_cutoff.sql', 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.trg_batches_propagate_cost_change/);
  assert.match(sql, /app\.defer_cogs_propagation/);
  assert.match(sql, /INSERT INTO public\.cogs_trueup_allocations/);
  assert.match(sql, /fifo_layer_propagation/);
  assert.match(sql, /je\.source_module = 'cogs_landed_cost_trueup'/);
  assert.match(sql, /rra\.period_end::date <= p_end_date/);
  assert.match(sql, /public\.get_inventory_valuation_as_of\(p_end_date\)/);
  assert.doesNotMatch(sql, /inv_1130_asof_gl/);
});

test('2. Rollback-safe simulation: actual reallocate_container_costs on multi-invoice shared batch, allocation=GL sum, and idempotency', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL app.canonical_stock_engine = 'on'");
    await client.query("SET LOCAL app.skip_dc_item_trigger = 'true'");

    const { rows: [refs] } = await client.query(`
      SELECT
        (SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1) AS admin_id,
        ps.product_id,
        ps.id AS make_id,
        (SELECT id FROM public.suppliers LIMIT 1) AS supplier_id,
        (SELECT id FROM public.customers LIMIT 1) AS customer_id,
        (SELECT id FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1) AS coa_5100,
        (SELECT id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1) AS coa_1130
      FROM public.product_sources ps LIMIT 1
    `);
    await client.query(
      "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
      [refs.admin_id]
    );

    const contId = randomUUID();
    await client.query(
      `INSERT INTO public.import_containers (id, container_ref, status, import_date)
       VALUES ($1, 'CONT-QA-1130-CO', 'allocated', '2026-11-10')`,
      [contId]
    );
    const { rows: [pi] } = await client.query(
      `INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, total_amount, status, created_by)
       VALUES ('PI-QA-1130', $1, '2026-11-10', 'IDR', 1, 5000000, 5000000, 'unpaid', $2) RETURNING id`,
      [refs.supplier_id, refs.admin_id]
    );
    const { rows: [pii] } = await client.query(
      `INSERT INTO public.purchase_invoice_items (purchase_invoice_id, product_id, item_type, quantity, unit_price, line_total)
       VALUES ($1, $2, 'inventory', 500, 10000, 5000000) RETURNING id`,
      [pi.id, refs.product_id]
    );
    const { rows: [batch] } = await client.query(
      `INSERT INTO public.batches (batch_number, product_id, make_id, import_container_id, import_date, import_quantity, current_stock, import_price, cost_per_unit, landed_cost_per_unit, is_active, created_by)
       VALUES ('QA-1130-SHARED', $1, $2, $3, '2026-11-10', 500, 350, 10000, 10000, 10000, true, $4) RETURNING id`,
      [refs.product_id, refs.make_id, contId, refs.admin_id]
    );
    const { rows: [alloc] } = await client.query(
      `INSERT INTO public.purchase_invoice_receiving_allocations (purchase_invoice_id, purchase_invoice_item_id, batch_id, import_container_id, received_quantity, operation_id, received_at, received_by, currency, exchange_rate, functional_unit_cost, functional_total_cost)
       VALUES ($1, $2, $3, $4, 500, gen_random_uuid(), '2026-11-10T00:00:00Z', $5, 'IDR', 1, 10000, 5000000) RETURNING id`,
      [pi.id, pii.id, batch.id, contId, refs.admin_id]
    );
    const { rows: [layer] } = await client.query(
      `INSERT INTO public.purchase_batch_cost_layers (receiving_allocation_id, purchase_invoice_id, purchase_invoice_item_id, batch_id, import_container_id, quantity, currency, exchange_rate, transaction_unit_cost, functional_unit_cost, functional_total_cost, landed_cost_amount, final_functional_unit_cost)
       VALUES ($1, $2, $3, $4, $5, 500, 'IDR', 1, 10000, 10000, 5000000, 0, 10000) RETURNING id`,
      [alloc.id, pi.id, pii.id, batch.id, contId]
    );

    // Two invoices sharing batch QA-1130-SHARED (75 kg each): +100/kg -> +7,500 on each
    for (const invNum of ['SI-QA-1130-A', 'SI-QA-1130-B']) {
      const { rows: [si] } = await client.query(
        `INSERT INTO public.sales_invoices (invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount, paid_amount, balance_amount, payment_status, created_by)
         VALUES ($1, $2, '2026-11-15', '2026-12-15', 1500000, 0, 1500000, 0, 1500000, 'pending', $3) RETURNING id`,
        [invNum, refs.customer_id, refs.admin_id]
      );
      const jeId = randomUUID();
      await client.query(
        `INSERT INTO public.journal_entries (id, entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, created_by, posted_by)
         VALUES ($1, $2, '2026-11-15', 'sales_invoice_cogs', $3, $4, 'COGS', 750000, 750000, true, $5, $5)`,
        [jeId, `JE-${invNum}`, si.id, invNum, refs.admin_id]
      );
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, batch_id)
         VALUES ($1, 1, $2, 750000, 0, $4), ($1, 2, $3, 0, 750000, $4)`,
        [jeId, refs.coa_5100, refs.coa_1130, batch.id]
      );
      await client.query(
        `INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost, cogs_layer_allocations)
         VALUES ($1, $2, $3, 75, 20000, 10000, 750000, jsonb_build_array(jsonb_build_object('layer_id', $4::text, 'qty', 75, 'unit_cost', 10000, 'cost', 750000)))`,
        [si.id, refs.product_id, batch.id, layer.id]
      );
    }

    await client.query(
      `UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = final_functional_unit_cost + 100 WHERE id = $1`,
      [layer.id]
    );

    const { rows: ctas } = await client.query(`
      SELECT cta.journal_entry_id, cta.allocated_amount::numeric,
             (SELECT SUM(jel.debit - jel.credit)::numeric
                FROM public.journal_entry_lines jel
                JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
               WHERE jel.journal_entry_id = cta.journal_entry_id AND coa.code = '5100') AS je_5100
      FROM public.cogs_trueup_allocations cta
      WHERE cta.batch_id = $1
    `, [batch.id]);
    assert.equal(ctas.length, 2);
    for (const row of ctas) {
      assert.equal(Number(row.allocated_amount), 7500);
      assert.equal(Number(row.allocated_amount), Number(row.je_5100));
    }

    // Idempotency check
    const { rows: [reRun] } = await client.query(
      `SELECT public.propagate_batch_cost_change($1::uuid) AS res`,
      [batch.id]
    );
    assert.equal(reRun.res.adjusted_invoices_count, 0);

    // Reallocate container costs after +500,000 expense -> positive delta & idempotency
    const jeBeforeCount = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`)).rows[0].cnt;
    await client.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type,
        amount, import_container_id, include_in_landed_cost, payment_method, approval_status, description, created_by
      ) VALUES (
        'EXP/QA/1130-CO', '2026-11-29', 'freight_import', 'import',
        500000, $1, true, 'bank_transfer', 'approved', 'Simulated container cost increase', $2
      )
    `, [contId, refs.admin_id]);
    await client.query(`SELECT public.reallocate_container_costs($1::uuid)`, [contId]);

    const jeAfterFirstRealloc = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`)).rows[0].cnt;
    assert.ok(jeAfterFirstRealloc > jeBeforeCount);
    await client.query(`SELECT public.reallocate_container_costs($1::uuid)`, [contId]);
    const jeAfterSecondRealloc = (await client.query(`SELECT COUNT(*)::int AS cnt FROM public.journal_entries`)).rows[0].cnt;
    assert.equal(jeAfterSecondRealloc, jeAfterFirstRealloc);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
