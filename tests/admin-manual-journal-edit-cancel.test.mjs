import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';

const { Client } = pg;
const TEST_DIR = '/tmp/anzen_disposable_journal_admin_pg';
const TEST_PORT = 54396;

function runCmd(cmd) {
  return execSync(cmd, { stdio: 'pipe' }).toString();
}

test('15. UI wiring: JournalEntryViewerEnhanced and GeneralJournalEntry enable Admin posted manual journal Edit & Cancel with reason modal', () => {
  const viewerSrc = readFileSync(resolve('src/components/finance/JournalEntryViewerEnhanced.tsx'), 'utf8');
  const generalSrc = readFileSync(resolve('src/components/finance/GeneralJournalEntry.tsx'), 'utf8');

  for (const src of [viewerSrc, generalSrc]) {
    assert.match(src, /const isAdmin = profile\?\.role === 'admin';/);
    assert.match(src, /admin_reopen_manual_journal_for_edit/);
    assert.match(src, /admin_cancel_manual_journal/);
    assert.match(src, /admin_delete_draft_manual_journal/);
    assert.match(src, /Only Admin can edit posted manual journals/);
    assert.match(src, /Only Admin can cancel posted manual journals/);
  }
  assert.match(viewerSrc, /voucher\.source_module === 'manual'/);
  assert.match(generalSrc, /loadEntryIntoEditor/);
});

test('1-14. Disposable PostgreSQL: Admin draft edit/delete, posted reopen/edit/repost, cancel, closed-period lock, non-admin block, system-journal protection, GL/Trial Balance', async () => {
  if (existsSync(TEST_DIR)) {
    try {
      runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} stop -m immediate`);
    } catch (_) {}
    rmSync(TEST_DIR, { recursive: true, force: true });
  }

  runCmd(`/usr/local/bin/initdb -D ${TEST_DIR} --no-locale -E UTF8`);
  runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} -o "-p ${TEST_PORT}" -l ${TEST_DIR}/logfile start`);

  const client = new Client({
    host: 'localhost',
    port: TEST_PORT,
    user: process.env.USER || 'postgres',
    database: 'postgres',
  });
  await client.connect();

  try {
    const migrationSql = readFileSync(
      resolve('supabase/migrations/20261214150000_admin_manual_journal_edit_cancel.sql'),
      'utf8'
    );

    await client.query(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS private;

      CREATE TABLE auth.users (
        id uuid PRIMARY KEY,
        email text
      );

      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
        SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), 'authenticated');
      $$;

      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;

      CREATE TABLE public.user_profiles (
        id uuid PRIMARY KEY,
        role text NOT NULL,
        is_active boolean DEFAULT true
      );

      CREATE TABLE public.accounting_periods (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        fiscal_year int NOT NULL,
        period_month int NOT NULL,
        start_date date NOT NULL,
        end_date date NOT NULL,
        status text NOT NULL DEFAULT 'open'
      );

      CREATE TABLE public.journal_entries (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        entry_number text NOT NULL,
        entry_date date NOT NULL,
        description text,
        source_module text NOT NULL DEFAULT 'manual',
        total_debit numeric(18,2) NOT NULL DEFAULT 0,
        total_credit numeric(18,2) NOT NULL DEFAULT 0,
        is_posted boolean NOT NULL DEFAULT false,
        is_reversed boolean NOT NULL DEFAULT false,
        is_cancelled boolean NOT NULL DEFAULT false,
        posted_by uuid,
        posted_at timestamptz,
        created_by uuid,
        created_at timestamptz DEFAULT now(),
        transaction_currency text DEFAULT 'IDR',
        functional_currency text DEFAULT 'IDR',
        exchange_rate numeric DEFAULT 1,
        amounts_are_functional boolean DEFAULT true,
        cancellation_group_id uuid,
        cancelled_at timestamptz,
        cancelled_by uuid,
        cancellation_reason text
      );

      CREATE TABLE public.journal_entry_lines (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        journal_entry_id uuid NOT NULL REFERENCES public.journal_entries(id),
        line_number int NOT NULL,
        account_id uuid NOT NULL,
        description text,
        debit numeric(18,2) NOT NULL DEFAULT 0,
        credit numeric(18,2) NOT NULL DEFAULT 0,
        transaction_currency text DEFAULT 'IDR',
        transaction_debit numeric(18,2) DEFAULT 0,
        transaction_credit numeric(18,2) DEFAULT 0,
        functional_currency text DEFAULT 'IDR',
        exchange_rate numeric DEFAULT 1
      );

      CREATE TABLE public.bank_statement_lines (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        matched_entry_id uuid
      );

      CREATE TABLE public.bank_statement_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        journal_entry_id uuid
      );

      CREATE TABLE public.audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid,
        user_email text,
        table_name text NOT NULL,
        action_type text NOT NULL,
        record_id uuid,
        old_values jsonb,
        new_values jsonb,
        changed_fields text[],
        created_at timestamptz DEFAULT now()
      );

      CREATE OR REPLACE FUNCTION public._sec_check_finance_role() RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        IF auth.role() = 'service_role' THEN RETURN; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM public.user_profiles
          WHERE id = auth.uid() AND is_active = true AND role IN ('admin', 'accounts')
        ) THEN
          RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
        END IF;
      END;
      $$;

      CREATE SEQUENCE public.je_seq START 1;
      CREATE OR REPLACE FUNCTION public.generate_journal_entry_number() RETURNS text LANGUAGE sql AS $$
        SELECT 'JE-TEST-' || LPAD(nextval('public.je_seq')::text, 4, '0');
      $$;
    `);

    await client.query(migrationSql);

    await client.query(`
      CREATE OR REPLACE FUNCTION public.save_finance_journal(
        p_entry_id uuid DEFAULT NULL::uuid,
        p_entry_date date DEFAULT CURRENT_DATE,
        p_description text DEFAULT NULL::text,
        p_lines jsonb DEFAULT '[]'::jsonb,
        p_transaction_currency text DEFAULT 'IDR'::text,
        p_exchange_rate numeric DEFAULT 1
      ) RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
        SELECT private.save_finance_journal_impl_170852($1, $2, $3, $4, $5, $6);
      $$;
    `);

    const adminId = '11111111-1111-1111-1111-111111111111';
    const accountsId = '11111111-1111-1111-1111-111111111112';
    const acc1 = '22222222-2222-2222-2222-222222222221';
    const acc2 = '22222222-2222-2222-2222-222222222222';
    const sysJeId = '33333333-3333-3333-3333-333333333331';
    const draftJeId = '33333333-3333-3333-3333-333333333332';
    const closedJeId = '33333333-3333-3333-3333-333333333333';

    await client.query(`
      INSERT INTO auth.users (id, email) VALUES
        ('${adminId}', 'admin@avira.co.id'),
        ('${accountsId}', 'accounts@avira.co.id');
      INSERT INTO public.user_profiles (id, role, is_active) VALUES
        ('${adminId}', 'admin', true),
        ('${accountsId}', 'accounts', true);
      INSERT INTO public.accounting_periods (fiscal_year, period_month, start_date, end_date, status) VALUES
        (2026, 11, '2026-11-01', '2026-11-30', 'closed'),
        (2026, 12, '2026-12-01', '2026-12-31', 'open');

      INSERT INTO public.journal_entries (id, entry_number, entry_date, description, source_module, total_debit, total_credit, is_posted, created_by) VALUES
        ('${sysJeId}', 'JE-SYS-001', '2026-12-05', 'System expense', 'expenses', 500000, 500000, true, '${accountsId}'),
        ('${draftJeId}', 'JE-DRAFT-001', '2026-12-05', 'Draft manual', 'manual', 100000, 100000, false, '${adminId}'),
        ('${closedJeId}', 'JE-CLOSED-001', '2026-11-15', 'Closed period manual', 'manual', 200000, 200000, true, '${adminId}');

      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit) VALUES
        ('${draftJeId}', 1, '${acc1}', 100000, 0),
        ('${draftJeId}', 2, '${acc2}', 0, 100000);
    `);

    const linesJson = (amt) =>
      JSON.stringify([
        { account_id: acc1, description: 'Dr line', debit: amt, credit: 0 },
        { account_id: acc2, description: 'Cr line', debit: 0, credit: amt },
      ]);

    // Impersonate Admin
    await client.query(`SELECT set_config('request.jwt.claim.sub', '${adminId}', false);`);
    await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false);`);

    // 1. Admin edits an existing draft journal -> updates & posts
    await client.query(
      `SELECT public.save_finance_journal('${draftJeId}', '2026-12-06', 'Edited draft', $1::jsonb, 'IDR', 1)`,
      [linesJson(150000)]
    );
    const afterDraftEdit = await client.query(`SELECT is_posted, total_debit, total_credit FROM public.journal_entries WHERE id = '${draftJeId}'`);
    assert.equal(afterDraftEdit.rows[0].is_posted, true);
    assert.equal(Number(afterDraftEdit.rows[0].total_debit), 150000);

    // 2. Admin deletes an unposted draft journal
    const draftToDeleteRes = await client.query(`
      INSERT INTO public.journal_entries (entry_number, entry_date, description, source_module, total_debit, total_credit, is_posted, created_by)
      VALUES ('JE-DRAFT-DEL', '2026-12-06', 'To delete', 'manual', 50000, 50000, false, '${adminId}')
      RETURNING id;
    `);
    const draftToDeleteId = draftToDeleteRes.rows[0].id;
    await client.query(`SELECT public.admin_delete_draft_manual_journal('${draftToDeleteId}')`);
    const deletedCheck = await client.query(`SELECT count(*)::int AS c FROM public.journal_entries WHERE id = '${draftToDeleteId}'`);
    assert.equal(deletedCheck.rows[0].c, 0);

    // 3 & 13 & 14. Admin reopens posted manual journal in open period, edits, reposts -> no duplicate GL rows, Trial Balance exact
    await client.query(`SELECT public.admin_reopen_manual_journal_for_edit('${draftJeId}', 'Fix debit/credit amount')`);
    const reopenedRow = await client.query(`SELECT is_posted FROM public.journal_entries WHERE id = '${draftJeId}'`);
    assert.equal(reopenedRow.rows[0].is_posted, false);

    // 10. Debit/credit imbalance rejected
    await assert.rejects(
      client.query(
        `SELECT public.save_finance_journal('${draftJeId}', '2026-12-06', 'Unbalanced', $1::jsonb, 'IDR', 1)`,
        [JSON.stringify([{ account_id: acc1, debit: 100, credit: 0 }, { account_id: acc2, debit: 0, credit: 50 }])]
      ),
      /balanced/i
    );

    await client.query(
      `SELECT public.save_finance_journal('${draftJeId}', '2026-12-07', 'Corrected posted', $1::jsonb, 'IDR', 1)`,
      [linesJson(250000)]
    );
    const glCount = await client.query(`SELECT count(*)::int AS c FROM public.journal_entries WHERE id = '${draftJeId}' AND is_posted = true`);
    assert.equal(glCount.rows[0].c, 1);

    const tb = await client.query(`
      SELECT COALESCE(SUM(l.debit), 0)::numeric AS dr, COALESCE(SUM(l.credit), 0)::numeric AS cr
      FROM public.journal_entry_lines l
      JOIN public.journal_entries je ON je.id = l.journal_entry_id
      WHERE je.is_posted = true AND je.is_reversed = false AND je.is_cancelled = false
    `);
    assert.equal(Number(tb.rows[0].dr), 250000);
    assert.equal(Number(tb.rows[0].cr), 250000);

    // 4 & 11. Admin cancels posted manual journal; cannot cancel twice
    await client.query(`SELECT public.admin_cancel_manual_journal('${draftJeId}', 'Duplicate entry')`);
    const cancelledRow = await client.query(`SELECT is_posted, is_cancelled, cancellation_reason FROM public.journal_entries WHERE id = '${draftJeId}'`);
    assert.equal(cancelledRow.rows[0].is_posted, false);
    assert.equal(cancelledRow.rows[0].is_cancelled, true);
    assert.equal(cancelledRow.rows[0].cancellation_reason, 'Duplicate entry');

    await assert.rejects(
      client.query(`SELECT public.admin_cancel_manual_journal('${draftJeId}', 'Retry cancel')`),
      /already cancelled/i
    );

    // 5 & 6. Closed period blocks edit & cancel
    await assert.rejects(
      client.query(`SELECT public.admin_reopen_manual_journal_for_edit('${closedJeId}', 'Closed edit')`),
      /closed and locked/i
    );
    await assert.rejects(
      client.query(`SELECT public.admin_cancel_manual_journal('${closedJeId}', 'Closed cancel')`),
      /closed and locked/i
    );

    // 9. System-generated journal protected
    await assert.rejects(
      client.query(`SELECT public.admin_reopen_manual_journal_for_edit('${sysJeId}', 'Try sys')`),
      /System-generated journal/i
    );
    await assert.rejects(
      client.query(`SELECT public.admin_cancel_manual_journal('${sysJeId}', 'Try sys')`),
      /System-generated journal/i
    );

    // 7 & 8. Non-admin cannot reopen or cancel posted manual journal
    await client.query(`SELECT set_config('request.jwt.claim.sub', '${accountsId}', false);`);
    await assert.rejects(
      client.query(`SELECT public.admin_reopen_manual_journal_for_edit('${closedJeId}', 'Non-admin')`),
      /Admin privileges required/i
    );
    await assert.rejects(
      client.query(`SELECT public.admin_cancel_manual_journal('${closedJeId}', 'Non-admin')`),
      /Admin privileges required/i
    );

    // 12. Audit history intact
    const audits = await client.query(`SELECT action_type FROM public.audit_logs ORDER BY created_at`);
    assert.deepEqual(
      audits.rows.map((r) => r.action_type),
      ['UPDATE', 'DELETE_DRAFT', 'ADMIN_REOPEN_FOR_EDIT', 'UPDATE', 'ADMIN_CANCEL']
    );
  } finally {
    await client.end().catch(() => {});
    try {
      runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} stop -m immediate`);
    } catch (_) {}
    rmSync(TEST_DIR, { recursive: true, force: true });
  }
});
