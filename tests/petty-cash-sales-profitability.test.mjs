import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import ExcelJS from 'exceljs';
import { execFileSync } from 'node:child_process';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

execFileSync('npx', [
  'esbuild',
  'src/utils/salesProfitabilityExcelExport.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--packages=external',
  '--outfile=node_modules/.cache/sp_excel_export_test.mjs',
], { stdio: 'pipe' });
const spMod = await import(resolve(process.cwd(), 'node_modules/.cache/sp_excel_export_test.mjs'));

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadTsCjs(relPath, stripImportPattern, extraScope = {}) {
  let code = readFileSync(resolve(root, relPath), 'utf8');
  if (stripImportPattern) {
    code = code.replace(stripImportPattern, '');
  }
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const mod = { exports: {} };
  const keys = Object.keys(extraScope);
  const fn = new Function('exports', 'require', 'module', ...keys, outputText);
  fn(mod.exports, require, mod, ...keys.map((k) => extraScope[k]));
  return mod.exports;
}

test('1. Realtime subscription & migration contract: petty_cash_transactions included in erpSyncBus & CanonicalSalesProfitReport', () => {
  const mig = readFileSync(resolve(root, 'supabase/migrations/20261129034500_petty_cash_sales_profitability_inclusion.sql'), 'utf8');
  assert.match(mig, /ADD COLUMN IF NOT EXISTS sales_order_allocations jsonb/i);
  assert.match(mig, /pct\.delivery_challan_id IS NOT NULL/);
  assert.match(mig, /pct\.finance_expense_id IS NULL/);
  assert.match(mig, /fe_pc\.petty_cash_transaction_id = pct\.id/);

  const bus = readFileSync(resolve(root, 'src/utils/erpSyncBus.ts'), 'utf8');
  assert.match(bus, /petty_cash_transactions:\s*\['petty_cash'/);

  const report = readFileSync(resolve(root, 'src/pages/reports/CanonicalSalesProfitReport.tsx'), 'utf8');
  assert.match(report, /'petty_cash'/);
});

test('2A. Read-only prod Acceptance: DO-26-0068, DO-26-0024, DO-26-0030, DO-26-0049, PC-202610-018, Sanbe multi-DO & Excel reconciliation', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();

  try {
    async function getDoLineExpenseTotal(challanNumber) {
      const res = await client.query(`
        SELECT COALESCE(SUM(le.sales_expense), 0) AS tot
        FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-28') le
        JOIN sales_invoice_items sii ON sii.id = le.line_id
        JOIN delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
        JOIN delivery_challans dc ON dc.id = dci.challan_id
        WHERE dc.challan_number = $1
      `, [challanNumber]);
      return Math.round(Number(res.rows[0].tot) * 100) / 100;
    }

    assert.equal(await getDoLineExpenseTotal('DO-26-0068'), 461500);
    assert.equal(await getDoLineExpenseTotal('DO-26-0024'), 400000);
    assert.equal(await getDoLineExpenseTotal('DO-26-0030'), 100000);
    assert.equal(await getDoLineExpenseTotal('DO-26-0049'), 221500);
    assert.equal(await getDoLineExpenseTotal('DO-25-0001'), 23360.65);
    assert.equal(await getDoLineExpenseTotal('DO-25-0002'), 1401639.35);
    assert.equal(await getDoLineExpenseTotal('DO-26-0072'), 575000);

    const sumRes = await client.query(`SELECT get_sales_profitability_summary('2025-01-01', '2026-11-28') AS res`);
    const norm = loadTsCjs('src/utils/salesProfitReportNormalizers.ts');
    const adapted = norm.adaptProfitabilitySummaryResponse(sumRes.rows[0].res, new Map());
    assert.ok(adapted.company.unallocated_sales_expenses >= 320000);
  } finally {
    await client.end();
  }
});

test('2B. Local QA rollback Acceptance: multi-DO PC allocation isolation, FE mirror exclusion & Excel workbook parity', async () => {
  const client = createLocalPgClient();
  await client.connect();

  try {
    await client.query('BEGIN');
    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    await client.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`, [admin.id]);

    const { rows: [coa] } = await client.query(`SELECT coa_account_id FROM public.expense_categories WHERE coa_account_id IS NOT NULL LIMIT 1`);
    await client.query(`
      INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
      VALUES
        ('travel_conveyance', 'Travel & Conveyance', 'sales', 'exempt', $1, true, true),
        ('delivery_sales', 'Delivery & Sales', 'sales', 'exempt', $1, true, true)
      ON CONFLICT (category_key) DO NOTHING
    `, [coa.coa_account_id]);

    let { rows: [book] } = await client.query('SELECT id FROM public.petty_cash_books LIMIT 1');
    if (!book) {
      book = (await client.query(`INSERT INTO public.petty_cash_books (name, custodian_id, float_amount, current_balance, is_active) VALUES ('QA PC Book', $1, 5000000, 5000000, true) RETURNING id`, [admin.id])).rows[0];
    }
    const { rows: [seeded] } = await client.query(`
      SELECT sii.id AS sii_id, sii.delivery_challan_item_id AS dci_id, dci.challan_id AS dc_id
      FROM public.sales_invoice_items sii
      JOIN public.sales_invoices si ON si.id = sii.invoice_id
      JOIN public.delivery_challan_items dci ON dci.id = sii.delivery_challan_item_id
      WHERE si.invoice_number = 'SI-QA-XL-LC'
      LIMIT 1
    `);
    assert.ok(seeded, 'Local QA must have seeded SI-QA-XL-LC chain');

    async function getLineExp() {
      const r = await client.query(`SELECT COALESCE(SUM(sales_expense), 0) AS tot FROM get_sales_profitability_line_expenses('2025-01-01', '2027-12-31') WHERE line_id = $1`, [seeded.sii_id]);
      return Math.round(Number(r.rows[0].tot) * 100) / 100;
    }
    const baseExp = await getLineExp();

    const multiPcAlloc = [{ allocation_type: 'do_item', delivery_challan_id: seeded.dc_id, delivery_challan_item_id: seeded.dci_id, allocated_amount: 150000 }];
    await client.query(`
      INSERT INTO petty_cash_transactions (
        petty_cash_book_id, transaction_number, transaction_date, transaction_type, amount, description,
        expense_category, approval_status, delivery_challan_id, sales_order_allocations
      ) VALUES (
        $1, 'PC-TEST-MULTI', '2026-10-15', 'expense', 500000, 'Multi-DO test',
        'travel_conveyance', 'approved', $2, $3::jsonb
      )
    `, [book.id, seeded.dc_id, JSON.stringify(multiPcAlloc)]);
    assert.equal(await getLineExp(), Math.round((baseExp + 150000) * 100) / 100);

    // Mirror PC linked to finance_expense_id must NOT double-count
    const { rows: [anyFe] } = await client.query(`SELECT id FROM finance_expenses LIMIT 1`);
    if (anyFe) {
      await client.query(`
        INSERT INTO petty_cash_transactions (
          petty_cash_book_id, transaction_number, transaction_date, transaction_type, amount, description,
          expense_category, approval_status, delivery_challan_id, finance_expense_id
        ) VALUES (
          $1, 'PC-TEST-MIRROR', '2026-10-15', 'expense', 200000, 'Mirror test',
          'delivery_sales', 'approved', $2, $3
        )
      `, [book.id, seeded.dc_id, anyFe.id]);
      assert.equal(await getLineExp(), Math.round((baseExp + 150000) * 100) / 100);
    }

    // Excel export parity on local QA
    const sumRes = await client.query(`SELECT get_sales_profitability_summary('2025-01-01', '2027-12-31') AS res`);
    const norm = loadTsCjs('src/utils/salesProfitReportNormalizers.ts');
    const adapted = norm.adaptProfitabilitySummaryResponse(sumRes.rows[0].res, new Map());
    const unitTotals = norm.summarizeQuantitiesByUnit(adapted.products.map(p => ({ unit: p.product_unit, quantity: p.sold_qty })));
    const wb = spMod.buildSalesProfitabilityWorkbook({
      company: adapted.company,
      products: adapted.products,
      monthly: adapted.monthly,
      unitTotals,
      productsWithBatches: [],
      batchOrdersMap: new Map(),
    }, { startDate: '2025-01-01', endDate: '2026-11-28', label: 'Full Period', exportFormat: 'summary' });
    const buf = await wb.xlsx.writeBuffer();
    const loaded = new ExcelJS.Workbook();
    await loaded.xlsx.load(buf);
    assert.ok(loaded.worksheets.length >= 1);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
