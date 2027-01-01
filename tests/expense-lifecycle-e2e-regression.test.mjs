import { createLocalPgClient } from './helpers/localQaDb.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';

const { Client } = pg;
const MIGRATION_PATH = 'supabase/migrations/20261130040000_final_production_accounting_closure.sql';

test('End-to-End Dynamic Expense Lifecycle: 13 Mandatory Regression Scenarios (ROLLBACK-safe)', async () => {
  const migSql = fs.readFileSync(MIGRATION_PATH, 'utf8');

  const c = createLocalPgClient();
  await c.connect();
  const reconciliations = [];

  try {
    await c.query('BEGIN');

    // Pick existing master records for realistic FK setup
    const { rows: [admin] } = await c.query("SELECT id FROM user_profiles WHERE role = 'admin' LIMIT 1");
    const { rows: [supplier] } = await c.query('SELECT id FROM suppliers LIMIT 1');
    const { rows: [product] } = await c.query('SELECT id FROM products LIMIT 1');
    const { rows: [customer] } = await c.query('SELECT id FROM customers LIMIT 1');
    const { rows: [bankAcct] } = await c.query("SELECT id, coa_id FROM bank_accounts WHERE upper(currency) = 'IDR' AND coa_id IS NOT NULL LIMIT 1");
    const { rows: [dutyAcc] } = await c.query("SELECT public.get_expense_account_id('duty_customs') AS id");
    const { rows: [ppnAcc] } = await c.query('SELECT public.get_ppn_input_account_id() AS id');
    const { rows: [apAcc] } = await c.query("SELECT id FROM chart_of_accounts WHERE code = '2110' LIMIT 1");

    await c.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
    await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [admin.id]);

    // -------------------------------------------------------------------------
    // Scenario 1: Editing an approved expense amount
    // -------------------------------------------------------------------------
    const { rows: [opExp] } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, amount, expense_date, description, approval_status, payment_method, supplier_id
      ) VALUES (
        'office_supplies', 1000000, '2026-11-15', 'TEST S1 Office Supplies', 'approved', 'bank_transfer', $1
      ) RETURNING id
    `, [supplier.id]);
    const s1Before = (await c.query("SELECT id, total_debit FROM journal_entries WHERE reference_id = $1 AND source_module IN ('expense','expenses') AND NOT COALESCE(is_reversed,false)", [opExp.id])).rows;
    await c.query('UPDATE finance_expenses SET amount = 1250000 WHERE id = $1', [opExp.id]);
    const s1After = (await c.query("SELECT id, total_debit FROM journal_entries WHERE reference_id = $1 AND source_module IN ('expense','expenses') AND NOT COALESCE(is_reversed,false)", [opExp.id])).rows;
    assert.equal(s1Before.length, 1);
    assert.equal(s1After.length, 1);
    assert.equal(s1After[0].id, s1Before[0].id);
    assert.equal(Number(s1After[0].total_debit), 1250000);
    reconciliations.push({ scenario: 1, before: 1000000, after: Number(s1After[0].total_debit), jeCount: s1After.length });

    // -------------------------------------------------------------------------
    // Scenario 2: Editing a PIB duty breakdown auto-reverses superseded adjustment
    // -------------------------------------------------------------------------
    const { rows: [pibCnt] } = await c.query("INSERT INTO import_containers (container_ref, import_date, status) VALUES ('TEST-S2-CNT', '2026-11-15', 'draft') RETURNING id");
    const { rows: [pibExp] } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, import_container_id, amount, pib_bm_amount, pib_ppn_amount, pib_pph_amount,
        expense_date, description, approval_status, payment_method
      ) VALUES (
        'pib_import', $1, 141563613, 36446575, 85650988, 19466050,
        '2026-11-15', 'TEST S2 PIB', 'approved', 'bank_transfer'
      ) RETURNING id
    `, [pibCnt.id]);
    const { rows: [adjJe] } = await c.query(`
      INSERT INTO journal_entries (
        entry_number, entry_date, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, is_reversed, is_cancelled
      ) VALUES (
        'JE-S2-ADJ', '2026-11-15', 'customs_duty_adjustment', $1, 'S2-DUTY-ADJ',
        'S2 duty adj', 632425, 632425, true, false, false
      ) RETURNING id
    `, [pibExp.id]);
    await c.query("INSERT INTO journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, description) VALUES ($1,1,$2,632425,0,'Duty'),($1,2,$3,0,632425,'AP')", [adjJe.id, dutyAcc.id, apAcc.id]);
    await c.query('UPDATE finance_expenses SET amount = 142196038, pib_bm_amount = 37079000 WHERE id = $1', [pibExp.id]);
    const { rows: [adjState] } = await c.query('SELECT is_reversed, reversed_by_id FROM journal_entries WHERE id = $1', [adjJe.id]);
    assert.equal(adjState.is_reversed, true);
    assert.ok(adjState.reversed_by_id);
    reconciliations.push({ scenario: 2, beforeBM: 36446575, afterBM: 37079000, adjReversed: adjState.is_reversed });

    // -------------------------------------------------------------------------
    // Scenario 3, 7, 8, 13: Freight/Broker + Multi-batch + Partially Sold + Repeated Recalc
    // -------------------------------------------------------------------------
    const { rows: [mbCnt] } = await c.query("INSERT INTO import_containers (container_ref, import_date, status, allocation_method) VALUES ('TEST-MB-CNT', '2026-11-15', 'draft', 'invoice_value') RETURNING id");
    await c.query(`SELECT set_config('app.canonical_stock_engine', 'on', true)`);
    const { rows: [b1] } = await c.query(`
      INSERT INTO batches (batch_number, product_id, import_container_id, import_price, import_quantity, current_stock, import_date, cost_locked)
      VALUES ('TEST-B1', $1, $2, 100000, 10, 10, '2026-11-15', false) RETURNING id
    `, [product.id, mbCnt.id]);
    const { rows: [b2] } = await c.query(`
      INSERT INTO batches (batch_number, product_id, import_container_id, import_price, import_quantity, current_stock, import_date, cost_locked)
      VALUES ('TEST-B2', $1, $2, 100000, 10, 10, '2026-11-15', false) RETURNING id
    `, [product.id, mbCnt.id]);
    await c.query(`SELECT set_config('app.canonical_stock_engine', 'off', true)`);

    // Sell 4 units from Batch 1
    const { rows: [si] } = await c.query(`
      INSERT INTO sales_invoices (invoice_number, customer_id, invoice_date, subtotal, tax_amount, total_amount, document_status, payment_status)
      VALUES ('TEST-SI-S8', $1, '2026-11-16', 600000, 0, 600000, 'posted', 'pending') RETURNING id
    `, [customer.id]);
    await c.query(`SELECT set_config('app.skip_dc_item_trigger', 'true', true)`);
    const { rows: [sii] } = await c.query(`
      INSERT INTO sales_invoice_items (invoice_id, product_id, batch_id, quantity, unit_price, cogs_total_cost, cogs_unit_cost)
      VALUES ($1, $2, $3, 4, 150000, 400000, 100000) RETURNING id
    `, [si.id, product.id, b1.id]);
    await c.query(`SELECT set_config('app.skip_dc_item_trigger', 'off', true)`);

    // Add freight expense 2,000,000 -> 1,000,000 per batch -> +100,000/unit -> sold 4 units COGS becomes 440,000 (+40,000? Wait: 1,000,000 / 10 = 100,000/unit -> unit cost 200,000 -> 4 units = 800,000!)
    const { rows: [frExp] } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, import_container_id, include_in_landed_cost, amount, expense_date, description, approval_status, payment_method, supplier_id
      ) VALUES (
        'freight_import', $1, true, 2000000, '2026-11-15', 'TEST S3 Freight', 'approved', 'bank_transfer', $2
      ) RETURNING id
    `, [mbCnt.id, supplier.id]);

    const s3Batches1 = (await c.query('SELECT id, cost_per_unit, import_cost_allocated FROM batches WHERE id IN ($1, $2) ORDER BY batch_number', [b1.id, b2.id])).rows;
    assert.equal(Number(s3Batches1[0].import_cost_allocated), 1000000);
    assert.equal(Number(s3Batches1[1].import_cost_allocated), 1000000);
    assert.equal(Number(s3Batches1[0].cost_per_unit), 200000);

    // Edit freight 2,000,000 -> 3,000,000 -> +1,500,000 per batch -> unit cost 250,000 -> 4 sold units = 1,000,000 COGS
    await c.query('UPDATE finance_expenses SET amount = 3000000 WHERE id = $1', [frExp.id]);
    const s3Batches2 = (await c.query('SELECT id, cost_per_unit, import_cost_allocated FROM batches WHERE id IN ($1, $2) ORDER BY batch_number', [b1.id, b2.id])).rows;
    const { rows: [siiAfter] } = await c.query('SELECT cogs_total_cost, cogs_unit_cost FROM sales_invoice_items WHERE id = $1', [sii.id]);
    assert.equal(Number(s3Batches2[0].import_cost_allocated), 1500000);
    assert.equal(Number(s3Batches2[1].import_cost_allocated), 1500000);
    assert.equal(Number(s3Batches2[0].cost_per_unit), 250000);
    assert.equal(Number(siiAfter.cogs_total_cost), 1000000);

    // Scenario 13: Repeated recalculation x3 produces identical costs & zero extra JEs
    const jeCountBeforeRecalc = (await c.query('SELECT count(*)::int AS cnt FROM journal_entries')).rows[0].cnt;
    await c.query('SELECT public.reallocate_container_costs($1)', [mbCnt.id]);
    await c.query('SELECT public.reallocate_container_costs($1)', [mbCnt.id]);
    await c.query('SELECT public.reallocate_container_costs($1)', [mbCnt.id]);
    const jeCountAfterRecalc = (await c.query('SELECT count(*)::int AS cnt FROM journal_entries')).rows[0].cnt;
    const s3Batches3 = (await c.query('SELECT id, cost_per_unit, import_cost_allocated FROM batches WHERE id IN ($1, $2) ORDER BY batch_number', [b1.id, b2.id])).rows;
    assert.deepEqual(s3Batches3, s3Batches2);
    assert.equal(jeCountAfterRecalc, jeCountBeforeRecalc);
    reconciliations.push({ scenario: '3/7/8/13', beforeCogs: 400000, afterCogs: Number(siiAfter.cogs_total_cost), b1Alloc: 1500000, b2Alloc: 1500000, extraJEs: 0 });

    // -------------------------------------------------------------------------
    // Scenario 4 & 5: Synthetic expense link -> unlink -> relink + duplicate re-save
    // -------------------------------------------------------------------------
    const { rows: [upload221] } = await c.query(`
      INSERT INTO public.bank_statement_uploads (
        bank_account_id, upload_date, statement_period, statement_start_date, statement_end_date,
        currency, opening_balance, closing_balance, total_credits, total_debits, transaction_count,
        status, uploaded_by
      ) VALUES ($1, CURRENT_DATE, '2026-11', '2026-11-01', '2026-11-30', 'IDR', 0, 0, 0, 142196038, 1, 'completed', $2)
      RETURNING id
    `, [bankAcct.id, admin.id]);
    const { rows: [bsl221] } = await c.query(`
      INSERT INTO public.bank_statement_lines (
        upload_id, bank_account_id, transaction_date, description, reference,
        debit_amount, credit_amount, running_balance, statement_balance, currency,
        reconciliation_status, payment_kind
      ) VALUES ($1, $2, '2026-11-20', 'QA E2E Relink', 'QA/E2E/221', 142196038, 0, 500000000, 500000000, 'IDR', 'unmatched', 'unclassified')
      RETURNING id
    `, [upload221.id, bankAcct.id]);
    const { rows: [exp221] } = await c.query(`
      INSERT INTO public.finance_expenses (
        voucher_number, expense_date, expense_category, expense_type,
        amount, dpp_amount, ppn_amount, bank_account_id, approval_status, description, created_by
      ) VALUES ('EXP/QA/E2E-221', '2026-11-20', 'freight_import', 'import', 142196038, 142196038, 0, $1, 'approved', 'QA E2E Relink', $2)
      RETURNING id
    `, [bankAcct.id, admin.id]);
    const exp221Id = exp221.id;
    const bankLine221 = bsl221.id;
    await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [bankLine221, exp221Id]);
    const alloc221 = (await c.query('SELECT id FROM bank_statement_allocations WHERE bank_statement_line_id = $1', [bankLine221])).rows[0];
    await c.query('SELECT public.unmatch_bank_statement_allocation($1)', [alloc221.id]);
    const l1 = (await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [bankLine221, exp221Id])).rows[0].res;
    const l2 = (await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', NULL) AS res", [bankLine221, exp221Id])).rows[0].res;
    assert.equal(l2.status, 'already_linked');
    const payJe221 = (await c.query("SELECT count(*)::int AS cnt FROM journal_entries WHERE source_module = 'expense_payment' AND reference_id = $1 AND is_posted AND NOT COALESCE(is_reversed,false) AND NOT COALESCE(is_cancelled,false)", [exp221Id])).rows[0].cnt;
    assert.equal(payJe221, 1);
    reconciliations.push({ scenario: '4/5 (EXP/26/221)', activePayJEs: payJe221, relinkStatus: l2.status, jeId: l1.journal_entry_id });

    // -------------------------------------------------------------------------
    // Scenario 6: Multiple & partial payments
    // -------------------------------------------------------------------------
    const { rows: [partExp] } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, amount, expense_date, description, approval_status, payment_method, supplier_id
      ) VALUES (
        'office_supplies', 1000000, '2026-11-15', 'TEST S6 Partial', 'approved', 'bank_transfer', $1
      ) RETURNING id
    `, [supplier.id]);
    const { rows: [upload] } = await c.query('SELECT id FROM bank_statement_uploads LIMIT 1');
    const { rows: [bl1] } = await c.query(`
      INSERT INTO bank_statement_lines (upload_id, bank_account_id, transaction_date, description, debit_amount, credit_amount, currency, reconciliation_status)
      VALUES ($1, $2, '2026-11-16', 'PARTIAL 1', 400000, 0, 'IDR', 'unmatched') RETURNING id
    `, [upload.id, bankAcct.id]);
    const { rows: [bl2] } = await c.query(`
      INSERT INTO bank_statement_lines (upload_id, bank_account_id, transaction_date, description, debit_amount, credit_amount, currency, reconciliation_status)
      VALUES ($1, $2, '2026-11-17', 'PARTIAL 2', 600000, 0, 'IDR', 'unmatched') RETURNING id
    `, [upload.id, bankAcct.id]);
    await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', 400000)", [bl1.id, partExp.id]);
    const midPaid = (await c.query('SELECT paid_amount FROM finance_expenses WHERE id = $1', [partExp.id])).rows[0].paid_amount;
    await c.query("SELECT public.link_bank_statement_line($1, 'expense', $2, 'supplier', 600000)", [bl2.id, partExp.id]);
    const endPaid = (await c.query('SELECT paid_amount FROM finance_expenses WHERE id = $1', [partExp.id])).rows[0].paid_amount;
    const partPayJEs = (await c.query("SELECT count(*)::int AS cnt FROM journal_entries WHERE source_module = 'expense_payment' AND reference_id = $1 AND NOT COALESCE(is_reversed,false)", [partExp.id])).rows[0].cnt;
    assert.equal(Number(midPaid), 400000);
    assert.equal(Number(endPaid), 1000000);
    assert.equal(partPayJEs, 2);
    reconciliations.push({ scenario: 6, afterPart1: 400000, afterPart2: 1000000, paymentJEs: partPayJEs });

    // -------------------------------------------------------------------------
    // Scenario 9: Dynamic container reallocation preserves cost_locked = true
    // -------------------------------------------------------------------------
    await c.query('UPDATE batches SET cost_locked = true WHERE id = $1', [b1.id]);
    await c.query('UPDATE finance_expenses SET amount = 4000000 WHERE id = $1', [frExp.id]);
    const { rows: [b1LockedAfter] } = await c.query('SELECT cost_per_unit, cost_locked FROM batches WHERE id = $1', [b1.id]);
    assert.equal(b1LockedAfter.cost_locked, true, 'cost_locked flag must remain true');
    assert.equal(Number(b1LockedAfter.cost_per_unit), 300000, 'Dynamic container reallocation updates cost_per_unit accurately');
    reconciliations.push({ scenario: 9, costLockedPreserved: true, unitCost: Number(b1LockedAfter.cost_per_unit) });

    // -------------------------------------------------------------------------
    // Scenario 10: Recoverable PPN & PPh posted to tax accounts, NOT landed cost
    // -------------------------------------------------------------------------
    await c.query(`
      INSERT INTO chart_of_accounts (code, name, account_type, account_group, normal_balance, is_active)
      VALUES
        ('2131', 'PPh 21 Payable', 'liability', 'Current Liabilities', 'credit', true),
        ('2132', 'PPh 23 Payable', 'liability', 'Current Liabilities', 'credit', true),
        ('2133', 'PPh Final Payable', 'liability', 'Current Liabilities', 'credit', true)
      ON CONFLICT (code) DO UPDATE SET is_active = true
    `);
    const { rows: [pph23Coa] } = await c.query("SELECT id FROM chart_of_accounts WHERE code = '2132' LIMIT 1");
    let { rows: [pphCode] } = await c.query("SELECT id FROM tax_codes WHERE tax_type ILIKE 'PPh%' AND (collection_account_id IS NOT NULL OR payment_account_id IS NOT NULL) LIMIT 1");
    if (!pphCode) {
      pphCode = (await c.query("INSERT INTO tax_codes (code, name, tax_type, rate, collection_account_id, payment_account_id) VALUES ('PPH23', 'PPh Pasal 23', 'PPh23', 2, $1, $1) RETURNING id", [pph23Coa.id])).rows[0];
    }
    const { rows: [taxExp] } = await c.query(`
      INSERT INTO finance_expenses (
        expense_category, import_container_id, include_in_landed_cost, amount, ppn_amount, pph_amount, pph_code_id,
        expense_date, description, approval_status, payment_method, supplier_id
      ) VALUES (
        'freight_import', $1, true, 1000000, 110000, 20000, $3,
        '2026-11-15', 'TEST S10 Taxed Freight', 'approved', 'bank_transfer', $2
      ) RETURNING id
    `, [pibCnt.id, supplier.id, pphCode.id]);
    const poolWithTax = (await c.query('SELECT public.calculate_container_landed_cost_pool($1) AS pool', [pibCnt.id])).rows[0].pool;
    const ppnLine = (await c.query(`
      SELECT jel.debit FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      WHERE je.reference_id = $1 AND je.source_module IN ('expense','expenses') AND jel.account_id = $2
    `, [taxExp.id, ppnAcc.id])).rows[0];
    assert.equal(Number(poolWithTax), 1000000);
    assert.equal(Number(ppnLine.debit), 110000);
    reconciliations.push({ scenario: 10, containerPool: Number(poolWithTax), ppnInputDebit: Number(ppnLine.debit) });

    // -------------------------------------------------------------------------
    // Scenario 11: Ordinary operating expense does not enter container pool
    // -------------------------------------------------------------------------
    await c.query(`
      INSERT INTO finance_expenses (
        expense_category, import_container_id, include_in_landed_cost, amount, expense_date, description, approval_status, payment_method, supplier_id
      ) VALUES (
        'office_supplies', $1, false, 500000, '2026-11-15', 'TEST S11 Ordinary', 'approved', 'bank_transfer', $2
      )
    `, [pibCnt.id, supplier.id]);
    const poolAfterOp = (await c.query('SELECT public.calculate_container_landed_cost_pool($1) AS pool', [pibCnt.id])).rows[0].pool;
    assert.equal(Number(poolAfterOp), 1000000);
    reconciliations.push({ scenario: 11, poolUnchanged: Number(poolAfterOp) === 1000000 });

    // -------------------------------------------------------------------------
    // Scenario 12: Metadata-only edit on historical paid tax expense with NULL payment_method
    // -------------------------------------------------------------------------
    const { rows: [s12Exp] } = await c.query(`
      INSERT INTO finance_expenses (
        voucher_number, expense_date, expense_category, expense_type, supplier_id,
        amount, dpp_amount, ppn_amount, approval_status, payment_method, description, created_by
      ) VALUES (
        'EXP/QA/S12-META', '2026-11-15', 'bank_charges', 'general', $2,
        5200000, 5200000, 572000, 'pending_approval', 'bank_transfer', 'QA S12 paid null method', $1
      ) RETURNING id
    `, [admin.id, supplier.id]);
    await c.query(`SELECT public.approve_finance_expense($1::uuid, $2::uuid)`, [s12Exp.id, admin.id]);
    await c.query(`SET LOCAL app.finance_metadata_repair = 'on'`);
    await c.query(`UPDATE finance_expenses SET paid_amount = 5200000, payment_method = NULL WHERE id = $1`, [s12Exp.id]);
    await c.query(`SET LOCAL app.finance_metadata_repair = 'off'`);
    await c.query("UPDATE finance_expenses SET description = description || ' [S12]' WHERE id = $1", [s12Exp.id]);
    await c.query('SAVEPOINT sp_s12');
    await assert.rejects(
      () => c.query("UPDATE finance_expenses SET paid_amount = 5200001 WHERE id = $1", [s12Exp.id]),
      /Please select a valid payment method for this paid expense\./
    );
    await c.query('ROLLBACK TO SAVEPOINT sp_s12');
    reconciliations.push({ scenario: 12, metadataEditAllowed: true, invalidPaymentBlocked: true });

    console.log('RECONCILIATIONS:', JSON.stringify(reconciliations));
    await c.query('ROLLBACK');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await c.end();
  }
});
