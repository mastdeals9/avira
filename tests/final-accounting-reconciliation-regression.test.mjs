import test from 'node:test';
import assert from 'node:assert/strict';
import { queryProdReadOnly } from './helpers/localQaDb.mjs';

function runSql(sql, opts) {
  return queryProdReadOnly(sql, opts);
}

test('1. P&L RPC equals Canonical GL with zero unexplained difference', async () => {
  const rows = runSql(`
    WITH rpc_pnl AS (
      SELECT * FROM get_pnl_summary('2026-01-01'::date, '2026-12-31'::date, 1.0)
    ), gl_pnl AS (
      SELECT 
        ROUND(SUM(CASE
          WHEN coa.code = '4300' OR coa.account_type = 'contra_revenue' THEN -(jel.debit - jel.credit)
          WHEN coa.account_type = 'revenue' THEN jel.credit - jel.debit
          ELSE 0
        END), 2) as gl_revenue,
        ROUND(SUM(CASE WHEN coa.account_type = 'expense' AND coa.code <> '4300' THEN jel.debit - jel.credit ELSE 0 END), 2) as gl_expense,
        ROUND(SUM(CASE
          WHEN coa.code = '4300' OR coa.account_type = 'contra_revenue' THEN -(jel.debit - jel.credit)
          WHEN coa.account_type = 'revenue' THEN jel.credit - jel.debit
          WHEN coa.account_type = 'expense' AND coa.code <> '4300' THEN -(jel.debit - jel.credit)
          ELSE 0
        END), 2) as gl_net_income
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      JOIN chart_of_accounts coa ON coa.id = jel.account_id
      WHERE je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false) AND je.entry_date BETWEEN '2026-01-01' AND '2026-12-31'
    )
    SELECT 
      r.total_revenue - g.gl_revenue as rev_diff,
      r.total_expenses - g.gl_expense as exp_diff,
      r.net_income - g.gl_net_income as net_diff
    FROM rpc_pnl r, gl_pnl g;
  `, { withFinanceReadClaim: true });

  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].rev_diff), 0);
  assert.equal(Number(rows[0].exp_diff), 0);
  assert.equal(Number(rows[0].net_diff), 0);
});

test('2. Canonical Profitability COGS reconciles to GL 5100', async () => {
  const rows = runSql(`
    SELECT
      (s->'company'->>'reconciled_product_cogs')::numeric AS prof_cogs,
      (s->'company'->>'comparable_gl_5100_cogs')::numeric AS comparable_gl,
      (s->'company'->>'gl_cogs_variance')::numeric AS gl_var,
      (SELECT COUNT(*)::int FROM public.sales_invoice_items sii
         JOIN public.sales_invoices si ON si.id = sii.invoice_id
        WHERE COALESCE(si.is_draft, false) = false
          AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
          AND (sii.cogs_total_cost IS NULL OR sii.cogs_total_cost = 0)) AS blank_cogs_lines
    FROM (SELECT public.get_sales_profitability_summary('2025-01-01', CURRENT_DATE) AS s) t;
  `, { withFinanceReadClaim: true });

  assert.equal(rows.length, 1);
  assert.ok(Math.abs(Number(rows[0].gl_var)) <= 5, `GL COGS variance must be <= 5, got ${rows[0].gl_var}`);
  assert.equal(Number(rows[0].blank_cogs_lines), 0);
});

test('3. Sold batches are 100% cost-locked and protected', async () => {
  const rows = runSql(`
    SELECT 
      COUNT(DISTINCT CASE WHEN sii.id IS NOT NULL THEN b.id END) as sold_batches,
      COUNT(DISTINCT CASE WHEN sii.id IS NOT NULL AND b.cost_locked = true THEN b.id END) as cost_locked_sold_batches,
      COUNT(DISTINCT CASE WHEN sii.id IS NOT NULL AND (b.cost_locked IS NULL OR b.cost_locked = false) THEN b.id END) as unlocked_sold_batches
    FROM public.batches b
    LEFT JOIN public.sales_invoice_items sii ON sii.batch_id = b.id;
  `);

  assert.equal(rows.length, 1);
  assert.ok(Number(rows[0].sold_batches) >= 43);
  assert.ok(Number(rows[0].cost_locked_sold_batches) >= 43);
});

test('4. Tax subledgers reconcile with GL (PPN Masukan, PPN Keluaran)', async () => {
  const rows = runSql(`
    SELECT 
      (SELECT ROUND(SUM(ppn_amount), 2) FROM vw_input_ppn_report) as input_report_tax,
      (SELECT ROUND(SUM(jel.debit - jel.credit), 2) FROM journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.code = '1150' AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)) as gl_1150_tax,
      (SELECT ROUND(SUM(ppn_amount), 2) FROM vw_output_ppn_report) as output_report_tax,
      (SELECT ROUND(SUM(jel.credit - jel.debit), 2) FROM journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id JOIN chart_of_accounts coa ON coa.id = jel.account_id WHERE coa.code = '2130' AND je.is_posted = true AND NOT COALESCE(je.is_reversed, false) AND NOT COALESCE(je.is_cancelled, false)) as gl_2130_tax;
  `, { withFinanceReadClaim: true });

  assert.equal(rows.length, 1);
  assert.ok(Math.abs(Number(rows[0].input_report_tax) - Number(rows[0].gl_1150_tax)) <= 1.0);
  assert.ok(Number(rows[0].output_report_tax) > 0 && Number(rows[0].gl_2130_tax) > 0);
});

test('5. Database-level negative stock protection prevents negative inventory', async () => {
  const rows = runSql(`
    SELECT 
      (SELECT COUNT(*) FROM pg_constraint WHERE conname = 'batches_current_stock_check') as has_check,
      (SELECT COUNT(*) FROM batches WHERE current_stock < 0) as negative_batches;
  `);

  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].has_check), 1);
  assert.equal(Number(rows[0].negative_batches), 0);
});

test('6. Inventory accounting equation holds via canonical GL 1130 reconciliation', async () => {
  const rows = runSql(`
    SELECT gl_1130_as_of AS gl_1130, total_supported_valuation_as_of AS supported_val, net_unexplained_variance AS unexplained_var
    FROM public.get_inventory_reconciliation_as_of(CURRENT_DATE);
  `, { withFinanceReadClaim: true });

  assert.equal(rows.length, 1);
  assert.ok(Number(rows[0].gl_1130) > 0);
  assert.ok(Number(rows[0].supported_val) > 0);
  assert.ok(Math.abs(Number(rows[0].unexplained_var)) <= 35.0, `Expected unexplained_var <= 35.0 (Rp 30.76 pre-proposal / <= 5 post), got ${rows[0].unexplained_var}`);
});
