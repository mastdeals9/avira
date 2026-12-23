import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import pg from 'pg';

const MIGRATIONS = [
  'supabase/migrations/20261223200000_financial_audit_integrity_controls.sql',
  'supabase/migrations/20261223210000_financial_audit_hardening_complete.sql',
  'supabase/migrations/20261223230000_financial_audit_blocker_fixes.sql',
  'supabase/migrations/20261223234500_financial_audit_final_corrections.sql',
  'supabase/migrations/20261223235500_fix_ap_recon_voucher_allocations.sql',
  'supabase/migrations/20261223235900_ap_recon_exact_2110_classification.sql',
  'supabase/migrations/20261224000500_ap_recon_exclude_fx_gain_loss.sql',
  'supabase/migrations/20261224010000_financial_audit_phases_1_to_8_hardening.sql',
  'supabase/migrations/20261224020000_financial_audit_review_fixes.sql',
];

test('Review-fix migration removes PV FX=1 fallback and checks active users on storage owner policies', () => {
  const sql = readFileSync(MIGRATIONS[8], 'utf8');
  assert.doesNotMatch(sql, /COALESCE\(NULLIF\(pv\.exchange_rate,\s*0\),\s*1\)/i);
  assert.match(sql, /missing_fx_pv_count/);
  assert.match(sql, /sec_select_batch_documents/);
  assert.match(sql, /sec_select_product_documents/);
  assert.match(sql, /sec_select_product_source_documents/);
  assert.match(sql, /COALESCE\(up\.is_active, false\) = true\s+AND \(owner = \(SELECT auth\.uid\(\)\)/);
});

test(
  'DB ROLLBACK (all 9 migrations in order): real role 42501 checks, dated AR/Petty Cash, dup-pay across modules, split payments allowed, storage READ/owner active checks, inventory/tax RPCs',
  { skip: !process.env.SUPABASE_DB_URL && 'SUPABASE_DB_URL not set' },
  async () => {
    const c = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query('BEGIN');
      for (const m of MIGRATIONS) {
        await c.query(readFileSync(m, 'utf8'));
      }

      // 1. Real anon privilege denial on all new RPCs
      for (const sig of [
        'public.get_ar_balance_as_of(date)',
        'public.get_petty_cash_balance_as_of(date)',
        'public.get_independent_ap_subledger_reconciliation()',
        'public.get_inventory_cogs_bridge()',
        'public.get_tax_period_compliance_audit()',
      ]) {
        const anonExec = (await c.query('SELECT has_function_privilege(\'anon\', $1::regprocedure, \'EXECUTE\') AS ok', [sig])).rows[0].ok;
        assert.equal(anonExec, false, `${sig} must NOT be executable by anon`);
      }

      // 2. Real unauthorized user (sales/non-finance) gets 42501 on finance RPCs
      const unauth = (await c.query(`
        SELECT id FROM public.user_profiles up
        WHERE up.is_active = true AND up.role = 'sales'
          AND NOT public.user_has_permission('finance.payables', up.id)
          AND NOT public.user_has_permission('finance.tax', up.id)
        LIMIT 1
      `)).rows[0];
      if (unauth) {
        await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: unauth.id, role: 'authenticated' })]);
        for (const q of [
          "SELECT * FROM public.get_ar_balance_as_of(DATE '2026-12-23')",
          "SELECT * FROM public.get_petty_cash_balance_as_of(DATE '2026-12-23')",
          'SELECT * FROM public.get_independent_ap_subledger_reconciliation()',
          'SELECT * FROM public.get_tax_period_compliance_audit()',
        ]) {
          await c.query('SAVEPOINT sp_role');
          let denied = false;
          try {
            await c.query(q);
          } catch (e) {
            denied = e.code === '42501';
            await c.query('ROLLBACK TO SAVEPOINT sp_role');
          }
          assert.equal(denied, true, `Expected 42501 for unauthorized user on: ${q}`);
        }
      }

      // 3. Real admin user succeeds on all dated & reconciliation RPCs
      const admin = (await c.query("SELECT id FROM public.user_profiles WHERE is_active = true AND role = 'admin' LIMIT 1")).rows[0];
      await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: admin.id, role: 'authenticated' })]);

      const ar = (await c.query("SELECT * FROM public.get_ar_balance_as_of(DATE '2026-12-23')")).rows[0];
      const pc = (await c.query("SELECT * FROM public.get_petty_cash_balance_as_of(DATE '2026-12-23')")).rows[0];
      const ap = (await c.query('SELECT * FROM public.get_independent_ap_subledger_reconciliation()')).rows[0];
      const inv = (await c.query('SELECT * FROM public.get_inventory_cogs_bridge()')).rows[0];
      const tax = (await c.query('SELECT * FROM public.get_tax_period_compliance_audit()')).rows;
      assert.ok(Number(ar.journal_line_count) >= 0);
      assert.ok(Number(pc.journal_line_count) >= 0);
      assert.equal(typeof ap.missing_fx_pv_count, 'string');
      assert.ok(Number(inv.active_batch_count) > 0);
      assert.ok(tax.length > 0);

      // 4. Identity-based duplicate-payment trigger:
      //    - Equal-amount split payments with DISTINCT reference_number MUST SUCCEED
      //    - Duplicate reference_number (expense_payment, tax_payment, bpjs_payment) MUST FAIL with 23505
      const refId = '11111111-1111-4111-8111-111111111111';
      await c.query(
        "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, is_reversed, is_cancelled) VALUES ('JE-DUP-T1', '2026-12-20', 'expense_payment', $1, 'BSL-SPLIT-1', 'Split 1', 500000, 500000, true, false, false)",
        [refId],
      );
      // EQUAL amount (500,000) on SAME date with DIFFERENT allocation reference_number MUST SUCCEED
      await c.query(
        "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, is_reversed, is_cancelled) VALUES ('JE-DUP-T2', '2026-12-20', 'expense_payment', $1, 'BSL-SPLIT-2', 'Split 2', 500000, 500000, true, false, false)",
        [refId],
      );
      // Duplicate transaction identity (same reference_number) MUST FAIL with 23505
      await c.query('SAVEPOINT sp_dup2');
      let blocked = false;
      try {
        await c.query(
          "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, is_reversed, is_cancelled) VALUES ('JE-DUP-T3', '2026-12-20', 'expense_payment', $1, 'BSL-SPLIT-1', 'Exact dup', 500000, 500000, true, false, false)",
          [refId],
        );
      } catch (e) {
        blocked = e.code === '23505';
        await c.query('ROLLBACK TO SAVEPOINT sp_dup2');
      }
      assert.equal(blocked, true, 'Duplicate reference_number payment must raise 23505');

      // tax_payment and bpjs_payment modules MUST also block duplicate transaction identities
      for (const mod of ['tax_payment', 'bpjs_payment']) {
        const modRef = mod === 'tax_payment' ? '22222222-2222-4222-8222-222222222222' : '33333333-3333-4333-8333-333333333333';
        await c.query(
          `INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, is_reversed, is_cancelled) VALUES ($1, '2026-12-20', $2, $3, 'PAY-REF-1', 'Initial', 100000, 100000, true, false, false)`,
          [`JE-${mod}-1`, mod, modRef],
        );
        await c.query('SAVEPOINT sp_mod_dup');
        let modBlocked = false;
        try {
          await c.query(
            `INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, is_reversed, is_cancelled) VALUES ($1, '2026-12-20', $2, $3, 'PAY-REF-1', 'Duplicate', 100000, 100000, true, false, false)`,
            [`JE-${mod}-2`, mod, modRef],
          );
        } catch (e) {
          modBlocked = e.code === '23505';
          await c.query('ROLLBACK TO SAVEPOINT sp_mod_dup');
        }
        assert.equal(modBlocked, true, `${mod} duplicate reference_number must raise 23505`);
      }

      // 5. No broad storage SELECT policies remain on the 3 restricted buckets
      const broadRead = (await c.query(`
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'storage' AND tablename = 'objects' AND cmd = 'SELECT'
          AND (qual ILIKE '%batch-documents%' OR qual ILIKE '%product-documents%' OR qual ILIKE '%product-source-documents%')
          AND NOT qual ILIKE '%is_active%'
      `)).rows;
      assert.equal(broadRead.length, 0, `Unrestricted storage SELECT policies: ${broadRead.map((r) => r.policyname).join(', ')}`);

      // 6. All sec_update_* / sec_delete_* policies enforce is_active=true
      const weakOwnerPols = (await c.query(`
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'storage' AND tablename = 'objects'
          AND policyname LIKE 'sec_%'
          AND cmd IN ('UPDATE', 'DELETE')
          AND NOT qual ILIKE '%is_active%'
      `)).rows;
      assert.equal(weakOwnerPols.length, 0, `Storage owner policies missing is_active: ${weakOwnerPols.map((r) => r.policyname).join(', ')}`);

      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  },
);
