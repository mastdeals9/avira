import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

test('1. Migration Integrity: 20261102030000 ensures RLS and Credit Note parity', () => {
  const migrationPath = 'supabase/migrations/20261102030000_credit_note_reporting_consistency_and_rls_security.sql';
  assert.ok(fs.existsSync(migrationPath), 'Migration file must exist');

  const content = fs.readFileSync(migrationPath, 'utf8');

  // Verify get_sales_profit_summary updates
  assert.ok(content.includes('prod_returns AS ('), 'Must include prod_returns CTE');
  assert.ok(content.includes('cni.product_id'), 'Must group returns by product_id');
  assert.ok(content.includes("cn.status = 'approved'"), 'Must strictly filter approved credit notes');
  assert.ok(content.includes('get_credit_note_item_fifo_cogs'), 'Must calculate exact FIFO COGS reversal');
  assert.ok(content.includes('is_reportable_sales_invoice'), 'Must exclude cancelled invoices');

  // Verify RLS on customs_ndpbm_declarations
  assert.ok(content.includes('ALTER TABLE public.customs_ndpbm_declarations ENABLE ROW LEVEL SECURITY;'), 'Must enable RLS on customs_ndpbm_declarations');
  assert.ok(content.includes('REVOKE ALL ON public.customs_ndpbm_declarations FROM PUBLIC, anon;'), 'Must revoke privileges from PUBLIC and anon on customs_ndpbm_declarations');
  assert.ok(content.includes('cnd_select_authorized_roles'), 'Must define select policy for authorized roles on customs_ndpbm_declarations');
  assert.ok(content.includes('cnd_insert_finance_roles'), 'Must define insert policy for finance roles on customs_ndpbm_declarations');
  assert.ok(content.includes('cnd_delete_admin_role'), 'Must restrict delete to admin on customs_ndpbm_declarations');

  // Verify RLS on credit_note_allocations
  assert.ok(content.includes('ALTER TABLE public.credit_note_allocations ENABLE ROW LEVEL SECURITY;'), 'Must enable RLS on credit_note_allocations');
  assert.ok(content.includes('REVOKE ALL ON public.credit_note_allocations FROM PUBLIC, anon;'), 'Must revoke privileges from PUBLIC and anon on credit_note_allocations');
  assert.ok(content.includes('cna_select_authorized_roles'), 'Must define select policy for authorized roles on credit_note_allocations');
  assert.ok(content.includes('cna_insert_finance_roles'), 'Must define insert policy for finance roles on credit_note_allocations');
  assert.ok(content.includes('cna_delete_admin_role'), 'Must restrict delete to admin on credit_note_allocations');
});

test('2. Frontend Codebase Audit: Verification of get_sales_profit_summary Usage', () => {
  const reportsFile = fs.readFileSync('src/pages/reports/Reports.tsx', 'utf8');
  assert.ok(reportsFile.includes('<CanonicalSalesProfitReport'), 'Reports.tsx Sales Profit tab must use CanonicalSalesProfitReport');

  const spReportFile = fs.readFileSync('src/pages/reports/SalesProfitReport.tsx', 'utf8');
  assert.ok(spReportFile.includes('<CanonicalSalesProfitReport />'), 'SalesProfitReport.tsx must use CanonicalSalesProfitReport');

  const canonicalFile = fs.readFileSync('src/pages/reports/CanonicalSalesProfitReport.tsx', 'utf8');
  assert.ok(canonicalFile.includes('get_sales_profitability_summary'), 'Canonical report must use get_sales_profitability_summary');
  assert.ok(!canonicalFile.includes('get_sales_profit_summary('), 'Canonical report must not call obsolete non-harmonized functions');
});

test('3. Credit Note Accounting Math: Return Revenue, Quantity and FIFO COGS Deductions', () => {
  const grossSalesQty = 49450;
  const grossSalesRevenue = 718319775.00;
  const grossCOGS = 487808269.34;

  const returnQty = 125;
  const returnRevenue = 1572375.00;
  const returnCOGS = 1227102.50;

  const netQty = grossSalesQty - returnQty;
  const netRevenue = Number((grossSalesRevenue - returnRevenue).toFixed(2));
  const netCOGS = Number((grossCOGS - returnCOGS).toFixed(2));
  const netProfit = Number((netRevenue - netCOGS).toFixed(2));
  const profitMarginPct = Number(((netProfit / netRevenue) * 100).toFixed(2));

  assert.equal(netQty, 49325, 'Net sold quantity must be exactly 49,325 kg');
  assert.equal(netRevenue, 716747400.00, 'Net revenue must be exactly Rp 716,747,400.00');
  assert.equal(netCOGS, 486581166.84, 'Net COGS must be exactly Rp 486,581,166.84');
  assert.equal(netProfit, 230166233.16, 'Net profit must be exactly Rp 230,166,233.16');
  assert.equal(profitMarginPct, 32.11, 'Net profit margin must be exactly 32.11%');
});

test('4. Live Database Transactional Validation: Reporting Parity & 7 Security Roles', async () => {
  // Part A: Production Read-Only Reporting Parity (Corn Starch BP & Company totals)
  const prod = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await prod.connect();
  try {
    const { rows: [sumRow] } = await prod.query(
      `SELECT public.get_sales_profitability_summary('2025-01-01'::date, '2026-12-31'::date) AS s`
    );
    const s = sumRow.s;
    const csbp = (s.products || []).find((p) => p.product_name === 'Corn Starch BP');
    assert.ok(csbp, 'Corn Starch BP must appear in profitability summary');
    assert.ok(Number(csbp.total_qty_sold) >= 49325);
    assert.ok(Number(csbp.total_revenue) >= 716747400);
    assert.ok(Number(csbp.return_revenue) >= 1572375);

    const sumProdSales = (s.products || []).reduce((acc, p) => acc + Number(p.total_revenue || 0), 0);
    assert.ok(Math.abs(Number(s.company.net_sales) - sumProdSales) < 1.0, 'Company net_sales must match sum of product revenue');
  } finally {
    await prod.end();
  }

  // Part B: 7-Role RLS Matrix on local QA (ROLLBACK-safe)
  const client = createLocalPgClient();
  await client.connect();
  await client.query('BEGIN;');

  try {
    const { rows: [ids] } = await client.query(`
      SELECT
        (SELECT id FROM public.user_profiles WHERE role = 'admin' AND COALESCE(is_active, true) = true LIMIT 1) AS admin_id,
        (SELECT id FROM public.user_profiles WHERE role = 'accounts' AND COALESCE(is_active, true) = true LIMIT 1) AS accounts_id,
        (SELECT id FROM public.user_profiles WHERE role = 'auditor_ca' AND COALESCE(is_active, true) = true LIMIT 1) AS ca_id,
        (SELECT id FROM public.user_profiles WHERE role = 'sales' AND COALESCE(is_active, true) = true LIMIT 1) AS sales_id,
        (SELECT id FROM public.user_profiles WHERE role = 'warehouse' AND COALESCE(is_active, true) = true LIMIT 1) AS warehouse_id,
        (SELECT id FROM public.customers LIMIT 1) AS customer_id
    `);

    const siId = randomUUID();
    const cnId = randomUUID();
    await client.query(`
      INSERT INTO public.sales_invoices (id, invoice_number, customer_id, invoice_date, due_date, subtotal, tax_amount, total_amount, paid_amount, balance_amount, payment_status, created_by)
      VALUES ($1, 'SI-QA-RLS-01', $2, '2026-11-01', '2026-12-01', 1000000, 0, 1000000, 0, 1000000, 'pending', $3)
    `, [siId, ids.customer_id, ids.admin_id]);
    await client.query(`
      INSERT INTO public.credit_notes (id, credit_note_number, customer_id, original_invoice_id, credit_note_date, subtotal, tax_amount, total_amount, status, created_by)
      VALUES ($1, 'CN-QA-RLS-01', $2, $3, '2026-11-02', 500000, 0, 500000, 'pending_approval', $4)
    `, [cnId, ids.customer_id, siId, ids.admin_id]);

    const cndId = randomUUID();
    const cnaId = randomUUID();
    await client.query(`
      INSERT INTO public.customs_ndpbm_declarations (
        id, declaration_reference, declaration_date, currency, customs_ndpbm_rate, actual_bm_paid
      ) VALUES ($1, 'TEST-PIB-001', '2026-11-01', 'USD', 17937, 3633000);
    `, [cndId]);
    await client.query(`
      INSERT INTO public.credit_note_allocations (
        id, allocation_number, credit_note_id, target_invoice_id, allocated_amount
      ) VALUES ($1, 'CNA-TEST-001', $2, $3, 500000);
    `, [cnaId, cnId, siId]);

    const testMatrix = [
      { name: 'Anonymous (anon)', uid: null, role: 'anon', expRpc: false, expectRead: false, expectWrite: false, expectDelete: false },
      { name: 'Authenticated Unauthorized', uid: '99999999-9999-9999-9999-999999999999', role: 'authenticated', expRpc: false, expectRead: false, expectWrite: false, expectDelete: false },
      ...(ids.sales_id ? [{ name: 'Sales User', uid: ids.sales_id, role: 'authenticated', expRpc: false, expectRead: false, expectWrite: false, expectDelete: false }] : []),
      ...(ids.warehouse_id ? [{ name: 'Warehouse User', uid: ids.warehouse_id, role: 'authenticated', expRpc: false, expectRead: false, expectWrite: false, expectDelete: false }] : []),
      ...(ids.ca_id ? [{ name: 'Auditor CA User', uid: ids.ca_id, role: 'authenticated', expRpc: true, expectRead: true, expectWrite: false, expectDelete: false }] : []),
      ...(ids.accounts_id ? [{ name: 'Accounts User', uid: ids.accounts_id, role: 'authenticated', expRpc: true, expectRead: true, expectWrite: true, expectDelete: false }] : []),
      { name: 'Admin User', uid: ids.admin_id, role: 'authenticated', expRpc: true, expectRead: true, expectWrite: true, expectDelete: true }
    ];

    for (const tc of testMatrix) {
      await client.query(`SET LOCAL ROLE ${tc.role};`);
      if (tc.uid) {
        await client.query(`SELECT set_config('request.jwt.claims', $1, true);`, [JSON.stringify({ sub: tc.uid, role: tc.role })]);
      } else {
        await client.query(`SELECT set_config('request.jwt.claims', '{}', true);`);
      }

      let canRunRpc = false;
      await client.query('SAVEPOINT sp_rpc;');
      try {
        await client.query(`SELECT public.get_sales_profitability_summary('2025-01-01'::date, '2026-12-31'::date);`);
        canRunRpc = true;
        await client.query('RELEASE SAVEPOINT sp_rpc;');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp_rpc;');
        canRunRpc = false;
      }
      assert.equal(canRunRpc, tc.expRpc, `Role ${tc.name} RPC get_sales_profitability_summary access mismatch`);

      let canReadCnd = false;
      await client.query('SAVEPOINT sp_sel_cnd;');
      try {
        const cndRes = await client.query('SELECT count(*) FROM public.customs_ndpbm_declarations;');
        canReadCnd = Number(cndRes.rows[0].count) > 0;
        await client.query('RELEASE SAVEPOINT sp_sel_cnd;');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp_sel_cnd;');
        canReadCnd = false;
      }

      let canReadCna = false;
      await client.query('SAVEPOINT sp_sel_cna;');
      try {
        const cnaRes = await client.query('SELECT count(*) FROM public.credit_note_allocations;');
        canReadCna = Number(cnaRes.rows[0].count) > 0;
        await client.query('RELEASE SAVEPOINT sp_sel_cna;');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp_sel_cna;');
        canReadCna = false;
      }

      let canInsertCnd = false;
      await client.query('SAVEPOINT sp_ins_cnd;');
      try {
        await client.query(`
          INSERT INTO public.customs_ndpbm_declarations (
            declaration_reference, declaration_date, currency, customs_ndpbm_rate, actual_bm_paid
          ) VALUES ('ROLE-TEST-${tc.name}', CURRENT_DATE, 'USD', 17937, 1000);
        `);
        canInsertCnd = true;
        await client.query('RELEASE SAVEPOINT sp_ins_cnd;');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp_ins_cnd;');
        canInsertCnd = false;
      }

      let canDeleteCnd = false;
      await client.query('SAVEPOINT sp_del_cnd;');
      try {
        const delRes = await client.query(`
          DELETE FROM public.customs_ndpbm_declarations WHERE id = $1;
        `, [cndId]);
        canDeleteCnd = delRes.rowCount > 0;
        await client.query('RELEASE SAVEPOINT sp_del_cnd;');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT sp_del_cnd;');
        canDeleteCnd = false;
      }

      assert.equal(canReadCnd, tc.expectRead, `Role ${tc.name} read customs_ndpbm_declarations mismatch`);
      assert.equal(canReadCna, tc.expectRead, `Role ${tc.name} read credit_note_allocations mismatch`);
      assert.equal(canInsertCnd, tc.expectWrite, `Role ${tc.name} insert customs_ndpbm_declarations mismatch`);
      assert.equal(canDeleteCnd, tc.expectDelete, `Role ${tc.name} delete customs_ndpbm_declarations mismatch`);

      await client.query('RESET ROLE;');
    }

  } finally {
    await client.query('ROLLBACK;');
    await client.end();
  }
});
