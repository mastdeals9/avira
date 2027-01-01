import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

test('Phase 2A (read-only prod): full costing dry-run report, missing in-transit layers, locked batches & FX impact preview', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // 1. Full dry-run report & in-transit layers
    const { rows: [dryRow] } = await client.query(`SELECT public.get_full_costing_dry_run_report() AS r`);
    const dry = dryRow.r;
    assert.ok(dry.purchase_invoices_total >= 31);
    assert.ok(dry.batches_total >= 86);
    assert.ok(dry.batches_with_layers >= 67);
    for (const ml of dry.missing_cost_layers) {
      assert.equal(Number(ml.received_qty), 0);
      assert.equal(Number(ml.current_stock), 0);
      assert.match(ml.status_reason, /Pending receiving allocation/);
    }
    assert.ok(dry.locked_batches.total_locked >= 43);

    // 2. FX registry provenance & preview_fx_rate_correction_impact
    assert.ok(dry.fx_rates_historical_recorded >= 13);

    const { rows: [impact] } = await client.query(`
      SELECT public.preview_fx_rate_correction_impact('USD', '2025-11-01', 16800) AS imp
    `);
    assert.ok(impact.imp.affected_pi_count >= 0);
  } finally {
    await client.end();
  }
});

test('Phase 2B (local QA rolled back): FX approval security, locked-batch recalculation, trigger propagation & residual RLS', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [adminUser] } = await client.query(`
      SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
    `);
    assert.ok(adminUser);

    // Missing approved_by on approved FX rate fails
    await client.query('SAVEPOINT sp_fx1');
    await assert.rejects(
      () => client.query(`
        INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status)
        VALUES ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16200, 'approved')
      `),
      /approved_by and approved_at/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_fx1');

    // Approved FX rate logs to fx_exchange_rate_audit_log
    const { rows: [fxRow] } = await client.query(`
      INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate, approval_status, approved_by, approved_at)
      VALUES ('USD', 'IDR', '2026-11-29', 'BCA_SELL', 16200, 'approved', $1, now())
      RETURNING id
    `, [adminUser.id]);
    const { rows: [auditCnt] } = await client.query(`
      SELECT COUNT(*)::int AS cnt FROM public.fx_exchange_rate_audit_log WHERE fx_rate_id = $1
    `, [fxRow.id]);
    assert.equal(auditCnt.cnt, 1);

    // New non-IDR PI with NULL rate and no approved rate on 2099-01-01 blocks posting
    const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);
    await client.query('SAVEPOINT sp_pi_block');
    await assert.rejects(
      () => client.query(`
        INSERT INTO public.purchase_invoices (invoice_number, supplier_id, invoice_date, currency, exchange_rate, subtotal, tax_amount, total_amount, status, created_by)
        VALUES ('PI-TEST-BLOCK', $1, '2099-01-01', 'EUR', NULL, 100, 0, 100, 'unpaid', $2)
      `, [sup.id, adminUser.id]),
      /Missing approved.*FX rate|valid positive transaction-date exchange rate/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_pi_block');

    // Lock seeded batch with PBCL and verify recalculate_locked_batch_with_authorization preserves cost_locked=true
    const { rows: [target] } = await client.query(`
      SELECT b.id AS batch_id, l.id AS layer_id
      FROM public.batches b
      JOIN public.purchase_batch_cost_layers l ON l.batch_id = b.id
      LIMIT 1
    `);
    assert.ok(target, 'Local QA must have a seeded batch with cost layer');
    await client.query(`UPDATE public.batches SET cost_locked = true WHERE id = $1`, [target.batch_id]);

    await client.query(`
      UPDATE public.purchase_batch_cost_layers
      SET final_functional_unit_cost = final_functional_unit_cost + 50
      WHERE id = $1
    `, [target.layer_id]);

    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: adminUser.id, role: 'authenticated' })]);
    const { rows: [recalcRes] } = await client.query(`
      SELECT public.recalculate_locked_batch_with_authorization($1, 'Authorized test audit recalculation') AS res
    `, [target.batch_id]);
    assert.equal(recalcRes.res.success, true);
    assert.equal(recalcRes.res.preserved_cost_locked, true);
    const { rows: [bAfter] } = await client.query(`SELECT cost_locked FROM public.batches WHERE id = $1`, [target.batch_id]);
    assert.equal(bAfter.cost_locked, true);

    // Residual scope & auth guards
    const fakeUserId = '00000000-0000-0000-0000-000000000099';
    await client.query('SAVEPOINT sp_auth_fail');
    await client.query(`SELECT set_config('role', 'authenticated', true)`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: fakeUserId, role: 'authenticated' })]);
    await assert.rejects(
      () => client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
        VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 'JE2611-0509', 1.63, 'Unauthorized test', $1)
      `, [fakeUserId]),
      /row-level security|not authorized|permission denied/i
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_auth_fail');

    await client.query('SAVEPOINT sp_scope_1130');
    await assert.rejects(
      () => client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, residual_amount, reason, approved_by)
        VALUES ('gl_1130_inventory', NULL, NULL, 2.359, 'Global 1130', $1)
      `, [adminUser.id]),
      /uncontrolled global offsets forbidden/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_scope_1130');

    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
