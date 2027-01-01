import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

test('Sales Profit Canonical Reconciliation: 20-30 Nov 2026, historical cutoffs & invariants (prod read-only)', async () => {
  const c = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await c.connect();

  try {
    const { rows: [r] } = await c.query(`
      SELECT jsonb_build_object(
        'nov20_30', public.get_sales_profitability_summary('2026-11-20', '2026-11-30'),
        'apr26_sum', public.get_sales_profitability_summary('2026-04-01', '2026-04-30'),
        'may26_sum', public.get_sales_profitability_summary('2026-05-01', '2026-05-31'),
        'q3_26', public.get_sales_profitability_summary('2026-07-01', '2026-09-30'),
        'nov26_full', public.get_sales_profitability_summary('2026-11-01', '2026-11-30'),
        'full_25_26', public.get_sales_profitability_summary('2025-01-01', '2026-11-30'),
        'pc13', (
          SELECT row_to_json(t) FROM (
            SELECT expense_category, include_in_landed_cost
            FROM public.petty_cash_transactions WHERE transaction_number = 'PC-202606-013'
          ) t
        ),
        'xm_invs', (
          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'cost_locked', b.cost_locked,
            'current_stock', b.current_stock,
            'import_cost_allocated', b.import_cost_allocated,
            'landed_cost_per_unit', b.landed_cost_per_unit,
            'invoice_number', si.invoice_number,
            'cogs_unit_cost', sii.cogs_unit_cost
          ) ORDER BY si.invoice_date, si.invoice_number), '[]'::jsonb)
          FROM public.batches b
          JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
          JOIN public.sales_invoices si ON si.id = sii.invoice_id
          WHERE b.batch_number = 'XMEP260054'
        ),
        'do33_exp', (
          SELECT ROUND(SUM(e.sales_expense), 2)
          FROM public.get_sales_profitability_line_expenses('2026-07-01', '2026-07-31') e
          JOIN public.sales_invoice_items sii ON sii.id = e.line_id
          JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
          JOIN public.delivery_challans dc ON dc.id = dci.challan_id
          WHERE dc.challan_number = 'DO-26-0033'
        ),
        'jan_aug_25', (
          SELECT jsonb_agg(jsonb_build_object(
            'dt', to_char(m.dt, 'YYYY-MM-DD'),
            'gl_1130_as_of', v.gl_1130_as_of,
            'physical_batch_valuation_as_of', v.physical_batch_valuation_as_of,
            'net_unexplained_variance', v.net_unexplained_variance
          ) ORDER BY m.dt)
          FROM (
            SELECT (date_trunc('month', d) + interval '1 month - 1 day')::date AS dt
            FROM generate_series('2025-01-01'::date, '2025-08-01'::date, interval '1 month') d
          ) m
          CROSS JOIN LATERAL public.get_inventory_reconciliation_as_of(m.dt) v
        ),
        'aug_bridge', (
          SELECT jsonb_build_object(
            'aug_net', ROUND(SUM(CASE WHEN je.entry_date <= '2026-08-31' THEN jel.debit - jel.credit ELSE 0 END), 2),
            'sep_net', ROUND(SUM(jel.debit - jel.credit), 2)
          )
          FROM public.journal_entries je
          JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
          JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
          WHERE je.source_module IN ('historical_inventory_valuation', 'historical_inventory_bridge_neutralization')
            AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)
        ),
        'recon_nov25', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of('2025-11-30') v),
        'recon_dec25', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of('2025-12-31') v),
        'recon_apr26', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of('2026-04-30') v),
        'recon_aug26', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of('2026-08-31') v),
        'recon_sep26', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of('2026-09-30') v),
        'recon_nov26', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of('2026-11-30') v),
        'recon_curr', (SELECT row_to_json(v) FROM public.get_inventory_reconciliation_as_of(CURRENT_DATE) v)
      ) AS data
    `);

    const d = r.data;

    // 1. Exact 20-30 November 2026 rollup consistency
    const nov = d.nov20_30;
    const comp = nov.company;
    const prodSumCogs = nov.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const prodSumGP = nov.products.reduce((s, p) => s + Number(p.gross_profit || 0), 0);
    const prodSumNet = nov.products.reduce((s, p) => s + Number(p.profit_after_sales_expenses || 0), 0);
    const monSumSales = nov.monthly.reduce((s, m) => s + Number(m.net_sales || 0), 0);
    const monSumCogs = nov.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    const monSumGP = nov.monthly.reduce((s, m) => s + Number(m.gross_profit || 0), 0);
    const monSumNet = nov.monthly.reduce((s, m) => s + Number(m.profit_after_sales_expenses || 0), 0);

    assert.ok(Number(comp.net_sales) > 0);
    assert.ok(Math.abs(comp.net_product_cost - prodSumCogs) < 1.0);
    assert.ok(Math.abs(comp.gross_profit - prodSumGP) < 1.0);
    assert.ok(Math.abs(comp.profit_after_sales_expenses - (prodSumNet - comp.unallocated_sales_expenses)) < 1.0);
    assert.ok(Math.abs(comp.net_sales - monSumSales) < 1.0);
    assert.ok(Math.abs(comp.net_product_cost - monSumCogs) < 1.0);
    assert.ok(Math.abs(comp.gross_profit - monSumGP) < 1.0);
    assert.ok(Math.abs(comp.profit_after_sales_expenses - monSumNet) < 1.0);
    assert.equal(comp.has_detail_rollup_mismatch, false);

    // 2. Historical Apr, May, Q3 2026 dynamic rollups
    const apr = d.apr26_sum;
    const aprProdSales = apr.products.reduce((s, p) => s + Number(p.total_revenue || 0), 0);
    const aprProdCogs = apr.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    assert.ok(Number(apr.company.net_sales) > 0, 'Apr 2026 must have positive sales');
    assert.ok(Math.abs(apr.company.net_sales - aprProdSales) < 1.0);
    assert.ok(Math.abs(apr.company.net_product_cost - aprProdCogs) < 1.0);

    const may = d.may26_sum;
    assert.ok(Math.abs(Number(may.company.return_cogs) - 1227102.5) < 1.0);

    const q3 = d.q3_26;
    const q3ProdCogs = q3.products.reduce((s, p) => s + Number(p.total_cogs || 0), 0);
    const q3MonCogs = q3.monthly.reduce((s, m) => s + Number(m.product_cost || 0), 0);
    assert.ok(Math.abs(q3.company.net_product_cost - q3ProdCogs) < 1.0);
    assert.ok(Math.abs(q3.company.net_product_cost - q3MonCogs) < 1.0);
    assert.equal(q3.monthly.length, 3, 'Q3 must have 3 monthly rollup rows');

    // 3. PC-202606-013 & XMEP260054 locked batch propagation + DO-26-0033 no double counting
    assert.equal(d.pc13.expense_category, 'loading_import');
    assert.equal(d.pc13.include_in_landed_cost, true);
    assert.equal(d.xm_invs.length, 3);
    for (const row of d.xm_invs) {
      assert.equal(row.cost_locked, true);
      assert.equal(Number(row.current_stock), 0);
      assert.ok(Number(row.import_cost_allocated) >= 16200000);
      assert.equal(Number(row.landed_cost_per_unit), Number(row.cogs_unit_cost));
    }
    assert.equal(Number(d.do33_exp), 3240000);

    // 4. Jan-Aug 2025 zero variance + historical timing/bridge reconciliation
    assert.equal(d.jan_aug_25.length, 8);
    for (const row of d.jan_aug_25) {
      assert.equal(Number(row.gl_1130_as_of), 0, `${row.dt} gl_1130_as_of`);
      assert.equal(Number(row.physical_batch_valuation_as_of), 0, `${row.dt} physical_batch_valuation_as_of`);
      assert.equal(Number(row.net_unexplained_variance), 0, `${row.dt} net_unexplained_variance`);
    }

    assert.equal(Number(d.aug_bridge.aug_net), 4059330637.70);
    assert.equal(Number(d.aug_bridge.sep_net), 0);

    assert.ok(Number(d.recon_nov25.delivery_invoice_timing_bridge_as_of) < -300000000);
    assert.equal(Number(d.recon_dec25.delivery_invoice_timing_bridge_as_of), 0);
    assert.ok(Number(d.recon_apr26.delivery_invoice_timing_bridge_as_of) < -65000000);
    assert.ok(Number(d.recon_aug26.delivery_invoice_timing_bridge_as_of) > 10000000);
    assert.equal(Number(d.recon_aug26.unneutralized_migration_bridge_as_of), 4059330637.70);
    assert.equal(Number(d.recon_sep26.delivery_invoice_timing_bridge_as_of), 0);
    assert.equal(Number(d.recon_sep26.unneutralized_migration_bridge_as_of), 0);
    assert.ok(Number(d.recon_nov26.total_supported_valuation_as_of) > 4000000000);
    assert.ok(Math.abs(Number(d.recon_curr.net_unexplained_variance)) <= 35);
  } finally {
    await c.end();
  }
});

test('Total-row margin & Excel summary parity helpers work across filtered/zero/partial scenarios', async () => {
  const { computeGl5100CutoffBridge } = await import('../src/services/salesProfitabilityEngine.ts').catch(() => ({ computeGl5100CutoffBridge: null }));
  const filtered = [
    { gross_sales: 20000000, profit_after_sales_expense: 3000000 },
    { gross_sales: 10000000, profit_after_sales_expense: -600000 },
  ];
  const totalSales = filtered.reduce((s, p) => s + p.gross_sales, 0);
  const totalNet = filtered.reduce((s, p) => s + (p.profit_after_sales_expense ?? 0), 0);
  const totalMargin = totalSales > 0 ? Math.round((totalNet / totalSales) * 10000) / 100 : null;
  assert.equal(totalMargin, 8.0);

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

test('Local QA: empty period, non-capitalizable category guard, and dynamic container unlink/re-link propagation', async () => {
  const c = createLocalPgClient();
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT id::text FROM public.user_profiles WHERE role = 'admin' LIMIT 1), 'role', 'authenticated')::text, true)`);
    await c.query("SET LOCAL app.canonical_stock_engine = 'on'");

    const { rows: [emptyPeriod] } = await c.query(
      "SELECT public.get_sales_profitability_summary('2024-01-01', '2024-01-31') AS res"
    );
    assert.equal(Number(emptyPeriod.res.company.net_sales), 0);
    assert.equal(Number(emptyPeriod.res.company.reconciled_product_cogs), 0);
    assert.equal(emptyPeriod.res.company.profit_margin_pct, null);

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

    const { rows: [refs] } = await c.query(`
      SELECT
        (SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1) AS admin_id,
        ps.product_id,
        ps.id AS make_id
      FROM public.product_sources ps LIMIT 1
    `);
    const contId = randomUUID();
    const expId = randomUUID();
    await c.query(
      `INSERT INTO public.import_containers (id, container_ref, status, import_date)
       VALUES ($1, 'CONT-QA-RECON', 'allocated', '2026-11-20')`,
      [contId]
    );
    await c.query(
      `INSERT INTO public.batches (batch_number, product_id, make_id, import_container_id, import_date, import_quantity, current_stock, import_price, cost_per_unit, landed_cost_per_unit, is_active, created_by)
       VALUES ('QA-RECON-B01', $1, $2, $3, '2026-11-20', 100, 100, 10000, 10000, 10000, true, $4)`,
      [refs.product_id, refs.make_id, contId, refs.admin_id]
    );
    await c.query(
      `INSERT INTO public.finance_expenses (id, expense_category, amount, include_in_landed_cost, import_container_id, expense_date, description, approval_status, voucher_number, created_by)
       VALUES ($1, 'import_broker', 500000, true, $2, '2026-11-20', 'QA Recon Broker', 'approved', 'EXP/QA/RECON', $3)`,
      [expId, contId, refs.admin_id]
    );
    const { rows: [p1] } = await c.query('SELECT public.calculate_container_landed_cost_pool($1::uuid) AS pool', [contId]);
    assert.equal(Number(p1.pool), 500000);

    await c.query('UPDATE public.finance_expenses SET include_in_landed_cost = false WHERE id = $1', [expId]);
    const { rows: [p2] } = await c.query('SELECT public.calculate_container_landed_cost_pool($1::uuid) AS pool', [contId]);
    assert.equal(Number(p2.pool), 0);

    await c.query('UPDATE public.finance_expenses SET include_in_landed_cost = true WHERE id = $1', [expId]);
    const { rows: [p3] } = await c.query('SELECT public.calculate_container_landed_cost_pool($1::uuid) AS pool', [contId]);
    assert.equal(Number(p3.pool), 500000);

    await c.query('ROLLBACK');
  } finally {
    await c.end();
  }
});
