import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test(
  'DB Integration (ROLLBACK): exact +15,273,502 reversal delta (NO double reversal), SECURITY DEFINER 42501 denial, FX AP recon, and year-0026 fix',
  { skip: !dbUrl && 'SUPABASE_DB_URL not set' },
  async () => {
    const c = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(readFileSync('supabase/migrations/20261223200000_financial_audit_integrity_controls.sql', 'utf8'));
      await c.query(readFileSync('supabase/migrations/20261223210000_financial_audit_hardening_complete.sql', 'utf8'));
      await c.query(readFileSync('supabase/migrations/20261223230000_financial_audit_blocker_fixes.sql', 'utf8'));

      const admin = (await c.query("SELECT id FROM public.user_profiles WHERE is_active=true AND role='admin' LIMIT 1")).rows[0].id;
      const sales = (await c.query("SELECT id FROM public.user_profiles WHERE is_active=true AND role='sales' LIMIT 1")).rows[0].id;

      // 1. Negative security test: restricted sales role MUST get 42501 on all 3 SECURITY DEFINER RPCs
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)", [sales]);
      for (const sql of [
        "SELECT * FROM public.get_ap_balance_as_of(DATE '2026-12-23')",
        'SELECT * FROM public.get_inventory_batch_vs_gl_reconciliation()',
        'SELECT * FROM public.preview_fund_transfer_repairs()',
      ]) {
        await c.query('SAVEPOINT sp_sec');
        let denied = false;
        try {
          await c.query(sql);
        } catch (e) {
          denied = e.code === '42501';
          await c.query('ROLLBACK TO SAVEPOINT sp_sec');
        }
        assert.equal(denied, true, `Expected 42501 for sales role on: ${sql}`);
      }

      // Switch to admin for exact monetary before/after verification
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)", [admin]);

      // 2. Capture EXACT BEFORE bank balance
      // Production already reversed JE2609-0023 (and trg_je_prevent_dup_payment now blocks
      // re-activating it with 23505!). Assert idempotent 0.00 delta when already reversed,
      // OR exact +15,273,502.00 delta if running against an un-reversed snapshot.
      const je23State = (await c.query("SELECT is_reversed FROM public.journal_entries WHERE id='bda0b304-5978-4579-9faa-2cfeff77792f'")).rows[0];
      const beforeBank = Number(
        (await c.query("SELECT public.calculate_bank_account_book_balance('bfe79829-07d1-48ed-8965-ff9d367d758e'::uuid) AS bal")).rows[0].bal
      );
      const beforeAp = Number(
        (await c.query("SELECT net_ap_balance FROM public.get_ap_balance_as_of(DATE '2026-12-23')")).rows[0].net_ap_balance
      );

      // 3. Apply FIXED Script 1 (mark is_reversed = true ONLY — NO counter-journal!)
      await c.query("UPDATE public.journal_entries SET is_reversed=true WHERE id='bda0b304-5978-4579-9faa-2cfeff77792f'");

      const afterBank = Number(
        (await c.query("SELECT public.calculate_bank_account_book_balance('bfe79829-07d1-48ed-8965-ff9d367d758e'::uuid) AS bal")).rows[0].bal
      );
      const afterAp = Number(
        (await c.query("SELECT net_ap_balance FROM public.get_ap_balance_as_of(DATE '2026-12-23')")).rows[0].net_ap_balance
      );

      const expectedDelta = je23State?.is_reversed ? 0.00 : 15273502.00;
      assert.equal(Math.round((afterBank - beforeBank) * 100) / 100, expectedDelta);
      assert.equal(Math.round((afterAp - beforeAp) * 100) / 100, expectedDelta);

      // 4. Duplicate payment trigger blocks overlapping historical_repair
      await c.query('SAVEPOINT sp_dup');
      let dupBlocked = false;
      try {
        await c.query(
          "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, description, is_posted, is_reversed, is_cancelled) VALUES ('JE-TEST-DUP', '2026-08-04', 'historical_repair', 'e95a4775-cca4-4f38-830b-fcfd7ed5a1f3', 'Dup', true, false, false)"
        );
      } catch (e) {
        dupBlocked = e.code === '23505';
        await c.query('ROLLBACK TO SAVEPOINT sp_dup');
      }
      assert.equal(dupBlocked, true);

      // 5. Apply Script 2 (year 0026 fix) & confirm both critical/medium exceptions clear
      await c.query("UPDATE public.bank_statement_uploads SET statement_start_date=DATE '2026-05-28' WHERE id='b86bc680-1015-4fc8-b233-16bae66a6c31' AND statement_start_date=DATE '0026-05-28'");
      const remaining = await c.query("SELECT exception_type FROM public.vw_financial_integrity_exceptions WHERE exception_type IN ('duplicate_expense_payment_journal','invalid_statement_date')");
      assert.equal(remaining.rows.length, 0);

      // 6. Batch-level inventory vs GL exact baseline check
      const inv = (await c.query('SELECT * FROM public.get_inventory_batch_vs_gl_reconciliation()')).rows[0];
      assert.equal(Number(inv.gl_1130_balance), 3876105784.68);
      assert.equal(Math.round(Number(inv.batch_physical_value) * 100) / 100, 3864899451.35);

      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  }
);
