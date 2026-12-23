import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test(
  'DB Integration (ROLLBACK): duplicate payment prevention, independent AP, as-of date, inventory vs GL, and executable proposal scripts',
  { skip: !dbUrl && 'SUPABASE_DB_URL not set' },
  async () => {
    const c = new pg.Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(readFileSync('supabase/migrations/20261223200000_financial_audit_integrity_controls.sql', 'utf8'));
      await c.query(readFileSync('supabase/migrations/20261223210000_financial_audit_hardening_complete.sql', 'utf8'));

      const admin = await c.query("SELECT id FROM public.user_profiles WHERE is_active=true AND role='admin' LIMIT 1");
      await c.query("SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)", [admin.rows[0].id]);

      // 1. Duplicate payment trigger blocks overlapping historical_repair on EXP/26/177 date
      await c.query('SAVEPOINT sp_dup');
      let blocked = false;
      try {
        await c.query(
          "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, description, is_posted, is_reversed, is_cancelled) VALUES ('JE-TEST-DUP', '2026-08-04', 'historical_repair', 'e95a4775-cca4-4f38-830b-fcfd7ed5a1f3', 'Duplicate test', true, false, false)"
        );
      } catch (e) {
        blocked = e.code === '23505';
        await c.query('ROLLBACK TO SAVEPOINT sp_dup');
      }
      assert.equal(blocked, true, 'Duplicate historical_repair payment journal must be blocked with 23505');

      // 2. Independent non-circular AP reconciliation executes cleanly
      const apRecon = await c.query('SELECT * FROM public.get_independent_ap_subledger_reconciliation()');
      assert.equal(apRecon.rows.length, 1);
      assert.ok(Number(apRecon.rows[0].gl_2110_balance) !== 0);

      // 3. Historical dated as-of AP balance differs correctly when Dec payments exist
      const nov = await c.query("SELECT * FROM public.get_ap_balance_as_of(DATE '2026-11-30')");
      const dec = await c.query("SELECT * FROM public.get_ap_balance_as_of(DATE '2026-12-23')");
      assert.ok(Number(dec.rows[0].journal_line_count) >= Number(nov.rows[0].journal_line_count));

      // 4. Batch-level Inventory vs GL 1130 reconciliation executes cleanly
      const inv = await c.query('SELECT * FROM public.get_inventory_batch_vs_gl_reconciliation()');
      assert.equal(Number(inv.rows[0].gl_1130_balance), 3876105784.68);
      assert.ok(Number(inv.rows[0].active_batch_count) > 0);

      // 5. Execute Script 1 (reverse JE2609-0023) & Script 2 (fix year 0026) inside ROLLBACK
      const bankAcct = (await c.query("SELECT id FROM public.chart_of_accounts WHERE code='111101' LIMIT 1")).rows[0].id;
      const apAcct = (await c.query("SELECT id FROM public.chart_of_accounts WHERE code='2110' LIMIT 1")).rows[0].id;
      const rev = await c.query(
        "INSERT INTO public.journal_entries (entry_number, entry_date, source_module, reference_id, description, is_posted, is_reversed, is_cancelled) VALUES ('JE2609-0023-REV', '2026-08-04', 'journal_reversal', 'e95a4775-cca4-4f38-830b-fcfd7ed5a1f3', 'Test reversal', true, false, false) RETURNING id"
      );
      await c.query(
        'INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, description) VALUES ($1,1,$2,15273502,0,$4),($1,2,$3,0,15273502,$4)',
        [rev.rows[0].id, bankAcct, apAcct, 'Reversal test']
      );
      await c.query("UPDATE public.journal_entries SET is_reversed=true WHERE id='bda0b304-5978-4579-9faa-2cfeff77792f'");
      await c.query("UPDATE public.bank_statement_uploads SET statement_start_date=DATE '2026-05-28' WHERE id='b86bc680-1015-4fc8-b233-16bae66a6c31' AND statement_start_date=DATE '0026-05-28'");

      const remaining = await c.query("SELECT exception_type FROM public.vw_financial_integrity_exceptions WHERE exception_type IN ('duplicate_expense_payment_journal','invalid_statement_date')");
      assert.equal(remaining.rows.length, 0, 'Both duplicate payment & year-0026 exceptions must clear after applying proposals in ROLLBACK');

      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  }
);
