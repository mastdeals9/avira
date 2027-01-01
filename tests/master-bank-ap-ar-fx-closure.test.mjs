import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createProdReadOnlyClient } from './helpers/localQaDb.mjs';

const migration24 = fs.readFileSync(
  'supabase/migrations_archive/local_only_legacy/20261129240000_master_bank_ap_ar_and_fx_closure.sql',
  'utf8'
);

test('20261129240000 defines unified bank match resolver, 1st FCL FX alignment, and enriched subledger reconciliation', () => {
  assert.match(migration24, /CREATE OR REPLACE FUNCTION public\.resolve_bank_line_matched_entries/);
  assert.match(migration24, /FX-ALIGN-FCL1-20261129/);
  assert.match(migration24, /accounts_receivable_1120/);
  assert.match(migration24, /profit_and_loss/);
  assert.match(migration24, /balance_sheet/);
});

test('live DB (read-only prod): Part 2 bank settlements, Part 4/5 AP/AR, Part 6 1st FCL FX, and Part 7-9 TB/BS/P&L closure', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // 1. All 10 authorized Nov 22-27 BCA IDR lines are confirmed
    const { rows: novLines } = await client.query(`
      SELECT id, matching_status
      FROM public.bank_statement_lines
      WHERE id IN (
        'cc2ce0fe-f75d-476a-aca1-eb14447e6a55',
        '6bf73b00-041c-44cb-840e-d503273caae2',
        '71ad9e89-d0d0-42c4-a6b8-4a68693022e2',
        'c30c9fc7-ad40-4219-a0c1-20a4bdff9ca8',
        '980e7b02-48ff-42ec-9d57-9223e9c13c7d',
        '6c136997-5782-4096-a428-a46fdaf2d976',
        '35f22a70-ca85-4ae1-a578-0bfcd4aec28c',
        '48e92ad5-5a80-488e-90f2-c44c1750e3c8',
        '3e1b86b2-e0ba-4706-9426-9aa05342920a',
        '592ba408-166c-41d3-b26a-884ed0b9a8fa'
      )
    `);
    assert.equal(novLines.length, 10);
    for (const row of novLines) {
      assert.equal(row.matching_status, 'confirmed', `Line ${row.id} must be confirmed`);
    }

    // 2. All 6 AP expenses are paid in full
    const { rows: exps } = await client.query(`
      SELECT voucher_number, settlement_amount, paid_amount
      FROM public.finance_expenses
      WHERE voucher_number IN ('EXP/26/391','EXP/26/392','EXP/26/394','EXP/26/395','EXP/26/396','EXP/26/397')
    `);
    assert.equal(exps.length, 6);
    for (const e of exps) {
      assert.ok(Math.abs(Number(e.settlement_amount) - Number(e.paid_amount)) <= 0.01, `${e.voucher_number} must be fully paid`);
    }

    // 3. All 3 customer invoices reflect exact receipt amounts
    const { rows: invs } = await client.query(`
      SELECT invoice_number, total_amount, paid_amount, payment_status
      FROM public.sales_invoices
      WHERE invoice_number IN ('SAPJ-26-070','SAPJ-26-071','SAPJ-26-049')
      ORDER BY invoice_number
    `);
    assert.equal(invs.length, 3);
    const invMap = Object.fromEntries(invs.map((i) => [i.invoice_number, { paid: Number(i.paid_amount), status: i.payment_status }]));
    assert.ok(invMap['SAPJ-26-049'].paid >= 77895915, 'SAPJ-26-049 must reflect >= 77,895,915 receipt');
    assert.equal(invMap['SAPJ-26-049'].status, 'partial');
    assert.deepEqual(invMap['SAPJ-26-070'], { paid: 2838325.5, status: 'paid' });
    assert.deepEqual(invMap['SAPJ-26-071'], { paid: 49629071, status: 'partial' });

    // 4. 1st 20MT FCL NOV 25 cost layers all link to a valid purchase invoice with positive exchange rate
    const { rows: fxDiv } = await client.query(`
      SELECT COUNT(*)::int AS cnt
      FROM public.purchase_batch_cost_layers pbcl
      JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
      WHERE pbcl.import_container_id = '5f2a79f6-4cd4-4e24-9195-161a6b99cfd5'
        AND (pbcl.exchange_rate IS NULL OR pbcl.exchange_rate <= 0)
    `);
    assert.equal(fxDiv[0].cnt, 0, '1st 20MT FCL must have valid positive FX rates on all layers');

    // 5. Subledger reconciliation closure (as of 2026-11-29)
    const { rows: reconRows } = await client.query(`SELECT public.get_accounting_subledger_reconciliation('2026-11-29'::date) AS r`);
    const r = reconRows[0].r;
    assert.equal(Number(r.trial_balance.difference), 0);
    assert.equal(Number(r.balance_sheet.difference), 0);
    assert.equal(Number(r.accounts_payable_2110.category_vs_gl_difference), 0);
    assert.ok(Number(r.accounts_receivable_1120.si_open_ar) >= 0);
    assert.ok(Number(r.accounts_payable_2110.exp_unpaid_idr) >= 0);
  } finally {
    await client.end();
  }
});
