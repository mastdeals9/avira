import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildSupplierPoEmailDraft,
  calculateKunalMarginPrice,
  computePoLineRequirementSplit,
  formatPoStatusLabel,
  isKunalEmail,
  resolvePoSupplierEmailRoute,
} from '../src/utils/importRequirementPo.ts';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function getDbUrl() {
  if (process.env.SUPABASE_DB_URL) return process.env.SUPABASE_DB_URL;
  const envPath = path.join(root, '.env');
  if (!fs.existsSync(envPath)) return null;
  const line = fs
    .readFileSync(envPath, 'utf8')
    .split('\n')
    .find((l) => l.startsWith('SUPABASE_DB_URL='));
  return line ? line.slice('SUPABASE_DB_URL='.length).trim().replace(/^["']|["']$/g, '') : null;
}

test('1. Kunal 4% markup calculates INR and USD without currency conversion and never fabricates missing prices', () => {
  assert.equal(calculateKunalMarginPrice(1000, 4), 1040);
  assert.equal(calculateKunalMarginPrice(12.5, 4), 13);
  assert.equal(calculateKunalMarginPrice(null, 4), null);
  assert.equal(calculateKunalMarginPrice(0, 4), null);

  assert.equal(isKunalEmail('kunal@avira.co.id'), true);
  assert.equal(isKunalEmail('kunal@avira.com'), true);
  assert.equal(isKunalEmail('admin@avira.co.id'), false);
  assert.equal(isKunalEmail('sales@avira.co.id'), false);
});

test('2. Requirement coverage & additional stock split handles exact 150kg, 200kg (+50kg stock), and multi-requirement lines', () => {
  const exact = computePoLineRequirementSplit({
    totalPoQty: 150,
    requirements: [{ import_requirement_id: 'req-1', remaining_qty: 150 }],
  });
  assert.equal(exact.totalCoveredQty, 150);
  assert.equal(exact.additionalStockQty, 0);
  assert.deepEqual(exact.allocations, [{ import_requirement_id: 'req-1', allocated_qty: 150 }]);

  const extra = computePoLineRequirementSplit({
    totalPoQty: 200,
    requirements: [{ import_requirement_id: 'req-1', remaining_qty: 150 }],
  });
  assert.equal(extra.totalCoveredQty, 150);
  assert.equal(extra.additionalStockQty, 50);
  assert.deepEqual(extra.allocations, [{ import_requirement_id: 'req-1', allocated_qty: 150 }]);

  const multi = computePoLineRequirementSplit({
    totalPoQty: 180,
    requirements: [
      { import_requirement_id: 'req-1', remaining_qty: 100 },
      { import_requirement_id: 'req-2', remaining_qty: 50 },
    ],
  });
  assert.equal(multi.totalCoveredQty, 150);
  assert.equal(multi.additionalStockQty, 30);
  assert.deepEqual(multi.allocations, [
    { import_requirement_id: 'req-1', allocated_qty: 100 },
    { import_requirement_id: 'req-2', allocated_qty: 50 },
  ]);
});

test('3. Supplier email routing, draft subject/body, status labels, and PDF confidentiality', () => {
  const routeRecipients = {
    india: { route: 'india', to: ['sonal@shubham.co.in'], cc: ['aanvi@anzen.co.in'], bcc: ['sales@avira.co.id'] },
    china: { route: 'china', to: ['china@supplier.cn'], cc: ['kunal@avira.co.id'], bcc: [] },
    local: { route: 'local', to: [], cc: [], bcc: [] },
    customer: { route: 'customer', to: [], cc: [], bcc: [] },
  };

  const india = resolvePoSupplierEmailRoute({ supplierCountry: 'India', supplierEmail: 'vendor@in.com', routeRecipients });
  assert.equal(india.route, 'india');
  assert.ok(india.to.includes('vendor@in.com') && india.to.includes('sonal@shubham.co.in'));

  const china = resolvePoSupplierEmailRoute({ supplierCountry: 'China', supplierEmail: 'sales@cn.com', routeRecipients });
  assert.equal(china.route, 'china');
  assert.ok(china.to.includes('sales@cn.com') && china.to.includes('china@supplier.cn'));

  const general = resolvePoSupplierEmailRoute({ supplierCountry: 'Germany', supplierEmail: 'orders@de.com', routeRecipients });
  assert.equal(general.route, 'other');
  assert.deepEqual(general.to, ['orders@de.com']);
  assert.deepEqual(general.cc, []);

  const singleDraft = buildSupplierPoEmailDraft({ poNumber: 'PO-26-001', supplierName: 'PT Test', productNames: ['PEG 1000'] });
  assert.equal(singleDraft.subject, 'Purchase Order PO-26-001 – PEG 1000');
  assert.match(singleDraft.body, /Dear PT Test,/);

  const multiDraft = buildSupplierPoEmailDraft({ poNumber: 'PO-26-002', supplierName: 'PT Test', productNames: ['PEG 1000', 'PEG 1500'] });
  assert.equal(multiDraft.subject, 'Purchase Order PO-26-002 – Multiple Products');

  assert.equal(formatPoStatusLabel('draft', 'not_sent'), 'Draft');
  assert.equal(formatPoStatusLabel('draft', 'sent'), 'Sent');
  assert.equal(formatPoStatusLabel('approved', 'not_sent'), 'Approved');
  assert.equal(formatPoStatusLabel('partially_received', 'sent'), 'Partially Received');

  // Supplier-facing PDF must NEVER contain internal CRM source price or 4% margin
  const poViewSrc = read('src/components/PurchaseOrderView.tsx');
  assert.doesNotMatch(poViewSrc, /source_price|calculated_price|Internal Margin|Original Source Price/);

  // Send Email updates only email fields, never auto-approves PO
  const poPageSrc = read('src/pages/PurchaseOrders.tsx');
  assert.match(poPageSrc, /requiredSenderEmail:\s*'kunal@avira\.co\.id'/);
  assert.match(poPageSrc, /supplier_email_status:\s*'sent'/);
});

test('4. DB integration (ROLLBACK): PO-to-requirement allocations, additional stock, multiple POs, and Kunal-only CRM pricing RLS', { skip: !getDbUrl() }, () => {
  const dbUrl = getDbUrl();
  const migrationSql = fs.readFileSync(
    path.join(root, 'supabase/migrations/20261218100000_import_requirements_to_purchase_orders.sql'),
    'utf8'
  );

  const sql = `
    BEGIN;
    ${migrationSql}

    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    CREATE TEMP TABLE tmp_ctx ON COMMIT DROP AS
      SELECT ir.id AS req_id, ir.sales_order_id, ir.product_id, ir.required_quantity,
             (SELECT id FROM public.suppliers WHERE is_active = true LIMIT 1) AS supplier_id
      FROM public.import_requirements ir
      WHERE ir.status <> 'cancelled'
      LIMIT 1;

    -- Create PO 1 for 200 kg (150/req coverage + 50 additional_stock_qty)
    CREATE TEMP TABLE tmp_po1 ON COMMIT DROP AS
      WITH ins_po AS (
        INSERT INTO public.purchase_orders (supplier_id, po_date, currency, exchange_rate, subtotal, total_amount, status, created_by)
        SELECT supplier_id, '2026-12-18', 'USD', 1, 2000, 2000, 'draft', '1075a773-bb55-4296-bc71-af2eab9a0780'
        FROM tmp_ctx
        RETURNING id, po_number
      ),
      ins_item AS (
        INSERT INTO public.purchase_order_items (po_id, line_number, product_id, description, quantity, unit, unit_price, line_total, additional_stock_qty)
        SELECT ins_po.id, 1, c.product_id, 'Test Product', 200, 'kg', 10, 2000, 50
        FROM ins_po, tmp_ctx c
        RETURNING id, po_id
      ),
      ins_alloc AS (
        INSERT INTO public.purchase_order_requirement_allocations (po_id, po_item_id, import_requirement_id, sales_order_id, product_id, allocated_qty)
        SELECT ins_item.po_id, ins_item.id, c.req_id, c.sales_order_id, c.product_id, c.required_quantity
        FROM ins_item, tmp_ctx c
        RETURNING id
      )
      SELECT ins_po.id AS po_id, ins_po.po_number FROM ins_po, ins_alloc;

    -- Create PO 2 against same requirement (multiple POs per requirement)
    CREATE TEMP TABLE tmp_po2 ON COMMIT DROP AS
      WITH ins_po AS (
        INSERT INTO public.purchase_orders (supplier_id, po_date, currency, exchange_rate, subtotal, total_amount, status, created_by)
        SELECT supplier_id, '2026-12-18', 'IDR', 1, 500000, 500000, 'draft', '1075a773-bb55-4296-bc71-af2eab9a0780'
        FROM tmp_ctx
        RETURNING id, po_number
      ),
      ins_item AS (
        INSERT INTO public.purchase_order_items (po_id, line_number, product_id, description, quantity, unit, unit_price, line_total, additional_stock_qty)
        SELECT ins_po.id, 1, c.product_id, 'Test Product', 10, 'kg', 50000, 500000, 0
        FROM ins_po, tmp_ctx c
        RETURNING id, po_id
      ),
      ins_alloc AS (
        INSERT INTO public.purchase_order_requirement_allocations (po_id, po_item_id, import_requirement_id, sales_order_id, product_id, allocated_qty)
        SELECT ins_item.po_id, ins_item.id, c.req_id, c.sales_order_id, c.product_id, 10
        FROM ins_item, tmp_ctx c
        RETURNING id
      )
      SELECT ins_po.id AS po_id, ins_po.po_number FROM ins_po, ins_alloc;

    -- Verify non-Kunal user is blocked from confidential pricing RPC
    DO $$
    DECLARE
      v_other uuid;
    BEGIN
      SELECT id INTO v_other FROM public.user_profiles WHERE is_active = true AND lower(email) NOT IN ('kunal@avira.co.id', 'kunal@avira.com') LIMIT 1;
      PERFORM set_config('request.jwt.claims', json_build_object('sub', v_other, 'role', 'authenticated')::text, true);
      PERFORM * FROM public.get_kunal_import_requirement_crm_pricing(ARRAY(SELECT req_id FROM tmp_ctx));
      RAISE EXCEPTION 'Expected 42501 for non-Kunal user';
    EXCEPTION WHEN insufficient_privilege THEN
      -- expected
    END $$;

    -- Restore Kunal session and inspect view + req quantity
    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);

    SELECT json_build_object(
      'po_link_count', (SELECT count(*) FROM public.vw_import_requirement_po_links v, tmp_ctx c WHERE v.import_requirement_id = c.req_id AND v.po_id IN ((SELECT po_id FROM tmp_po1), (SELECT po_id FROM tmp_po2))),
      'req_qty_unchanged', (SELECT ir.required_quantity = c.required_quantity FROM public.import_requirements ir, tmp_ctx c WHERE ir.id = c.req_id),
      'kunal_pricing_rows', (SELECT count(*) FROM public.get_kunal_import_requirement_crm_pricing(ARRAY(SELECT req_id FROM tmp_ctx)))
    )::text;

    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"po_link_count"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const result = JSON.parse(jsonLine);

  assert.equal(result.po_link_count, 2);
  assert.equal(result.req_qty_unchanged, true);
  assert.equal(result.kunal_pricing_rows, 1);
});
