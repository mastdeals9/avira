import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test(
  'Final corrections (ROLLBACK): captures PV/26-26/044 unallocated payment, flags missing FX instead of defaulting to 1, blocks historical_repair vs source_module=payment',
  { skip: !dbUrl && 'SUPABASE_DB_URL not set' },
  async () => {
    const c = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(readFileSync('supabase/migrations/20261223200000_financial_audit_integrity_controls.sql', 'utf8'));
      await c.query(readFileSync('supabase/migrations/20261223210000_financial_audit_hardening_complete.sql', 'utf8'));
      await c.query(readFileSync('supabase/migrations/20261223230000_financial_audit_blocker_fixes.sql', 'utf8'));
      await c.query(readFileSync('supabase/migrations/20261223234500_financial_audit_final_corrections.sql', 'utf8'));

      const admin = (await c.query("SELECT id FROM public.user_profiles WHERE is_active=true AND role='admin' LIMIT 1")).rows[0].id;
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)", [admin]);

      // 1. Live AP recon captures PV/26-26/044 (35,381,250) inside unallocated_supplier_payments_idr
      const recon = (await c.query('SELECT * FROM public.get_independent_ap_subledger_reconciliation()')).rows[0];
      console.log('LIVE AP RECON (FIXED):', recon);
      assert.ok(Number(recon.unallocated_supplier_payments_idr) >= 35381250, 'PV/26-26/044 must be included in unallocated_supplier_payments_idr');

      // 2. Duplicate trigger blocks historical_repair overlapping real source_module='payment'
      const fakeRef = '11111111-2222-3333-4444-555555555555';
      await c.query(
        "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, description, is_posted, is_reversed, is_cancelled) VALUES ('JE-PAY-SYNTH', '2026-12-20', 'payment', $1, 'Synthetic payment', true, false, false)",
        [fakeRef],
      );
      await c.query('SAVEPOINT sp_dup');
      let blocked = false;
      try {
        await c.query(
          "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, description, is_posted, is_reversed, is_cancelled) VALUES ('JE-REP-SYNTH', '2026-12-20', 'historical_repair', $1, 'Duplicate repair', true, false, false)",
          [fakeRef],
        );
      } catch (e) {
        blocked = e.code === '23505';
        await c.query('ROLLBACK TO SAVEPOINT sp_dup');
      }
      assert.equal(blocked, true, 'historical_repair overlapping source_module=payment must be blocked with 23505');

      // 3. Missing FX rate is blocked at DB trigger level (P0001) and live missing_fx_pi_count === 0
      const sup = (await c.query('SELECT id FROM public.suppliers LIMIT 1')).rows[0].id;
      assert.equal(Number(recon.missing_fx_pi_count), 0);
      await c.query('SAVEPOINT sp_nofx');
      let fxBlocked = false;
      try {
        await c.query(
          "INSERT INTO public.purchase_invoices (invoice_number, invoice_date, supplier_id, currency, exchange_rate, total_amount, paid_amount, status) VALUES ('PI-NOFX-TEST', '2026-12-20', $1, 'USD', NULL, 1000, 0, 'unpaid')",
          [sup],
        );
      } catch (e) {
        fxBlocked = e.code === 'P0001';
        await c.query('ROLLBACK TO SAVEPOINT sp_nofx');
      }
      assert.equal(fxBlocked, true, 'Missing FX rate on USD PI must be blocked by post_purchase_invoice_journal()');

      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  },
);
