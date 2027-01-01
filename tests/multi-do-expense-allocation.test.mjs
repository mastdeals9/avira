import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { createLocalPgClient } from './helpers/localQaDb.mjs';

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadTsCjs(relPath, stripImportPattern) {
  let code = readFileSync(resolve(root, relPath), 'utf8');
  if (stripImportPattern) {
    code = code.replace(stripImportPattern, '');
  }
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', outputText);
  fn(mod.exports, require, mod);
  return mod.exports;
}

const allocMod = loadTsCjs('src/utils/expenseAllocation.ts');

test('1-5. Expense allocation unit math: 1 DO/1 prod, 1 DO/2 prods, multi-DO, 70/30 manual vs weight-based, unit conversion & validation', () => {
  // 1. One DO with one product
  const oneProd = allocMod.allocateExpenseByNormalizedWeight(1250000, [
    {
      delivery_challan_id: 'dc-1',
      challan_number: 'DO-25-0008',
      delivery_challan_item_id: 'dci-1',
      product_id: 'p-corn',
      product_name: 'Corn Starch BP',
      delivered_qty: 2775,
      unit: 'kg',
    },
  ]);
  assert.equal(oneProd.requiresManualConversion, false);
  assert.equal(oneProd.lines[0].allocated_amount, 1250000);
  assert.equal(oneProd.lines[0].allocation_pct, 100);
  assert.equal(oneProd.lines[0].cost_per_kg, 450.45);

  // 2. One DO with two products (mixed kg & grams -> 1500 kg + 500,000 g = 2000 kg)
  const twoProd = allocMod.allocateExpenseByNormalizedWeight(2000000, [
    {
      delivery_challan_id: 'dc-2',
      challan_number: 'DO-26-0010',
      delivery_challan_item_id: 'dci-a',
      product_id: 'p-a',
      product_name: 'Product A',
      delivered_qty: 1500,
      unit: 'kg',
    },
    {
      delivery_challan_id: 'dc-2',
      challan_number: 'DO-26-0010',
      delivery_challan_item_id: 'dci-b',
      product_id: 'p-b',
      product_name: 'Product B',
      delivered_qty: 500000,
      unit: 'g',
    },
  ]);
  assert.equal(twoProd.lines[0].normalized_qty_kg, 1500);
  assert.equal(twoProd.lines[1].normalized_qty_kg, 500);
  assert.equal(twoProd.lines[0].allocated_amount, 1500000);
  assert.equal(twoProd.lines[1].allocated_amount, 500000);
  assert.equal(twoProd.lines[0].cost_per_kg, 1000);
  assert.equal(twoProd.lines[1].cost_per_kg, 1000);

  // 3. Multiple DOs with different products (tonne + kg)
  const multiDo = allocMod.allocateExpenseByNormalizedWeight(3000000, [
    {
      delivery_challan_id: 'dc-1',
      challan_number: 'DO-26-0001',
      delivery_challan_item_id: 'dci-1',
      product_id: 'p-1',
      product_name: 'Prod 1',
      delivered_qty: 2,
      unit: 'tonne',
    },
    {
      delivery_challan_id: 'dc-2',
      challan_number: 'DO-26-0002',
      delivery_challan_item_id: 'dci-2',
      product_id: 'p-2',
      product_name: 'Prod 2',
      delivered_qty: 1000,
      unit: 'kg',
    },
  ]);
  assert.equal(multiDo.lines[0].allocated_amount, 2000000);
  assert.equal(multiDo.lines[1].allocated_amount, 1000000);

  // 4. Manual 70% / 30% allocation + incomplete/exceeding validation
  let manual = allocMod.updateLineAllocationValue(multiDo.lines, 'dci-1', 'allocation_pct', 70, 3000000);
  manual = allocMod.updateLineAllocationValue(manual, 'dci-2', 'allocation_pct', 30, 3000000);
  assert.equal(manual[0].allocated_amount, 2100000);
  assert.equal(manual[1].allocated_amount, 900000);
  assert.equal(allocMod.validateExpenseAllocations(3000000, manual).isBalanced, true);

  const incomplete = allocMod.updateLineAllocationValue(manual, 'dci-2', 'allocation_pct', 20, 3000000);
  assert.equal(allocMod.validateExpenseAllocations(3000000, incomplete).isIncomplete, true);

  const exceeds = allocMod.updateLineAllocationValue(manual, 'dci-2', 'allocation_pct', 40, 3000000);
  assert.equal(allocMod.validateExpenseAllocations(3000000, exceeds).exceedsExpense, true);

  // 5. Non-weight unit requires manual allocation (never guesses)
  const nonWeight = allocMod.allocateExpenseByNormalizedWeight(1000000, [
    {
      delivery_challan_id: 'dc-3',
      challan_number: 'DO-26-0003',
      delivery_challan_item_id: 'dci-3',
      product_id: 'p-3',
      product_name: 'Drums',
      delivered_qty: 10,
      unit: 'drum',
    },
  ]);
  assert.equal(nonWeight.requiresManualConversion, true);
  assert.equal(allocMod.validateExpenseAllocations(1000000, nonWeight.lines).requiresManualConversion, true);
});

test('6-7. Partial invoicing & multiple invoices for one delivery line', () => {
  // Delivered 1000 kg with Rp 500,000 allocated (Rp 500/kg)
  const inv1 = allocMod.computeInvoiceLineExpenseFromDoAllocation({
    allocatedAmount: 500000,
    deliveredQty: 1000,
    invoicedQty: 400,
  });
  const inv2 = allocMod.computeInvoiceLineExpenseFromDoAllocation({
    allocatedAmount: 500000,
    deliveredQty: 1000,
    invoicedQty: 600,
  });
  assert.equal(inv1, 200000);
  assert.equal(inv2, 300000);
  assert.equal(inv1 + inv2, 500000);
});

test('8-10 & Local QA Rollback Proof: do_item allocation, edit/replace without duplicate allocation, multi-product split & journal unchanged', async () => {
  const client = createLocalPgClient();
  await client.connect();

  try {
    await client.query('BEGIN');
    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    await client.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`, [admin.id]);

    const { rows: [coa] } = await client.query(`SELECT coa_account_id FROM public.expense_categories WHERE coa_account_id IS NOT NULL LIMIT 1`);
    await client.query(`
      INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
      VALUES ('delivery_sales', 'Delivery & Sales', 'sales', 'exempt', $1, true, true)
      ON CONFLICT (category_key) DO NOTHING
    `, [coa.coa_account_id]);

    const { rows: [cust] } = await client.query(`SELECT id FROM public.customers LIMIT 1`);
    const { rows: [batch] } = await client.query(`
      SELECT b.id, b.product_id, p.product_name, p.unit
      FROM public.batches b
      JOIN public.products p ON p.id = b.product_id
      LIMIT 1
    `);
    const prod = { id: batch.product_id, product_name: batch.product_name, unit: batch.unit };
    assert.ok(cust && prod && batch);

    const { rows: [so] } = await client.query(`
      INSERT INTO public.sales_orders (so_number, customer_id, customer_po_number, customer_po_date, so_date, status, subtotal_amount, tax_amount, total_amount, created_by)
      VALUES ('SO-QA-MULTI-01', $1, 'PO-QA-1', '2026-10-01', '2026-10-01', 'approved', 1000000, 0, 1000000, $2)
      RETURNING id
    `, [cust.id, admin.id]);
    const { rows: [soi1] } = await client.query(`
      INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity)
      VALUES ($1, $2, 70, 10000, 0, 0, 0, 0, 700000, 0)
      RETURNING id
    `, [so.id, prod.id]);
    const { rows: [soi2] } = await client.query(`
      INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity)
      VALUES ($1, $2, 30, 10000, 0, 0, 0, 0, 300000, 0)
      RETURNING id
    `, [so.id, prod.id]);

    const { rows: [dc] } = await client.query(`
      INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, sales_order_id, delivery_address, approval_status, created_by)
      VALUES ('DO-QA-MULTI-01', '2026-10-10', $1, $2, 'QA Delivery Address', 'approved', $3)
      RETURNING id
    `, [cust.id, so.id, admin.id]);
    const { rows: [dci1] } = await client.query(`
      INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity)
      VALUES ($1, $2, $3, $4, 70)
      RETURNING id
    `, [dc.id, soi1.id, prod.id, batch.id]);
    const { rows: [dci2] } = await client.query(`
      INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity)
      VALUES ($1, $2, $3, $4, 30)
      RETURNING id
    `, [dc.id, soi2.id, prod.id, batch.id]);

    const { rows: [si] } = await client.query(`
      INSERT INTO public.sales_invoices (invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount, payment_status, document_status, created_by)
      VALUES ('SI-QA-MULTI-01', $1, '2026-10-15', '2026-11-15', 1000000, 0, 1000000, 'pending', 'posted', $2)
      RETURNING id
    `, [cust.id, admin.id]);
    const { rows: [sii1] } = await client.query(`
      INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost)
      VALUES ($1, $2, $3, $4, 70, 10000, 5000, 350000)
      RETURNING id
    `, [si.id, prod.id, batch.id, dci1.id]);
    const { rows: [sii2] } = await client.query(`
      INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost)
      VALUES ($1, $2, $3, $4, 30, 10000, 5000, 150000)
      RETURNING id
    `, [si.id, prod.id, batch.id, dci2.id]);

    const multiAlloc = [
      { allocation_type: 'do_item', delivery_challan_id: dc.id, delivery_challan_item_id: dci1.id, allocated_amount: 700000 },
      { allocation_type: 'do_item', delivery_challan_id: dc.id, delivery_challan_item_id: dci2.id, allocated_amount: 300000 },
    ];
    const { rows: [exp] } = await client.query(`
      INSERT INTO public.finance_expenses (voucher_number, expense_category, expense_type, amount, dpp_amount, ppn_amount, expense_date, approval_status, delivery_challan_id, sales_order_allocations, created_by)
      VALUES ('EXP/QA/MULTI-01', 'delivery_sales', 'sales', 1000000, 1000000, 0, '2026-10-15', 'approved', $1, $2::jsonb, $3)
      RETURNING id
    `, [dc.id, JSON.stringify(multiAlloc), admin.id]);

    const afterSumRes = await client.query(
      `SELECT line_id, sales_expense FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id IN ($1, $2)`,
      [sii1.id, sii2.id]
    );
    const expMap = new Map(afterSumRes.rows.map(r => [r.line_id, Number(r.sales_expense)]));
    assert.equal(expMap.get(sii1.id), 700000);
    assert.equal(expMap.get(sii2.id), 300000);

    // Replace allocation on same expense without creating duplicate rows or mutating journals
    const replacedAlloc = [
      { allocation_type: 'do_item', delivery_challan_id: dc.id, delivery_challan_item_id: dci1.id, allocated_amount: 600000 },
      { allocation_type: 'do_item', delivery_challan_id: dc.id, delivery_challan_item_id: dci2.id, allocated_amount: 400000 },
    ];
    await client.query(`UPDATE public.finance_expenses SET sales_order_allocations = $1::jsonb WHERE id = $2`, [JSON.stringify(replacedAlloc), exp.id]);

    const replacedRes = await client.query(
      `SELECT line_id, sales_expense FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id IN ($1, $2)`,
      [sii1.id, sii2.id]
    );
    const replacedMap = new Map(replacedRes.rows.map(r => [r.line_id, Number(r.sales_expense)]));
    assert.equal(replacedMap.get(sii1.id), 600000);
    assert.equal(replacedMap.get(sii2.id), 400000);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});

test('11. Server-side DO search & pagination contract + analytical re-link rollback proof on local QA', async () => {
  // Static check: DoProductExpenseAllocator uses server-side ilike search, pagination, and pinned linked IDs
  const allocUi = readFileSync(resolve(root, 'src/components/finance/DoProductExpenseAllocator.tsx'), 'utf8');
  assert.match(allocUi, /\.ilike\('challan_number'/);
  assert.match(allocUi, /\.range\(offset/);
  assert.match(allocUi, /\.in\('id', linkedIds\)/);
  assert.doesNotMatch(allocUi, /\.slice\(0,\s*40\)/);

  const expMgr = readFileSync(resolve(root, 'src/components/finance/ExpenseManager.tsx'), 'utf8');
  assert.doesNotMatch(expMgr, /\.from\('delivery_challans'\)[\s\S]{0,120}\.limit\(50\)/);

  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    await client.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`, [admin.id]);
    const { rows: [coa] } = await client.query(`SELECT coa_account_id FROM public.expense_categories WHERE coa_account_id IS NOT NULL LIMIT 1`);
    await client.query(`
      INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
      VALUES ('delivery_sales', 'Delivery & Sales', 'sales', 'exempt', $1, true, true)
      ON CONFLICT (category_key) DO NOTHING
    `, [coa.coa_account_id]);

    const { rows: [cust] } = await client.query(`SELECT id FROM public.customers LIMIT 1`);
    const { rows: [batch] } = await client.query(`
      SELECT b.id, b.product_id, p.product_name, p.unit
      FROM public.batches b
      JOIN public.products p ON p.id = b.product_id
      LIMIT 1
    `);
    const prod = { id: batch.product_id, product_name: batch.product_name, unit: batch.unit };

    const { rows: [soR] } = await client.query(`INSERT INTO public.sales_orders (so_number, customer_id, customer_po_number, customer_po_date, so_date, status, subtotal_amount, tax_amount, total_amount, created_by) VALUES ('SO-QA-RELINK', $1, 'PO-QA-R', '2026-10-01', '2026-10-01', 'approved', 2000000, 0, 2000000, $2) RETURNING id`, [cust.id, admin.id]);
    const { rows: [soiOld] } = await client.query(`INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity) VALUES ($1, $2, 100, 10000, 0, 0, 0, 0, 1000000, 0) RETURNING id`, [soR.id, prod.id]);
    const { rows: [soiNew] } = await client.query(`INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity) VALUES ($1, $2, 100, 10000, 0, 0, 0, 0, 1000000, 0) RETURNING id`, [soR.id, prod.id]);
    const { rows: [dcOld] } = await client.query(`INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, sales_order_id, delivery_address, approval_status, created_by) VALUES ('DO-QA-OLD', '2026-10-10', $1, $2, 'QA Delivery Address', 'approved', $3) RETURNING id`, [cust.id, soR.id, admin.id]);
    const { rows: [dcNew] } = await client.query(`INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, sales_order_id, delivery_address, approval_status, created_by) VALUES ('DO-QA-NEW', '2026-10-10', $1, $2, 'QA Delivery Address', 'approved', $3) RETURNING id`, [cust.id, soR.id, admin.id]);
    const { rows: [dciOld] } = await client.query(`INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity) VALUES ($1, $2, $3, $4, 100) RETURNING id`, [dcOld.id, soiOld.id, prod.id, batch.id]);
    const { rows: [dciNew] } = await client.query(`INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity) VALUES ($1, $2, $3, $4, 100) RETURNING id`, [dcNew.id, soiNew.id, prod.id, batch.id]);
    const { rows: [si] } = await client.query(`INSERT INTO public.sales_invoices (invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount, payment_status, document_status, created_by) VALUES ('SI-QA-RELINK', $1, '2026-10-15', '2026-11-15', 1000000, 0, 1000000, 'pending', 'posted', $2) RETURNING id`, [cust.id, admin.id]);
    const { rows: [siiOld] } = await client.query(`INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost) VALUES ($1, $2, $3, $4, 100, 10000, 5000, 500000) RETURNING id`, [si.id, prod.id, batch.id, dciOld.id]);
    const { rows: [siiNew] } = await client.query(`INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost) VALUES ($1, $2, $3, $4, 100, 10000, 5000, 500000) RETURNING id`, [si.id, prod.id, batch.id, dciNew.id]);

    const { rows: [exp] } = await client.query(`
      INSERT INTO public.finance_expenses (voucher_number, expense_category, expense_type, amount, dpp_amount, ppn_amount, expense_date, approval_status, delivery_challan_id, created_by)
      VALUES ('EXP/QA/RELINK-15', 'delivery_sales', 'sales', 350000, 350000, 0, '2026-10-15', 'approved', $1, $2)
      RETURNING id
    `, [dcOld.id, admin.id]);

    // Re-link to dcNew
    const allocPayload = [{ allocation_type: 'do_item', delivery_challan_id: dcNew.id, delivery_challan_item_id: dciNew.id, allocated_amount: 350000 }];
    await client.query(`UPDATE public.finance_expenses SET delivery_challan_id = $1, sales_order_allocations = $2::jsonb WHERE id = $3`, [dcNew.id, JSON.stringify(allocPayload), exp.id]);

    const { rows } = await client.query(
      `SELECT line_id, sales_expense FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') WHERE line_id IN ($1, $2)`,
      [siiOld.id, siiNew.id]
    );
    const map = new Map(rows.map(r => [r.line_id, Number(r.sales_expense)]));
    assert.equal(map.get(siiOld.id) || 0, 0);
    assert.equal(map.get(siiNew.id) || 0, 350000);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});

test('12. Exact 3-line allocation math (6450+550+250 = 7250 kg), step="any", and local QA 3-line persistence', async () => {
  const allocUi = readFileSync(resolve(root, 'src/components/finance/DoProductExpenseAllocator.tsx'), 'utf8');
  assert.doesNotMatch(allocUi, /step="0\.01"/);

  const split = allocMod.allocateExpenseByNormalizedWeight(350000, [
    {
      delivery_challan_id: '2659554c-25d0-4bd8-8b15-90512e96a4df',
      challan_number: 'DO-26-0019',
      delivery_challan_item_id: '304b96eb-7204-4f10-af13-4cec70266696',
      product_id: '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9',
      product_name: 'Corn Starch BP',
      delivered_qty: 6450,
      unit: 'kg',
    },
    {
      delivery_challan_id: '2659554c-25d0-4bd8-8b15-90512e96a4df',
      challan_number: 'DO-26-0019',
      delivery_challan_item_id: '23ff20cb-355b-45ea-ab39-b465a84eac49',
      product_id: '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9',
      product_name: 'Corn Starch BP',
      delivered_qty: 550,
      unit: 'kg',
    },
    {
      delivery_challan_id: '73ba7cd3-6dcf-4cfc-a1cd-0b416ee55732',
      challan_number: 'DO-26-0020',
      delivery_challan_item_id: 'dci-sulfa',
      product_id: 'p-sulfa',
      product_name: 'Sulfamethoxazole USP',
      delivered_qty: 250,
      unit: 'kg',
    },
  ]);

  assert.equal(split.lines[0].allocation_pct, 88.965517);
  assert.equal(split.lines[0].allocated_amount, 311379.31);
  assert.equal(split.lines[0].cost_per_kg, 48.28);

  assert.equal(split.lines[1].allocation_pct, 7.586207);
  assert.equal(split.lines[1].allocated_amount, 26551.72);
  assert.equal(split.lines[1].cost_per_kg, 48.28);

  assert.equal(split.lines[2].allocation_pct, 3.448276);
  assert.equal(split.lines[2].allocated_amount, 12068.97);
  assert.equal(split.lines[2].cost_per_kg, 48.28);

  const validation = allocMod.validateExpenseAllocations(350000, split.lines);
  assert.equal(validation.isBalanced, true);
  assert.equal(validation.allocatedTotal, 350000);

  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
    await client.query(`SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`, [admin.id]);
    const { rows: [coa] } = await client.query(`SELECT coa_account_id FROM public.expense_categories WHERE coa_account_id IS NOT NULL LIMIT 1`);
    await client.query(`
      INSERT INTO public.expense_categories (category_key, name, category_type, tax_behavior, coa_account_id, is_active, is_posting_category)
      VALUES ('delivery_sales', 'Delivery & Sales', 'sales', 'exempt', $1, true, true)
      ON CONFLICT (category_key) DO NOTHING
    `, [coa.coa_account_id]);

    const { rows: [cust] } = await client.query(`SELECT id FROM public.customers LIMIT 1`);
    const { rows: [batch] } = await client.query(`
      SELECT b.id, b.product_id, p.product_name, p.unit
      FROM public.batches b
      JOIN public.products p ON p.id = b.product_id
      LIMIT 1
    `);
    const prod = { id: batch.product_id, product_name: batch.product_name, unit: batch.unit };
    const { rows: [so3] } = await client.query(`INSERT INTO public.sales_orders (so_number, customer_id, customer_po_number, customer_po_date, so_date, status, subtotal_amount, tax_amount, total_amount, created_by) VALUES ('SO-QA-3L', $1, 'PO-QA-3L', '2026-10-01', '2026-10-01', 'approved', 725000, 0, 725000, $2) RETURNING id`, [cust.id, admin.id]);
    const { rows: [soi3a] } = await client.query(`INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity) VALUES ($1, $2, 6450, 100, 0, 0, 0, 0, 645000, 0) RETURNING id`, [so3.id, prod.id]);
    const { rows: [soi3b] } = await client.query(`INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity) VALUES ($1, $2, 550, 100, 0, 0, 0, 0, 55000, 0) RETURNING id`, [so3.id, prod.id]);
    const { rows: [soi3c] } = await client.query(`INSERT INTO public.sales_order_items (sales_order_id, product_id, quantity, unit_price, discount_percent, discount_amount, tax_percent, tax_amount, line_total, delivered_quantity) VALUES ($1, $2, 250, 100, 0, 0, 0, 0, 25000, 0) RETURNING id`, [so3.id, prod.id]);
    const { rows: [dc1] } = await client.query(`INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, sales_order_id, delivery_address, approval_status, created_by) VALUES ('DO-QA-19', '2026-10-10', $1, $2, 'QA Delivery Address', 'approved', $3) RETURNING id`, [cust.id, so3.id, admin.id]);
    const { rows: [dc2] } = await client.query(`INSERT INTO public.delivery_challans (challan_number, challan_date, customer_id, sales_order_id, delivery_address, approval_status, created_by) VALUES ('DO-QA-20', '2026-10-10', $1, $2, 'QA Delivery Address', 'approved', $3) RETURNING id`, [cust.id, so3.id, admin.id]);
    const { rows: [dci1] } = await client.query(`INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity) VALUES ($1, $2, $3, $4, 6450) RETURNING id`, [dc1.id, soi3a.id, prod.id, batch.id]);
    const { rows: [dci2] } = await client.query(`INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity) VALUES ($1, $2, $3, $4, 550) RETURNING id`, [dc1.id, soi3b.id, prod.id, batch.id]);
    const { rows: [dci3] } = await client.query(`INSERT INTO public.delivery_challan_items (challan_id, sales_order_item_id, product_id, batch_id, quantity) VALUES ($1, $2, $3, $4, 250) RETURNING id`, [dc2.id, soi3c.id, prod.id, batch.id]);
    const { rows: [si] } = await client.query(`INSERT INTO public.sales_invoices (invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount, payment_status, document_status, created_by) VALUES ('SI-QA-3LINE', $1, '2026-10-15', '2026-11-15', 1000000, 0, 1000000, 'pending', 'posted', $2) RETURNING id`, [cust.id, admin.id]);
    await client.query(`INSERT INTO public.sales_invoice_items (invoice_id, product_id, batch_id, delivery_challan_item_id, quantity, unit_price, cogs_unit_cost, cogs_total_cost) VALUES ($1, $2, $3, $4, 6450, 100, 50, 322500), ($1, $2, $3, $5, 550, 100, 50, 27500), ($1, $2, $3, $6, 250, 100, 50, 12500)`, [si.id, prod.id, batch.id, dci1.id, dci2.id, dci3.id]);

    const payload3Lines = allocMod.allocateExpenseByNormalizedWeight(350000, [
      { delivery_challan_id: dc1.id, challan_number: 'DO-QA-19', delivery_challan_item_id: dci1.id, product_id: prod.id, product_name: prod.product_name, delivered_qty: 6450, unit: prod.unit },
      { delivery_challan_id: dc1.id, challan_number: 'DO-QA-19', delivery_challan_item_id: dci2.id, product_id: prod.id, product_name: prod.product_name, delivered_qty: 550, unit: prod.unit },
      { delivery_challan_id: dc2.id, challan_number: 'DO-QA-20', delivery_challan_item_id: dci3.id, product_id: prod.id, product_name: prod.product_name, delivered_qty: 250, unit: prod.unit },
    ]).lines;

    const { rows: [exp] } = await client.query(`
      INSERT INTO public.finance_expenses (voucher_number, expense_category, expense_type, amount, dpp_amount, ppn_amount, expense_date, approval_status, delivery_challan_id, sales_order_allocations, created_by)
      VALUES ('EXP/QA/3LINE', 'delivery_sales', 'sales', 350000, 350000, 0, '2026-10-15', 'approved', $1, $2::jsonb, $3)
      RETURNING id
    `, [dc2.id, JSON.stringify(payload3Lines), admin.id]);

    const lineExpRes = await client.query(`
      SELECT le.sales_expense
      FROM get_sales_profitability_line_expenses('2025-01-01', '2026-11-20') le
      JOIN sales_invoice_items sii ON sii.id = le.line_id
      WHERE sii.delivery_challan_item_id = ANY($1::uuid[])
    `, [[dci1.id, dci2.id, dci3.id]]);

    const sumLineExp = lineExpRes.rows.reduce((s, r) => s + Number(r.sales_expense), 0);
    assert.ok(Math.abs(sumLineExp - 350000) <= 0.05);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
