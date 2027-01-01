import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { getLocalQaDbUrl, runLandedCostCycleJson } from './helpers/localQaDb.mjs';

test('QA safety guard rejects production Supabase URLs', () => {
  const prev = process.env.LOCAL_QA_DB_URL;
  try {
    process.env.LOCAL_QA_DB_URL = 'postgresql://postgres:x@db.dkrtsqienlhpouohmfki.supabase.co:5432/postgres';
    assert.throws(() => getLocalQaDbUrl(), /QA SAFETY GUARD/);
  } finally {
    if (prev === undefined) delete process.env.LOCAL_QA_DB_URL;
    else process.env.LOCAL_QA_DB_URL = prev;
  }
});

test('non-zero landed-cost Excel export reconciles exactly with local QA DB and GL', () => {
  const data = runLandedCostCycleJson(500_000);

  // Build 3-sheet workbook from live local QA results
  const wb = XLSX.utils.book_new();
  const stockSheet = XLSX.utils.aoa_to_sheet([
    ['Product Code', 'Batch', 'Closing Qty (kg)', 'Unit Cost (IDR)', 'Closing Valuation (IDR)'],
    [data.product_code, data.batch_number, Number(data.closing_qty), Number(data.unit_cost), Number(data.closing_valuation)],
  ]);
  const movementSheet = XLSX.utils.aoa_to_sheet([
    ['Product Code', 'Opening (kg)', 'In (kg)', 'Out (kg)', 'Closing (kg)'],
    [
      data.product_code,
      Number(data.movement.opening),
      Number(data.movement.in_qty),
      Number(data.movement.out_qty),
      Number(data.movement.closing),
    ],
  ]);
  const profitSheet = XLSX.utils.aoa_to_sheet([
    ['Metric', 'Amount (IDR)'],
    ['Gross Sales', Number(data.gross_sales)],
    ['Sales Returns', Number(data.sales_returns)],
    ['Net Sales', Number(data.net_sales)],
    ['Invoice COGS (20 kg)', Number(data.invoice_cogs)],
    ['Return COGS (5 kg)', Number(data.return_cogs)],
    ['Net COGS GL 5100 (15 kg)', Number(data.net_cogs_gl)],
    ['Net Product Cost (Report)', Number(data.net_product_cost)],
    ['Gross Profit', Number(data.gross_profit)],
    ['Closing Inventory Valuation', Number(data.closing_valuation)],
    ['Total Conserved Cost', Number(data.total_conserved)],
  ]);

  XLSX.utils.book_append_sheet(wb, stockSheet, 'Stock Report');
  XLSX.utils.book_append_sheet(wb, movementSheet, 'Inventory Movement');
  XLSX.utils.book_append_sheet(wb, profitSheet, 'Sales Profitability');

  // Round-trip write & parse binary XLSX buffer
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const parsed = XLSX.read(buf, { type: 'buffer' });

  const stockRows = XLSX.utils.sheet_to_json(parsed.Sheets['Stock Report']);
  assert.equal(stockRows.length, 1);
  assert.equal(stockRows[0]['Product Code'], 'QA-PROD-001');
  assert.equal(stockRows[0]['Closing Qty (kg)'], 35);
  assert.equal(stockRows[0]['Unit Cost (IDR)'], 70_000);
  assert.equal(stockRows[0]['Closing Valuation (IDR)'], 2_450_000);

  const movRows = XLSX.utils.sheet_to_json(parsed.Sheets['Inventory Movement']);
  assert.equal(movRows.length, 1);
  assert.equal(movRows[0]['Opening (kg)'], 0);
  assert.equal(movRows[0]['In (kg)'], 55);
  assert.equal(movRows[0]['Out (kg)'], 20);
  assert.equal(movRows[0]['Closing (kg)'], 35);

  const profRows = XLSX.utils.sheet_to_json(parsed.Sheets['Sales Profitability']);
  const byMetric = Object.fromEntries(profRows.map((r) => [r.Metric, r['Amount (IDR)']]));
  assert.equal(byMetric['Gross Sales'], 2_000_000);
  assert.equal(byMetric['Sales Returns'], 500_000);
  assert.equal(byMetric['Net Sales'], 1_500_000);
  assert.equal(byMetric['Invoice COGS (20 kg)'], 1_400_000);
  assert.equal(byMetric['Return COGS (5 kg)'], 350_000);
  assert.equal(byMetric['Net COGS GL 5100 (15 kg)'], 1_050_000);
  assert.equal(byMetric['Net Product Cost (Report)'], 1_050_000);
  assert.equal(byMetric['Gross Profit'], 450_000);
  assert.equal(byMetric['Closing Inventory Valuation'], 2_450_000);
  assert.equal(byMetric['Total Conserved Cost'], 3_500_000);
});
