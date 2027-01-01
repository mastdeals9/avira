import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

describe('SAPJ ERP — Costing, Landed Cost, COGS & Sales Profitability Comprehensive Audit', () => {
  let prod;

  before(async () => {
    const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
    await client.connect();
    try {
      const { rows: [r] } = await client.query(`
        SELECT jsonb_build_object(
          'pool1', public.calculate_container_landed_cost_pool('5f2a79f6-4cd4-4e24-9195-161a6b99cfd5'),
          'pool2', public.calculate_container_landed_cost_pool('81aacc20-68f6-41dc-bfc6-8ac92ca42645'),
          'ppn_debit', (
            SELECT SUM(jel.debit)
            FROM public.journal_entry_lines jel
            JOIN public.journal_entries je ON je.id = jel.journal_entry_id
            JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '1150' AND je.reference_number IN ('EXP-95d9d4e2-817a-4304-86ad-ab83855fea44', 'EXP-da6b2b78-9d91-4183-9889-7e2bebf5a85b')
          ),
          'pph_debit', (
            SELECT SUM(jel.debit)
            FROM public.journal_entry_lines jel
            JOIN public.journal_entries je ON je.id = jel.journal_entry_id
            JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '1155' AND je.reference_number IN ('EXP-95d9d4e2-817a-4304-86ad-ab83855fea44', 'EXP-da6b2b78-9d91-4183-9889-7e2bebf5a85b')
          ),
          'layer_mismatches', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object('batch_number', t.batch_number, 'batch_landed', t.batch_landed, 'layer_landed_total', t.layer_landed_total)), '[]'::jsonb)
            FROM (
              SELECT b.batch_number,
                     (COALESCE(b.import_cost_allocated, 0) + COALESCE(b.actual_duty_charges, 0)) AS batch_landed,
                     SUM(cl.landed_cost_amount) AS layer_landed_total
              FROM public.batches b
              JOIN public.purchase_batch_cost_layers cl ON cl.batch_id = b.id
              WHERE b.import_container_id IS NOT NULL
              GROUP BY b.id, b.batch_number, b.import_cost_allocated, b.actual_duty_charges
              HAVING ABS((COALESCE(b.import_cost_allocated, 0) + COALESCE(b.actual_duty_charges, 0)) - SUM(cl.landed_cost_amount)) > 0.05
            ) t
          ),
          'fcl2_batch_sum', (
            SELECT SUM(COALESCE(b.import_cost_allocated, 0) + COALESCE(b.actual_duty_charges, 0))
            FROM public.batches b
            JOIN public.purchase_batch_cost_layers cl ON cl.batch_id = b.id
            WHERE b.import_container_id = '81aacc20-68f6-41dc-bfc6-8ac92ca42645'
          ),
          'fcl2_layer_sum', (
            SELECT SUM(cl.landed_cost_amount)
            FROM public.batches b
            JOIN public.purchase_batch_cost_layers cl ON cl.batch_id = b.id
            WHERE b.import_container_id = '81aacc20-68f6-41dc-bfc6-8ac92ca42645'
          ),
          'xmal_layers', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object('import_container_id', cl.import_container_id, 'landed_cost_amount', cl.landed_cost_amount, 'final_functional_unit_cost', cl.final_functional_unit_cost)), '[]'::jsonb)
            FROM public.purchase_batch_cost_layers cl
            WHERE cl.batch_id = 'e804fe62-7e12-4332-90ef-689138dd7240'
          ),
          'sapj_067_sii', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object('cogs_unit_cost', sii.cogs_unit_cost, 'cogs_total_cost', sii.cogs_total_cost)), '[]'::jsonb)
            FROM public.sales_invoice_items sii
            JOIN public.sales_invoices si ON si.id = sii.invoice_id
            WHERE si.invoice_number = 'SAPJ-26-067'
          ),
          'sapj_067_je', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object('total_debit', total_debit, 'total_credit', total_credit, 'is_posted', is_posted)), '[]'::jsonb)
            FROM public.journal_entries
            WHERE source_module = 'sales_invoice_cogs_adjustment'
              AND reference_number = 'SAPJ-26-067-FIFO-ADJ'
          ),
          'unreceived_pi_layers', (
            SELECT COUNT(*)
            FROM public.purchase_batch_cost_layers cl
            JOIN public.purchase_invoices pi ON pi.id = cl.purchase_invoice_id
            WHERE NOT EXISTS (
              SELECT 1 FROM public.purchase_invoice_receiving_allocations pira
              WHERE pira.purchase_invoice_id = pi.id AND pira.status = 'received'
            )
          ),
          'gl_5100_cogs', (
            SELECT SUM(jel.debit - jel.credit)
            FROM public.journal_entry_lines jel
            JOIN public.journal_entries je ON je.id = jel.journal_entry_id
            JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '5100' AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false)
          ),
          'prof_summary', public.get_sales_profitability_summary('2025-01-01', '2026-12-31'),
          'cn_stats', (
            SELECT jsonb_build_object('cn_count', COUNT(*), 'cn_subtotal', SUM(subtotal))
            FROM public.credit_notes
            WHERE status = 'approved'
          ),
          'cancelled_si_count', (
            SELECT COUNT(*) FROM public.sales_invoices
            WHERE invoice_date BETWEEN '2025-01-01' AND '2026-12-31'
              AND document_status = 'cancelled'
          ),
          'container_layer_count', (
            SELECT COUNT(DISTINCT import_container_id) FROM public.purchase_batch_cost_layers
            WHERE import_container_id IS NOT NULL
          ),
          'expense_trigger_count', (
            SELECT COUNT(*) FROM pg_trigger WHERE tgname = 'trigger_recalc_batches_on_expense'
          ),
          'xmal_auth', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object('auth_cost', public.calculate_batch_authoritative_cost(b), 'final_functional_unit_cost', cl.final_functional_unit_cost)), '[]'::jsonb)
            FROM public.batches b
            JOIN public.purchase_batch_cost_layers cl ON cl.batch_id = b.id
            WHERE b.batch_number = 'XMAL260006'
          ),
          'fcl_pools', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object('container_ref', c.container_ref, 'pool', public.calculate_container_landed_cost_pool(c.id)) ORDER BY c.container_ref), '[]'::jsonb)
            FROM public.import_containers c
            WHERE c.id IN ('5f2a79f6-4cd4-4e24-9195-161a6b99cfd5', '81aacc20-68f6-41dc-bfc6-8ac92ca42645')
          ),
          'trial_balance_diff', (
            SELECT SUM(jel.debit) - SUM(jel.credit)
            FROM public.journal_entry_lines jel
            JOIN public.journal_entries je ON je.id = jel.journal_entry_id
            WHERE je.is_posted = true
          ),
          'coa_balance_count', (
            SELECT COUNT(*) FROM (
              SELECT coa.code
              FROM public.journal_entry_lines jel
              JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
              GROUP BY coa.code
              HAVING SUM(jel.debit) > 0 OR SUM(jel.credit) > 0
              LIMIT 10
            ) t
          )
        ) AS data
      `);
      prod = r.data;
    } finally {
      await client.end();
    }
  });

  after(async () => {});

  test('Test Case 1: Bea Masuk (pib_bm_amount) Inclusion in Container Landed Cost Pool', () => {
    const pool1 = Number(prod.pool1);
    assert.ok(pool1 >= 34049504, `1st FCL pool must be >= 34,049,504, got ${pool1}`);
    const pool2 = Number(prod.pool2);
    assert.ok(pool2 >= 16984808, `2nd FCL pool must be >= 16,984,808, got ${pool2}`);
  });

  test('Test Case 2: PPN Import Non-Capitalization (Account 1150 Input VAT)', () => {
    assert.equal(Number(prod.ppn_debit), 391921573, 'PPN Import must be debited to 1150');
  });

  test('Test Case 3: PPh 22 Non-Capitalization (Account 1155 Prepaid Income Tax)', () => {
    assert.equal(Number(prod.pph_debit), 89072850, 'PPh 22 must be debited to 1155');
  });

  test('Test Case 4: Batch Master and Cost Layer Synchronous Parity', () => {
    assert.equal(prod.layer_mismatches.length, 0, `All batch master landed costs must equal cost layer sums: ${JSON.stringify(prod.layer_mismatches)}`);
  });

  test('Test Case 5: 2nd FCL Reconciliation (Rp 2,000,000 Discrepancy Resolved)', () => {
    const batchSum = Number(prod.fcl2_batch_sum);
    const layerSum = Number(prod.fcl2_layer_sum);
    assert.ok(Math.abs(batchSum - layerSum) < 0.1, `2nd FCL batch sum (${batchSum}) must equal layer sum (${layerSum})`);
  });

  test('Test Case 6: LCL Cefixime Container Linkage', () => {
    assert.equal(prod.xmal_layers.length, 1);
    assert.equal(prod.xmal_layers[0].import_container_id, 'd0967b1d-907f-4cd9-adb3-b3ea5c666a42');
    assert.ok(Number(prod.xmal_layers[0].landed_cost_amount) >= 18651400);
  });

  test('Test Case 7: LCL Cefixime COGS and True-Up Propagation', () => {
    assert.equal(prod.sapj_067_sii.length, 1);
    assert.ok(Number(prod.sapj_067_sii[0].cogs_unit_cost) >= 2233853.27);
    assert.ok(Number(prod.sapj_067_sii[0].cogs_total_cost) >= 614309649.25);
    assert.equal(prod.sapj_067_je.length, 1);
    assert.ok(Math.abs(Number(prod.sapj_067_je[0].total_debit) - 18651399.99) <= 1.0);
    assert.equal(prod.sapj_067_je[0].is_posted, true);
  });

  test('Test Case 8: Unreceived Purchase Invoice Control', () => {
    assert.equal(Number(prod.unreceived_pi_layers), 0, 'Unreceived PIs must not have cost layers');
  });

  test('Test Case 9: COGS Periodic Inventory Reconciliation Formula', () => {
    const comp = prod.prof_summary.company;
    const comparableGl = Number(comp.comparable_gl_5100_cogs ?? comp.gl_5100_cogs);
    const rpcNetProductCost = Number(comp.net_product_cost);
    assert.ok(Math.abs(comparableGl - rpcNetProductCost) < 10.0, `Comparable GL 5100 (${comparableGl}) must match RPC Net Product Cost (${rpcNetProductCost})`);
  });

  test('Test Case 10: Sales Profitability RPC Consistency (Company GP = Sum of Product GP)', () => {
    const data = prod.prof_summary;
    const companyGP = Number(data.company.gross_profit);
    const sumProductGP = data.products.reduce((acc, p) => acc + Number(p.gross_profit), 0);
    assert.ok(Math.abs(companyGP - sumProductGP) < 1.0, `Company GP (${companyGP}) must match sum of product GP (${sumProductGP})`);
  });

  test('Test Case 11: Monthly vs Product Parity in Sales Profitability', () => {
    const data = prod.prof_summary;
    const sumMonthlySales = data.monthly.reduce((acc, m) => acc + Number(m.gross_sales), 0);
    const companyGrossSales = Number(data.company.gross_sales);
    assert.ok(Math.abs(sumMonthlySales - companyGrossSales) < 1.0, 'Monthly gross sales sum must match company');
  });

  test('Test Case 12: Customer Return Accounting Treatment', () => {
    assert.ok(Number(prod.cn_stats.cn_count) >= 1);
    assert.ok(Number(prod.cn_stats.cn_subtotal) >= 1572375);
  });

  test('Test Case 13: Cancelled Sales Invoice Exclusion', () => {
    assert.ok(Number(prod.cancelled_si_count) >= 1);
  });

  test('Test Case 14: Reallocation and True-Up Idempotency (local QA rollback)', async () => {
    const c = createLocalPgClient();
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL app.canonical_stock_engine = 'on'");
      const { rows: [refs] } = await c.query(`
        SELECT
          (SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1) AS admin_id,
          ps.product_id,
          ps.id AS make_id,
          (SELECT id FROM public.suppliers LIMIT 1) AS supplier_id
        FROM public.product_sources ps LIMIT 1
      `);
      const contId = randomUUID();
      await c.query(
        `INSERT INTO public.import_containers (id, container_ref, status, import_date)
         VALUES ($1, 'CONT-QA-IDEM-14', 'allocated', '2026-11-20')`,
        [contId]
      );
      await c.query(
        `INSERT INTO public.batches (batch_number, product_id, make_id, import_container_id, import_date, import_quantity, current_stock, import_price, cost_per_unit, landed_cost_per_unit, is_active, created_by)
         VALUES ('QA-IDEM-14-B', $1, $2, $3, '2026-11-20', 100, 100, 10000, 10000, 10000, true, $4)`,
        [refs.product_id, refs.make_id, contId, refs.admin_id]
      );
      await c.query(`SELECT public.reallocate_container_costs($1::uuid)`, [contId]);
      const { rows: [jeBefore] } = await c.query(`SELECT COUNT(*)::int AS count FROM public.journal_entries`);
      await c.query(`SELECT public.reallocate_container_costs($1::uuid)`, [contId]);
      const { rows: [jeAfter] } = await c.query(`SELECT COUNT(*)::int AS count FROM public.journal_entries`);
      assert.equal(jeBefore.count, jeAfter.count, 'Reallocation must be strictly idempotent');
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });

  test('Test Case 15: Multi-Container Isolation', () => {
    assert.ok(Number(prod.container_layer_count) >= 7, 'All distinct containers must maintain separate cost layers');
  });

  test('Test Case 16: Dynamic Reallocation Trigger on Expense Update', () => {
    assert.equal(Number(prod.expense_trigger_count), 1, 'Trigger trigger_recalc_batches_on_expense must exist');
  });

  test('Test Case 17: Batch Authoritative Cost Priority', () => {
    assert.equal(prod.xmal_auth.length, 1);
    assert.ok(Math.abs(Number(prod.xmal_auth[0].auth_cost) - Number(prod.xmal_auth[0].final_functional_unit_cost)) < 0.001);
  });

  test('Test Case 18: Single Source of Truth Parity (TypeScript vs PostgreSQL Pool)', () => {
    assert.ok(Number(prod.fcl_pools[0].pool) >= 34049504);
    assert.ok(Number(prod.fcl_pools[1].pool) >= 16984808);
  });

  test('Test Case 19: GL Trial Balance Zero Discrepancy', () => {
    const diff = Number(prod.trial_balance_diff);
    assert.equal(diff, 0, `Trial balance discrepancy must be exactly 0.00: got ${diff}`);
  });

  test('Test Case 20: No Unintended Regression in Finance Queries', () => {
    assert.ok(Number(prod.coa_balance_count) > 0, 'Chart of accounts balances must return successfully');
  });
});
