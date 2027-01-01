import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

const migration08 = fs.readFileSync(
  'supabase/migrations/20261129080000_cogs_signoff_layer_trail_and_residuals.sql',
  'utf8'
).replace(/--.*$/gm, '');

test('20261129080000 enforces layer_allocations audit trail, 0.01 tolerance, residual approvals, and timing bridge', () => {
  assert.match(migration08, /layer_allocations/);
  assert.match(migration08, /CREATE TABLE IF NOT EXISTS public\.reconciliation_residual_approvals/);
  assert.match(migration08, /get_cogs_period_timing_bridge/);
  assert.doesNotMatch(migration08, />\s*5\.00/);
});

test('live DB (read-only prod): layer trail, exact JE2611-0509 & Nov timing bridge', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // 1. JE2611-0509 remains untouched; all 73 rows carry layer_allocations JSONB audit trail
    const { rows: jeRows } = await client.query(`
      SELECT je.id, je.total_debit, je.total_credit, je.is_posted,
             COALESCE((SELECT SUM(cta.allocated_amount) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id), 0) AS alloc_sum,
             (SELECT COUNT(*) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id AND jsonb_array_length(cta.layer_allocations) > 0) AS trail_rows,
             (SELECT COUNT(DISTINCT cta.import_container_id) FROM public.cogs_trueup_allocations cta WHERE cta.journal_entry_id = je.id) AS container_count
      FROM public.journal_entries je
      WHERE je.entry_number = 'JE2611-0509'
    `);
    assert.equal(jeRows.length, 1);
    assert.equal(Number(jeRows[0].total_debit), 6721478.13);
    assert.equal(Number(jeRows[0].total_credit), 6721478.13);
    assert.equal(jeRows[0].is_posted, true);
    assert.equal(Number(jeRows[0].container_count), 5);
    assert.equal(Number(jeRows[0].trail_rows), 73);
    assert.equal(Number(jeRows[0].alloc_sum), -6721476.50);

    // 2. Full history summary ties product Cogs & monthly Cogs sums and reports sub-rupiah residuals honestly
    const { rows: fullRows } = await client.query(`
      SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-28') AS s
    `);
    const full = fullRows[0].s;
    const prodCogsSum = full.products.reduce((acc, p) => acc + Number(p.total_cogs || 0), 0);
    const monthlyCogsSum = full.monthly.reduce((acc, m) => acc + Number(m.product_cost || 0), 0);
    assert.ok(Math.abs(prodCogsSum - Number(full.company.net_product_cost)) <= 1.0);
    assert.ok(Math.abs(monthlyCogsSum - Number(full.company.net_product_cost)) <= 1.0);

    // 3. November 2026 timing bridge out-of-period + unallocated residual = 6,649,108.63
    const { rows: novRows } = await client.query(`
      SELECT public.get_cogs_period_timing_bridge('2026-11-01', '2026-11-30') AS b
    `);
    const bridge = novRows[0].b;
    assert.equal(
      Number((-(Number(bridge.out_of_period_invoice_portion) + Number(bridge.unallocated_residual))).toFixed(2)),
      6649108.63
    );
  } finally {
    await client.end();
  }
});

test('local QA (rolled back): PBCL cost propagation & closed-period guard', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [target] } = await client.query(`
      SELECT b.id AS batch_id, l.id AS layer_id
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers l ON l.batch_id = b.id
      LIMIT 1
    `);
    assert.ok(target, 'Local QA must have a seeded batch with cost layer');

    await client.query(`
      INSERT INTO public.accounting_periods (fiscal_year, period_month, start_date, end_date, status)
      VALUES (2027, 1, '2027-01-01', '2027-01-31', 'open')
      ON CONFLICT (fiscal_year, period_month) DO UPDATE SET status = 'open'
    `);
    await client.query(`UPDATE public.accounting_periods SET status = 'open'`);

    await client.query(`
      UPDATE public.purchase_batch_cost_layers
      SET final_functional_unit_cost = final_functional_unit_cost + 100
      WHERE id = $1
    `, [target.layer_id]);

    const { rows: [prop1] } = await client.query(`SELECT public.propagate_batch_cost_change($1) AS res`, [target.batch_id]);
    assert.equal(prop1.res.success, true);

    await client.query(`UPDATE public.accounting_periods SET status = 'closed' WHERE status = 'open'`);
    await assert.rejects(
      () => client.query(`
        UPDATE public.purchase_batch_cost_layers
        SET final_functional_unit_cost = final_functional_unit_cost + 50
        WHERE id = $1
      `, [target.layer_id]),
      /no open accounting period exists/
    );
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
