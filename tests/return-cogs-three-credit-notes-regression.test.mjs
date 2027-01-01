import test from 'node:test';
import assert from 'node:assert/strict';
import { queryProdReadOnly } from './helpers/localQaDb.mjs';

test('All 3 approved credit notes (CN-26-0001, CN-26-0024, CN-26-0023) reconcile net COGS including adjustments to get_sales_profitability_summary.return_cogs (Rp 0.00 diff)', () => {
  const rows = queryProdReadOnly(`
    SELECT cn.credit_note_number,
           ROUND(COALESCE(SUM(jel.credit - jel.debit) FILTER (
             WHERE je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment') AND coa.code = '5100'
           ), 0), 2) AS net_cogs_reversed
    FROM public.credit_notes cn
    JOIN public.journal_entries je
      ON je.reference_id = cn.id
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE cn.credit_note_number IN ('CN-26-0001', 'CN-26-0024', 'CN-26-0023')
      AND cn.status = 'approved'
    GROUP BY cn.credit_note_number
    ORDER BY cn.credit_note_number
  `, { withFinanceReadClaim: true });

  assert.equal(rows.length, 3, 'All 3 approved credit notes must be present');

  const byCn = Object.fromEntries(rows.map((r) => [r.credit_note_number, Number(r.net_cogs_reversed)]));
  assert.equal(byCn['CN-26-0001'].toFixed(2), '1227102.11', 'CN-26-0001: JE2610-0220 (1,227,102.50) + JE2612-0351 (-0.39)');
  assert.equal(byCn['CN-26-0023'].toFixed(2), '246527.09', 'CN-26-0023: JE2612-0074 (247,090.75) + JE2612-0350 (-563.66)');
  assert.equal(byCn['CN-26-0024'].toFixed(2), '252663.81', 'CN-26-0024: JE2612-0076 (253,300.00) + JE2612-0332 (-636.19)');

  const totalNet = Number((byCn['CN-26-0001'] + byCn['CN-26-0023'] + byCn['CN-26-0024']).toFixed(2));
  assert.equal(totalNet.toFixed(2), '1726293.01', 'Sum of all 3 credit notes must equal 1,726,293.01');

  const [prof] = queryProdReadOnly(
    `SELECT (public.get_sales_profitability_summary('2025-01-01'::date, '2026-12-31'::date)->'company'->>'return_cogs')::numeric AS return_cogs`,
    { withFinanceReadClaim: true },
  );
  assert.equal(Number(prof.return_cogs).toFixed(2), totalNet.toFixed(2), 'Profitability return_cogs must match GL credit note COGS to Rp 0.00');
});
