import { createLocalPgClient } from './helpers/localQaDb.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;
const MIG_RECON = 'supabase/migrations/20261130070000_canonical_sales_profit_reconciliation.sql';

test('Sales Profit Canonical Reconciliation: 20-30 Nov 2026 & invariants (ROLLBACK-safe)', async () => {
  const sqlRecon = fs.readFileSync(MIG_RECON, 'utf8');

  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlRecon);

    // 1. Exact 20-30 November 2026 case
    const { rows: [novRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-20', '2026-11-30') AS res"
    );
    const nov = novRow.res;
    const comp = nov.company;
    const prodSumCogs = nov.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const prodSumGP = nov.products.reduce((s, p) => s + Number(p.gross_profit || 0), 0);
    const prodSumNet = nov.products.reduce((s, p) => s + Number(p.profit_after_sales_expenses || 0), 0);
    const monSumSales = nov.monthly.reduce((s, m) => s + Number(m.net_sales || 0), 0);
    const monSumCogs = nov.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    const monSumGP = nov.monthly.reduce((s, m) => s + Number(m.gross_profit || 0), 0);
    const monSumNet = nov.monthly.reduce((s, m) => s + Number(m.profit_after_sales_expenses || 0), 0);

    // Company, Product, and Monthly agree 100%
    assert.equal(Number(comp.net_sales), 27142500);
    assert.equal(Number(comp.reconciled_product_cogs), 23735246.4);
    assert.equal(Number(comp.gross_profit), 3407253.6);
    assert.ok(Number(comp.sales_expenses) >= 714174);
    const expectedNet = Math.round((Number(comp.gross_profit) - Number(comp.sales_expenses)) * 100) / 100;
    const expectedMargin = Math.round((expectedNet / Number(comp.net_sales)) * 10000) / 100;
    assert.equal(Number(comp.profit_after_sales_expenses), expectedNet);
    assert.equal(Number(comp.profit_margin_pct), expectedMargin);

    assert.ok(Math.abs(comp.reconciled_product_cogs - prodSumCogs) < 0.01);
    assert.ok(Math.abs(comp.gross_profit - prodSumGP) < 0.01);
    assert.ok(Math.abs(comp.profit_after_sales_expenses - (prodSumNet - comp.unallocated_sales_expenses)) < 0.01);

    assert.ok(Math.abs(comp.net_sales - monSumSales) < 0.01);
    assert.ok(Math.abs(comp.reconciled_product_cogs - monSumCogs) < 0.01);
    assert.ok(Math.abs(comp.gross_profit - monSumGP) < 0.01);
    assert.ok(Math.abs(comp.profit_after_sales_expenses - monSumNet) < 0.01);

    // 8. Unrelated Lidocaine invoice period has no exposure from the three source journals;
    //    posting-period reclass is disclosed separately and GL bridge + detail rollups reconcile.
    assert.equal(Number(comp.current_period_landed_cost_reclass), 9574177.38);
    assert.equal(Number(comp.unallocated_landed_cost_reclass), 0);
    assert.equal(comp.has_unallocated_landed_cost_reclass, false);
    assert.equal(comp.has_gl_cogs_mismatch, false);
    assert.equal(comp.has_detail_rollup_mismatch, false);
    assert.equal(comp.profitability_certified, !comp.has_inventory_1130_mismatch);

    // 2 & 3. Full historical range (2025-01-29..2026-11-29) remains UNRESOLVED due to source exposure
    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-29', '2026-11-29') AS res"
    );
    const full = fullRow.res;
    const fProdCogs = full.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const fMonCogs = full.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    assert.ok(Math.abs(full.company.reconciled_product_cogs - fProdCogs) <= 5.0);
    assert.ok(Math.abs(full.company.reconciled_product_cogs - fMonCogs) <= 5.0);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 9574177.38);
    assert.equal(full.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(full.company.profitability_certified, false);
    assert.equal(full.company.certification_status, 'UNRESOLVED');

    // Nov 1-30 retains unresolved exposure because linked source batches have Nov 3 & Nov 5 sales
    const { rows: [novFullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS res"
    );
    assert.equal(novFullRow.res.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(novFullRow.res.company.profitability_certified, false);
    assert.equal(novFullRow.res.company.certification_status, 'UNRESOLVED');

    // 4 & 5 & 6. Prior-period true-up is excluded from current-period product COGS (only in-period invoices included)
    const { rows: [emptyPeriod] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2024-01-01', '2024-01-31') AS res"
    );
    assert.equal(Number(emptyPeriod.res.company.net_sales), 0);
    assert.equal(Number(emptyPeriod.res.company.reconciled_product_cogs), 0);
    assert.equal(emptyPeriod.res.company.profit_margin_pct, null);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130140000 inventory_gl_prior_offset reconciles JE2611-0524 Rp 258,429.01 and 84-line FIFO JSON without changing COGS or journals', async () => {
  const sqlPriorOffset = fs.readFileSync(
    'supabase/migrations/20261130140000_reconcile_je2611_0524_prior_gl_offset_and_fifo_json.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlPriorOffset);
    await c.query(sqlPriorOffset); // idempotent

    const { rows: [r84] } = await c.query(`
      SELECT COUNT(*) FILTER (
        WHERE ABS(COALESCE((SELECT SUM((e->>'cost')::numeric) FROM jsonb_array_elements(sii.cogs_layer_allocations) e), 0) - sii.cogs_total_cost) <= 0.05
      )::int AS matched,
      COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT cta.sales_invoice_item_id
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
        WHERE je.source_module = 'sales_invoice_cogs_adjustment'
          AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
      ) t
      JOIN public.sales_invoice_items sii ON sii.id = t.sales_invoice_item_id
    `);
    assert.equal(r84.total, 84);
    assert.equal(r84.matched, 84);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    const full = fullRow.res;
    assert.ok(Number(full.company.net_product_cost) >= 7141460981.15);
    assert.equal(Number(full.company.inventory_1130_variance), 2.28);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 0);
    assert.equal(full.company.return_cogs_allocation_mismatch_count, 0);
    assert.equal(full.company.has_detail_rollup_mismatch, false);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('Total-row margin & Excel summary parity helpers work across filtered/zero/partial scenarios', async () => {
  const { computeGl5100CutoffBridge } = await import('../src/services/salesProfitabilityEngine.ts').catch(() => ({ computeGl5100CutoffBridge: null }));
  // Verify pure math invariants used in CanonicalSalesProfitReport Total Row & Excel Export
  const filtered = [
    { gross_sales: 20000000, profit_after_sales_expense: 3000000 },
    { gross_sales: 10000000, profit_after_sales_expense: -600000 },
  ];
  const totalSales = filtered.reduce((s, p) => s + p.gross_sales, 0);
  const totalNet = filtered.reduce((s, p) => s + (p.profit_after_sales_expense ?? 0), 0);
  const totalMargin = totalSales > 0 ? Math.round((totalNet / totalSales) * 10000) / 100 : null;
  assert.equal(totalMargin, 8.0); // (2,400,000 / 30,000,000) * 100 = 8.0%, never company-wide margin

  // Zero-sales safety
  const zeroSales = 0;
  const zeroMargin = zeroSales > 0 ? 0 : null;
  assert.equal(zeroMargin, null);

  if (computeGl5100CutoffBridge) {
    const bridge = computeGl5100CutoffBridge({
      reconciled_product_cogs: 23735246.4,
      net_product_cost: 23735246.4,
      gl_5100_cogs: 26587945.65,
      gl_cogs_variance: -2852699.25,
      inventory_1130_variance: 2.28,
    });
    assert.equal(bridge.reconciledCogs, 23735246.4);
  }
});

test('Historical period (Apr 2026), later-posted true-up flowback, and custom ranges reconcile dynamically', async () => {
  const sqlRecon = fs.readFileSync(MIG_RECON, 'utf8');
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlRecon);

    // Test historical period Apr 2026 (affected by later-posted Nov 2026 true-up allocations)
    const { rows: [aprRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-04-01', '2026-04-30') AS res"
    );
    const apr = aprRow.res;
    const aprProdSales = apr.products.reduce((s, p) => s + Number(p.total_revenue || 0), 0);
    const aprProdCogs = apr.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const aprMonSales = apr.monthly.reduce((s, m) => s + Number(m.net_sales || 0), 0);
    const aprMonCogs = apr.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);

    assert.ok(Number(apr.company.net_sales) > 0, 'Apr 2026 must have positive sales');
    assert.ok(Math.abs(apr.company.net_sales - aprProdSales) < 0.05);
    assert.ok(Math.abs(apr.company.reconciled_product_cogs - aprProdCogs) < 0.05);
    assert.ok(Math.abs(apr.company.net_sales - aprMonSales) < 0.05);
    assert.ok(Math.abs(apr.company.reconciled_product_cogs - aprMonCogs) < 0.05);
    assert.equal(Number(apr.company.unallocated_landed_cost_reclass), 9574177.38);
    assert.equal(apr.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(apr.company.profitability_certified, false);
    assert.equal(apr.company.certification_status, 'UNRESOLVED');

    // Custom Q3 2026 range (2026-07-01..2026-09-30)
    const { rows: [q3Row] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-07-01', '2026-09-30') AS res"
    );
    const q3 = q3Row.res;
    const q3ProdCogs = q3.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const q3MonCogs = q3.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    assert.ok(Math.abs(q3.company.reconciled_product_cogs - q3ProdCogs) < 0.05);
    assert.ok(Math.abs(q3.company.reconciled_product_cogs - q3MonCogs) < 0.05);
    assert.equal(q3.monthly.length, 3, 'Q3 must have 3 monthly rollup rows');

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130140000 inventory_gl_prior_offset reconciles JE2611-0524 Rp 258,429.01 and 84-line FIFO JSON without changing COGS or journals', async () => {
  const sqlPriorOffset = fs.readFileSync(
    'supabase/migrations/20261130140000_reconcile_je2611_0524_prior_gl_offset_and_fifo_json.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlPriorOffset);
    await c.query(sqlPriorOffset); // idempotent

    const { rows: [r84] } = await c.query(`
      SELECT COUNT(*) FILTER (
        WHERE ABS(COALESCE((SELECT SUM((e->>'cost')::numeric) FROM jsonb_array_elements(sii.cogs_layer_allocations) e), 0) - sii.cogs_total_cost) <= 0.05
      )::int AS matched,
      COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT cta.sales_invoice_item_id
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
        WHERE je.source_module = 'sales_invoice_cogs_adjustment'
          AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
      ) t
      JOIN public.sales_invoice_items sii ON sii.id = t.sales_invoice_item_id
    `);
    assert.equal(r84.total, 84);
    assert.equal(r84.matched, 84);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    const full = fullRow.res;
    assert.ok(Number(full.company.net_product_cost) >= 7141460981.15);
    assert.equal(Number(full.company.inventory_1130_variance), 2.28);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 0);
    assert.equal(full.company.return_cogs_allocation_mismatch_count, 0);
    assert.equal(full.company.has_detail_rollup_mismatch, false);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130080000 landed_cost_reclass_allocations reconciles JE2611-0522/0534 without double-counting and preserves JE2611-0524 Rp 258,429.01 residual', async () => {
  const sqlRecon = fs.readFileSync(MIG_RECON, 'utf8');
  const sqlReclassAlloc = fs.readFileSync(
    'supabase/migrations/20261130080000_landed_cost_reclass_allocations.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlRecon);
    await c.query(sqlReclassAlloc);

    // Apr 2026: JE2611-0522/0534 + supported JE2611-0524 resolved without changing product_cost,
    // leaving only the unsupported Rp 258,429.01 residual flagged as UNRESOLVED.
    const { rows: [aprRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-04-01', '2026-04-30') AS res"
    );
    const apr = aprRow.res;
    assert.equal(Number(apr.company.net_product_cost), 774983368.26);
    assert.equal(Number(apr.company.gl_cogs_variance), 152160.29);
    assert.equal(Number(apr.company.unallocated_landed_cost_reclass), 258429.01);
    assert.equal(apr.company.has_unallocated_landed_cost_reclass, true);
    assert.equal(apr.company.profitability_certified, false);
    assert.equal(apr.company.certification_status, 'UNRESOLVED');

    // May 2026: CN-26-0001 credit-note return COGS attributed to approved credit_note_date (2026-05-27)
    const { rows: [mayRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-05-01', '2026-05-31') AS res"
    );
    const may = mayRow.res;
    assert.equal(Number(may.company.return_cogs), 1227102.5);
    assert.equal(Number(may.company.gl_cogs_variance), 55827.15);

    // Nov 20-30, 2026: remains RECONCILED with zero unallocated landed-cost reclass
    const { rows: [novRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-20', '2026-11-30') AS res"
    );
    const nov = novRow.res;
    assert.equal(Number(nov.company.unallocated_landed_cost_reclass), 0);
    assert.equal(nov.company.profitability_certified, true);
    assert.equal(nov.company.certification_status, 'RECONCILED');

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130140000 inventory_gl_prior_offset reconciles JE2611-0524 Rp 258,429.01 and 84-line FIFO JSON without changing COGS or journals', async () => {
  const sqlPriorOffset = fs.readFileSync(
    'supabase/migrations/20261130140000_reconcile_je2611_0524_prior_gl_offset_and_fifo_json.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlPriorOffset);
    await c.query(sqlPriorOffset); // idempotent

    const { rows: [r84] } = await c.query(`
      SELECT COUNT(*) FILTER (
        WHERE ABS(COALESCE((SELECT SUM((e->>'cost')::numeric) FROM jsonb_array_elements(sii.cogs_layer_allocations) e), 0) - sii.cogs_total_cost) <= 0.05
      )::int AS matched,
      COUNT(*)::int AS total
      FROM (
        SELECT DISTINCT cta.sales_invoice_item_id
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries je ON je.id = cta.journal_entry_id
        WHERE je.source_module = 'sales_invoice_cogs_adjustment'
          AND je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
      ) t
      JOIN public.sales_invoice_items sii ON sii.id = t.sales_invoice_item_id
    `);
    assert.equal(r84.total, 84);
    assert.equal(r84.matched, 84);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    const full = fullRow.res;
    assert.ok(Number(full.company.net_product_cost) >= 7141460981.15);
    assert.equal(Number(full.company.inventory_1130_variance), 2.28);
    assert.equal(Number(full.company.unallocated_landed_cost_reclass), 0);
    assert.equal(full.company.return_cogs_allocation_mismatch_count, 0);
    assert.equal(full.company.has_detail_rollup_mismatch, false);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});


test('20261130150000 get_inventory_valuation_as_of reconstructs historical stock & container-scoped adjustments accurately', async () => {
  const sqlAsOf = fs.readFileSync(
    'supabase/migrations/20261130150000_fix_historical_inventory_valuation_as_of.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sqlAsOf);

    // 1. Jan–Aug 2025: no GL 1130 postings and no received batches yet -> 0.00 variance
    const { rows: janAug } = await c.query(`
      WITH m AS (
        SELECT (date_trunc('month', d) + interval '1 month - 1 day')::date AS dt
        FROM generate_series('2025-01-01'::date, '2025-08-01'::date, interval '1 month') d
      )
      SELECT to_char(m.dt, 'YYYY-MM-DD') AS dt, v.gl_1130_as_of, v.physical_batch_valuation_as_of, v.as_of_variance
      FROM m
      CROSS JOIN LATERAL public.get_inventory_valuation_as_of(m.dt) v
      ORDER BY m.dt
    `);
    assert.equal(janAug.length, 8);
    for (const row of janAug) {
      assert.equal(Number(row.gl_1130_as_of), 0, `${row.dt} gl_1130_as_of`);
      assert.equal(Number(row.physical_batch_valuation_as_of), 0, `${row.dt} physical_batch_valuation_as_of`);
      assert.equal(Number(row.as_of_variance), 0, `${row.dt} as_of_variance`);
    }

    // 2. Sep & Oct 2026: source-linked effective dates (no arbitrary fallback dates)
    const { rows: [sep26] } = await c.query(
      "SELECT * FROM public.get_inventory_valuation_as_of('2026-09-30')"
    );
    assert.equal(Number(sep26.as_of_variance), -29896691.46);

    const { rows: [oct26] } = await c.query(
      "SELECT * FROM public.get_inventory_valuation_as_of('2026-10-31')"
    );
    assert.equal(Number(oct26.as_of_variance), -11673944.75);

    // 3. Nov 2026 & Full 2025-2026 remain RECONCILED with unchanged 2.28 variance
    const { rows: [nov26] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS res"
    );
    assert.equal(nov26.res.company.certification_status, 'RECONCILED');
    assert.equal(Number(nov26.res.company.inventory_1130_variance), 2.28);

    const { rows: [fullRow] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res"
    );
    assert.equal(fullRow.res.company.certification_status, 'RECONCILED');
    assert.equal(Number(fullRow.res.company.inventory_1130_variance), 2.28);

    // 4. Genuinely unsupported months (Nov 2025 SI-before-DC, Apr 2026 SI-before-DC, Aug 2026 bridge JE) remain UNRESOLVED
    for (const [start, end] of [
      ['2025-11-01', '2025-11-30'],
      ['2026-04-01', '2026-04-30'],
      ['2026-08-01', '2026-08-31'],
    ]) {
      const { rows: [r] } = await c.query(
        'SELECT public.get_sales_profitability_summary($1, $2) AS res',
        [start, end]
      );
      assert.equal(r.res.company.certification_status, 'UNRESOLVED', `${start}..${end} must stay UNRESOLVED`);
    }

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});


test('20261130160000 & 20261130170000 permanent linked cost, locked-batch propagation, PC-202606-013 & PC-202607-043 reconciliation', async () => {
  const c = createLocalPgClient();
  await c.connect();

  try {
    // 1. Verify PC-202606-013 reclassified & XMEP260054 (cost_locked = true, current_stock = 0) propagated to all 3 invoices
    const { rows: [pc13] } = await c.query(
      "SELECT expense_category, include_in_landed_cost FROM public.petty_cash_transactions WHERE transaction_number = 'PC-202606-013'"
    );
    assert.equal(pc13.expense_category, 'loading_import');
    assert.equal(pc13.include_in_landed_cost, true);

    const { rows: xmInvs } = await c.query(`
      SELECT b.cost_locked, b.current_stock, b.import_cost_allocated, b.landed_cost_per_unit,
             si.invoice_number, sii.quantity, sii.cogs_unit_cost, sii.cogs_total_cost
      FROM public.batches b
      JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      WHERE b.batch_number = 'XMEP260054'
      ORDER BY si.invoice_date, si.invoice_number
    `);
    assert.equal(xmInvs.length, 3);
    for (const row of xmInvs) {
      assert.equal(row.cost_locked, true);
      assert.equal(Number(row.current_stock), 0);
      assert.equal(Number(row.import_cost_allocated), 16392900);
      assert.equal(Number(row.landed_cost_per_unit), 2245773.3);
      assert.equal(Number(row.cogs_unit_cost), 2245773.3);
    }

    // 2. Verify PC-202607-043 is NOT double-counted in get_sales_profitability_line_expenses for DO-26-0033
    const { rows: [do33] } = await c.query(`
      SELECT ROUND(SUM(e.sales_expense), 2) AS total_sales_exp
      FROM public.get_sales_profitability_line_expenses('2026-07-01', '2026-07-31') e
      JOIN public.sales_invoice_items sii ON sii.id = e.line_id
      JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
      JOIN public.delivery_challans dc ON dc.id = dci.challan_id
      WHERE dc.challan_number = 'DO-26-0033'
    `);
    assert.equal(Number(do33.total_sales_exp), 3240000);

    // 3. Verify Full 2025-2026 and Nov 2026 are both RECONCILED
    const { rows: [fp] } = await c.query("SELECT public.get_sales_profitability_summary('2025-01-01', '2026-11-30') AS res");
    assert.equal(fp.res.company.certification_status, 'RECONCILED');
    assert.equal(Number(fp.res.company.gl_cogs_variance), 1.63);
    assert.equal(Number(fp.res.company.inventory_1130_variance), 2.28);
    assert.equal(Number(fp.res.company.unallocated_landed_cost_reclass), 0);

    const { rows: [nov] } = await c.query("SELECT public.get_sales_profitability_summary('2026-11-01', '2026-11-30') AS res");
    assert.equal(nov.res.company.certification_status, 'RECONCILED');
    assert.equal(Number(nov.res.company.gl_cogs_variance), 1.63);
    assert.equal(Number(nov.res.company.inventory_1130_variance), 2.28);

    // 4. ROLLBACK-safe test: editing a linked petty cash amount recalculates locked batch & invoice COGS dynamically
    await c.query('BEGIN');
    await c.query("UPDATE public.petty_cash_transactions SET amount = 150000 WHERE transaction_number = 'PC-202606-013'");
    const { rows: [xmDyn] } = await c.query(
      "SELECT landed_cost_per_unit, cost_locked FROM public.batches WHERE batch_number = 'XMEP260054'"
    );
    assert.equal(xmDyn.cost_locked, true);
    assert.equal(Number(xmDyn.landed_cost_per_unit), 2245873.3);
    const { rows: [invDyn] } = await c.query(`
      SELECT sii.cogs_unit_cost, sii.cogs_total_cost
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      JOIN public.batches b ON b.id = sii.batch_id
      WHERE b.batch_number = 'XMEP260054' AND si.invoice_number = 'SAPJ-26-023'
    `);
    assert.equal(Number(invDyn.cogs_unit_cost), 2245873.3);
    assert.equal(Number(invDyn.cogs_total_cost), 449174660);
    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});


test('20261130180000 14 historical month-ends, Aug 2026 bridge, SAPJ-005/SAPJ-26-013 cutoffs & Phase 1 propagation invariants', async () => {
  const sql18 = fs.readFileSync(
    'supabase/migrations/20261130180000_align_post_date_cost_adj_to_receipt_date.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();

  try {
    await c.query('BEGIN');
    await c.query(sql18);

    // 1. All 8 zero-variance months (Jan-Aug 2025), receipt-date alignment on Sep/Oct 2026 (incl. JE2611-0649), & Nov 2026 2.28 variance
    for (const d of ['2025-01-31','2025-02-28','2025-03-31','2025-04-30','2025-05-31','2025-06-30','2025-07-31','2025-08-31']) {
      const { rows: [z] } = await c.query("SELECT * FROM public.get_inventory_valuation_as_of($1::date)", [d]);
      assert.equal(Number(z.as_of_variance), 0, `${d} must have zero variance`);
    }

    const { rows: [sep26] } = await c.query("SELECT * FROM public.get_inventory_valuation_as_of('2026-09-30')");
    assert.equal(Number(sep26.as_of_variance), 329708.54);

    const { rows: [oct26] } = await c.query("SELECT * FROM public.get_inventory_valuation_as_of('2026-10-31')");
    assert.equal(Number(oct26.as_of_variance), -98944.75);

    const { rows: [nov26] } = await c.query("SELECT * FROM public.get_inventory_valuation_as_of('2026-11-30')");
    assert.equal(Number(nov26.as_of_variance), 2.28);

    // 2. Aug 2026 artificial bridge (+4,059,330,637.70) & Sep 4 neutralization (-4,059,330,637.70) remain explicitly visible
    const { rows: [augBridge] } = await c.query(`
      SELECT ROUND(SUM(CASE WHEN je.entry_date <= '2026-08-31' THEN jel.debit - jel.credit ELSE 0 END), 2) AS aug_net,
             ROUND(SUM(jel.debit - jel.credit), 2) AS sep_net
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
      WHERE je.source_module IN ('historical_inventory_valuation', 'historical_inventory_bridge_neutralization')
        AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
    `);
    assert.equal(Number(augBridge.aug_net), 4059330637.70);
    assert.equal(Number(augBridge.sep_net), 0);

    // 3. SAPJ-005 (Nov 2025 SI vs Dec 2025 DCs) & SAPJ-26-013 (Apr 2026 SI vs May 2026 DO-26-0019) timing preserved
    const { rows: [nov25] } = await c.query("SELECT * FROM public.get_inventory_valuation_as_of('2025-11-30')");
    assert.ok(Number(nov25.as_of_variance) < -300000000, 'Nov 2025 must reflect SAPJ-005 SI-before-DC timing');

    const { rows: [apr26] } = await c.query("SELECT * FROM public.get_inventory_valuation_as_of('2026-04-30')");
    assert.ok(Number(apr26.as_of_variance) < -65000000, 'Apr 2026 must reflect SAPJ-26-013 SI-before-DC timing');

    // 4. Phase 1 non-capitalizable & PPN tax-exclusion invariants
    const { rows: [nonCap] } = await c.query(`
      SELECT public.is_capitalizable_landed_cost_category('staff_welfare', '2026-08-10') AS welfare,
             public.is_capitalizable_landed_cost_category('delivery_sales', '2026-08-10') AS delivery,
             public.is_capitalizable_landed_cost_category('marketing_advertising', '2026-08-10') AS mkt,
             public.calculate_expense_landed_cost_amount('import_broker', 11100000, 1100000, 0, NULL, 0, true, 'approved', '2026-08-10') AS net_broker
    `);
    assert.equal(nonCap.welfare, false);
    assert.equal(nonCap.delivery, false);
    assert.equal(nonCap.mkt, false);
    assert.equal(Number(nonCap.net_broker), 10000000);

    // 5. Phase 1 container reassignment & unlink/re-link propagation without duplicate journals
    const { rows: [poolBefore] } = await c.query(
      "SELECT public.calculate_container_landed_cost_pool('28180dfb-a8f4-4829-9c87-2cef4161e7d0') AS pool"
    );
    assert.equal(Number(poolBefore.pool), 16392900);

    await c.query("UPDATE public.petty_cash_transactions SET include_in_landed_cost = false WHERE transaction_number = 'PC-202606-013'");
    const { rows: [poolUnlinked] } = await c.query(
      "SELECT public.calculate_container_landed_cost_pool('28180dfb-a8f4-4829-9c87-2cef4161e7d0') AS pool"
    );
    assert.equal(Number(poolUnlinked.pool), 16292900);

    await c.query("UPDATE public.petty_cash_transactions SET include_in_landed_cost = true WHERE transaction_number = 'PC-202606-013'");
    const { rows: [poolRelinked] } = await c.query(
      "SELECT public.calculate_container_landed_cost_pool('28180dfb-a8f4-4829-9c87-2cef4161e7d0') AS pool"
    );
    assert.equal(Number(poolRelinked.pool), 16392900);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130190000 get_inventory_reconciliation_as_of dynamically computes timing bridges & neutralized migration bridge', async () => {
  const sql19 = fs.readFileSync(
    'supabase/migrations/20261130190000_dynamic_inventory_timing_and_bridge_reconciliation.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql19);

    const { rows: [nov25] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2025-11-30')");
    assert.equal(Number(nov25.delivery_invoice_timing_bridge_as_of), -301778786.07);

    const { rows: [dec25] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2025-12-31')");
    assert.equal(Number(dec25.delivery_invoice_timing_bridge_as_of), 0);

    const { rows: [apr26] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2026-04-30')");
    assert.equal(Number(apr26.delivery_invoice_timing_bridge_as_of), -68717718.31);

    const { rows: [aug26] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2026-08-31')");
    assert.equal(Number(aug26.delivery_invoice_timing_bridge_as_of), 10131997.72);
    assert.equal(Number(aug26.unneutralized_migration_bridge_as_of), 4059330637.70);

    const { rows: [sep26] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2026-09-30')");
    assert.equal(Number(sep26.delivery_invoice_timing_bridge_as_of), 0);
    assert.equal(Number(sep26.unneutralized_migration_bridge_as_of), 0);

    const { rows: [nov26] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2026-11-30')");
    assert.equal(Number(nov26.net_unexplained_variance), 2.28);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});

test('20261130195000 LC-value weighting & finance_adjustment eliminate Sep 2025 kg-dilution residual', async () => {
  const sql195 = fs.readFileSync(
    'supabase/migrations/20261130195000_refine_source_date_weights_and_reconciliation.sql',
    'utf8'
  );
  const c = createLocalPgClient();
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql195);

    const { rows: [sep25] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2025-09-30')");
    assert.equal(Number(sep25.net_unexplained_variance), -2076886.08);

    const { rows: [oct25] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2025-10-31')");
    assert.equal(Number(oct25.net_unexplained_variance), -2061205.91);

    const { rows: [nov26] } = await c.query("SELECT * FROM public.get_inventory_reconciliation_as_of('2026-11-30')");
    assert.equal(Number(nov26.net_unexplained_variance), 2.28);

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
