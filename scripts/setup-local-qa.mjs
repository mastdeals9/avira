/**
 * Fully reproducible isolated local QA setup script.
 *
 * Strictly localhost-only: refuses to run if any DB/API env var points remotely
 * or references the production project ref.
 *
 * Creates:
 *   1. 6 synthetic GoTrue auth users + public.user_profiles + targeted permissions
 *   2. Representative synthetic company profile, supplier, customer, products
 *   3. CRM inquiry QA-INQ-2026-001 with 3 manufacturer offers (Kunal Pricing comparison)
 *   4. Procurement allocation scenario (100 kg customer req, 200 kg PO, 120 kg + 80 kg
 *      shipments, 80 kg first inward)
 *   5. Verifies real RLS permission boundaries (e.g., qa.sales denied internal pricing)
 *
 * Usage:
 *   node scripts/setup-local-qa.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertLocalQaEnvironment } from './assert-local-qa-db.mjs';

const WORKDIR = path.resolve('.local-qa');
const QA_PASS = process.env.LOCAL_QA_PASSWORD || 'LocalQA#2026!';

function getLocalStatus() {
  const raw = execFileSync('supabase', ['status', '-o', 'json', '--workdir', WORKDIR], { encoding: 'utf8' });
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('Could not parse supabase status JSON output.');
  return JSON.parse(raw.slice(start));
}

function psqlExec(dbUrl, sql) {
  return execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function ensureAuthUser(apiUrl, serviceKey, anonKey, dbUrl, user) {
  const listRes = await fetch(`${apiUrl}/auth/v1/admin/users?page=1&per_page=100`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  });
  const listData = await listRes.json();
  let existing = (listData.users || []).find((x) => x.email === user.email);

  if (!existing) {
    const createRes = await fetch(`${apiUrl}/auth/v1/admin/users`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: user.email,
        password: QA_PASS,
        email_confirm: true,
        user_metadata: { full_name: user.full_name, username: user.username },
      }),
    });
    if (!createRes.ok) {
      throw new Error(`Failed creating ${user.email}: ${createRes.status} ${await createRes.text()}`);
    }
    existing = await createRes.json();
  }

  psqlExec(
    dbUrl,
    `INSERT INTO public.user_profiles (id, email, full_name, role, username, is_active, language)
     VALUES ('${existing.id}', '${user.email}', '${user.full_name}', '${user.role}', '${user.username}', true, 'en')
     ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, is_active = true, full_name = EXCLUDED.full_name;`
  );

  // Role-specific explicit permission overrides (mirrors production import_control.* setup)
  if (Array.isArray(user.extraPermissions) && user.extraPermissions.length > 0) {
    for (const perm of user.extraPermissions) {
      psqlExec(
        dbUrl,
        `INSERT INTO public.user_permission_overrides (user_id, permission_key, effect)
         VALUES ('${existing.id}', '${perm}', 'allow')
         ON CONFLICT (user_id, permission_key) DO UPDATE SET effect = 'allow';`
      );
    }
  }

  const loginRes = await fetch(`${apiUrl}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: QA_PASS }),
  });
  if (!loginRes.ok) {
    throw new Error(`Login check failed for ${user.email}: ${loginRes.status}`);
  }
  const session = await loginRes.json();
  return { ...user, id: existing.id, access_token: session.access_token };
}

function seedBusinessFixtures(dbUrl, adminId) {
  const sql = `
BEGIN;
DO $$
DECLARE
  v_admin uuid := '${adminId}';
  v_sup uuid;
  v_cust uuid;
  v_p_corn uuid;
  v_p_lact uuid;
  v_p_para uuid;
  v_po_alloc uuid;
  v_poi_alloc uuid;
  v_shp_in uuid;
  v_shp_cn uuid;
  v_shp_tr uuid;
  v_inq uuid;
BEGIN
  -- 1. Company profile (required by auto_snapshot_company_profile trigger)
  IF NOT EXISTS (SELECT 1 FROM public.company_profiles WHERE effective_from = '2026-01-01') THEN
    INSERT INTO public.company_profiles (effective_from, company_name, company_legal_name, company_address, company_email, created_by)
    VALUES ('2026-01-01', 'PT QA Local Pharma', 'PT QA Local Pharma Tbk (Synthetic)', 'Jakarta, Indonesia (Local QA)', 'qa@local.test', v_admin);
  END IF;

  -- 2. Synthetic Supplier & Customer
  INSERT INTO public.suppliers (company_name, country, email)
  SELECT 'QA Synthetic Pharma Ltd', 'India', 'qa-supplier@local.test'
  WHERE NOT EXISTS (SELECT 1 FROM public.suppliers WHERE company_name = 'QA Synthetic Pharma Ltd');
  SELECT id INTO v_sup FROM public.suppliers WHERE company_name = 'QA Synthetic Pharma Ltd' LIMIT 1;

  INSERT INTO public.customers (company_name, country, email)
  SELECT 'PT QA Buyer Pharma', 'Indonesia', 'qa-buyer@local.test'
  WHERE NOT EXISTS (SELECT 1 FROM public.customers WHERE company_name = 'PT QA Buyer Pharma');
  SELECT id INTO v_cust FROM public.customers WHERE company_name = 'PT QA Buyer Pharma' LIMIT 1;

  -- 3. Synthetic Products
  INSERT INTO public.products (product_name, product_code, hsn_code, category, unit, default_supplier, is_active)
  SELECT 'QA Corn Starch BP', 'QA-PROD-001', '11081200', 'excipient', 'kg', 'QA Synthetic Pharma Ltd', true
  WHERE NOT EXISTS (SELECT 1 FROM public.products WHERE product_code = 'QA-PROD-001');
  SELECT id INTO v_p_corn FROM public.products WHERE product_code = 'QA-PROD-001' LIMIT 1;

  INSERT INTO public.products (product_name, product_code, hsn_code, category, unit, default_supplier, is_active)
  SELECT 'QA Lactose Monohydrate', 'QA-PROD-002', '1702110000', 'excipient', 'kg', 'QA Synthetic Pharma Ltd', true
  WHERE NOT EXISTS (SELECT 1 FROM public.products WHERE product_code = 'QA-PROD-002');
  SELECT id INTO v_p_lact FROM public.products WHERE product_code = 'QA-PROD-002' LIMIT 1;

  INSERT INTO public.products (product_name, product_code, hsn_code, category, unit, default_supplier, is_active)
  SELECT 'QA Paracetamol USP', 'QA-PROD-003', '29242990', 'api', 'kg', 'QA Synthetic Pharma Ltd', true
  WHERE NOT EXISTS (SELECT 1 FROM public.products WHERE product_code = 'QA-PROD-003');
  SELECT id INTO v_p_para FROM public.products WHERE product_code = 'QA-PROD-003' LIMIT 1;

  -- 4. Synthetic Shipments (India FORM A1, China FORM E, Turkiye COO)
  INSERT INTO public.import_shipments (shipment_number, status, transport_mode, origin_country, port_of_discharge, notes)
  SELECT 'QA-SHP-INDIA', 'pending_docs', 'sea', 'India', 'Jakarta', 'Synthetic QA shipment for Form A1 testing'
  WHERE NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE shipment_number = 'QA-SHP-INDIA');
  SELECT id INTO v_shp_in FROM public.import_shipments WHERE shipment_number = 'QA-SHP-INDIA' LIMIT 1;

  INSERT INTO public.import_shipments (shipment_number, status, transport_mode, origin_country, port_of_discharge, notes)
  SELECT 'QA-SHP-CHINA', 'pending_docs', 'sea', 'China', 'Jakarta', 'Synthetic QA shipment for Form E testing'
  WHERE NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE shipment_number = 'QA-SHP-CHINA');
  SELECT id INTO v_shp_cn FROM public.import_shipments WHERE shipment_number = 'QA-SHP-CHINA' LIMIT 1;

  INSERT INTO public.import_shipments (shipment_number, status, transport_mode, origin_country, port_of_discharge, notes)
  SELECT 'QA-SHP-TURKIYE', 'ski_approved', 'sea', 'Türkiye', 'Jakarta', 'Synthetic QA shipment for COO testing'
  WHERE NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE shipment_number = 'QA-SHP-TURKIYE');
  SELECT id INTO v_shp_tr FROM public.import_shipments WHERE shipment_number = 'QA-SHP-TURKIYE' LIMIT 1;

  -- 5. Procurement Allocation Scenario:
  --    Customer Req = 100 kg | PO = 200 kg | Future Stock = 100 kg
  --    Shipment 1 (India) = 120 kg shipped, 80 kg received (40 kg in-transit)
  --    Shipment 2 (China) = 80 kg shipped, 0 kg received (80 kg in-transit)
  IF NOT EXISTS (SELECT 1 FROM public.purchase_orders WHERE po_number = 'QA-PO-ALLOC-200') THEN
    INSERT INTO public.purchase_orders (po_number, po_date, supplier_id, currency, exchange_rate, subtotal, total_amount, status, payment_terms, notes, created_by)
    VALUES ('QA-PO-ALLOC-200', CURRENT_DATE, v_sup, 'USD', 16200, 1600, 1600, 'partially_received', 'Net 30', 'QA Allocation Test: 100 kg customer req + 100 kg future stock', v_admin)
    RETURNING id INTO v_po_alloc;

    INSERT INTO public.purchase_order_items (po_id, line_number, product_id, description, quantity, unit, unit_price, line_total, quantity_received, additional_stock_qty)
    VALUES (v_po_alloc, 1, v_p_para, 'QA Paracetamol USP', 200, 'kg', 8.00, 1600, 80, 100)
    RETURNING id INTO v_poi_alloc;

    INSERT INTO public.import_shipment_items (shipment_id, purchase_order_id, purchase_order_item_id, product_id, shipped_qty, received_qty, uom, notes)
    VALUES (v_shp_in, v_po_alloc, v_poi_alloc, v_p_para, 120, 80, 'kg', 'Shipment 1: 120 kg shipped, 80 kg inwarded, 40 kg in transit');

    INSERT INTO public.import_shipment_items (shipment_id, purchase_order_id, purchase_order_item_id, product_id, shipped_qty, received_qty, uom, notes)
    VALUES (v_shp_cn, v_po_alloc, v_poi_alloc, v_p_para, 80, 0, 'kg', 'Shipment 2: 80 kg shipped, awaiting inward');
  END IF;

  -- Link QA-SHP-TURKIYE to Lactose Monohydrate
  IF NOT EXISTS (SELECT 1 FROM public.import_shipment_items WHERE shipment_id = v_shp_tr) THEN
    INSERT INTO public.import_shipment_items (shipment_id, product_id, shipped_qty, received_qty, uom, notes)
    VALUES (v_shp_tr, v_p_lact, 20000, 0, 'kg', 'Synthetic Turkiye COO shipment');
  END IF;

  -- 6. CRM Inquiry + 3 Manufacturer Offers for Kunal Pricing Comparison
  IF NOT EXISTS (SELECT 1 FROM public.crm_inquiries WHERE inquiry_number = 'QA-INQ-2026-001') THEN
    INSERT INTO public.crm_inquiries (inquiry_number, inquiry_date, product_name, quantity, company_name, contact_person, contact_email, supplier_country, status, priority, requested_make, created_by)
    VALUES ('QA-INQ-2026-001', CURRENT_DATE, 'QA Corn Starch BP', '20000 kg', 'PT QA Buyer Pharma', 'Dr. QA Buyer', 'qa-buyer@local.test', 'India', 'new', 'high', 'Universal Starch', v_admin)
    RETURNING id INTO v_inq;

    INSERT INTO public.crm_inquiry_pricing_options (
      inquiry_id, source_type, offered_make, supplier, specification, packing, moq, lead_time,
      source_price, source_currency, landed_cost_usd, suggested_quote_usd, selling_price, selling_currency,
      margin_pct, is_selected, include_in_customer_quote, is_accepted, document_status, remark, created_by
    ) VALUES
    (
      v_inq, 'india', 'Everest Starch India', 'QA Exports Mumbai', 'BP 2023 / Pharma Grade', '25 kg kraft bag', '10,000 kg', '3 weeks',
      46.50, 'INR', 0.84, 0.92, 0.94, 'USD', 11.9, false, false, false, 'received', 'COA available — batch EX-QA-01', v_admin
    ),
    (
      v_inq, 'india', 'Universal Starch Chem', 'QA Global Sourcing', 'BP/EP Dual Grade', '25 kg HDPE drum', '18,000 kg', '2 weeks',
      43.00, 'INR', 0.79, 0.87, 0.89, 'USD', 12.7, true, true, false, 'verified', 'COA verified — lowest landed cost', v_admin
    ),
    (
      v_inq, 'china', 'Qingdao BioStarch Co', 'QA Asia Trading', 'USP/NF Grade', '25 kg woven bag', '20,000 kg', '4 weeks',
      0.66, 'USD', 0.86, 0.95, 0.96, 'USD', 11.6, false, false, false, 'pending', 'COA requested from plant', v_admin
    );
  END IF;
END $$;
COMMIT;
`;
  psqlExec(dbUrl, sql);
}

async function verifyRoleBoundaries(apiUrl, anonKey, usersByEmail) {
  const admin = usersByEmail['qa.admin@local.test'];
  const sales = usersByEmail['qa.sales@local.test'];

  const adminOptRes = await fetch(`${apiUrl}/rest/v1/crm_inquiry_pricing_options?select=id,offered_make,landed_cost_usd&limit=5`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${admin.access_token}` },
  });
  const adminOpts = await adminOptRes.json();

  const salesOptRes = await fetch(`${apiUrl}/rest/v1/crm_inquiry_pricing_options?select=id,offered_make,landed_cost_usd&limit=5`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${sales.access_token}` },
  });
  const salesOpts = await salesOptRes.json();

  console.log(`[RLS_CHECK] qa.admin pricing options visible: ${Array.isArray(adminOpts) ? adminOpts.length : 'ERR'}`);
  console.log(`[RLS_CHECK] qa.sales pricing options visible: ${Array.isArray(salesOpts) ? salesOpts.length : 'DENIED'} (expected 0 or DENIED)`);

  if (Array.isArray(salesOpts) && salesOpts.length > 0) {
    throw new Error('[SECURITY] qa.sales should NOT be able to read internal supplier pricing options!');
  }
  if (!Array.isArray(adminOpts) || adminOpts.length < 3) {
    throw new Error(`[DATA] Expected >= 3 pricing options visible to qa.admin, got ${JSON.stringify(adminOpts).slice(0, 120)}`);
  }
}

async function main() {
  const status = getLocalStatus();
  assertLocalQaEnvironment({
    LOCAL_QA_DB_URL: status.DB_URL,
    LOCAL_QA_SUPABASE_URL: status.API_URL,
  });

  const users = [
    {
      email: 'qa.admin@local.test',
      username: 'qa_admin',
      full_name: 'QA Admin',
      role: 'admin',
      extraPermissions: ['sensitive.crm.internal_pricing', 'sensitive.crm.alternative_sources'],
    },
    { email: 'qa.finance@local.test', username: 'qa_finance', full_name: 'QA Finance', role: 'accounts', extraPermissions: [] },
    { email: 'qa.sales@local.test', username: 'qa_sales', full_name: 'QA Sales', role: 'sales', extraPermissions: [] },
    { email: 'qa.warehouse@local.test', username: 'qa_warehouse', full_name: 'QA Warehouse', role: 'warehouse', extraPermissions: [] },
    {
      email: 'qa.pharmacist@local.test',
      username: 'qa_pharmacist',
      full_name: 'QA Pharmacist',
      role: 'manager',
      extraPermissions: [
        'import_control.view',
        'import_control.verify_documents',
        'import_control.manage_regulatory_profiles',
        'import_control.approve_rules',
      ],
    },
    {
      email: 'qa.importops@local.test',
      username: 'qa_importops',
      full_name: 'QA Import Ops',
      role: 'manager',
      extraPermissions: [
        'import_control.view',
        'import_control.manage_shipments',
        'import_control.verify_documents',
        'import_control.manage_ski',
        'import_control.prepare_rules',
      ],
    },
  ];

  const created = {};
  for (const u of users) {
    const res = await ensureAuthUser(status.API_URL, status.SERVICE_ROLE_KEY, status.ANON_KEY, status.DB_URL, u);
    created[u.email] = res;
    console.log(`[OK] ${u.email} (${u.role}) id=${res.id}`);
  }

  seedBusinessFixtures(status.DB_URL, created['qa.admin@local.test'].id);
  console.log('[OK] Synthetic business fixtures seeded idempotently.');

  await verifyRoleBoundaries(status.API_URL, status.ANON_KEY, created);

  fs.writeFileSync(
    path.join(WORKDIR, 'env.local.json'),
    JSON.stringify({ API_URL: status.API_URL, ANON_KEY: status.ANON_KEY, DB_URL: status.DB_URL }, null, 2)
  );
  console.log('[OK] Local QA environment fully reproducible and verified.');
}

main().catch((err) => {
  console.error('[setup-local-qa] ERROR:', err.message);
  process.exit(1);
});
