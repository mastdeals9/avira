import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createProdReadOnlyClient } from './helpers/localQaDb.mjs';

const MIGRATION_PATH = 'supabase/migrations/20261103000000_pib_subledger_reclassification_and_customs_payment_clearing.sql';

test('1. Category Field Rules: pib_import decouples trade supplier and shows container picker', async () => {
  const rulesFile = fs.readFileSync('src/components/finance/categoryFieldRules.ts', 'utf8');
  assert.ok(rulesFile.includes("const PIB_RULES: CategoryFieldRules = {"), 'Must define PIB_RULES');
  assert.ok(rulesFile.includes("supplier:   'hide'"), 'PIB_RULES must hide trade supplier');
  assert.ok(rulesFile.includes("container:  'show'"), 'PIB_RULES must show container picker');
  assert.ok(rulesFile.includes("payeeLabel: 'Kas Negara (Bea Cukai)'"), 'PIB_RULES must designate Kas Negara');
  assert.ok(rulesFile.includes("if (c === 'pib_import') return PIB_RULES;"), 'Must route pib_import to PIB_RULES');
});

test('2. ExpenseManager Frontend Logic: pib_import enforces supplier_id null and displays statutory badge', () => {
  const managerFile = fs.readFileSync('src/components/finance/ExpenseManager.tsx', 'utf8');
  const validationFile = fs.readFileSync('src/utils/expenseValidation.ts', 'utf8');
  assert.ok(
    managerFile.includes('resolveExpenseSupplierId(') &&
      /isPibExpense/.test(validationFile) &&
      /return null;/.test(validationFile),
    'ExpenseManager payload must strictly force supplier_id to null for pib_import via resolveExpenseSupplierId'
  );
  assert.ok(
    managerFile.includes("Kas Negara (Bea Cukai)"),
    'ExpenseManager UI must display Kas Negara (Bea Cukai) statutory label'
  );
  assert.ok(
    managerFile.includes("Customs liabilities do not inherit or affect commercial supplier ledgers"),
    'ExpenseManager UI must explain that customs duties are not vendor payables'
  );
});

test('3. Migration SQL Structural Audit: Idempotency, Admin Identity, and Exact Control Balances', () => {
  assert.ok(fs.existsSync(MIGRATION_PATH), 'Migration file must exist');
  const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');

  // Trigger function updates
  assert.ok(sql.includes("CREATE OR REPLACE FUNCTION public.auto_post_expense_accounting()"), 'Must update trigger function');
  assert.ok(sql.includes("IF NEW.expense_category='pib_import' THEN"), 'Must handle pib_import explicitly');
  assert.ok(sql.includes("VALUES(v_journal_id,v_line_num,v_payment_account_id,0,NEW.amount,'PIB - Payment ['||COALESCE(NEW.description,'')||']',NULL,NEW.payee_id);"),
    'Trigger must insert payment/AP line with supplier_id = NULL');

  // Deterministic admin identity
  assert.ok(sql.includes("SELECT id INTO v_admin_id \n  FROM public.user_profiles \n  WHERE role = 'admin' AND is_active = true \n  ORDER BY email ASC \n  LIMIT 1;"),
    'Must resolve admin user deterministically, never arbitrary LIMIT 1');

  // Idempotency guards
  assert.ok(sql.includes("IF NOT EXISTS (SELECT 1 FROM public.journal_entries WHERE entry_number = 'JE2611-RECLASS-PIB-SUBLEDGER')"),
    'Correction A must have idempotency guard');
  assert.ok(sql.includes("IF NOT EXISTS (SELECT 1 FROM public.journal_entries WHERE entry_number = 'JE2611-PAY-JUL26-DUTY')"),
    'Correction B must have idempotency guard');
  assert.ok(sql.includes("IF NOT EXISTS (SELECT 1 FROM public.journal_entries WHERE entry_number = 'JE2611-PAY-PREGABALIN-DUTY')"),
    'Correction C must have idempotency guard');

  // Exact balance assertions on Active Trial Balance
  assert.ok(sql.includes("IF v_active_gl2110 <> 5861389183.00 THEN"), 'Must assert Active GL 2110 = 5,861,389,183.00');
  assert.ok(sql.includes("IF v_active_gl111101 <> 1080961657.11 THEN"), 'Must assert Active GL 111101 = 1,080,961,657.11');
  assert.ok(sql.includes("IF v_active_gl1150 <> 874746899.50 THEN"), 'Must assert Active GL 1150 = 874,746,899.50');
  assert.ok(sql.includes("IF v_active_gl1155 <> 194669147.00 THEN"), 'Must assert Active GL 1155 = 194,669,147.00');
  assert.ok(sql.includes("IF v_active_anzen_ap <> 5749719842.00 THEN"), 'Must assert Anzen Exports AP = 5,749,719,842.00');
  assert.ok(sql.includes("IF v_active_unassigned_ap <> 24010141.00 THEN"), 'Must assert active unassigned GL 2110 = 24,010,141.00');
  assert.ok(sql.includes("IF v_statutory_customs_ap <> 43700.00 THEN"), 'Must assert unassigned customs AP residual = 43,700.00');
});

test('4. Live Read-Only Prod Verification: PIB Reclassification & Payment Journals Linkages Intact', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();

  try {
    const { rows: jeRows } = await client.query(`
      SELECT entry_number, is_posted, is_reversed, total_debit, total_credit
      FROM journal_entries
      WHERE entry_number IN ('JE2611-RECLASS-PIB-SUBLEDGER', 'JE2611-PAY-JUL26-DUTY', 'JE2611-PAY-PREGABALIN-DUTY')
      ORDER BY entry_number
    `);
    assert.equal(jeRows.length, 3, 'All 3 PIB clearing/reclass journals must exist in production');
    for (const je of jeRows) {
      assert.equal(je.is_posted, true);
      assert.equal(je.is_reversed, false);
      assert.equal(je.total_debit, je.total_credit);
    }

    // Verify bank statement lines matched_entry_id linkage
    const bslCheck = await client.query(`
      SELECT bsl.id, bsl.matched_entry_id, je.entry_number
      FROM bank_statement_lines bsl
      JOIN journal_entries je ON je.id = bsl.matched_entry_id
      WHERE bsl.id IN ('00ecc051-1118-471d-b58c-b57ed5525ac7', '46d73481-2756-4ed2-8036-0f299822decd')
      ORDER BY bsl.transaction_date ASC;
    `);

    assert.equal(bslCheck.rows.length, 2, 'Both bank statement lines must be linked to payment journals');
    assert.equal(bslCheck.rows[0].entry_number, 'JE2611-PAY-PREGABALIN-DUTY');
    assert.equal(bslCheck.rows[1].entry_number, 'JE2611-PAY-JUL26-DUTY');

  } finally {
    await client.end();
  }
});
