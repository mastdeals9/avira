import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLocalPgClient } from './helpers/localQaDb.mjs';

test('automatic COGS recalculates on line edit, insert, delete, layer change, and is idempotent (ROLLBACK-safe)', async () => {
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query("SET LOCAL app.canonical_stock_engine = 'on'");
    await c.query("SET LOCAL app.skip_dc_item_trigger = 'true'");

    const { rows: [refs] } = await c.query(`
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
    await c.query(
      "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
      [refs.admin_id]
    );

    const { rows: [pi] } = await c.query(
      `INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, total_amount, status, created_by)
       VALUES ('PI-QA-AUTOCOGS', $1, '2026-11-10', 'IDR', 1, 1000000, 1000000, 'unpaid', $2) RETURNING id`,
      [refs.supplier_id, refs.admin_id]
    );
    const { rows: [pii] } = await c.query(
      `INSERT INTO public.purchase_invoice_items (purchase_invoice_id, product_id, item_type, quantity, unit_price, line_total)
       VALUES ($1, $2, 'inventory', 100, 10000, 1000000) RETURNING id`,
      [pi.id, refs.product_id]
    );
    const { rows: [batch] } = await c.query(
      `INSERT INTO public.batches (batch_number, product_id, make_id, import_date, import_quantity, current_stock, import_price, cost_per_unit, landed_cost_per_unit, is_active, created_by)
       VALUES ('QA-AUTOCOGS-B', $1, $2, '2026-11-10', 100, 90, 10000, 10000, 10000, true, $3) RETURNING id`,
      [refs.product_id, refs.make_id, refs.admin_id]
    );
    const { rows: [alloc] } = await c.query(
      `INSERT INTO public.purchase_invoice_receiving_allocations (purchase_invoice_id, purchase_invoice_item_id, batch_id, received_quantity, operation_id, received_at, received_by, currency, exchange_rate, functional_unit_cost, functional_total_cost)
       VALUES ($1, $2, $3, 100, gen_random_uuid(), '2026-11-10T00:00:00Z', $4, 'IDR', 1, 10000, 1000000) RETURNING id`,
      [pi.id, pii.id, batch.id, refs.admin_id]
    );
    const { rows: [layer] } = await c.query(
      `INSERT INTO public.purchase_batch_cost_layers (receiving_allocation_id, purchase_invoice_id, purchase_invoice_item_id, batch_id, quantity, currency, exchange_rate, transaction_unit_cost, functional_unit_cost, functional_total_cost, landed_cost_amount, final_functional_unit_cost)
       VALUES ($1, $2, $3, $4, 100, 'IDR', 1, 10000, 10000, 1000000, 0, 10000) RETURNING id, final_functional_unit_cost`,
      [alloc.id, pi.id, pii.id, batch.id]
    );

    const { rows: [si] } = await c.query(
      `INSERT INTO public.sales_invoices (invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount, paid_amount, balance_amount, payment_status, created_by)
       VALUES ('SI-QA-AUTOCOGS', $1, '2026-11-15', '2026-12-15', 200000, 0, 200000, 0, 200000, 'pending', $2) RETURNING id`,
      [refs.customer_id, refs.admin_id]
    );
    const jeId = randomUUID();
    await c.query(
      `INSERT INTO public.journal_entries (id, entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, created_by, posted_by)
       VALUES ($1, 'JE-QA-AUTOCOGS', '2026-11-15', 'sales_invoice_cogs', $2, 'SI-QA-AUTOCOGS', 'COGS SI-QA-AUTOCOGS', 100000, 100000, true, $3, $3)`,
      [jeId, si.id, refs.admin_id]
    );
    await c.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, batch_id)
       VALUES ($1, 1, $2, 100000, 0, $4), ($1, 2, $3, 0, 100000, $4)`,
      [jeId, refs.coa_5100, refs.coa_1130, batch.id]
    );
    const { rows: [sii] } = await c.query(
      `INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost, cogs_layer_allocations)
       VALUES ($1, $2, $3, 10, 20000, 10000, 100000, jsonb_build_array(jsonb_build_object('layer_id', $4::text, 'qty', 10, 'unit_cost', 10000, 'cost', 100000)))
       RETURNING id`,
      [si.id, refs.product_id, batch.id, layer.id]
    );

    const getGl5100ForInvoice = async (invId) => {
      const { rows: [r] } = await c.query(`
        SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS net_5100
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE je.reference_id = $1 AND coa.code = '5100'
          AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
      `, [invId]);
      return Number(r.net_5100);
    };

    const origQty = 10;
    const newQty = 9;
    const expectedUnit = 10000;

    // 1. Idempotency check
    const { rows: [idemRes] } = await c.query(`SELECT public.propagate_batch_cost_change($1) AS res`, [batch.id]);
    assert.equal(idemRes.res.adjusted_invoices_count, 0);
    assert.equal(Number(idemRes.res.total_delta_posted), 0);

    const glBefore = await getGl5100ForInvoice(si.id);
    assert.equal(glBefore, 100000);

    // 2. Line deletion -> reverses GL 5100/1130 COGS cleanly
    await c.query(`DELETE FROM public.sales_invoice_items WHERE id = $1`, [sii.id]);
    const glAfterDelete = await getGl5100ForInvoice(si.id);
    assert.ok(Math.abs(glAfterDelete - (glBefore - origQty * expectedUnit)) <= 0.05);

    // 3. Line insertion -> recalculates FIFO COGS & posts GL 5100/1130
    const { rows: [ins] } = await c.query(`
      INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, quantity, unit_price)
      VALUES ($1, $2, $3, $4, 20000)
      RETURNING id
    `, [si.id, refs.product_id, batch.id, newQty]);
    const { rows: [insCheck] } = await c.query(
      `SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1`,
      [ins.id]
    );
    assert.ok(Math.abs(Number(insCheck.cogs_total_cost) - newQty * expectedUnit) <= 0.05);
    const glAfterInsert = await getGl5100ForInvoice(si.id);
    assert.ok(Math.abs(glAfterInsert - (glAfterDelete + newQty * expectedUnit)) <= 0.05);

    // 4. Quantity edit (+1 back to origQty)
    await c.query(`UPDATE public.sales_invoice_items SET quantity = $1 WHERE id = $2`, [origQty, ins.id]);
    const { rows: [afterEdit] } = await c.query(
      `SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1`,
      [ins.id]
    );
    assert.ok(Math.abs(Number(afterEdit.cogs_total_cost) - origQty * expectedUnit) <= 0.05);
    const glAfterEdit = await getGl5100ForInvoice(si.id);
    assert.ok(Math.abs((glAfterEdit - glAfterInsert) - expectedUnit) <= 0.05);

    // 5. Layer cost change (+100) -> propagates to GL 5100
    await c.query(
      `UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = final_functional_unit_cost + 100 WHERE batch_id = $1`,
      [batch.id]
    );
    const glAfterLayerChange = await getGl5100ForInvoice(si.id);
    assert.ok(glAfterLayerChange > glAfterEdit, 'Layer cost increase must propagate to GL 5100');

    // 6. Cancelled/draft invoices are never reportable
    const { rows: [cancelledCheck] } = await c.query(`
      SELECT COUNT(*)::int AS cnt
      FROM public.sales_invoices si
      WHERE public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
        AND (si.document_status = 'cancelled' OR COALESCE(si.is_draft, false) = true)
    `);
    assert.equal(cancelledCheck.cnt, 0, 'Cancelled/draft invoices must never be reportable');

    await c.query('ROLLBACK');
  } finally {
    await c.end();
  }
});
