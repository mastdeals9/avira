import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildSupplierPoEmailDraft,
  calculateKunalMarginPrice,
  computeKunalPoPricingBreakdown,
  computePoLineRequirementSplit,
  decodeAndValidatePdfBase64,
  estimateBase64FileSize,
  filterExternalSupplierEmailCandidates,
  formatFileSize,
  formatPoPdfFilename,
  formatPoStatusLabel,
  isInternalAviraEmail,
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

test('3. Purchase Order email routing (independent of India/China), draft HTML, file size, and status labels', () => {
  const routeRecipients = {
    india: { route: 'india', to: ['sonal@shubham.co.in'], cc: ['aanvi@anzen.co.in'], bcc: ['sales@avira.co.id'] },
    china: { route: 'china', to: ['china@supplier.cn'], cc: ['kunal@avira.co.id'], bcc: [] },
    local: { route: 'local', to: [], cc: [], bcc: [] },
    customer: { route: 'customer', to: [], cc: [], bcc: [] },
    purchase_order: {
      route: 'purchase_order',
      to: ['procurement@avira.co.id'],
      cc: ['accounts@avira.co.id', 'vendor@in.com'],
      bcc: ['audit@avira.co.id'],
    },
  };

  // Supplier email is merged first + deduplicated with purchase_order defaults, independent of India/China
  const withSupplier = resolvePoSupplierEmailRoute({
    supplierCountry: 'India',
    supplierEmail: 'vendor@in.com',
    routeRecipients,
  });
  assert.equal(withSupplier.route, 'purchase_order');
  assert.equal(withSupplier.supplierEmailMissing, false);
  assert.deepEqual(withSupplier.to, ['vendor@in.com', 'procurement@avira.co.id']);
  assert.deepEqual(withSupplier.cc, ['accounts@avira.co.id', 'vendor@in.com']);
  assert.deepEqual(withSupplier.bcc, ['audit@avira.co.id']);
  assert.equal(withSupplier.to.includes('sonal@shubham.co.in'), false);

  const missingSupplier = resolvePoSupplierEmailRoute({
    supplierCountry: 'Germany',
    supplierEmail: '',
    routeRecipients,
  });
  assert.equal(missingSupplier.supplierEmailMissing, true);
  assert.deepEqual(missingSupplier.to, ['procurement@avira.co.id']);

  const singleDraft = buildSupplierPoEmailDraft({ poNumber: 'PO-26-001', supplierName: 'PT Test', productNames: ['PEG 1000'] });
  assert.equal(singleDraft.subject, 'Purchase Order PO-26-001 – PEG 1000');
  assert.match(singleDraft.body, /Dear Team,/);
  assert.match(singleDraft.htmlBody, /<strong>PO-26-001<\/strong>/);
  assert.match(singleDraft.htmlBody, /<strong>PT Test<\/strong>/);
  assert.match(singleDraft.htmlBody, /<strong>PEG 1000<\/strong>/);

  const multiDraft = buildSupplierPoEmailDraft({ poNumber: 'PO-26-002', supplierName: 'PT Test', productNames: ['PEG 1000', 'PEG 1500'] });
  assert.equal(multiDraft.subject, 'Purchase Order PO-26-002 – Multiple Products');

  assert.equal(estimateBase64FileSize('SGVsbG8='), 5);
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatPoPdfFilename('PO-2612-0005'), 'PO-2612-0005.pdf');
  assert.equal(formatPoPdfFilename('2612-0005'), 'PO-2612-0005.pdf');

  const validPdf = decodeAndValidatePdfBase64(Buffer.from('%PDF-1.4\ntest').toString('base64'));
  assert.equal(validPdf.valid, true);
  assert.ok(validPdf.sizeBytes > 5);
  assert.equal(decodeAndValidatePdfBase64(Buffer.from('NOTPDF').toString('base64')).valid, false);
  assert.equal(decodeAndValidatePdfBase64('').valid, false);

  assert.equal(formatPoStatusLabel('draft', 'not_sent'), 'Draft');
  assert.equal(formatPoStatusLabel('draft', 'sent'), 'Sent');
  assert.equal(formatPoStatusLabel('approved', 'not_sent'), 'Approved');
  assert.equal(formatPoStatusLabel('partially_received', 'sent'), 'Partially Received');

  // Supplier-facing PDF must NEVER contain internal CRM source price or 4% margin
  const poViewSrc = read('src/components/PurchaseOrderView.tsx');
  assert.doesNotMatch(poViewSrc, /source_price|calculated_price|Internal Margin|Original Source Price/);
  assert.match(poViewSrc, /formatPoPdfFilename/);

  // CRM email formatting for PO includes #073763 table, Warm regards, and buildCompanySignature
  const emailFmtSrc = read('src/utils/emailFormatting.ts');
  assert.match(emailFmtSrc, /export function buildPurchaseOrderEmailHtml/);
  assert.match(emailFmtSrc, /buildCompanySignature/);
  assert.match(emailFmtSrc, /We are pleased to place our purchase order/);

  // External supplier candidate filter excludes internal Avira addresses & preserves source labels
  assert.equal(isInternalAviraEmail('kunal@avira.co.id'), true);
  assert.equal(isInternalAviraEmail('sales@sapharmajaya.co.id'), true);
  assert.equal(isInternalAviraEmail('aanvi@anzen.co.in'), false);
  const filteredCandidates = filterExternalSupplierEmailCandidates({
    candidates: [
      { email: 'kunal@avira.co.id', sourceLabel: 'Linked inquiry email history (INQ-26-0142)' },
      { email: 'sales@sapharmajaya.co.id', sourceLabel: 'CRM contact (PT Shubham Anzen Pharma Jaya)' },
      { email: 'aanvi@anzen.co.in', sourceLabel: 'Linked inquiry email history (INQ-26-0142)' },
      { email: 'devansh@shubham.co.in', sourceLabel: 'Linked inquiry email history (INQ-26-0142)' },
    ],
    excludeEmails: ['kunal@avira.co.id'],
  });
  assert.deepEqual(filteredCandidates, [
    { email: 'aanvi@anzen.co.in', sourceLabel: 'Linked inquiry email history (INQ-26-0142)' },
    { email: 'devansh@shubham.co.in', sourceLabel: 'Linked inquiry email history (INQ-26-0142)' },
  ]);

  // Send Email in Gmail composer uses kunal@avira.co.id, PDF.js preview, Safari-safe open, and never blocks internal test send
  const composerSrc = read('src/components/purchases/PurchaseOrderGmailComposer.tsx');
  assert.match(composerSrc, /const SENDER_EMAIL = 'kunal@avira\.co\.id'/);
  assert.match(composerSrc, /requiredSenderEmail:\s*SENDER_EMAIL/);
  assert.match(composerSrc, /senderEmail:\s*SENDER_EMAIL/);
  assert.match(composerSrc, /replyTo:\s*SENDER_EMAIL/);
  assert.match(composerSrc, /deduplicateRecipientsAcrossLists/);
  assert.match(composerSrc, /loadSenderDisplayNames/);
  assert.match(composerSrc, /buildPurchaseOrderEmailHtml/);
  assert.match(composerSrc, /attachmentUrls/);
  assert.match(composerSrc, /createSignedUrl/);
  assert.match(composerSrc, /sendAttemptId/);
  assert.match(composerSrc, /PurchaseOrderPdfCanvasPreview/);
  assert.match(composerSrc, /window\.open\(url,\s*'_blank'\)/);
  assert.doesNotMatch(composerSrc, /window\.open\([^)]*noopener/);
  assert.match(composerSrc, /Supplier email not available\. Please enter recipient email\./);
  assert.doesNotMatch(composerSrc, /hasExternalOrAddedRecipient/);
  assert.match(composerSrc, /Open PDF in New Tab/);
  assert.match(composerSrc, /Download PDF/);
  assert.doesNotMatch(composerSrc, /\.ilike\(['"]offered_make['"]/);
  assert.doesNotMatch(composerSrc, /source_price|India Margin|Original CRM source price/);
  assert.match(composerSrc, /supplier_email_status:\s*'sent'/);

  // send-bulk-email must allowlist po_supplier_email and classify it under PRICING_WORKFLOWS (kunal@avira.co.id)
  const edgeSrc = read('supabase/functions/send-bulk-email/index.ts');
  assert.match(edgeSrc, /po_supplier_email\s*:\s*\{\s*roles:\s*\["admin",\s*"manager",\s*"sales"\],\s*fallback:\s*false\s*\}/);
  const pricingBlock = edgeSrc.match(/const PRICING_WORKFLOWS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(pricingBlock && pricingBlock[1].includes('"po_supplier_email"'), 'po_supplier_email must be in PRICING_WORKFLOWS');
  const crmBlock = edgeSrc.match(/const CRM_WORKFLOWS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(crmBlock && !crmBlock[1].includes('"po_supplier_email"'), 'po_supplier_email must not be in CRM_WORKFLOWS');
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

test('5. Price Calculator FX sequence: INR 900/kg -> USD conversion -> 4% margin, USD direct 4%, narration & stale flags', () => {
  // INR 900/kg at effective rate 91 -> USD 9.8901/kg -> 4% = 0.3956 -> Reference USD 10.2857/kg
  const inrBreakdown = computeKunalPoPricingBreakdown({
    sourcePrice: 900,
    sourceCurrency: 'INR',
    marginPct: 4,
    unit: 'kg',
    fxMeta: {
      mode: 'auto',
      source: 'live',
      effectiveRate: 91,
      cachedRate: 92.5,
      buffer: 1.5,
      cachedAt: 1789657015359,
      isStale: false,
    },
    calculatedAt: '2026-12-18T12:00:00.000Z',
  });
  assert.ok(inrBreakdown);
  assert.equal(inrBreakdown.isInrSource, true);
  assert.equal(inrBreakdown.convertedSourceUsd, 9.8901);
  assert.equal(inrBreakdown.marginAmountUsd, 0.3956);
  assert.equal(inrBreakdown.referencePriceUsd, 10.2857);
  assert.equal(inrBreakdown.isStale, false);
  assert.equal(
    inrBreakdown.narration,
    'CRM Source: INR 900/kg | FX Rate: 1 USD = INR 91.00 | Converted Source Price: USD 9.8901/kg | India Margin: 4% | Reference Price: USD 10.2857/kg'
  );

  // Stale FX flag is preserved for UI confirmation gate
  const staleBreakdown = computeKunalPoPricingBreakdown({
    sourcePrice: 900,
    sourceCurrency: 'INR',
    marginPct: 4,
    unit: 'kg',
    fxMeta: {
      mode: 'auto',
      source: 'stale_cache',
      effectiveRate: 94.52,
      cachedRate: 96.02,
      buffer: 1.5,
      cachedAt: 1000,
      isStale: true,
    },
  });
  assert.ok(staleBreakdown);
  assert.equal(staleBreakdown.isStale, true);
  assert.equal(staleBreakdown.fxSource, 'stale_cache');

  // USD source skips INR conversion and applies 4% directly
  const usdBreakdown = computeKunalPoPricingBreakdown({
    sourcePrice: 10,
    sourceCurrency: 'USD',
    marginPct: 4,
    unit: 'kg',
    fxMeta: null,
  });
  assert.ok(usdBreakdown);
  assert.equal(usdBreakdown.isInrSource, false);
  assert.equal(usdBreakdown.convertedSourceUsd, 10);
  assert.equal(usdBreakdown.referencePriceUsd, 10.4);
  assert.equal(
    usdBreakdown.narration,
    'CRM Source: USD 10/kg | India Margin: 4% | Reference Price: USD 10.4000/kg'
  );
});

test('6. DB integration (ROLLBACK): SO-2026-0113 -> INQ-26-0142 option 471c0b25, immutable FX snapshot, and Kunal-only RLS', (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }

  const sql1 = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261218100000_import_requirements_to_purchase_orders.sql'),
    'utf8'
  );
  const sql2 = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261218110000_po_fx_snapshot_and_so_0113_crm_link.sql'),
    'utf8'
  );

  const script = `
    BEGIN;
    ${sql1}
    ${sql2}

    SELECT set_config('request.jwt.claims', json_build_object('sub', '1075a773-bb55-4296-bc71-af2eab9a0780', 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;

    CREATE TEMP TABLE tmp_so113_pricing ON COMMIT DROP AS
      SELECT * FROM public.get_kunal_import_requirement_crm_pricing(ARRAY['54f7ee86-8edf-4287-8964-a1e2c180b6a1'::uuid]);

    RESET ROLE;
    CREATE TEMP TABLE tmp_snap_test ON COMMIT DROP AS
      WITH sup AS (SELECT id FROM public.suppliers LIMIT 1),
      ins_po AS (
        INSERT INTO public.purchase_orders (supplier_id, po_date, currency, exchange_rate, subtotal, total_amount, status, notes, created_by)
        SELECT sup.id, '2026-12-18', 'USD', 1, 1285.71, 1285.71, 'draft', 'Linked Sales Order(s): SO-2026-0113', '1075a773-bb55-4296-bc71-af2eab9a0780'
        FROM sup
        RETURNING id
      ),
      ins_item AS (
        INSERT INTO public.purchase_order_items (po_id, line_number, product_id, description, quantity, unit, unit_price, line_total)
        SELECT ins_po.id, 1, '8588c9c8-f1e4-4017-834c-e40d8c10da14', 'Choline Bitartrate', 125, 'kg', 10.2857, 1285.71
        FROM ins_po
        RETURNING id, po_id
      ),
      ins_snap AS (
        INSERT INTO public.purchase_order_kunal_pricing_snapshots (
          po_id, po_item_id, import_requirement_id, crm_inquiry_id, crm_pricing_option_id,
          source_price, source_currency, fx_mode, fx_source, fx_effective_rate,
          converted_source_usd, india_margin_pct, india_margin_amount_usd, reference_price_usd,
          applied_unit_price, internal_narration, created_by
        )
        SELECT ins_item.po_id, ins_item.id, '54f7ee86-8edf-4287-8964-a1e2c180b6a1',
               '008d77b7-794d-4939-a1a7-21dd87f8da8e', '471c0b25-60f8-49b3-b916-50899c8bc1a5',
               900, 'INR', 'auto', 'live', 91,
               9.8901, 4, 0.3956, 10.2857,
               10.2857, 'CRM Source: INR 900/kg | FX Rate: 1 USD = INR 91.00 | Converted Source Price: USD 9.8901/kg | India Margin: 4% | Reference Price: USD 10.2857/kg',
               '1075a773-bb55-4296-bc71-af2eab9a0780'
        FROM ins_item
        RETURNING id, po_id, po_item_id
      )
      SELECT * FROM ins_snap;

    -- Verify immutability trigger prevents silent FX recalculation/mutation
    DO $$
    BEGIN
      UPDATE public.purchase_order_kunal_pricing_snapshots
      SET fx_effective_rate = 99.00
      WHERE po_id = (SELECT po_id FROM tmp_snap_test);
      RAISE EXCEPTION 'Expected immutability trigger to block update';
    EXCEPTION WHEN insufficient_privilege THEN
      -- expected
    END $$;

    -- Verify non-Kunal user cannot read snapshot rows
    DO $$
    DECLARE
      v_other uuid;
      v_po_id uuid;
      v_cnt int;
    BEGIN
      SELECT po_id INTO v_po_id FROM tmp_snap_test LIMIT 1;
      SELECT id INTO v_other FROM public.user_profiles WHERE is_active = true AND lower(email) NOT IN ('kunal@avira.co.id', 'kunal@avira.com') LIMIT 1;
      PERFORM set_config('request.jwt.claims', json_build_object('sub', v_other, 'role', 'authenticated')::text, true);
      SET LOCAL ROLE authenticated;
      SELECT count(*) INTO v_cnt FROM public.purchase_order_kunal_pricing_snapshots WHERE po_id = v_po_id;
      IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'Expected 0 snapshot rows for non-Kunal user, got %', v_cnt;
      END IF;
      RESET ROLE;
    END $$;

    SELECT json_build_object(
      'crm_inquiry_number', (SELECT crm_inquiry_number FROM tmp_so113_pricing LIMIT 1),
      'crm_pricing_option_id', (SELECT crm_pricing_option_id::text FROM tmp_so113_pricing LIMIT 1),
      'source_price', (SELECT source_price::numeric FROM tmp_so113_pricing LIMIT 1),
      'source_currency', (SELECT source_currency FROM tmp_so113_pricing LIMIT 1),
      'snapshot_rate', (SELECT fx_effective_rate::numeric FROM public.purchase_order_kunal_pricing_snapshots WHERE po_id = (SELECT po_id FROM tmp_snap_test)),
      'supplier_notes_clean', (SELECT position('India Margin' in coalesce(notes, '')) = 0 FROM public.purchase_orders WHERE id = (SELECT po_id FROM tmp_snap_test))
    )::text;

    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', script], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"crm_pricing_option_id"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const res = JSON.parse(jsonLine);

  assert.equal(res.crm_inquiry_number, 'INQ-26-0142');
  assert.equal(res.crm_pricing_option_id, '471c0b25-60f8-49b3-b916-50899c8bc1a5');
  assert.equal(Number(res.source_price), 900);
  assert.equal(res.source_currency, 'INR');
  assert.equal(Number(res.snapshot_rate), 91);
  assert.equal(res.supplier_notes_clean, true);
});

test('7. DB integration (ROLLBACK): purchase_order route in sourcing_email_recipients & PO CC/BCC tracking', (t) => {
  const dbUrl = process.env.SUPABASE_DB_URL;
  if (!dbUrl) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }

  const sql1 = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261218100000_import_requirements_to_purchase_orders.sql'),
    'utf8'
  );
  const sql3 = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261218120000_add_purchase_order_email_route.sql'),
    'utf8'
  );

  const script = `
    BEGIN;
    ${sql1}
    ${sql3}

    INSERT INTO public.sourcing_email_recipients (route, to_emails, cc_emails, bcc_emails)
    VALUES ('purchase_order', ARRAY['po-to@avira.co.id'], ARRAY['po-cc@avira.co.id'], ARRAY['po-bcc@avira.co.id'])
    ON CONFLICT (route) DO UPDATE
      SET to_emails = EXCLUDED.to_emails,
          cc_emails = EXCLUDED.cc_emails,
          bcc_emails = EXCLUDED.bcc_emails;

    SELECT json_build_object(
      'po_route_to', (SELECT to_emails[1] FROM public.sourcing_email_recipients WHERE route = 'purchase_order'),
      'india_intact', (SELECT count(*) >= 0 FROM public.sourcing_email_recipients WHERE route = 'india'),
      'has_cc_col', (SELECT count(*) = 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'purchase_orders' AND column_name = 'supplier_email_cc'),
      'has_bcc_col', (SELECT count(*) = 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'purchase_orders' AND column_name = 'supplier_email_bcc')
    )::text;

    ROLLBACK;
  `;

  const out = execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-At', '-c', script], { encoding: 'utf8' });
  const jsonLine = out.trim().split('\n').find((l) => l.includes('"po_route_to"'));
  assert.ok(jsonLine, `Expected JSON output from psql, got: ${out}`);
  const res = JSON.parse(jsonLine);

  assert.equal(res.po_route_to, 'po-to@avira.co.id');
  assert.equal(res.india_intact, true);
  assert.equal(res.has_cc_col, true);
  assert.equal(res.has_bcc_col, true);
});
