import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import pg from 'pg';

const MIGRATION_PATH = 'supabase/migrations/20261224010000_financial_audit_phases_1_to_8_hardening.sql';

test('signedUrlCache retries %-encoded legacy storage paths with decodeURIComponent', () => {
  const src = readFileSync('src/utils/signedUrlCache.ts', 'utf8');
  assert.match(src, /\/%\[0-9A-Fa-f\]\{2\}\//);
  assert.match(src, /decodeURIComponent\(path\)/);
});

test('Hardening migration drops legacy broad storage DELETE/UPDATE policies, revokes anon SECDEF, and checks is_active on gmail_connections', () => {
  const sql = readFileSync(MIGRATION_PATH, 'utf8');
  assert.match(sql, /DROP POLICY IF EXISTS "Users can delete batch documents" ON storage\.objects;/);
  assert.match(sql, /DROP POLICY IF EXISTS "Users can delete expense documents" ON storage\.objects;/);
  assert.match(sql, /DROP POLICY IF EXISTS "Users can delete product documents" ON storage\.objects;/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon/);
  assert.match(sql, /get_batch_costing_secure/);
  assert.match(sql, /update_batch_customs_duty_and_ndpbm/);
  assert.match(sql, /COALESCE\(up\.is_active, false\) = true/);
  assert.match(sql, /idx_fe_pph_code_id/);
  assert.match(sql, /idx_udl_document_version_id/);
});

test(
  'DB ROLLBACK: hardening migration leaves 0 anon SECDEF RPCs, 0 broad storage write policies, active-user Gmail RLS, and 17 FK indexes',
  { skip: !process.env.SUPABASE_DB_URL && 'SUPABASE_DB_URL not set' },
  async () => {
    const c = new pg.Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(readFileSync(MIGRATION_PATH, 'utf8'));

      const anonSecdef = (await c.query(`
        SELECT p.proname
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
          AND has_function_privilege('anon', p.oid, 'EXECUTE')
      `)).rows;
      assert.equal(anonSecdef.length, 0, `Unexpected anon SECDEF RPCs: ${anonSecdef.map((r) => r.proname).join(', ')}`);

      const broadStor = (await c.query(`
        SELECT policyname
        FROM pg_policies
        WHERE schemaname = 'storage' AND tablename = 'objects'
          AND cmd IN ('DELETE', 'UPDATE')
          AND NOT COALESCE(qual, '') ~* 'owner|role|admin|user_has_permission|user_profiles'
      `)).rows;
      assert.equal(broadStor.length, 0, `Unexpected broad storage write policies: ${broadStor.map((r) => r.policyname).join(', ')}`);

      const gmailPols = (await c.query(`
        SELECT cmd, (COALESCE(qual, '') || COALESCE(with_check, '')) ILIKE '%is_active%' AS checks_active
        FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'gmail_connections'
      `)).rows;
      assert.equal(gmailPols.length, 4);
      assert.ok(gmailPols.every((p) => p.checks_active));

      const idx = (await c.query(`
        SELECT COUNT(*)::int AS cnt FROM pg_indexes
        WHERE schemaname = 'public' AND indexname IN (
          'idx_bsa_created_by','idx_fe_approved_by','idx_fe_fixed_asset_account_id','idx_fe_pph_code_id',
          'idx_fe_sales_order_id','idx_je_cancelled_by','idx_je_replacement_journal_id','idx_pv_adjustment_account_id',
          'idx_pii_receiving_import_container_id','idx_pii_receiving_make_id','idx_pi_fx_rate_id','idx_pi_receiving_approved_by',
          'idx_pi_receiving_submitted_by','idx_tp_bank_account_id','idx_tp_created_by','idx_udl_created_by','idx_udl_document_version_id'
        )
      `)).rows[0].cnt;
      assert.equal(idx, 17);
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  },
);
