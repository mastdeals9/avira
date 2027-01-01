import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const dbUrl = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL;

test('Live Finance Closeout 2026-12-01: bank currency separation, marketing operating expense, and AP 2110 category breakdown', { skip: !dbUrl && 'DATABASE_URL/SUPABASE_DB_URL not set' }, async () => {
  const isLocal = /127\.0\.0\.1|localhost/.test(dbUrl || '');
  const client = new pg.Client({ connectionString: dbUrl, ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }) });
  await client.connect();
  try {
    // 1. Bank subledger currency separation & AP 2110 category breakdown
    const { rows: reconRows } = await client.query(
      `SELECT public.get_accounting_subledger_reconciliation('2026-12-01'::date) AS r`
    );
    const recon = reconRows[0].r;
    const banks = recon.bank_accounts.accounts;
    const idrBank = banks.find((b) => b.gl_code === '111101');
    const usdBank = banks.find((b) => b.gl_code === '111102');

    assert.ok(idrBank, 'IDR BCA bank 111101 must be present');
    assert.equal(idrBank.currency, 'IDR');
    assert.equal(idrBank.functional_currency, 'IDR');
    assert.equal(idrBank.native_balance_reconciled, true);
    assert.ok(Math.abs(Number(idrBank.native_balance_difference)) <= 0.01);
    assert.equal(idrBank.latest_statement_date, '2026-11-27');
    assert.equal(idrBank.statement_current_through_as_of, false);

    assert.ok(usdBank, 'USD BCA bank 111102 must be present');
    assert.equal(usdBank.currency, 'USD');
    assert.equal(usdBank.functional_currency, 'IDR');
    assert.equal(usdBank.native_balance_reconciled, true);
    assert.ok(Math.abs(Number(usdBank.native_balance_difference)) <= 0.01);
    assert.notEqual(Number(usdBank.gl_balance_native), Number(usdBank.functional_gl_balance_idr));
    assert.equal(usdBank.latest_statement_date, '2026-09-30');
    assert.equal(usdBank.statement_current_through_as_of, false);

    const ap = recon.accounts_payable_2110;
    assert.ok(Array.isArray(ap.category_breakdown) && ap.category_breakdown.length === 7);
    assert.equal(Number(ap.category_vs_gl_difference), 0);
    assert.equal(Number(ap.categorized_gl_2110), Number(ap.gl_2110));
    assert.equal(Number(ap.unassigned_ap_2110), 0);

    // 2. Marketing classified as admin / GL 6600 and excluded from Sales Profitability
    const { rows: catRows } = await client.query(
      `SELECT ec.category_type, coa.code AS coa_code
       FROM public.expense_categories ec
       JOIN public.chart_of_accounts coa ON coa.id = ec.coa_account_id
       WHERE ec.category_key = 'marketing_advertising'`
    );
    assert.equal(catRows.length, 1);
    assert.equal(catRows[0].category_type, 'admin');
    assert.equal(catRows[0].coa_code, '6600');

    const { rows: lineExpDefRows } = await client.query(
      `SELECT pg_get_functiondef('public.get_sales_profitability_line_expenses(date,date)'::regprocedure) AS def`
    );
    assert.equal(lineExpDefRows[0].def.includes('marketing_advertising'), false);

    const { rows: profRows } = await client.query(
      `SELECT public.get_sales_profitability_summary('2025-01-01'::date, '2026-12-01'::date)->'company' AS c`
    );
    const company = profRows[0].c;
    assert.equal(company.certification_status, 'RECONCILED');
    assert.equal(company.profitability_certified, true);
    assert.equal(Number(company.sales_expenses), 40920179);
    assert.equal(Number(company.unallocated_sales_expenses), 320000);
    assert.equal(company.unallocated_sales_expense_items.length, 1);
    assert.equal(company.unallocated_sales_expense_items[0].reference_number, 'PC-202610-018');

    // 3. Petty Cash 1102, AR 1120, and Balance Sheet tie
    assert.equal(Number(recon.petty_cash_1102.gl_1102), Number(recon.petty_cash_1102.book_balance));
    assert.equal(Number(recon.accounts_receivable_1120.difference), 0);
    assert.equal(Number(recon.balance_sheet.difference), 0);
  } finally {
    await client.end();
  }
});
