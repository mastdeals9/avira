import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import pg from 'pg';
import ts from 'typescript';

const { Client } = pg;

const migration = readFileSync(
  new URL('../supabase/migrations_archive/20260830110000_atomic_approved_expense_edit.sql', import.meta.url),
  'utf8',
);
const expenseUi = readFileSync(new URL('../src/components/finance/ExpenseManager.tsx', import.meta.url), 'utf8');
const commands = readFileSync(new URL('../src/services/financeCommands.ts', import.meta.url), 'utf8');
const cancellation = readFileSync(
  new URL('../supabase/migrations_archive/20260827160000_fix_expense_cancellation_uuid_and_audit.sql', import.meta.url),
  'utf8',
);
const journalIdentityFix = readFileSync(
  new URL('../supabase/migrations_archive/20260830120000_fix_approved_expense_edit_journal_identity.sql', import.meta.url),
  'utf8',
);

test('approved expense edit preserves one effective journal header and reference', () => {
  assert.match(migration, /edit_approved_finance_expense_atomic/);
  assert.match(migration, /v_journal_count<>1/);
  assert.match(migration, /upsert_expense_journal_header_in_place/);
  assert.match(migration, /reference_number='EXP-'\|\|p_expense_id::text/);
  assert.match(migration, /DELETE FROM public\.journal_entry_lines WHERE journal_entry_id=v_journal_id/);
  assert.doesNotMatch(migration, /DELETE FROM public\.journal_entries/);
  assert.match(migration, /Expense edit did not preserve exactly one active journal/);
  const postUpdateValidation = migration.slice(migration.indexOf('-- The trigger must retain the header identity'));
  assert.match(postUpdateValidation, /source_module IN\('expense','expenses'\)[\s\S]*\(reference_id=p_expense_id OR reference_number='EXP-'\|\|p_expense_id::text\)/);
  assert.doesNotMatch(postUpdateValidation, /source_module IN\('expense','expenses'\) AND reference_id=p_expense_id/);
  assert.match(journalIdentityFix, /v_old_count_check[\s\S]*v_new_count_check/);
  assert.match(journalIdentityFix, /EXECUTE v_definition/);
});

test('bank-linked description edit preserves and revalidates its allocation', () => {
  assert.match(migration, /SET journal_entry_id=v_journal_id/);
  assert.match(migration, /no-op FK update deliberately re-runs all canonical allocation guards/);
  assert.match(migration, /document_type='expense' AND document_id=p_expense_id/);
  assert.doesNotMatch(expenseUi, /editingApprovedExpense[\s\S]{0,300}unlinkBankTransaction/);
});

test('bank account change atomically replaces the canonical allocation', () => {
  assert.match(migration, /PERFORM public\.unmatch_bank_statement_allocation\(v_allocation\.id\)/);
  assert.match(migration, /PERFORM public\.link_bank_statement_line\([\s\S]*p_bank_statement_line_id,'expense',p_expense_id,'supplier',p_allocation_amount/);
  assert.match(migration, /FOR UPDATE/);
  assert.match(migration, /BEGIN;[\s\S]*COMMIT;/);
});

test('accrued expense edit never fabricates a bank allocation', () => {
  assert.match(migration, /Accrued expense cannot create a bank allocation/);
  assert.match(migration, /NEW\.payment_method IS NULL[\s\S]*code='2110'/);
  assert.match(expenseUi, /payment_method === null[\s\S]*Outstanding \/ Pay Later/);
  assert.match(migration, /payment_method='cash'[\s\S]*code='1101'/);
  assert.match(migration, /payment_method='petty_cash'[\s\S]*code='1102'/);
  assert.match(migration, /Cash\/petty-cash expense cannot create a bank allocation/);
  assert.match(expenseUi, /const effectivePaymentMethod = openBankLink[\s\S]*reconciledBankInfo \? 'bank_transfer' : null/);
  assert.doesNotMatch(expenseUi, /expense\.payment_method \|\| 'bank_transfer'/);
});

test('UI edits ACTIVE expense without routing through cancellation', () => {
  assert.match(commands, /editApprovedFinanceExpense/);
  assert.match(commands, /edit_approved_finance_expense_atomic/);
  assert.match(expenseUi, /editingApprovedExpense[\s\S]*editApprovedFinanceExpense/);
  assert.match(expenseUi, /postingState === 'ACTIVE' \|\|\s*postingState === 'PENDING'/);
  const handleEdit = expenseUi.slice(expenseUi.indexOf('const handleEdit = async'), expenseUi.indexOf('const handleDelete = async'));
  assert.doesNotMatch(handleEdit, /Cancel Posting first/);
});

test('repeated edit remains idempotent and cancellation remains separate/idempotent', () => {
  assert.match(migration, /active_count|v_active_count/);
  assert.match(migration, /v_active_count>1/);
  assert.match(cancellation, /No active journal entry found for expense/);
  assert.match(cancellation, /source_module, reference_id,[\s\S]*'expense_cancellation'/);
  assert.match(expenseUi, /rpc\('cancel_expense_posting'/);
  assert.doesNotMatch(migration, /expense_cancellation/);
});

test('migration contains no historical repair or production data patch', () => {
  assert.doesNotMatch(migration, /historical_salary|historical_repair_items|DO\s+\$\$/i);
  assert.doesNotMatch(migration, /UPDATE\s+public\.bank_statement_lines\s+SET/i);
  assert.doesNotMatch(migration, /UPDATE\s+public\.finance_expenses\s+SET[\s\S]*WHERE\s+(?:id\s*=\s*'|voucher_number)/i);
});

test('ExpenseManager only computes allocAmt when selectedBankTransactionId is present', () => {
  const idx = expenseUi.indexOf('} else if (editingApprovedExpense) {');
  assert.ok(idx !== -1);
  const block = expenseUi.slice(idx, idx + 2200);
  assert.match(block, /if\s*\(selectedBankTransactionId\)\s*\{[\s\S]*?calculateCanonicalCashPayable/);
});

test('editApprovedFinanceExpense keeps paid_amount separate from allocationAmount and preserves tax payment validation', async () => {
  const valSrc = readFileSync(new URL('../src/utils/expenseValidation.ts', import.meta.url), 'utf8');
  const valJs = ts.transpileModule(valSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const valMod = { exports: {} };
  new Function('exports', 'require', 'module', valJs)(valMod.exports, () => ({}), valMod);

  const strippedCmd = commands
    .replace(/import\s+[^;]+;\s*/g, '')
    .replace(/export\s+/g, '');
  const cmdJs = ts.transpileModule(strippedCmd, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

  const rpcCalls = [];
  const fakeSupabase = {
    rpc: async (name, args) => {
      rpcCalls.push({ name, args });
      return { data: args.p_expense_id || 'ok', error: null };
    },
  };
  const cmdMod = { exports: {} };
  new Function(
    'exports', 'require', 'module', 'supabase', 'validateExpenseMandatoryTaxLinkage',
    cmdJs + '\nmodule.exports = { editApprovedFinanceExpense };'
  )(cmdMod.exports, () => ({}), cmdMod, fakeSupabase, valMod.exports.validateExpenseMandatoryTaxLinkage);

  const { editApprovedFinanceExpense } = cmdMod.exports;

  // 1. Unpaid approved salary expense with PPh > 0 and no bank allocation -> must succeed with paid_amount = 0
  await editApprovedFinanceExpense('exp-405', {
    expense_category: 'salary',
    amount: 8500000,
    pph_amount: 127500,
    pph_treatment: 'add',
    payment_method: null,
    paid_amount: 0,
    staff_id: 'staff-1',
    expense_date: '2026-11-30',
    payment_currency: 'IDR',
    exchange_rate: 1,
  }, null, undefined);

  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].args.p_payload.paid_amount, 0);
  assert.equal(rpcCalls[0].args.p_payload.payment_method, null);
  assert.equal(rpcCalls[0].args.p_bank_statement_line_id, null);
  assert.equal(rpcCalls[0].args.p_allocation_amount, null);

  // 2. Genuinely paid expense without valid payment method -> must still be rejected
  assert.throws(
    () => editApprovedFinanceExpense('exp-paid-bad', {
      expense_category: 'salary',
      amount: 8500000,
      pph_amount: 127500,
      payment_method: null,
      paid_amount: 1000000,
      staff_id: 'staff-1',
      expense_date: '2026-11-30',
      payment_currency: 'IDR',
      exchange_rate: 1,
    }, null, undefined),
    /Please select a valid payment method for this paid expense/
  );

  // 3. Selected bank-statement transaction -> passes p_bank_statement_line_id & p_allocation_amount without corrupting paid_amount
  rpcCalls.length = 0;
  await editApprovedFinanceExpense('exp-bank', {
    expense_category: 'salary',
    amount: 8500000,
    pph_amount: 127500,
    payment_method: null,
    paid_amount: 0,
    staff_id: 'staff-1',
    expense_date: '2026-11-30',
    payment_currency: 'IDR',
    exchange_rate: 1,
  }, 'bsl-123', 8627500);

  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].args.p_bank_statement_line_id, 'bsl-123');
  assert.equal(rpcCalls[0].args.p_allocation_amount, 8627500);
  assert.equal(rpcCalls[0].args.p_payload.payment_method, 'bank_transfer');
  assert.equal(rpcCalls[0].args.p_payload.paid_amount, 0);
});

test('EXP/26/405 PPh treatment change from deduct to add succeeds in edit_approved_finance_expense_atomic without creating payment or duplicate journal (ROLLBACK-safe)', async () => {
  if (!process.env.SUPABASE_DB_URL) return;
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    const { rows: [adminUser] } = await c.query(
      `SELECT id FROM public.user_profiles WHERE is_active = true AND role IN ('admin', 'finance') LIMIT 1`
    );
    assert.ok(adminUser, 'Active admin/finance user must exist for auth context');
    await c.query(
      `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true),
              set_config('request.jwt.claim.sub', $1::text, true)`,
      [adminUser.id]
    );

    const { rows: [exp] } = await c.query(`SELECT * FROM public.finance_expenses WHERE voucher_number = 'EXP/26/405'`);
    assert.ok(exp, 'EXP/26/405 must exist');
    assert.equal(Number(exp.paid_amount), 0);
    assert.equal(exp.payment_method, null);

    const { rows: [bslBefore] } = await c.query(
      `SELECT COUNT(*)::int AS cnt FROM public.bank_statement_allocations WHERE document_type = 'expense' AND document_id = $1`,
      [exp.id]
    );
    assert.equal(bslBefore.cnt, 0);

    const payload = { ...exp, pph_treatment: 'add', paid_amount: 0, payment_method: null, document_urls: exp.document_urls || [] };
    await c.query(
      `SELECT public.edit_approved_finance_expense_atomic($1, $2::jsonb, NULL, NULL)`,
      [exp.id, JSON.stringify(payload)]
    );

    const { rows: [after] } = await c.query(`SELECT * FROM public.finance_expenses WHERE id = $1`, [exp.id]);
    assert.equal(after.pph_treatment, 'add');
    assert.equal(Number(after.paid_amount), 0);
    assert.equal(after.payment_method, null);

    const { rows: [bslAfter] } = await c.query(
      `SELECT COUNT(*)::int AS cnt FROM public.bank_statement_allocations WHERE document_type = 'expense' AND document_id = $1`,
      [exp.id]
    );
    assert.equal(bslAfter.cnt, 0);

    const { rows: [jeAfter] } = await c.query(`
      SELECT COUNT(*)::int AS cnt
      FROM public.journal_entries
      WHERE source_module IN ('expense', 'expenses')
        AND (reference_id = $1 OR reference_number = 'EXP-' || $1::text)
        AND NOT COALESCE(is_reversed, false)
        AND NOT COALESCE(is_cancelled, false)
    `, [exp.id]);
    assert.equal(jeAfter.cnt, 1, 'Must preserve exactly 1 active expense journal');

    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
