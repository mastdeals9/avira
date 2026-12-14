import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, rmSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';

const { Client } = pg;
const TEST_DIR = '/tmp/anzen_disposable_pph_alloc_reassign_pg';
const TEST_PORT = 54398;

function runCmd(cmd) {
  return execSync(cmd, { stdio: 'pipe' }).toString();
}

test('1. PphRegisterPanel preserves separate expense_id & allocation_id and never sends concatenated IDs to RPCs', () => {
  const panelSrc = readFileSync(resolve('src/components/finance/tax/PphRegisterPanel.tsx'), 'utf8');

  assert.match(panelSrc, /expense_id:\s*string;/);
  assert.match(panelSrc, /allocation_id\?:\s*string \| null;/);
  assert.match(panelSrc, /id:\s*`\$\{r\.id\}_\$\{alloc\.id\}`/);
  assert.match(panelSrc, /expense_id:\s*r\.id,\s*allocation_id:\s*alloc\.id/);
  assert.match(panelSrc, /if \(line\.allocation_id\) \{\s*const \{ error \} = await supabase\.rpc\('reassign_tax_allocation_period'/);
  assert.match(panelSrc, /p_allocation_id:\s*line\.allocation_id/);
  assert.match(panelSrc, /supabase\.rpc\('reassign_tax_document_period',\s*\{\s*p_source:\s*'finance_expense_pph',\s*p_document_id:\s*line\.expense_id/);
  assert.doesNotMatch(panelSrc, /p_document_id:\s*line\.id/);
  assert.match(panelSrc, /Tax period is locked \(filed or closed\)/);
});

test('2-5. Disposable PostgreSQL: reassign_tax_allocation_period, sibling isolation, period totals, locked-period rejection, and legacy reassignment', async () => {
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
      resolve('supabase/migrations/20261214090000_reassign_tax_allocation_period.sql'),
      'utf8'
    );

    // Bootstrap minimal auth/private/public schema + tables + trigger + recompute engine
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS private;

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

      CREATE TABLE public.tax_codes (
        id uuid PRIMARY KEY,
        code text NOT NULL,
        tax_type text NOT NULL
      );

      CREATE TABLE public.tax_periods (
        id uuid PRIMARY KEY,
        fiscal_year int NOT NULL,
        period_month int NOT NULL,
        tax_type text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        filing_status text NOT NULL DEFAULT 'open',
        filed_at timestamptz,
        pph_total numeric(18,2) NOT NULL DEFAULT 0,
        updated_at timestamptz DEFAULT now()
      );

      CREATE TABLE public.finance_expenses (
        id uuid PRIMARY KEY,
        pph_code_id uuid REFERENCES public.tax_codes(id),
        pph_tax_period_id uuid REFERENCES public.tax_periods(id),
        pph_amount numeric(18,2) NOT NULL DEFAULT 0
      );

      CREATE TABLE public.finance_expense_pph_allocations (
        id uuid PRIMARY KEY,
        expense_id uuid NOT NULL REFERENCES public.finance_expenses(id),
        tax_period_id uuid NOT NULL REFERENCES public.tax_periods(id),
        payment_source text NOT NULL,
        payment_event_id uuid,
        source_id uuid,
        payment_date date NOT NULL,
        payment_amount numeric(18,2) NOT NULL,
        recognized_pph_amount numeric(18,2) NOT NULL,
        is_reversed boolean NOT NULL DEFAULT false,
        notes text,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );

      CREATE OR REPLACE FUNCTION public._sec_check_admin_accounts_role() RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        IF auth.role() = 'service_role' THEN RETURN; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM public.user_profiles
          WHERE id = auth.uid() AND role IN ('admin', 'accounts') AND is_active = true
        ) THEN
          RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
        END IF;
      END;
      $$;

      CREATE OR REPLACE FUNCTION public.compute_period_ppn(p_period_id uuid) RETURNS void LANGUAGE plpgsql AS $$
      DECLARE
        v_alloc_total numeric(18,2);
        v_legacy_total numeric(18,2);
      BEGIN
        SELECT COALESCE(SUM(recognized_pph_amount), 0) INTO v_alloc_total
          FROM public.finance_expense_pph_allocations
         WHERE tax_period_id = p_period_id AND is_reversed = false;

        SELECT COALESCE(SUM(fe.pph_amount), 0) INTO v_legacy_total
          FROM public.finance_expenses fe
         WHERE fe.pph_tax_period_id = p_period_id
           AND NOT EXISTS (
             SELECT 1 FROM public.finance_expense_pph_allocations a
              WHERE a.expense_id = fe.id AND a.is_reversed = false
           );

        UPDATE public.tax_periods
           SET pph_total = v_alloc_total + v_legacy_total,
               updated_at = now()
         WHERE id = p_period_id;
      END;
      $$;

      CREATE OR REPLACE FUNCTION public.enforce_pph_allocation_period_lock() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        v_old_locked boolean := false;
        v_new_locked boolean := false;
      BEGIN
        SELECT (filing_status = 'filed' OR status IN ('filed', 'closed') OR filed_at IS NOT NULL)
          INTO v_old_locked FROM public.tax_periods WHERE id = OLD.tax_period_id;
        IF v_old_locked THEN
          RAISE EXCEPTION 'Source PPh tax period % is filed/closed; cannot modify.', OLD.tax_period_id;
        END IF;
        SELECT (filing_status = 'filed' OR status IN ('filed', 'closed') OR filed_at IS NOT NULL)
          INTO v_new_locked FROM public.tax_periods WHERE id = NEW.tax_period_id;
        IF v_new_locked THEN
          RAISE EXCEPTION 'Target PPh tax period % is filed/closed; cannot reassign.', NEW.tax_period_id;
        END IF;
        RETURN NEW;
      END;
      $$;

      CREATE TRIGGER trg_lock_finance_expense_pph_allocations
        BEFORE UPDATE ON public.finance_expense_pph_allocations
        FOR EACH ROW EXECUTE FUNCTION public.enforce_pph_allocation_period_lock();

      CREATE OR REPLACE FUNCTION public.reassign_tax_document_period(p_source text, p_document_id uuid, p_tax_period_id uuid)
      RETURNS void LANGUAGE plpgsql AS $$
      DECLARE
        v_old_period_id uuid;
      BEGIN
        PERFORM public._sec_check_admin_accounts_role();
        IF p_source = 'finance_expense_pph' THEN
          SELECT pph_tax_period_id INTO v_old_period_id FROM public.finance_expenses WHERE id = p_document_id;
          UPDATE public.finance_expenses SET pph_tax_period_id = p_tax_period_id WHERE id = p_document_id;
          IF v_old_period_id IS NOT NULL AND v_old_period_id <> p_tax_period_id THEN
            PERFORM public.compute_period_ppn(v_old_period_id);
          END IF;
          PERFORM public.compute_period_ppn(p_tax_period_id);
        END IF;
      END;
      $$;
    `);

    // Apply our exact migration SQL
    await client.query(migrationSql);

    // Seed test user, tax code, periods, expenses, and allocations
    const userId = '11111111-1111-1111-1111-111111111111';
    const taxCodeId = '22222222-2222-2222-2222-222222222222';
    const periodA = '33333333-3333-3333-3333-333333333331';
    const periodB = '33333333-3333-3333-3333-333333333332';
    const periodLocked = '33333333-3333-3333-3333-333333333333';
    const periodWrongType = '33333333-3333-3333-3333-333333333334';
    const expAllocId = '44444444-4444-4444-4444-444444444441';
    const expLegacyId = '44444444-4444-4444-4444-444444444442';
    const alloc1Id = '55555555-5555-5555-5555-555555555551';
    const alloc2Id = '55555555-5555-5555-5555-555555555552';
    const payEvt1 = '66666666-6666-6666-6666-666666666661';

    await client.query(`
      INSERT INTO public.user_profiles (id, role, is_active) VALUES ('${userId}', 'accounts', true);
      INSERT INTO public.tax_codes (id, code, tax_type) VALUES ('${taxCodeId}', 'PPh23_2%', 'PPh23');
      INSERT INTO public.tax_periods (id, fiscal_year, period_month, tax_type, status, filing_status) VALUES
        ('${periodA}', 2026, 11, 'PPh23', 'open', 'open'),
        ('${periodB}', 2026, 12, 'PPh23', 'open', 'open'),
        ('${periodLocked}', 2026, 10, 'PPh23', 'filed', 'filed'),
        ('${periodWrongType}', 2026, 12, 'PPh21', 'open', 'open');

      INSERT INTO public.finance_expenses (id, pph_code_id, pph_tax_period_id, pph_amount) VALUES
        ('${expAllocId}', '${taxCodeId}', '${periodA}', 250000),
        ('${expLegacyId}', '${taxCodeId}', '${periodA}', 75000);

      INSERT INTO public.finance_expense_pph_allocations
        (id, expense_id, tax_period_id, payment_source, payment_event_id, payment_date, payment_amount, recognized_pph_amount)
      VALUES
        ('${alloc1Id}', '${expAllocId}', '${periodA}', 'bank', '${payEvt1}', '2026-11-15', 5000000, 100000),
        ('${alloc2Id}', '${expAllocId}', '${periodA}', 'bank', NULL, '2026-11-20', 7500000, 150000);

      SELECT public.compute_period_ppn('${periodA}');
      SELECT public.compute_period_ppn('${periodB}');
    `);

    // Impersonate authenticated accounts user
    await client.query(`SELECT set_config('request.jwt.claim.sub', '${userId}', false);`);
    await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false);`);

    // Initial totals: Period A = 100k + 150k + 75k = 325k; Period B = 0
    const initTotals = await client.query(`SELECT id, pph_total FROM public.tax_periods WHERE id IN ('${periodA}', '${periodB}') ORDER BY period_month`);
    assert.equal(Number(initTotals.rows[0].pph_total), 325000);
    assert.equal(Number(initTotals.rows[1].pph_total), 0);

    // Reassign alloc1 from Period A to Period B
    await client.query(`SELECT public.reassign_tax_allocation_period('${alloc1Id}', '${periodB}')`);

    // Verify alloc1 moved, alloc2 stayed in Period A, and alloc1 metadata was preserved
    const allocRows = await client.query(`
      SELECT id, expense_id, tax_period_id, payment_source, payment_event_id, payment_date::text, payment_amount, recognized_pph_amount
      FROM public.finance_expense_pph_allocations ORDER BY id
    `);
    assert.equal(allocRows.rows[0].id, alloc1Id);
    assert.equal(allocRows.rows[0].tax_period_id, periodB);
    assert.equal(allocRows.rows[0].expense_id, expAllocId);
    assert.equal(allocRows.rows[0].payment_event_id, payEvt1);
    assert.equal(allocRows.rows[0].payment_source, 'bank');
    assert.equal(allocRows.rows[0].payment_date, '2026-11-15');
    assert.equal(Number(allocRows.rows[0].payment_amount), 5000000);
    assert.equal(Number(allocRows.rows[0].recognized_pph_amount), 100000);

    // Sibling alloc2 must remain in Period A
    assert.equal(allocRows.rows[1].id, alloc2Id);
    assert.equal(allocRows.rows[1].tax_period_id, periodA);

    // Totals reconciled: Period A = 150k + 75k = 225k; Period B = 100k
    const afterAllocTotals = await client.query(`SELECT id, pph_total FROM public.tax_periods WHERE id IN ('${periodA}', '${periodB}') ORDER BY period_month`);
    assert.equal(Number(afterAllocTotals.rows[0].pph_total), 225000);
    assert.equal(Number(afterAllocTotals.rows[1].pph_total), 100000);

    // Locked target period must reject
    await assert.rejects(
      client.query(`SELECT public.reassign_tax_allocation_period('${alloc2Id}', '${periodLocked}')`),
      /filed or closed/i
    );

    // Mismatched tax type must reject
    await assert.rejects(
      client.query(`SELECT public.reassign_tax_allocation_period('${alloc2Id}', '${periodWrongType}')`),
      /does not match expense PPh type/i
    );

    // Locked source period must reject
    await client.query(`UPDATE public.tax_periods SET status = 'closed', filing_status = 'filed' WHERE id = '${periodB}'`);
    await assert.rejects(
      client.query(`SELECT public.reassign_tax_allocation_period('${alloc1Id}', '${periodA}')`),
      /filed or closed/i
    );

    // Legacy non-allocated expense reassignment still works
    await client.query(`UPDATE public.tax_periods SET status = 'open', filing_status = 'open' WHERE id = '${periodB}'`);
    await client.query(`SELECT public.reassign_tax_document_period('finance_expense_pph', '${expLegacyId}', '${periodB}')`);
    const afterLegacyTotals = await client.query(`SELECT id, pph_total FROM public.tax_periods WHERE id IN ('${periodA}', '${periodB}') ORDER BY period_month`);
    assert.equal(Number(afterLegacyTotals.rows[0].pph_total), 150000);
    assert.equal(Number(afterLegacyTotals.rows[1].pph_total), 175000);
  } finally {
    await client.end().catch(() => {});
    try {
      runCmd(`/usr/local/bin/pg_ctl -D ${TEST_DIR} stop -m immediate`);
    } catch (_) {}
    rmSync(TEST_DIR, { recursive: true, force: true });
  }
});
