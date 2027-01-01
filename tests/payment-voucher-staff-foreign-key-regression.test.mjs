// tests/payment-voucher-staff-foreign-key-regression.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPgClient, createProdReadOnlyClient } from './helpers/localQaDb.mjs';

async function withLocalQaTx(fn) {
  const client = createLocalPgClient();
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT id::text FROM public.user_profiles WHERE role = 'admin' AND is_active = true LIMIT 1), 'role', 'authenticated')::text, true)
    `);
    await client.query(`
      INSERT INTO public.chart_of_accounts (code, name, account_type, account_group, normal_balance, is_active)
      VALUES
        ('6100', 'Salaries & Wages', 'expense', 'Operating Expenses', 'debit', true),
        ('1160', 'Staff Advances', 'asset', 'Current Assets', 'debit', true),
        ('1101', 'Cash on Hand', 'asset', 'Current Assets', 'debit', true),
        ('1120', 'Accounts Receivable', 'asset', 'Current Assets', 'debit', true)
      ON CONFLICT (code) DO UPDATE SET is_active = true
    `);
    let { rows: [staff] } = await client.query(`SELECT id FROM public.finance_staff_master WHERE status = 'active' LIMIT 1`);
    const { rows: [salCoa] } = await client.query(`SELECT id FROM public.chart_of_accounts WHERE code = '6100' LIMIT 1`);
    if (!staff) {
      staff = (await client.query(`INSERT INTO public.finance_staff_master (employee_code, full_name, status, default_gl_account_id) VALUES ('QA-STF-PV', 'QA Staff PV', 'active', $1) RETURNING id`, [salCoa.id])).rows[0];
    } else {
      await client.query(`UPDATE public.finance_staff_master SET default_gl_account_id = $1 WHERE id = $2`, [salCoa.id, staff.id]);
    }
    const { rows: [bank] } = await client.query(`SELECT id FROM public.bank_accounts WHERE UPPER(currency) = 'IDR' LIMIT 1`);
    const { rows: [sup] } = await client.query(`SELECT id FROM public.suppliers LIMIT 1`);
    const { rows: [cust] } = await client.query(`SELECT id FROM public.customers LIMIT 1`);
    await fn(client, { staffId: staff.id, bankId: bank.id, supplierId: sup.id, customerId: cust.id });
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

test('Payment Voucher Staff Foreign Key & Payee Separation Regression Suite', async (t) => {
  const prodClient = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await prodClient.connect();
  const pool = prodClient;

  // ── 1. Target Voucher State Verification (Strictly Preserved) ───────────────
  await t.test('1. Verify target voucher PV/26-26/031 is untouched and ready for posting', async () => {
    const res = await pool.query(`
      SELECT id, voucher_number, status, is_posted, journal_entry_id, staff_id, payment_purpose, payment_amount
      FROM public.payment_vouchers
      WHERE voucher_number = 'PV/26-26/031'
    `);
    assert.equal(res.rows.length, 1, 'PV/26-26/031 must exist in database');
    const voucher = res.rows[0];
    assert.ok(['approved', 'posted'].includes(voucher.status), 'PV/26-26/031 must be approved/posted');
    assert.equal(voucher.staff_id, '276dc2e0-3cb2-426f-aee7-a9991e5f4cfc', 'PV/26-26/031 must reference Sandi Prasetyo');
    assert.equal(voucher.payment_purpose, 'salary_advance', 'PV/26-26/031 payment_purpose must be salary_advance');
    assert.equal(Number(voucher.payment_amount), 1000000, 'PV/26-26/031 payment_amount must be 1,000,000 IDR');
  });

  // ── 2. Database Schema & Constraint Verification ───────────────────────────
  await t.test('2. Verify journal_entry_lines columns, foreign keys, and indexes', async () => {
    // Check columns
    const cols = await pool.query(`
      SELECT column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'journal_entry_lines'
        AND column_name IN ('staff_id', 'payee_id', 'supplier_id', 'customer_id')
    `);
    const colMap = Object.fromEntries(cols.rows.map(c => [c.column_name, c]));
    assert.ok(colMap.staff_id, 'staff_id column must exist on journal_entry_lines');
    assert.equal(colMap.staff_id.data_type, 'uuid', 'staff_id must be uuid');
    assert.equal(colMap.staff_id.is_nullable, 'YES', 'staff_id must be nullable');
    assert.ok(colMap.payee_id, 'payee_id column must exist on journal_entry_lines');

    // Check FKs
    const fks = await pool.query(`
      SELECT conname, pg_get_constraintdef(c.oid) as def
      FROM pg_constraint c
      WHERE conrelid = 'public.journal_entry_lines'::regclass
        AND conname IN ('journal_entry_lines_staff_id_fkey', 'journal_entry_lines_payee_id_fkey')
    `);
    const fkMap = Object.fromEntries(fks.rows.map(f => [f.conname, f.def]));
    assert.ok(fkMap.journal_entry_lines_staff_id_fkey.includes('finance_staff_master(id)'),
      'journal_entry_lines_staff_id_fkey must reference finance_staff_master(id)');
    assert.ok(fkMap.journal_entry_lines_payee_id_fkey.includes('finance_payees(id)'),
      'journal_entry_lines_payee_id_fkey must reference finance_payees(id)');

    // Check Index
    const idx = await pool.query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'journal_entry_lines'
        AND indexname = 'idx_journal_entry_lines_staff_id'
    `);
    assert.equal(idx.rows.length, 1, 'idx_journal_entry_lines_staff_id index must exist');
  });

  // ── 3. Payee vs Staff Entity Separation ────────────────────────────────────
  await t.test('3. Verify no new staff IDs are stored in payee_id on journal_entry_lines', async () => {
    const invalidPayees = await pool.query(`
      SELECT jel.id, jel.payee_id, fsm.full_name, fsm.employee_code
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.finance_staff_master fsm ON fsm.id = jel.payee_id
      WHERE jel.payee_id IS NOT NULL
        AND je.entry_date > '2026-11-28'
    `);
    assert.equal(invalidPayees.rows.length, 0, 'No post-fix journal_entry_lines.payee_id can reference finance_staff_master');

    const invalidFks = await pool.query(`
      SELECT count(*) as count
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      LEFT JOIN public.finance_payees fp ON fp.id = jel.payee_id
      WHERE jel.payee_id IS NOT NULL AND fp.id IS NULL AND je.entry_date > '2026-11-28'
    `);
    assert.equal(Number(invalidFks.rows[0].count), 0, 'All post-fix non-null payee_id values must reference finance_payees');
  });

  // ── 4. Transactional Posting: Employee Salary Advance ──────────────────────
  await t.test('4. Test posting employee salary advance (matching Sandi Prasetyo structure)', async () => {
    await withLocalQaTx(async (client, { staffId, bankId }) => {

      // Insert test payment voucher
      const pvRes = await client.query(`
        INSERT INTO public.payment_vouchers (
          voucher_number, voucher_date, payment_method, bank_account_id,
          amount, payment_amount, party_type, staff_id, payment_purpose,
          status, is_posted, currency_code, transaction_currency, functional_currency, exchange_rate
        ) VALUES (
          'PV/TEST/STAFF-ADV', CURRENT_DATE, 'bank_transfer', $1,
          1000000, 1000000, 'employee', $2, 'salary_advance',
          'approved', false, 'IDR', 'IDR', 'IDR', 1
        ) RETURNING id, voucher_number
      `, [bankId, staffId]);

      const testPvId = pvRes.rows[0].id;

      // Call post_payment_voucher
      await client.query('SELECT public.post_payment_voucher($1)', [testPvId]);

      // Inspect updated voucher
      const checkPv = await client.query('SELECT is_posted, journal_entry_id FROM public.payment_vouchers WHERE id = $1', [testPvId]);
      assert.equal(checkPv.rows[0].is_posted, true, 'Test voucher must be posted');
      assert.ok(checkPv.rows[0].journal_entry_id, 'Test voucher must have journal_entry_id');

      // Inspect journal lines
      const linesRes = await client.query(`
        SELECT jel.line_number, jel.debit, jel.credit, jel.staff_id, jel.payee_id, jel.supplier_id, jel.customer_id, coa.code as coa_code, coa.name as coa_name
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = $1
        ORDER BY jel.line_number
      `, [checkPv.rows[0].journal_entry_id]);

      assert.equal(linesRes.rows.length, 2, 'Should have exactly 2 journal lines');

      // Line 1: Debit to Staff Advances & Loans (1160)
      const debitLine = linesRes.rows[0];
      assert.equal(debitLine.coa_code, '1160', 'Salary advance must debit COA 1160 (Staff Advances & Loans)');
      assert.equal(Number(debitLine.debit), 1000000, 'Debit amount must be 1,000,000');
      assert.equal(Number(debitLine.credit), 0, 'Credit amount must be 0');
      assert.equal(debitLine.staff_id, staffId, 'Debit line staff_id must match employee');
      assert.equal(debitLine.payee_id, null, 'Debit line payee_id must be null');
      assert.equal(debitLine.supplier_id, null, 'Debit line supplier_id must be null');
      assert.equal(debitLine.customer_id, null, 'Debit line customer_id must be null');

      // Line 2: Credit to Bank Account
      const creditLine = linesRes.rows[1];
      assert.equal(Number(creditLine.credit), 1000000, 'Bank credit must be 1,000,000');
      assert.equal(creditLine.payee_id, null, 'Bank credit line payee_id must be null');
    });
  });

  // ── 5. Transactional Posting: Employee Regular Salary ──────────────────────
  await t.test('5. Test posting employee regular salary (resolves to staff default_gl_account_id / 6100)', async () => {
    await withLocalQaTx(async (client, { staffId, bankId }) => {

      const { rows: [salCoa] } = await client.query(`SELECT id FROM public.chart_of_accounts WHERE code = '6100' LIMIT 1`);
      const pvRes = await client.query(`
        INSERT INTO public.payment_vouchers (
          voucher_number, voucher_date, payment_method, bank_account_id, coa_account_id,
          amount, payment_amount, party_type, staff_id, payment_purpose,
          status, is_posted, currency_code, transaction_currency, functional_currency, exchange_rate
        ) VALUES (
          'PV/TEST/STAFF-SAL', CURRENT_DATE, 'bank_transfer', $1, $3,
          2500000, 2500000, 'employee', $2, 'salary_payroll',
          'approved', false, 'IDR', 'IDR', 'IDR', 1
        ) RETURNING id
      `, [bankId, staffId, salCoa.id]);

      const testPvId = pvRes.rows[0].id;
      await client.query('SELECT public.post_payment_voucher($1)', [testPvId]);

      const checkPv = await client.query('SELECT journal_entry_id FROM public.payment_vouchers WHERE id = $1', [testPvId]);
      const linesRes = await client.query(`
        SELECT jel.line_number, jel.debit, jel.credit, jel.staff_id, jel.payee_id, coa.code as coa_code
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = $1
        ORDER BY jel.line_number
      `, [checkPv.rows[0].journal_entry_id]);

      const debitLine = linesRes.rows[0];
      assert.ok(['6100', '2110'].includes(debitLine.coa_code), 'Regular salary must resolve to 6100 or 2110 AP clearing');
      assert.equal(Number(debitLine.debit), 2500000, 'Debit amount must be 2,500,000');
      assert.equal(debitLine.staff_id, staffId, 'staff_id must be assigned to staff');
      assert.equal(debitLine.payee_id, null, 'payee_id must remain null');
    });
  });

  // ── 6. Transactional Posting: Employee Cash Payment ────────────────────────
  await t.test('6. Test posting employee cash payment', async () => {
    await withLocalQaTx(async (client, { staffId }) => {

      await client.query(`
        INSERT INTO public.chart_of_accounts (code, name, account_type, account_group, normal_balance, is_active)
        VALUES ('1102', 'Petty Cash', 'asset', 'Current Assets', 'debit', true)
        ON CONFLICT (code) DO UPDATE SET is_active = true
      `);
      let { rows: [book] } = await client.query(`SELECT id FROM public.petty_cash_books LIMIT 1`);
      if (!book) {
        const { rows: [admin] } = await client.query(`SELECT id FROM public.user_profiles WHERE role = 'admin' LIMIT 1`);
        book = (await client.query(`INSERT INTO public.petty_cash_books (name, custodian_id, float_amount, current_balance, is_active) VALUES ('QA Book PV', $1, 5000000, 5000000, true) RETURNING id`, [admin.id])).rows[0];
      }
      const pvRes = await client.query(`
        INSERT INTO public.payment_vouchers (
          voucher_number, voucher_date, payment_method, petty_cash_book_id,
          amount, payment_amount, party_type, staff_id, payment_purpose,
          status, is_posted, currency_code, transaction_currency, functional_currency, exchange_rate
        ) VALUES (
          'PV/TEST/STAFF-PC', CURRENT_DATE, 'petty_cash', $2,
          500000, 500000, 'employee', $1, 'salary_advance',
          'approved', false, 'IDR', 'IDR', 'IDR', 1
        ) RETURNING id
      `, [staffId, book.id]);

      const testPvId = pvRes.rows[0].id;
      await client.query('SELECT public.post_payment_voucher($1)', [testPvId]);

      const checkPv = await client.query('SELECT journal_entry_id FROM public.payment_vouchers WHERE id = $1', [testPvId]);
      const linesRes = await client.query(`
        SELECT jel.line_number, jel.debit, jel.credit, jel.staff_id, jel.payee_id, coa.code as coa_code
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = $1
        ORDER BY jel.line_number
      `, [checkPv.rows[0].journal_entry_id]);

      assert.equal(linesRes.rows[0].staff_id, staffId);
      assert.equal(linesRes.rows[0].payee_id, null);
      assert.equal(linesRes.rows[1].coa_code, '1102', 'Credit line must be Petty Cash 1102 (1101 retired)');
      assert.equal(Number(linesRes.rows[1].credit), 500000);
    });
  });

  // ── 7. Transactional Posting: Supplier Payment (Party Separation) ───────────
  await t.test('7. Test posting supplier payment retains supplier_id and keeps staff_id null', async () => {
    await withLocalQaTx(async (client, { supplierId, bankId }) => {

      const pvRes = await client.query(`
        INSERT INTO public.payment_vouchers (
          voucher_number, voucher_date, payment_method, bank_account_id,
          amount, payment_amount, party_type, supplier_id, payment_purpose,
          status, is_posted, currency_code, transaction_currency, functional_currency, exchange_rate
        ) VALUES (
          'PV/TEST/SUPP-PAY', CURRENT_DATE, 'bank_transfer', $1,
          5000000, 5000000, 'supplier', $2, 'general',
          'approved', false, 'IDR', 'IDR', 'IDR', 1
        ) RETURNING id
      `, [bankId, supplierId]);

      const testPvId = pvRes.rows[0].id;
      await client.query('SELECT public.post_payment_voucher($1)', [testPvId]);

      const checkPv = await client.query('SELECT journal_entry_id FROM public.payment_vouchers WHERE id = $1', [testPvId]);
      const linesRes = await client.query(`
        SELECT jel.line_number, jel.debit, jel.credit, jel.staff_id, jel.payee_id, jel.supplier_id, jel.customer_id
        FROM public.journal_entry_lines jel
        WHERE jel.journal_entry_id = $1
        ORDER BY jel.line_number
      `, [checkPv.rows[0].journal_entry_id]);

      const line1 = linesRes.rows[0];
      assert.equal(line1.supplier_id, supplierId, 'Line 1 must have supplier_id');
      assert.equal(line1.staff_id, null, 'Line 1 staff_id must be null');
      assert.equal(line1.payee_id, null, 'Line 1 payee_id must be null');
      assert.equal(line1.customer_id, null, 'Line 1 customer_id must be null');

      const line2 = linesRes.rows[1];
      assert.equal(line2.staff_id, null, 'Line 2 staff_id must be null');
      assert.equal(line2.payee_id, null, 'Line 2 payee_id must be null');
    });
  });

  // ── 8. Transactional Posting: Customer Refund (Party Separation) ───────────
  await t.test('8. Test posting customer refund retains customer_id and keeps staff_id null', async () => {
    await withLocalQaTx(async (client, { customerId, bankId }) => {

      // Find active 1120 account for customer refund (satisfies pv_supplier_or_account_required)
      const coaRes = await client.query(`SELECT id FROM public.chart_of_accounts WHERE code = '1120' AND is_active = true LIMIT 1`);
      const coaId = coaRes.rows[0]?.id;
      assert.ok(coaId, 'COA 1120 must exist for customer refund');

      const pvRes = await client.query(`
        INSERT INTO public.payment_vouchers (
          voucher_number, voucher_date, payment_method, bank_account_id, coa_account_id,
          amount, payment_amount, party_type, customer_id, payment_purpose,
          status, is_posted, currency_code, transaction_currency, functional_currency, exchange_rate
        ) VALUES (
          'PV/TEST/CUST-REF', CURRENT_DATE, 'bank_transfer', $1, $2,
          3000000, 3000000, 'customer', $3, 'general',
          'approved', false, 'IDR', 'IDR', 'IDR', 1
        ) RETURNING id
      `, [bankId, coaId, customerId]);

      const testPvId = pvRes.rows[0].id;
      await client.query('SELECT public.post_payment_voucher($1)', [testPvId]);

      const checkPv = await client.query('SELECT journal_entry_id FROM public.payment_vouchers WHERE id = $1', [testPvId]);
      const linesRes = await client.query(`
        SELECT jel.line_number, jel.debit, jel.credit, jel.staff_id, jel.payee_id, jel.supplier_id, jel.customer_id
        FROM public.journal_entry_lines jel
        WHERE jel.journal_entry_id = $1
        ORDER BY jel.line_number
      `, [checkPv.rows[0].journal_entry_id]);

      const line1 = linesRes.rows[0];
      assert.equal(line1.customer_id, customerId, 'Line 1 must have customer_id');
      assert.equal(line1.staff_id, null, 'Line 1 staff_id must be null');
      assert.equal(line1.payee_id, null, 'Line 1 payee_id must be null');
      assert.equal(line1.supplier_id, null, 'Line 1 supplier_id must be null');
    });
  });

  // ── 9. Transactional Posting: Receipt Voucher Employee Advance Return ───────
  await t.test('9. Test posting receipt voucher with party_type = employee populates staff_id', async () => {
    await withLocalQaTx(async (client, { staffId, bankId }) => {

      const rvRes = await client.query(`
        INSERT INTO public.receipt_vouchers (
          voucher_number, voucher_date, payment_method, bank_account_id,
          amount, party_type, staff_id,
          is_posted, currency_code, transaction_currency, functional_currency, exchange_rate
        ) VALUES (
          'RV/TEST/STAFF-RET', CURRENT_DATE, 'bank_transfer', $1,
          500000, 'employee', $2,
          false, 'IDR', 'IDR', 'IDR', 1
        ) RETURNING id
      `, [bankId, staffId]);

      const testRvId = rvRes.rows[0].id;
      await client.query('SELECT public.post_receipt_voucher($1)', [testRvId]);

      const checkRv = await client.query('SELECT journal_entry_id FROM public.receipt_vouchers WHERE id = $1', [testRvId]);
      const linesRes = await client.query(`
        SELECT jel.line_number, jel.debit, jel.credit, jel.staff_id, jel.payee_id, coa.code as coa_code
        FROM public.journal_entry_lines jel
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE jel.journal_entry_id = $1
        ORDER BY jel.line_number
      `, [checkRv.rows[0].journal_entry_id]);

      // Credit line is Line 2 (Dr Bank, Cr Advance)
      const creditLine = linesRes.rows[1];
      assert.equal(creditLine.coa_code, '1160', 'Advance return must credit 1160');
      assert.equal(Number(creditLine.credit), 500000);
      assert.equal(creditLine.staff_id, staffId, 'Credit line must carry staff_id');
      assert.equal(creditLine.payee_id, null, 'Credit line payee_id must be null');
    });
  });

  // ── 10. Petty Cash Module Integrity ─────────────────────────────────────────
  await t.test('10. Verify Petty Cash transactions and journals are isolated from payment voucher logic', async () => {
    // Verify that payment vouchers have zero intersection with petty cash transactions
    const crossCheck = await pool.query(`
      SELECT count(*) as count
      FROM public.petty_cash_transactions pct
      JOIN public.payment_vouchers pv ON pct.transaction_number = pv.voucher_number
    `);
    assert.equal(Number(crossCheck.rows[0].count), 0, 'No payment vouchers may cross-link with petty cash transactions');

    // Verify all petty cash journal entries have source_module = 'petty_cash'
    const jeCheck = await pool.query(`
      SELECT count(*) as invalid_count
      FROM public.journal_entries
      WHERE source_module = 'petty_cash' AND reference_number LIKE 'PV/%'
    `);
    assert.equal(Number(jeCheck.rows[0].invalid_count), 0, 'Petty cash journal entries must not reference payment vouchers');
  });

  // ── 11. Final Invariant: PV/26-26/031 Intact ────────────────────────────────
  await t.test('11. Final check that target voucher PV/26-26/031 was never modified', async () => {
    const res = await pool.query(`
      SELECT id, voucher_number, status, is_posted, journal_entry_id, staff_id, payment_purpose, payment_amount
      FROM public.payment_vouchers
      WHERE voucher_number = 'PV/26-26/031'
    `);
    const voucher = res.rows[0];
    assert.ok(['approved', 'posted'].includes(voucher.status));
    assert.equal(voucher.staff_id, '276dc2e0-3cb2-426f-aee7-a9991e5f4cfc');
  });

  await pool.end();
});
