import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

// Bundle pure TS helpers for Node execution
fs.mkdirSync('node_modules/.cache', { recursive: true });
execFileSync('npx', [
  'esbuild',
  'src/services/salesProfitabilityEngine.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--external:@supabase/supabase-js',
  '--outfile=node_modules/.cache/sp_engine_test.mjs',
]);
execFileSync('npx', [
  'esbuild',
  'src/utils/salesProfitReportNormalizers.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--outfile=node_modules/.cache/sp_norm_test.mjs',
]);
execFileSync('npx', [
  'esbuild',
  'src/utils/salesProfitabilityExcelExport.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--external:exceljs',
  '--external:@supabase/supabase-js',
  '--outfile=node_modules/.cache/sp_export_test.mjs',
]);
execFileSync('npx', [
  'esbuild',
  'src/utils/salesProfitReportAsyncState.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--outfile=node_modules/.cache/sp_async_test.mjs',
]);

const { resolveAuthoritativeInvoiceItemCOGS, computeGl5100CutoffBridge } = await import('../node_modules/.cache/sp_engine_test.mjs');
const { adaptProfitabilitySummaryResponse } = await import('../node_modules/.cache/sp_norm_test.mjs');
const { buildSalesProfitabilityWorkbook } = await import('../node_modules/.cache/sp_export_test.mjs');
const { SalesProfitAsyncGuard } = await import('../node_modules/.cache/sp_async_test.mjs');

test('A. Canonical COGS precedence: RPC line_cost (95,000) overrides old snapshot (100,000)', () => {
  const res = resolveAuthoritativeInvoiceItemCOGS(
    {
      line_id: 'line-1',
      invoice_id: 'inv-1',
      invoice_number: 'SAPJ-26-001',
      invoice_date: '2026-01-15',
      customer_id: 'cust-1',
      customer_name: 'Test',
      sales_order_id: null,
      so_number: null,
      dc_id: null,
      dc_number: null,
      quantity: 10,
      selling_price: 15000,
      gross_sales: 150000,
      unit_cost: 9500,
      line_cost: 95000,
      line_sales_expense: 0,
      net_selling_realization: 150000,
      gross_profit: 55000,
      profit: 55000,
      profit_margin_pct: 36.67,
      expenses: [],
    },
    {
      id: 'line-1',
      cogs_total_cost: 100000,
      cogs_unit_cost: 10000,
      cogs_layer_allocations: [{ layer_id: 'l1', consumed_qty: 10, unit_cost: 9500, cost: 95000 }],
    },
    12000
  );
  assert.equal(res.unresolved, false);
  assert.equal(res.lineCost, 95000);
  assert.equal(res.unitCost, 9500);
  assert.equal(res.allocations.length, 1);
});

test('B. Unresolved cost: NULL canonical RPC cost stays NULL even when old snapshot or batch cost exists', () => {
  const res = resolveAuthoritativeInvoiceItemCOGS(
    {
      line_id: 'line-2',
      invoice_id: 'inv-2',
      invoice_number: 'SAPJ-26-002',
      invoice_date: '2026-01-16',
      customer_id: 'cust-1',
      customer_name: 'Test',
      sales_order_id: null,
      so_number: null,
      dc_id: null,
      dc_number: null,
      quantity: 10,
      selling_price: 15000,
      gross_sales: 150000,
      unit_cost: null,
      line_cost: null,
      line_sales_expense: 0,
      net_selling_realization: 150000,
      gross_profit: null,
      profit: null,
      profit_margin_pct: null,
      expenses: [],
    },
    {
      id: 'line-2',
      cogs_total_cost: 100000,
      cogs_unit_cost: 10000,
      cogs_layer_allocations: [],
    },
    12000
  );
  assert.equal(res.unresolved, true);
  assert.equal(res.lineCost, null);
  assert.equal(res.unitCost, null);
});

test('C & G. Date-range stability & redundant snapshot fetch removal in CanonicalSalesProfitReport', () => {
  const src = fs.readFileSync('src/pages/reports/CanonicalSalesProfitReport.tsx', 'utf8');
  const guardSrc = fs.readFileSync('src/utils/salesProfitReportAsyncState.ts', 'utf8');
  assert.match(src, /asyncGuardRef/);
  assert.match(src, /SalesProfitAsyncGuard/);
  assert.match(guardSrc, /summaryReqId/);
  assert.match(guardSrc, /activePeriodKey/);
  assert.match(guardSrc, /cacheGen/);
  assert.match(guardSrc, /modalReqId/);
  assert.match(guardSrc, /selectedProductId/);
  assert.match(src, /inFlightBatchesRef/);
  assert.match(src, /inFlightOrdersRef/);
  assert.doesNotMatch(src, /\.select\(['"]id,\s*quantity,\s*unit_price,\s*cogs_unit_cost/);
});

const dbUrl = process.env.SUPABASE_DB_URL;

import { createProdReadOnlyClient, createLocalPgClient } from './helpers/localQaDb.mjs';
test('D, E, F & H. Live read-only audit: all 26 products, all 115 lines, returns, and 3-sheet Excel parity (2025-01-29..2026-11-29)', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    const { rows: [sRow] } = await client.query(
      `SELECT public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-29'::date) AS s`
    );
    const adapted = adaptProfitabilitySummaryResponse(sRow.s);
    const { company, products, monthly } = adapted;

    // H. All 26 products: resolved, trimmed names, loss-making preserved
    assert.equal(products.length, 26);
    for (const p of products) {
      assert.equal(p.has_unreported_cost, false, `${p.product_name} must have resolved cost`);
      assert.equal(p.product_name, p.product_name.trim(), `${p.product_name} must be trimmed`);
      assert.ok(p.product_cost != null && Number.isFinite(p.product_cost));
      assert.equal(
        Number((p.gross_sales - p.product_cost).toFixed(2)),
        Number(p.gross_profit.toFixed(2)),
        `${p.product_name}: gross_sales - product_cost must equal gross_profit`
      );
      assert.equal(
        Number((p.gross_profit - p.sales_expense).toFixed(2)),
        Number(p.profit_after_sales_expense.toFixed(2)),
        `${p.product_name}: gross_profit - sales_expense must equal profit_after_sales_expense`
      );
    }
    const lossNames = [
      'Ferrous Fumarate USP',
      'Ibuprofen USP',
      'Ketoconazole USP',
      'Piperazine Phosphate',
      'Piroxicam USP',
    ];
    for (const name of lossNames) {
      const row = products.find((p) => p.product_name === name);
      assert.ok(row, `Missing product ${name}`);
      assert.ok((row.gross_profit ?? 0) < 0, `${name} must preserve negative margin`);
    }

    // D. All 115 canonical lines via get_sales_profitability_batch_orders
    const { rows: batches } = await client.query(`
      SELECT DISTINCT batch_id
      FROM public.get_authoritative_sales_line_cogs('2025-01-29'::date, '2026-11-29'::date)
      WHERE batch_id IS NOT NULL
    `);
    const batchOrdersMap = new Map();
    const prodBatchesMap = new Map();
    let lineCount = 0;
    let detailCogsSum = 0;

    for (const b of batches) {
      const { rows: [oRow] } = await client.query(
        `SELECT public.get_sales_profitability_batch_orders($1::uuid, '2025-01-29'::date, '2026-11-29'::date) AS o`,
        [b.batch_id]
      );
      const rawOrders = oRow.o || [];
      const resolved = rawOrders.map((ord) => {
        lineCount++;
        const cr = resolveAuthoritativeInvoiceItemCOGS(ord, undefined);
        assert.equal(cr.unresolved, false, `Line ${ord.line_id} must be resolved`);
        detailCogsSum += cr.lineCost ?? 0;
        if (!prodBatchesMap.has(ord.product_id || b.batch_id)) {
          // Track batch under its product via summary lookup below
        }
        return {
          ...ord,
          line_cost: cr.lineCost,
          unit_cost: cr.unitCost,
          line_sales_expense: Number(ord.line_sales_expense ?? 0),
          gross_sales: Number(ord.gross_sales ?? 0),
        };
      });
      batchOrdersMap.set(String(b.batch_id), resolved);
    }

    assert.equal(lineCount, 115, 'Must have exactly 115 active invoice detail lines');
    assert.equal(
      Number(detailCogsSum.toFixed(2)),
      Number(company.product_cost.toFixed(2)),
      'Sum of 115 canonical invoice lines must equal pre-return product_cost'
    );

    // E. Returns: CN-26-0001 physical return reduces Net Sales and Net COGS
    assert.equal(Number(company.sales_returns), 1572375);
    assert.equal(Number(company.return_cogs), 1227102.5);
    assert.equal(
      Number((company.product_cost - company.return_cogs).toFixed(2)),
      Number(company.net_product_cost.toFixed(2))
    );

    // F. Excel 3-sheet parity with zero JE2611-0509 double-counting
    const { rows: batchProds } = await client.query(`
      SELECT id AS batch_id, product_id, batch_number FROM public.batches
      WHERE id = ANY($1::uuid[])
    `, [batches.map((b) => b.batch_id)]);
    for (const bp of batchProds) {
      if (!prodBatchesMap.has(bp.product_id)) prodBatchesMap.set(bp.product_id, []);
      prodBatchesMap.get(bp.product_id).push({ batch_id: bp.batch_id, batch_number: bp.batch_number });
    }
    const productsWithBatches = products.map((p) => ({
      product: p,
      batches: prodBatchesMap.get(p.product_id) || [],
    }));

    const wb = buildSalesProfitabilityWorkbook(
      {
        company,
        products,
        monthly,
        unitTotals: [{ unit: 'kg', quantity: company.total_qty_sold }],
        productsWithBatches,
        batchOrdersMap,
      },
      { startDate: '2025-01-29', endDate: '2026-11-29', label: 'Full History', exportFormat: 'detailed' }
    );
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['SUMMARY', 'PRODUCT PROFITABILITY', 'SALES DETAIL']);

    const wsDetail = wb.getWorksheet('SALES DETAIL');
    const detailText = [];
    const detailNums = new Set();
    wsDetail.eachRow((row) => {
      detailText.push(String(row.getCell(1).value || ''));
      row.eachCell((c) => {
        if (typeof c.value === 'number') detailNums.add(Number(c.value.toFixed(2)));
      });
    });
    assert.ok(!detailText.includes('JE2611-0509'), 'SALES DETAIL must NOT double-count JE2611-0509 when canonical line costs are used');
    assert.ok(detailNums.has(Number(company.net_sales.toFixed(2))), 'SALES DETAIL must reconcile to Net Sales');
    assert.ok(detailNums.has(Number(company.net_product_cost.toFixed(2))), 'SALES DETAIL must reconcile to Net Product COGS');
    assert.ok(detailNums.has(Number(company.reconciled_product_cogs.toFixed(2))), 'SALES DETAIL must include GL-Reconciled COGS');

    const wsSummary = wb.getWorksheet('SUMMARY');
    const summaryNums = new Set();
    const summaryStrings = [];
    wsSummary.eachRow((row) => {
      row.eachCell((c) => {
        if (typeof c.value === 'string') summaryStrings.push(c.value);
        if (typeof c.value === 'number') summaryNums.add(Number(c.value.toFixed(2)));
      });
    });
    assert.ok(
      summaryStrings.some((s) => s.includes('Canonical sales-line FIFO COGS (includes allocated JE2611-0509 adjustment)')),
      'SUMMARY must show clarified Product COGS (IDR) note'
    );
    const expectedNetGrossProfit = Number((company.net_sales - company.net_product_cost).toFixed(2));
    const expectedNetProfitAfterExp = Number((expectedNetGrossProfit - company.sales_expenses).toFixed(2));
    const expectedUnallocatedDiff = Number((company.reconciled_product_cogs - company.net_product_cost).toFixed(2));
    for (const expected of [
      Number(company.net_sales.toFixed(2)),
      Number(company.net_product_cost.toFixed(2)),
      expectedNetGrossProfit,
      expectedNetProfitAfterExp,
      expectedUnallocatedDiff,
      Number(company.reconciled_product_cogs.toFixed(2)),
      Number(company.gl_5100_cogs.toFixed(2)),
      Number(company.gross_profit.toFixed(2)),
      Number(company.profit_after_sales_expenses.toFixed(2)),
    ]) {
      assert.ok(summaryNums.has(expected), `SUMMARY must contain ${expected}`);
    }

    const wsProd = wb.getWorksheet('PRODUCT PROFITABILITY');
    const prodNums = new Set();
    wsProd.eachRow((row) => {
      row.eachCell((c) => {
        if (typeof c.value === 'number') prodNums.add(Number(c.value.toFixed(2)));
      });
    });
    assert.ok(prodNums.has(Number(company.net_sales.toFixed(2))), 'PRODUCT PROFITABILITY must reconcile Net Sales');
    assert.ok(prodNums.has(Number(company.net_product_cost.toFixed(2))), 'PRODUCT PROFITABILITY must reconcile Net Product COGS');
    assert.ok(prodNums.has(Number(company.reconciled_product_cogs.toFixed(2))), 'PRODUCT PROFITABILITY must reconcile GL-Reconciled COGS');
  } finally {
    await client.end();
  }
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('I. Async guard (deferred promises): stale date-range request ignored after date-range change', async () => {
  const guard = new SalesProfitAsyncGuard('2025-01-29', '2026-11-29');
  const dOldSummary = createDeferred();
  const dOldBatch = createDeferred();
  const dNewSummary = createDeferred();

  const oldSum = guard.beginSummary('2025-01-29', '2026-11-29');
  const oldBatch = guard.beginKeyOp('batch', 'prod-1');
  const oldModal = guard.beginModal('prod-1');

  guard.invalidateCaches('2026-01-01', '2026-11-29');
  const newSum = guard.beginSummary('2026-01-01', '2026-11-29');

  let appliedSummary = null;
  let appliedBatch = null;
  let appliedModal = null;

  dNewSummary.resolve('new-summary');
  dOldSummary.resolve('old-summary');
  dOldBatch.resolve(['old-batch']);

  const [ns, os, ob] = await Promise.all([dNewSummary.promise, dOldSummary.promise, dOldBatch.promise]);
  if (guard.isSummaryCurrent(newSum.reqId, newSum.periodKey)) appliedSummary = ns;
  if (guard.isSummaryCurrent(oldSum.reqId, oldSum.periodKey)) appliedSummary = os;
  if (guard.isKeyCacheCurrent(oldBatch)) appliedBatch = ob;
  if (guard.isModalCurrent(oldModal)) appliedModal = ob;

  assert.equal(appliedSummary, 'new-summary');
  assert.equal(appliedBatch, null);
  assert.equal(appliedModal, null);
});

test('J. Async guard (deferred promises): Product A finishing after Product B or modal close is ignored', async () => {
  const guard = new SalesProfitAsyncGuard('2025-01-29', '2026-11-29');
  const dA = createDeferred();
  const dB = createDeferred();

  const tokenA = guard.beginModal('prod-A');
  const tokenB = guard.beginModal('prod-B');

  let modalRows = [];
  dB.resolve(['batch-B']);
  await dB.promise.then((rows) => {
    if (guard.isModalCurrent(tokenB)) modalRows = rows;
  });
  dA.resolve(['batch-A']);
  await dA.promise.then((rows) => {
    if (guard.isModalCurrent(tokenA)) modalRows = rows;
  });

  assert.deepEqual(modalRows, ['batch-B']);

  const tokenC = guard.beginModal('prod-C');
  const dC = createDeferred();
  guard.closeModal();
  dC.resolve(['batch-C']);
  await dC.promise.then((rows) => {
    if (guard.isModalCurrent(tokenC)) modalRows = rows;
  });
  assert.deepEqual(modalRows, ['batch-B']);
});

test('K. Async guard (deferred promises): older loading request does not clear loading while newer is active', async () => {
  const guard = new SalesProfitAsyncGuard('2025-01-29', '2026-11-29');
  const d1 = createDeferred();
  const d2 = createDeferred();

  let isLoading = true;
  const op1 = guard.beginKeyOp('batch', 'prod-1');
  const op2 = guard.beginKeyOp('batch', 'prod-1');

  d1.resolve(['stale']);
  await d1.promise.finally(() => {
    if (guard.isKeyLoadingOwner(op1)) isLoading = false;
  });
  assert.equal(isLoading, true, 'Old request finally must NOT clear loading while newer request is active');

  d2.resolve(['fresh']);
  await d2.promise.finally(() => {
    if (guard.isKeyLoadingOwner(op2)) isLoading = false;
  });
  assert.equal(isLoading, false, 'Newest request finally MUST clear loading');

  let orderLoading = true;
  const ord1 = guard.beginKeyOp('order', 'batch-1');
  const ord2 = guard.beginKeyOp('order', 'batch-1');
  assert.equal(guard.isKeyLoadingOwner(ord1), false);
  assert.equal(guard.isKeyLoadingOwner(ord2), true);
  orderLoading = !guard.isKeyLoadingOwner(ord2);
  assert.equal(orderLoading, false);
});

test('L. Async guard (deferred promises): failed batch request is caught cleanly and resets loading owner', async () => {
  const guard = new SalesProfitAsyncGuard('2025-01-29', '2026-11-29');
  const dFail = createDeferred();
  let isLoading = true;
  let caughtMsg = null;

  const op = guard.beginKeyOp('batch', 'prod-err');
  const run = dFail.promise
    .catch((err) => {
      caughtMsg = err instanceof Error ? err.message : String(err);
    })
    .finally(() => {
      if (guard.isKeyLoadingOwner(op)) isLoading = false;
    });

  dFail.reject(new Error('RPC timeout'));
  await run;

  assert.equal(caughtMsg, 'RPC timeout');
  assert.equal(isLoading, false);
});

test('M. Dynamic date-range & 20 Nov 2026 cutoff bridge: 1-20 Nov, Full Nov, 1 Jan-20 Nov, and 2025-01-29..2026-11-20', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // 1. Cutoff 2025-01-29..2026-11-20: verify dynamic bridge & sales_expenses
    const { rows: [r20] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2025-01-29'::date, '2026-11-20'::date) AS s"
    );
    const c20 = adaptProfitabilitySummaryResponse(r20.s).company;
    assert.equal(Number(c20.net_product_cost), 7079475643.73);
    assert.equal(Number(c20.gl_5100_cogs), 7086094911.25);
    assert.equal(Number(c20.sales_expenses), 74700521);

    const { rows: post0509 } = await client.query(`
      SELECT je.id AS journal_entry_id, je.entry_number, je.entry_date::text AS entry_date,
             COUNT(cta.id)::int AS allocation_count,
             ROUND(SUM(cta.allocated_amount)::numeric, 2) AS allocated_amount,
             ROUND(SUM(cta.allocated_amount)::numeric, 2) AS net_amount,
             (SELECT ROUND(SUM(jel.debit - jel.credit)::numeric, 2)
              FROM public.journal_entry_lines jel
              JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
              WHERE jel.journal_entry_id = je.id AND coa.code = '5100') AS full_journal_amount,
             je.description
      FROM public.cogs_trueup_allocations cta
      JOIN public.journal_entries je ON je.id = cta.journal_entry_id
      JOIN public.sales_invoices si ON si.id = cta.sales_invoice_id
      WHERE si.invoice_date BETWEEN '2025-01-29' AND '2026-11-20'
        AND je.is_posted = true
        AND COALESCE(je.is_reversed, false) = false
        AND COALESCE(je.is_cancelled, false) = false
        AND je.entry_date > '2026-11-20'
      GROUP BY je.id, je.entry_number, je.entry_date, je.description
    `);
    const postLines = post0509.map((r) => ({
      ...r,
      allocated_amount: Number(r.allocated_amount),
      net_amount: Number(r.net_amount),
      full_journal_amount: Number(r.full_journal_amount),
    }));
    const bridge20 = computeGl5100CutoffBridge(c20, postLines);
    assert.equal(bridge20.postCutoffCorrectionTotal, -6721476.5);
    assert.equal(bridge20.postCutoffFullJournalTotal, -6721478.13);
    assert.equal(bridge20.gl5100AfterPostCutoffCorrection, 7079373434.75);
    assert.equal(
      bridge20.residualAfterCorrection,
      Number((c20.net_product_cost - bridge20.gl5100AfterPostCutoffCorrection).toFixed(2))
    );
    assert.equal(bridge20.fullJournalRoundingResidual, 1.63);
    assert.equal(bridge20.inventory1130RoundingResidual, Number(c20.inventory_1130_variance));

    const wb20 = buildSalesProfitabilityWorkbook(
      {
        company: c20,
        products: adaptProfitabilitySummaryResponse(r20.s).products,
        monthly: adaptProfitabilitySummaryResponse(r20.s).monthly,
        unitTotals: [{ unit: 'kg', quantity: c20.total_qty_sold }],
        productsWithBatches: [],
        batchOrdersMap: new Map(),
        postCutoffGl5100Corrections: postLines,
      },
      { startDate: '2025-01-29', endDate: '2026-11-20', label: 'Cutoff 20 Nov 2026', exportFormat: 'consolidated' }
    );
    const sumNums20 = new Set();
    wb20.getWorksheet('SUMMARY').eachRow((row) => {
      row.eachCell((cell) => {
        if (typeof cell.value === 'number') sumNums20.add(Number(cell.value.toFixed(2)));
      });
    });
    assert.ok(sumNums20.has(Number(c20.gl_5100_cogs.toFixed(2))));
    assert.ok(sumNums20.has(-6721476.5));
    assert.ok(sumNums20.has(-6721478.13));
    assert.ok(sumNums20.has(bridge20.gl5100AfterPostCutoffCorrection));
    assert.ok(sumNums20.has(1.63));
    assert.ok(sumNums20.has(Number(c20.inventory_1130_variance)));

    // 2. Dynamic ranges: 1-20 Nov, Full Nov, 1 Jan-20 Nov
    const rangeResults = new Map();
    for (const [s, e, expSales] of [
      ['2026-11-01', '2026-11-20', 492107350],
      ['2026-11-01', '2026-11-30', 492107350],
      ['2026-01-01', '2026-11-20', 6972584423.75],
    ]) {
      const { rows: [rx] } = await client.query(
        'SELECT public.get_sales_profitability_summary($1::date, $2::date) AS s',
        [s, e]
      );
      const adapted = adaptProfitabilitySummaryResponse(rx.s);
      const cx = adapted.company;
      assert.equal(Number(cx.net_sales), expSales, `${s}..${e} net_sales`);
      assert.ok(
        Math.abs((Number(cx.product_cost || 0) - Number(cx.return_cogs || 0)) - Number(cx.net_product_cost)) <= 1,
        `${s}..${e} net_product_cost must equal product_cost minus return_cogs`
      );
      rangeResults.set(`${s}..${e}`, cx);
    }
    const rNov20 = rangeResults.get('2026-11-01..2026-11-20');
    const rNov30 = rangeResults.get('2026-11-01..2026-11-30');
    const rJan20 = rangeResults.get('2026-01-01..2026-11-20');
    assert.ok(rNov30.gl_5100_cogs > rNov20.gl_5100_cogs, 'Full Nov GL 5100 must include post-Nov-20 entries');
    assert.ok(rJan20.net_product_cost > rNov20.net_product_cost, 'YTD COGS must exceed Nov COGS');
  } finally {
    await client.end();
  }
});

test('N. Rollback-safe E2E propagation: layer cost edit -> batch -> sold COGS (+25k) -> inventory (+25k) -> Excel & idempotency', async (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    await client.query('BEGIN');

    const { rows: [target] } = await client.query(`
      SELECT pbcl.id AS layer_id, pbcl.batch_id, b.batch_number, b.product_id,
             pbcl.final_functional_unit_cost, sii.id AS sii_id, sii.quantity AS sold_qty,
             sii.cogs_total_cost
      FROM public.purchase_batch_cost_layers pbcl
      JOIN public.batches b ON b.id = pbcl.batch_id
      JOIN public.sales_invoice_items sii ON sii.batch_id = b.id
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      WHERE b.batch_number = '2610712'
        AND si.invoice_number = 'SAPJ-26-080'
      LIMIT 1
    `);
    assert.ok(target, 'Target batch 2610712 / SAPJ-26-080 must exist');

    const { rows: [beforeSum] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-01-01'::date, '2026-11-20'::date) AS s"
    );
    const beforeCo = adaptProfitabilitySummaryResponse(beforeSum.s).company;

    // 1. Edit layer cost by +100/kg -> trigger automatically propagates +25,000 to sold line
    const newUnit = Number(target.final_functional_unit_cost) + 100;
    await client.query(
      'UPDATE public.purchase_batch_cost_layers SET final_functional_unit_cost = $1 WHERE id = $2',
      [newUnit, target.layer_id]
    );
    const { rows: [siiAfterTrigger] } = await client.query(
      'SELECT cogs_total_cost FROM public.sales_invoice_items WHERE id = $1',
      [target.sii_id]
    );
    assert.equal(Number(siiAfterTrigger.cogs_total_cost), Number(target.cogs_total_cost) + 25000);

    // 2. Manual propagate_batch_cost_change is idempotent (0 delta because trigger already propagated)
    const { rows: [p1] } = await client.query('SELECT public.propagate_batch_cost_change($1) AS res', [target.batch_id]);
    assert.equal(Number(p1.res.total_delta_posted), 0);
    assert.equal(Number(p1.res.adjusted_items_count), 0);

    // 3. Verify summary + Excel reflect exact +25,000 COGS & -25,000 profit & +25,000 inventory
    const { rows: [afterSum] } = await client.query(
      "SELECT public.get_sales_profitability_summary('2026-01-01'::date, '2026-11-20'::date) AS s"
    );
    const afterAdapted = adaptProfitabilitySummaryResponse(afterSum.s);
    const afterCo = afterAdapted.company;
    assert.equal(Number((afterCo.net_product_cost - beforeCo.net_product_cost).toFixed(2)), 25000);
    assert.equal(Number((afterCo.profit_after_sales_expenses - beforeCo.profit_after_sales_expenses).toFixed(2)), -25000);
    assert.equal(
      Number((afterCo.inventory_supported_valuation - beforeCo.inventory_supported_valuation).toFixed(2)),
      25000
    );

    await client.query('ROLLBACK');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
});
