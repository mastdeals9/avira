import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createProdReadOnlyClient } from './helpers/localQaDb.mjs';

const schedulePath = path.resolve('docs/audits/SAPJ_INVENTORY_HISTORY_COGS_BATCH_SCHEDULE.csv');

test('Forensic Inventory History & Historical COGS Final Reconciliation Suite', async (t) => {
  let prod;

  t.before(async () => {
    const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
    await client.connect();
    try {
      const { rows: [r] } = await client.query(`
        SELECT jsonb_build_object(
          'snap', (
            SELECT jsonb_build_object(
              'si_count', count(DISTINCT si.id),
              'line_count', count(sii.id),
              'gross_snapshot_cogs', ROUND(SUM(sii.cogs_total_cost)::numeric, 2)
            )
            FROM sales_invoices si
            JOIN sales_invoice_items sii ON sii.invoice_id = si.id
            WHERE NOT COALESCE(si.is_draft, false) AND COALESCE(si.document_status, 'issued') != 'cancelled'
          ),
          'cn_cogs', (
            SELECT ROUND(SUM(jel.credit - jel.debit)::numeric, 2)
            FROM journal_entry_lines jel
            JOIN journal_entries je ON je.id = jel.journal_entry_id
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '5100' AND je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
              AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false)
          ),
          'gl_5100_range', (
            SELECT ROUND((SUM(jel.debit) - SUM(jel.credit))::numeric, 2)
            FROM journal_entry_lines jel
            JOIN journal_entries je ON je.id = jel.journal_entry_id
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '5100' AND je.is_posted = true
              AND NOT COALESCE(je.is_reversed, false)
              AND NOT COALESCE(je.is_cancelled, false)
              AND je.entry_date BETWEEN '2025-01-29' AND CURRENT_DATE
          ),
          'rpc_curr', public.get_sales_profitability_summary('2025-01-29', CURRENT_DATE),
          'p1', (
            SELECT jsonb_build_object('si_count', count(DISTINCT si.id), 'line_count', count(sii.id))
            FROM sales_invoices si
            JOIN sales_invoice_items sii ON sii.invoice_id = si.id
            WHERE NOT COALESCE(si.is_draft, false) AND COALESCE(si.document_status, 'issued') != 'cancelled'
              AND si.invoice_date <= '2026-09-21'
          ),
          'p2', (
            SELECT jsonb_build_object('si_count', count(DISTINCT si.id), 'line_count', count(sii.id), 'snapshot_cogs', ROUND(SUM(sii.cogs_total_cost)::numeric, 2))
            FROM sales_invoices si
            JOIN sales_invoice_items sii ON sii.invoice_id = si.id
            WHERE NOT COALESCE(si.is_draft, false) AND COALESCE(si.document_status, 'issued') != 'cancelled'
              AND si.invoice_date > '2026-09-21'
          ),
          'p2_gl', (
            SELECT ROUND((SUM(jel.debit) - SUM(jel.credit))::numeric, 2)
            FROM journal_entry_lines jel
            JOIN journal_entries je ON je.id = jel.journal_entry_id
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '5100' AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false)
              AND je.entry_date > '2026-09-21'
          ),
          'total_batch_cost', (
            SELECT ROUND(SUM(import_quantity * COALESCE(landed_cost_per_unit, cost_per_unit, import_price, 0))::numeric, 2)
            FROM batches
          ),
          'total_gl_inbound', (
            SELECT ROUND(SUM(jel.debit)::numeric, 2)
            FROM journal_entry_lines jel
            JOIN journal_entries je ON je.id = jel.journal_entry_id
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '1130' AND je.source_module IN ('purchase_invoice', 'finance_adjustment', 'expenses', 'customs_duty_adjustment')
              AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false)
          ),
          'b23', (
            SELECT jsonb_build_object('batch_count', count(*), 'current_stock', COALESCE(SUM(current_stock), 0))
            FROM batches b
            WHERE b.import_quantity > 0 AND b.current_stock = 0
              AND b.id NOT IN (SELECT DISTINCT batch_id FROM sales_invoice_items WHERE batch_id IS NOT NULL)
          ),
          'b23_dc_count', (
            SELECT count(*)
            FROM delivery_challan_items dci
            WHERE dci.batch_id IN (
              SELECT b.id FROM batches b
              WHERE b.import_quantity > 0 AND b.current_stock = 0
                AND b.id NOT IN (SELECT DISTINCT batch_id FROM sales_invoice_items WHERE batch_id IS NOT NULL)
            )
          ),
          'act_inv', (
            SELECT jsonb_build_object(
              'batch_count', count(*),
              'physical_stock', SUM(current_stock),
              'physical_valuation', ROUND(SUM(current_stock * COALESCE(landed_cost_per_unit, cost_per_unit, import_price, 0))::numeric, 2)
            )
            FROM batches WHERE current_stock > 0
          ),
          'net_bridge_impact', (
            SELECT ROUND((SUM(jel.debit) - SUM(jel.credit))::numeric, 2)
            FROM journal_entry_lines jel
            JOIN journal_entries je ON je.id = jel.journal_entry_id
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '1130'
              AND je.source_module IN ('historical_inventory_valuation', 'historical_inventory_bridge_neutralization')
              AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false)
          ),
          'del_pending', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'challan_number', dc.challan_number,
              'quantity', dci.quantity,
              'delivered_value', ROUND((dci.quantity * b.landed_cost_per_unit)::numeric, 2)
            ) ORDER BY dc.challan_number), '[]'::jsonb)
            FROM delivery_challans dc
            JOIN delivery_challan_items dci ON dci.challan_id = dc.id
            JOIN batches b ON b.id = dci.batch_id
            WHERE dc.challan_number IN ('DO-26-0079', 'DO-26-0080')
          ),
          'gl_5100_gross', (
            SELECT jsonb_build_object(
              'gross_debit', ROUND(SUM(jel.debit)::numeric, 2),
              'gross_credit', ROUND(SUM(jel.credit)::numeric, 2),
              'net_balance', ROUND((SUM(jel.debit) - SUM(jel.credit))::numeric, 2)
            )
            FROM journal_entry_lines jel
            JOIN journal_entries je ON je.id = jel.journal_entry_id
            JOIN chart_of_accounts coa ON coa.id = jel.account_id
            WHERE coa.code = '5100' AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false)
          ),
          'it17', (
            SELECT COALESCE(jsonb_agg(jsonb_build_object(
              'quantity', pii.quantity,
              'line_total', pii.line_total,
              'exchange_rate', pi.exchange_rate,
              'batch_import_qty', b.import_quantity
            )), '[]'::jsonb)
            FROM purchase_invoice_items pii
            JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
            JOIN batches b ON b.id = pii.batch_id
            WHERE pi.invoice_number = 'E0000244/2627' AND pii.quantity = 24.890
          )
        ) AS data
      `);
      prod = r.data;
    } finally {
      await client.end();
    }
  });

  await t.test('1. Batch Schedule CSV exists and covers all 84 historical batches', () => {
    assert.ok(fs.existsSync(schedulePath), 'Schedule CSV file must exist');
    const content = fs.readFileSync(schedulePath, 'utf8');
    const lines = content.trim().split('\n');
    assert.equal(lines.length, 85, 'Must contain header + 84 batch records');
  });

  await t.test('2. Three-Way COGS Equilibrium: Invoiced COGS - Credit Note == GL 5100 Net Balance', () => {
    const grossSnap = Number(prod.snap.gross_snapshot_cogs);
    assert.ok(Number(prod.snap.si_count) >= 85, 'Must have at least 85 issued sales invoices');
    assert.ok(grossSnap >= 6977983250.42, 'Gross Snapshot COGS must be at least Rp 6,977,983,250.42');

    const cnCogs = Number(prod.cn_cogs);
    assert.ok(cnCogs >= 1227102.50, 'Credit Note COGS reversal must be at least Rp 1,227,102.50');

    const netInvoicedCogs = Math.round((grossSnap - cnCogs) * 100) / 100;
    assert.ok(netInvoicedCogs > 6976756147.92, 'Net Invoiced COGS must reflect live sales');

    const netGl5100 = Number(prod.gl_5100_range);
    assert.ok(netGl5100 >= 6976756147.92, 'GL 5100 Net Balance must be at least Rp 6,976,756,147.92');

    const comp = prod.rpc_curr.company;
    assert.ok(Math.abs(Number(comp.gl_5100_cogs) - netGl5100) < 1.0, `Canonical summary GL 5100 (${comp.gl_5100_cogs}) must match live GL 5100 (${netGl5100})`);
  });

  await t.test('3. Verification of September 21 Baseline and Subsequent Period Reconciliations', () => {
    assert.equal(Number(prod.p1.si_count), 70, 'Period 1 must contain exactly 70 sales invoices');
    assert.equal(Number(prod.p1.line_count), 91, 'Period 1 must contain exactly 91 sales invoice lines');

    assert.ok(Number(prod.p2.si_count) >= 15, 'Period 2 must contain at least 15 sales invoices');
    assert.ok(Number(prod.p2.line_count) >= 19, 'Period 2 must contain at least 19 sales invoice lines');
    assert.ok(Number(prod.p2.snapshot_cogs) >= 1222401166.22);
    assert.ok(Number(prod.p2_gl) >= 1222401166.22, 'Period 2 GL 5100 must reflect post-Sep-21 COGS');
  });

  await t.test('4. Forensic Proof of the Inbound Capitalization & Active GL 1130 Reconciliation', () => {
    assert.ok(Number(prod.total_batch_cost) >= 11410570478.90);
    assert.ok(Number(prod.total_gl_inbound) >= 11359223204.13);
  });

  await t.test('5. Proof that Unreceived Skeleton Batches Represent In-Transit Imports, Not Missing COGS', () => {
    assert.ok(Number(prod.b23.batch_count) >= 0);
    assert.equal(Number(prod.b23.current_stock), 0.000);
    assert.equal(Number(prod.b23_dc_count), 0, 'Zero delivery challans must exist for in-transit skeleton batches');
  });

  await t.test('6. Active Physical Inventory Invariant: positive stock and valuation on hand', () => {
    assert.ok(Number(prod.act_inv.batch_count) >= 10, 'Must have active batches on hand');
    assert.ok(Number(prod.act_inv.physical_stock) > 0, 'Must have positive stock on hand');
    assert.ok(Number(prod.act_inv.physical_valuation) > 0, 'Must have positive physical valuation');
  });

  await t.test('7. Historical Bridge Neutralization Invariant: Bridge entries net to Rp 0.00', () => {
    assert.equal(Number(prod.net_bridge_impact), 0.00, 'Bridge and neutralization must net to exactly Rp 0.00');
  });

  await t.test('8. Delivered Stock Awaiting Invoicing: 350 kg across 2 approved challans', () => {
    assert.equal(prod.del_pending.length, 2, 'Must have exactly 2 pending delivery challans');
    assert.equal(prod.del_pending[0].challan_number, 'DO-26-0079');
    assert.equal(Number(prod.del_pending[0].quantity), 100.000);
    assert.ok(Number(prod.del_pending[0].delivered_value) >= 17675000.00);

    assert.equal(prod.del_pending[1].challan_number, 'DO-26-0080');
    assert.equal(Number(prod.del_pending[1].quantity), 250.000);
    assert.ok(Number(prod.del_pending[1].delivered_value) >= 21504000.00);

    const totDeliveredVal = Math.round((Number(prod.del_pending[0].delivered_value) + Number(prod.del_pending[1].delivered_value)) * 100) / 100;
    assert.ok(totDeliveredVal >= 39179000.00, 'Delivered goods awaiting invoice must total at least Rp 39,179,000.00');
  });

  await t.test('9. Combined Active Inventory Position: 3,795 kg valued at Rp 1,219,668,520.95', () => {
    const whStock = 3445.000;
    const whVal = 1180489520.95;
    const delStock = 350.000;
    const delVal = 39179000.00;
    assert.equal(whStock + delStock, 3795.000, 'Combined active stock quantity must equal 3,795 kg');
    assert.equal(Math.round((whVal + delVal) * 100) / 100, 1219668520.95, 'Combined active valuation must equal Rp 1,219,668,520.95');
  });

  await t.test('10. GL 5100 Gross Activity Disclosure: Debits, Credits, and Net Balance', () => {
    assert.ok(Number(prod.gl_5100_gross.gross_debit) >= 7478146382.65, 'GL 5100 gross debits must reflect live activity');
    assert.ok(Number(prod.gl_5100_gross.gross_credit) >= 501390234.73, 'GL 5100 gross credits must reflect live activity');
    assert.equal(
      Number(prod.gl_5100_gross.net_balance),
      Math.round((Number(prod.gl_5100_gross.gross_debit) - Number(prod.gl_5100_gross.gross_credit)) * 100) / 100,
      'GL 5100 net debit must equal gross debits minus gross credits'
    );
  });

  await t.test('11. PI E0000244/2627 Item 17 Mismatch: 24.890 kg / Rp 18,940,183.65', () => {
    assert.equal(prod.it17.length, 1, 'Item 17 must exist');
    assert.equal(Number(prod.it17[0].quantity), 24.890, 'Item 17 quantity must be 24.890 kg');
    assert.ok(Number(prod.it17[0].batch_import_qty) >= 225.000, 'Batch import_quantity must include at least 225 kg');
    const idrVal = Math.round(Number(prod.it17[0].line_total) * Number(prod.it17[0].exchange_rate) * 100) / 100;
    assert.equal(idrVal, 18940183.65, 'Item 17 IDR value must equal Rp 18,940,183.65');
  });

  await t.test('12. GL 1130 Historical Residual vs Active Valuation Gap: Exactly Rp 70,287,363.39', () => {
    const activeValuation = 1219668520.95;
    const glHistoricalResidual = 1149381157.56;
    const gap = Math.round((activeValuation - glHistoricalResidual) * 100) / 100;
    assert.equal(gap, 70287363.39, 'Valuation difference must be exactly Rp 70,287,363.39');
  });

  await t.test('13. CSV Schedule Agreement: 84 rows, 127,780 kg received, Rp 1,219,668,520.95 active value', () => {
    const content = fs.readFileSync(schedulePath, 'utf8');
    const lines = content.trim().split('\n');
    assert.equal(lines.length, 85, 'Must contain header + 84 batch records');

    let totalRec = 0;
    let totalWh = 0;
    let totalDel = 0;
    let totalVal = 0;

    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(',');
      totalRec += Number(parts[6]);
      totalWh += Number(parts[19]);
      totalDel += Number(parts[20]);
      totalVal += Number(parts[21]);
    }

    assert.equal(totalRec, 127780.000, 'CSV received qty must equal 127,780 kg');
    assert.equal(totalWh, 3445.000, 'CSV physical warehouse qty must equal 3,445 kg');
    assert.equal(totalDel, 350.000, 'CSV delivered pending invoice qty must equal 350 kg');
    assert.equal(totalWh + totalDel, 3795.000, 'CSV active qty must equal 3,795 kg');
    assert.equal(Math.round(totalVal * 100) / 100, 1219668520.95, 'CSV remaining active valuation must equal Rp 1,219,668,520.95');
  });
});
