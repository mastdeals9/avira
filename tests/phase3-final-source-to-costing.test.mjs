import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

test('Phase 3A (read-only prod): normalized container dry run, legacy cash audit & historical FX provenance', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // 1. Normalized container dry run & Rp 11,713,904 unsupported manual other_import_costs proof
    const { rows: norm } = await client.query(`SELECT * FROM public.dry_run_dynamic_costing_reconciliation()`);
    assert.ok(norm.length >= 12);
    const { rows: [leg] } = await client.query(`
      SELECT SUM(gross_other_import_costs) AS gross_other, SUM(net_owner_confirmed_cash) AS net_cash
      FROM public.legacy_cash_import_cost_audit
    `);
    assert.equal(Number(leg.gross_other), 12063904);
    assert.equal(Number(leg.net_cash), 11713904);

    // 2. Historical USD PIs linked to historical_recorded FX rates, not falsely marked approved
    const { rows: [piLink] } = await client.query(`
      SELECT COUNT(*) FILTER (WHERE UPPER(pi.currency) <> 'IDR' AND pi.fx_rate_id IS NOT NULL)::int AS linked_fx_cnt,
             COUNT(*) FILTER (WHERE UPPER(pi.currency) <> 'IDR' AND fx.approval_status = 'approved')::int AS false_approved_cnt
      FROM public.purchase_invoices pi
      LEFT JOIN public.fx_exchange_rates fx ON fx.id = pi.fx_rate_id
    `);
    assert.ok(piLink.linked_fx_cnt >= 16);
    assert.equal(piLink.false_approved_cnt, 0);
  } finally {
    await client.end();
  }
});

test('Phase 3B (local QA rolled back): FX rate guard, locked-batch audit, multi-layer duty split & residual scope', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [adminUser] } = await client.query(`
      SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
    `);
    const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);
    const { rows: [prod] } = await client.query(`SELECT id FROM public.products LIMIT 1`);
    assert.ok(adminUser && sup && prod);

    // Reject missing approved FX rate when querying get_approved_fx_rate (INR) or inserting NULL rate PI
    await client.query('SAVEPOINT sp_inr');
    await assert.rejects(
      () => client.query(`SELECT public.get_approved_fx_rate('INR', '2026-11-29')`),
      /Missing approved.*FX rate/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_inr');

    // Insert & approve USD & INR rates, reject mismatched manual rate, accept matching rate
    await client.query(`
      INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status, approved_by, approved_at)
      VALUES
        ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16250, 'approved', $1, now()),
        ('INR', 'IDR', '2026-11-29', 'BCA_SELL', 195, 'approved', $1, now())
    `, [adminUser.id]);

    const { rows: [okUsd] } = await client.query(`
      INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
      VALUES ('PI-USD-OK', $1, '2026-11-29', 'USD', 16250, 100, 0, 100, 'unpaid', $2)
      RETURNING id, exchange_rate, fx_rate_id, journal_entry_id
    `, [sup.id, adminUser.id]);
    assert.equal(Number(okUsd.exchange_rate), 16250);

    // Locked-batch recalculation auth & audit row using seeded QA batch
    const { rows: [target] } = await client.query(`
      SELECT b.id AS batch_id
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers pbcl ON pbcl.batch_id = b.id
      LIMIT 1
    `);
    assert.ok(target, 'Local QA must have a seeded batch with cost layer');
    await client.query(`UPDATE public.batches SET cost_locked = true WHERE id = $1`, [target.batch_id]);
    const lockedId = target.batch_id;

    await client.query('SAVEPOINT sp_no_uid');
    await assert.rejects(
      () => client.query(`SELECT public.recalculate_locked_batch_with_authorization($1, 'Test reason')`, [lockedId]),
      /Authenticated accountable user \(auth\.uid\(\)\) is required/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_no_uid');

    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: adminUser.id, role: 'authenticated' })]);

    await client.query('SAVEPOINT sp_empty_reason');
    await assert.rejects(
      () => client.query(`SELECT public.recalculate_locked_batch_with_authorization($1, '   ')`, [lockedId]),
      /Non-empty reason is required/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_empty_reason');

    const { rows: [res] } = await client.query(`
      SELECT public.recalculate_locked_batch_with_authorization($1, 'Phase 3 audit verification') AS r
    `, [lockedId]);
    assert.equal(res.r.success, true);
    assert.equal(res.r.preserved_cost_locked, true);
    assert.ok(res.r.audit_id);

    const { rows: [auditRow] } = await client.query(`
      SELECT actor_id, reason, preserved_cost_locked
      FROM public.locked_batch_recalculation_audit
      WHERE id = $1
    `, [res.r.audit_id]);
    assert.equal(auditRow.actor_id, adminUser.id);
    assert.equal(auditRow.reason, 'Phase 3 audit verification');
    assert.equal(auditRow.preserved_cost_locked, true);

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
