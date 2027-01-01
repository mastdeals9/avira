import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

const migrationSql = fs.readFileSync(
  'supabase/migrations/20261129140000_dynamic_costing_engine_unification.sql',
  'utf8'
).replace(/--.*$/gm, '');

const payablesSrc = fs.readFileSync('src/components/finance/PayablesManager.tsx', 'utf8');

test('20261129140000 removes hard-coded batch numbers and 2026-11-27 historical blocks', () => {
  assert.doesNotMatch(migrationSql, /4002\/1101\/25\/A-0512B/);
  assert.doesNotMatch(migrationSql, /4001\/1101\/25\/A-4276/);
  assert.doesNotMatch(migrationSql, /app\.approved_historical_batch_id/);
  assert.match(migrationSql, /get_approved_fx_rate/);
  assert.match(migrationSql, /get_financial_pnl_and_fx_reconciliation/);
  assert.match(migrationSql, /trg_enforce_residual_approval_security/);
  assert.match(migrationSql, /dry_run_dynamic_costing_reconciliation/);
  assert.doesNotMatch(payablesSrc, /Number\(invoice\.exchange_rate\)\s*\|\|\s*1/);
  assert.doesNotMatch(payablesSrc, /Number\(i\.exchange_rate\)\s*\|\|\s*1/);
});

test('live DB (read-only prod): dry run covers containers and P&L/FX reconciliation ties to GL', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // 1. Dry run covers all containers (>= 12)
    const { rows: dryRun } = await client.query(`SELECT * FROM public.dry_run_dynamic_costing_reconciliation()`);
    assert.ok(dryRun.length >= 12);
    const hm = dryRun.find(r => r.container_ref.includes('HM000004'));
    assert.ok(hm);
    assert.ok(Number(hm.shared_eligible_pool) > 0);

    // 2. FX rate registry: IDR = 1
    const { rows: idrRate } = await client.query(`SELECT public.get_approved_fx_rate('IDR', '2026-11-28') AS r`);
    assert.equal(Number(idrRate[0].r), 1);

    // 3. Full P&L & FX reconciliation ties to GL
    const { rows: pnlRows } = await client.query(`
      SELECT public.get_financial_pnl_and_fx_reconciliation('2025-01-01', '2026-11-30') AS p
    `);
    const p = pnlRows[0].p;
    assert.equal(Number(p.fx_gain_4930_gl), 21993637.20);
    assert.equal(Number(p.fx_loss_7300_gl), 266131622.20);
    assert.equal(Number(p.net_fx_gl), -244137985.00);
    assert.equal(Number(p.posted_fx_revaluations_total), -106796488.20);
    const computedNet =
      Number(p.sales_revenue_gl) -
      Number(p.cogs_5100_gl) -
      Number(p.other_cost_of_sales_5xxx_gl) -
      Number(p.operating_expenses_6xxx_gl) +
      Number(p.fx_gain_4930_gl) -
      Number(p.fx_loss_7300_gl) -
      Number(p.other_expenses_7xxx_gl);
    assert.equal(Number(computedNet.toFixed(2)), Number(p.gl_net_income));
  } finally {
    await client.end();
  }
});

test('local QA (rolled back): FX rate approval, container reallocation & residual approval security enforcement', async () => {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [approver] } = await client.query(`
      SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'accounts', 'auditor_ca') LIMIT 1
    `);
    assert.ok(approver);

    await client.query('SAVEPOINT sp_missing_fx');
    await assert.rejects(
      () => client.query(`SELECT public.get_approved_fx_rate('USD', '2026-11-28')`),
      /Missing approved BCA_SELL FX rate/
    );
    await client.query('ROLLBACK TO SAVEPOINT sp_missing_fx');

    await client.query(`
      INSERT INTO public.fx_exchange_rates (from_currency, to_currency, effective_date, rate_type, rate_source, rate, approval_status, approved_by, approved_at)
      VALUES ('USD', 'IDR', '2026-11-28', 'BCA_SELL', 'BCA USD SELL', 16250.00, 'approved', $1, now())
    `, [approver.id]);
    const { rows: usdRate } = await client.query(`SELECT public.get_approved_fx_rate('USD', '2026-11-28') AS r`);
    assert.equal(Number(usdRate[0].r), 16250);

    const expectReject = async (fn, regex) => {
      await client.query('SAVEPOINT sp_sec');
      try {
        await assert.rejects(fn, regex);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT sp_sec');
      }
    };

    await expectReject(
      () => client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, residual_amount, reason)
        VALUES ('gl_5100_cogs', '2025-01-01', '2026-11-28', 1.63, 'test')
      `),
      /approved_by|null value/i
    );
    await expectReject(
      () => client.query(`
        INSERT INTO public.reconciliation_residual_approvals (reconciliation_type, period_start, period_end, residual_amount, reason, approved_by)
        VALUES ('gl_5100_cogs', NULL, NULL, 1.63, 'test', $1)
      `, [approver.id]),
      /global offsets are forbidden/
    );
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
});
