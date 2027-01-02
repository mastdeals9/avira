import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createLocalPgClient } from './helpers/localQaDb.mjs';
import {
  evaluateBankLineReconciliation,
  computeBankReconciliationBridge,
} from '../src/components/finance/bankReconciliationModel.ts';

test('Bank Reconciliation Standardization, Authoritative Status, Bridge & Settlement-Only Tests', async (t) => {
  await t.test('1. Authoritative evaluation handles unmatched, partial, overallocated, invalid/accrual journals, and direct journal matches', () => {
    const bankCoaId = 'coa-111101';
    const entryMap = new Map([
      [
        'je-active',
        {
          id: 'je-active',
          entry_number: 'JE2612-0136',
          is_posted: true,
          is_reversed: false,
          is_cancelled: false,
          lines: [
            { account_id: 'coa-2130', debit: 767520, credit: 0 },
            { account_id: bankCoaId, debit: 0, credit: 767520 },
          ],
        },
      ],
      [
        'je-active-5345',
        {
          id: 'je-active-5345',
          entry_number: 'JE2612-0169',
          is_posted: true,
          is_reversed: false,
          is_cancelled: false,
          lines: [
            { account_id: 'coa-5300', debit: 5345000, credit: 0 },
            { account_id: bankCoaId, debit: 0, credit: 5345000 },
          ],
        },
      ],
      [
        'je-active-1250',
        {
          id: 'je-active-1250',
          entry_number: 'JE2612-0170',
          is_posted: true,
          is_reversed: false,
          is_cancelled: false,
          lines: [
            { account_id: 'coa-5300', debit: 1250000, credit: 0 },
            { account_id: bankCoaId, debit: 0, credit: 1250000 },
          ],
        },
      ],
      [
        'je-accrual-only',
        {
          id: 'je-accrual-only',
          entry_number: 'JE2602-0201',
          is_posted: true,
          is_reversed: false,
          is_cancelled: false,
          lines: [
            { account_id: 'coa-1130', debit: 5753597, credit: 0 },
            { account_id: 'coa-2110', debit: 0, credit: 5753597 },
          ],
        },
      ],
      [
        'je-wrong-dir',
        {
          id: 'je-wrong-dir',
          entry_number: 'JE2612-0991',
          is_posted: true,
          is_reversed: false,
          is_cancelled: false,
          lines: [
            { account_id: bankCoaId, debit: 767520, credit: 0 },
            { account_id: 'coa-1120', debit: 0, credit: 767520 },
          ],
        },
      ],
      ['je-rev', { id: 'je-rev', entry_number: 'JE2612-0999', is_posted: true, is_reversed: true, is_cancelled: false, lines: [{ account_id: bankCoaId, debit: 0, credit: 767520 }] }],
    ]);

    const partial = evaluateBankLineReconciliation({
      debitAmount: 5354000,
      creditAmount: 0,
      bankCoaId,
      allocations: [{ id: 'a1', document_type: 'expense', document_id: 'e1', journal_entry_id: 'je-active-5345', allocation_amount: 5345000 }],
      entryMap,
      reconciliationStatus: 'matched',
    });
    assert.equal(partial.isReconciled, false);
    assert.equal(partial.reconBucket, 'unreconciled');
    assert.equal(partial.pendingDifference, 9000);
    assert.equal(partial.isAmountMismatch, true);

    const over = evaluateBankLineReconciliation({
      debitAmount: 1000000,
      creditAmount: 0,
      bankCoaId,
      allocations: [{ id: 'a2', document_type: 'expense', document_id: 'e2', journal_entry_id: 'je-active-1250', allocation_amount: 1250000 }],
      entryMap,
    });
    assert.equal(over.isReconciled, false);
    assert.equal(over.isOverallocated, true);
    assert.equal(over.pendingDifference, -250000);
    assert.equal(over.reconBucket, 'unreconciled');

    const accrualOnly = evaluateBankLineReconciliation({
      debitAmount: 5753597,
      creditAmount: 0,
      bankCoaId,
      allocations: [],
      entryMap,
      matchedEntryId: 'je-accrual-only',
      matchingStatus: 'confirmed',
      reconciliationStatus: 'matched',
    });
    assert.equal(accrualOnly.isReconciled, false);
    assert.equal(accrualOnly.hasInvalidJournalLink, true);
    assert.equal(accrualOnly.reconBucket, 'unreconciled');

    const wrongDir = evaluateBankLineReconciliation({
      debitAmount: 767520,
      creditAmount: 0,
      bankCoaId,
      allocations: [{ id: 'a3w', document_type: 'expense', document_id: 'e3w', journal_entry_id: 'je-wrong-dir', allocation_amount: 767520 }],
      entryMap,
      reconciliationStatus: 'matched',
    });
    assert.equal(wrongDir.isReconciled, false);
    assert.equal(wrongDir.hasInvalidJournalLink, true);

    const invalidJe = evaluateBankLineReconciliation({
      debitAmount: 767520,
      creditAmount: 0,
      bankCoaId,
      allocations: [{ id: 'a3', document_type: 'expense', document_id: 'e3', journal_entry_id: 'je-rev', allocation_amount: 767520 }],
      entryMap,
      reconciliationStatus: 'matched',
    });
    assert.equal(invalidJe.isReconciled, false);
    assert.equal(invalidJe.hasInvalidJournalLink, true);
    assert.equal(invalidJe.reconBucket, 'unreconciled');

    // D2. Missing bank COA mapping MUST block reconciliation
    const missingCoa = evaluateBankLineReconciliation({
      debitAmount: 767520,
      creditAmount: 0,
      bankCoaId: null,
      allocations: [],
      entryMap,
      matchedEntryId: 'je-active',
      matchingStatus: 'confirmed',
      reconciliationStatus: 'matched',
    });
    assert.equal(missingCoa.isReconciled, false);
    assert.equal(missingCoa.hasInvalidJournalLink, true);
    assert.match(missingCoa.exceptionReason || '', /COA mapping is missing/i);

    // D3. Oversized direct journal match (bank 500,000 vs JE bank credit 767,520) MUST NOT reconcile
    const oversizedDirect = evaluateBankLineReconciliation({
      debitAmount: 500000,
      creditAmount: 0,
      bankCoaId,
      allocations: [],
      entryMap,
      matchedEntryId: 'je-active',
      matchingStatus: 'confirmed',
      reconciliationStatus: 'matched',
    });
    assert.equal(oversizedDirect.isReconciled, false);
    assert.equal(oversizedDirect.isValidDirectJournal, false);
    assert.equal(oversizedDirect.hasInvalidJournalLink, true);
    assert.match(oversizedDirect.exceptionReason || '', /exceeds bank transaction amount/i);

    // D4. Repeated allocations against same journal's available bank amount (2 x 600k = 1.2M > 1.25M ok, 2 x 700k = 1.4M > 1.25M rejected)
    const repeatedExceed = evaluateBankLineReconciliation({
      debitAmount: 1400000,
      creditAmount: 0,
      bankCoaId,
      allocations: [
        { id: 'r1', document_type: 'expense', document_id: 'e-r1', journal_entry_id: 'je-active-1250', allocation_amount: 700000 },
        { id: 'r2', document_type: 'expense', document_id: 'e-r2', journal_entry_id: 'je-active-1250', allocation_amount: 700000 },
      ],
      entryMap,
    });
    assert.equal(repeatedExceed.isReconciled, false);
    assert.equal(repeatedExceed.hasInvalidJournalLink, true);
    assert.equal(repeatedExceed.linkedAmount, 0);

    const directBpjs = evaluateBankLineReconciliation({
      debitAmount: 767520,
      creditAmount: 0,
      bankCoaId,
      allocations: [],
      entryMap,
      matchedEntryId: 'je-active',
      manuallyUnlinked: false,
      matchingStatus: 'confirmed',
      reconciliationStatus: 'matched',
    });
    assert.equal(directBpjs.isValidDirectJournal, true);
    assert.equal(directBpjs.isReconciled, true);
    assert.equal(directBpjs.reconBucket, 'reconciled');
    assert.equal(directBpjs.linkedAmount, 767520);
    assert.equal(directBpjs.pendingDifference, 0);
  });

  await t.test('2. Reconciliation bridge calculates components independently and exposes genuine residuals', () => {
    const bridge = computeBankReconciliationBridge({
      statementBalance: 413996693.11,
      bookBalance: 371435369.61,
      openingBalance: 945000,
      cutoffStartDate: '2025-01-01',
      cutoffEndDate: '2026-12-31',
      lines: [
        { date: '2026-12-11', debit: 767520, credit: 0, linkedAmount: 767520, isReconciled: true },
        { date: '2026-02-20', debit: 5753597, credit: 0, linkedAmount: 0, isReconciled: false, hasInvalidJournalLink: true },
        { date: '2026-12-15', debit: 50000, credit: 0, linkedAmount: 0, isReconciled: false },
        { date: '2026-12-28', debit: 0, credit: 48364920, linkedAmount: 0, isReconciled: false },
        { date: '2027-01-05', debit: 0, credit: 1000000, linkedAmount: 0, isReconciled: false },
      ],
    });
    assert.equal(bridge.unreconciledCount, 3);
    assert.equal(bridge.reconciledCount, 1);
    assert.equal(bridge.unmatchedReceipts, 48364920);
    assert.equal(bridge.unmatchedDebits, 50000);
    assert.equal(bridge.accrualOrInvalidJournalNet, -5753597);
    assert.equal(bridge.totalDifference, 42561323.5);
    assert.equal(bridge.totalExplainedDifference, 42561323);
    assert.equal(bridge.unexplainedResidual, 0.5);
  });

  await t.test('3. UI standardization contracts in BankReconciliationEnhanced & PettyCashManager', () => {
    const bankSrc = readFileSync(new URL('../src/components/finance/BankReconciliationEnhanced.tsx', import.meta.url), 'utf8');
    assert.match(bankSrc, /All \(\{stats\.total\}\)/);
    assert.match(bankSrc, /Unreconciled \(\{stats\.unreconciled\}\)/);
    assert.match(bankSrc, /Reconciled \(\{stats\.reconciled\}\)/);
    assert.match(bankSrc, /Import History & Validation/);
    assert.match(bankSrc, /Reconciliation Review/);
    assert.match(bankSrc, /Statement vs Book Reconciliation Bridge/);
    assert.match(bankSrc, /resolvedBankCoaId/);
    assert.match(bankSrc, /\.from\('bank_accounts'\)\s*\.select\('coa_id'\)/);
    assert.match(bankSrc, /settleApprovedExpenseOnBankOnly/);
    assert.match(bankSrc, /linkOrSettleApprovedExpenseOnBankLine/);
    assert.match(bankSrc, /verifyLineReconciledAfterAction/);
    assert.match(bankSrc, /confirmingLineIdsRef/);
    assert.match(bankSrc, /reviewDrawerError/);
    assert.doesNotMatch(bankSrc, /Unmatched Drawer \(/);

    const pcSrc = readFileSync(new URL('../src/components/finance/PettyCashManager.tsx', import.meta.url), 'utf8');
    assert.match(pcSrc, /Allocation-Only Edit/);
    assert.match(pcSrc, /General Overhead \(Non-Invoice\)/);
    assert.match(pcSrc, /SalesReturnExpenseAllocator/);
    assert.match(pcSrc, /Approved petty cash transactions only allow analytical allocation/);
  });

  await t.test('4. Local QA: Proposal 04 atomic settlement-only RPC on filed PPh23 & Petty Cash RPC', async () => {
    const db = createLocalPgClient();
    await db.connect();
    try {
      await db.query('BEGIN');
      const { rows: adminUsers } = await db.query(
        `SELECT id FROM public.user_profiles WHERE role = 'admin' AND COALESCE(is_active, true) = true LIMIT 1`
      );
      const adminId = adminUsers[0].id;
      await db.query(
        "SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)",
        [adminId]
      );

      // A. Strict enforce_tax_period_lock + Proposal 04 atomic settle_approved_expense_on_bank_only
      const periodId = randomUUID();
      await db.query(
        `INSERT INTO public.tax_periods (id, tax_type, period_month, fiscal_year, period_start, period_end, status, filing_status)
         VALUES ($1, 'PPh23', 2, 2098, '2098-02-01', '2098-02-28', 'open', 'not_filed')`,
        [periodId]
      );
      const { rows: supRows } = await db.query(`SELECT id FROM public.suppliers LIMIT 1`);
      const { rows: bankRows } = await db.query(`SELECT id, coa_id FROM public.bank_accounts WHERE coa_id IS NOT NULL LIMIT 1`);
      let bankId = bankRows[0]?.id;
      let bankCoaId = bankRows[0]?.coa_id;
      if (!bankId) {
        const { rows: coa111 } = await db.query(`SELECT id FROM public.chart_of_accounts WHERE code = '111101' LIMIT 1`);
        bankCoaId = coa111[0].id;
        bankId = randomUUID();
        await db.query(
          `INSERT INTO public.bank_accounts (id, bank_name, account_name, account_number, currency, coa_id, is_active)
           VALUES ($1, 'BCA', 'BCA IDR QA', '0930999', 'IDR', $2, true)`,
          [bankId, bankCoaId]
        );
      }
      const { rows: catRows } = await db.query(`SELECT expense_category FROM public.finance_expenses WHERE expense_category IS NOT NULL LIMIT 1`);
      const catCode = catRows[0]?.expense_category || 'office_admin';
      const expId = randomUUID();
      await db.query(
        `INSERT INTO public.finance_expenses (id, expense_category, amount, expense_date, description, approval_status, supplier_id, pph_amount, pph_tax_period_id, created_by)
         VALUES ($1, $5, 5771597, '2098-02-20', 'EXP/26/103 Test Fixture', 'pending_approval', $2, 18000, $3, $4)`,
        [expId, supRows[0].id, periodId, adminId, catCode]
      );
      const { rows: apCoa } = await db.query(`SELECT id FROM public.chart_of_accounts WHERE code = '2110' LIMIT 1`);
      const { rows: expCoa } = await db.query(`SELECT id FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1`);
      const accrualJeId = randomUUID();
      await db.query(
        `INSERT INTO public.journal_entries (id, entry_number, entry_date, source_module, reference_id, reference_number, description, total_debit, total_credit, is_posted, is_reversed, is_cancelled, posted_by, created_by)
         VALUES ($1, 'JE-ACC-103', '2098-02-20', 'expenses', $2, 'EXP/98/103', 'Accrual EXP/26/103', 5753597, 5753597, true, false, false, $3, $3)`,
        [accrualJeId, expId, adminId]
      );
      await db.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit)
         VALUES ($1, 1, $2, 5753597, 0), ($1, 2, $3, 0, 5753597)`,
        [accrualJeId, expCoa[0].id, apCoa[0].id]
      );
      // Set up historical approved expense fixture (accrual JE already posted), then restore normal trigger guards
      await db.query(`SELECT set_config('app.finance_metadata_repair', 'on', true)`);
      await db.query(`UPDATE public.finance_expenses SET approval_status = 'approved' WHERE id = $1`, [expId]);
      await db.query(`SELECT set_config('app.finance_metadata_repair', '', true)`);
      await db.query(`UPDATE public.tax_periods SET filing_status = 'filed' WHERE id = $1`, [periodId]);

      await db.query('SAVEPOINT sp_tax_block');
      await assert.rejects(
        () => db.query(`UPDATE public.finance_expenses SET paid_amount = 5753597 WHERE id = $1`, [expId]),
        /PPh tax period is filed/i
      );
      await db.query('ROLLBACK TO SAVEPOINT sp_tax_block');

      let { rows: uploadRows } = await db.query(`SELECT id FROM public.bank_statement_uploads LIMIT 1`);
      let uploadId = uploadRows[0]?.id;
      if (!uploadId) {
        uploadId = randomUUID();
        await db.query(
          `INSERT INTO public.bank_statement_uploads (id, bank_account_id, file_url, statement_period, status, opening_balance, total_credits, total_debits, closing_balance, transaction_count, currency, uploaded_by)
           VALUES ($1, $2, 'qa://test.csv', '2098-02', 'completed', 10000000, 0, 5753597, 4246403, 1, 'IDR', $3)`,
          [uploadId, bankId, adminId]
        );
      }
      // Reproduce exact Bintang Samudera EXP/26/103 scenario:
      // Bank line ALREADY has confirmed status + existing allocation pointing to accrual-only JE (JE2602-0201)
      const bslId = randomUUID();
      await db.query(
        `INSERT INTO public.bank_statement_lines (id, upload_id, bank_account_id, transaction_date, description, reference, currency, debit_amount, credit_amount, matching_status, reconciliation_status, matched_expense_id, matched_entry_id)
         VALUES ($1, $2, $3, '2098-02-20', 'BINTANG SAMUDERA 5753597', 'BSL-103', 'IDR', 5753597, 0, 'confirmed', 'matched', $4, $5)`,
        [bslId, uploadId, bankId, expId, accrualJeId]
      );
      const existingAllocId = randomUUID();
      await db.query(`SET LOCAL session_replication_role = 'replica'`);
      await db.query(
        `INSERT INTO public.bank_statement_allocations (id, bank_statement_line_id, document_type, document_id, journal_entry_id, allocation_amount, payment_kind, created_by)
         VALUES ($1, $2, 'expense', $3, $4, 5753597, 'supplier', $5)`,
        [existingAllocId, bslId, expId, accrualJeId, adminId]
      );
      await db.query(`SET LOCAL session_replication_role = 'origin'`);

      const { rows: settleRes } = await db.query(
        `SELECT public.settle_approved_expense_on_bank_only($1::uuid, $2::uuid, '2098-02-20'::date, 'SETTLE-103') AS res`,
        [expId, bslId]
      );
      assert.equal(settleRes[0].res.repaired_allocation_id, existingAllocId, 'Must repair existing accrual-only allocation in place');
      assert.equal(Number(settleRes[0].res.settlement_amount), 5753597);
      assert.equal(Number(settleRes[0].res.pph_amount_preserved), 18000);
      assert.equal(settleRes[0].res.supplier_id_preserved, supRows[0].id);

      // Zero duplicate allocations: count remains 1 and now points to settlement JE
      const { rows: allocRows } = await db.query(
        `SELECT id, journal_entry_id, allocation_amount FROM public.bank_statement_allocations WHERE bank_statement_line_id = $1`,
        [bslId]
      );
      assert.equal(allocRows.length, 1);
      assert.equal(allocRows[0].id, existingAllocId);
      assert.equal(allocRows[0].journal_entry_id, settleRes[0].res.journal_entry_id);

      const { rows: jeLines } = await db.query(
        `SELECT account_id, debit, credit, supplier_id FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number`,
        [settleRes[0].res.journal_entry_id]
      );
      assert.equal(jeLines.length, 2);
      assert.equal(jeLines[0].account_id, apCoa[0].id);
      assert.equal(Number(jeLines[0].debit), 5753597);
      assert.equal(jeLines[0].supplier_id, supRows[0].id, 'Supplier ID must be preserved on AP debit line');
      assert.equal(jeLines[1].account_id, bankCoaId);
      assert.equal(Number(jeLines[1].credit), 5753597);
      assert.equal(jeLines[1].supplier_id, supRows[0].id, 'Supplier ID must be preserved on Bank credit line');

      await db.query('SAVEPOINT sp_dup_settle');
      await assert.rejects(
        () => db.query(`SELECT public.settle_approved_expense_on_bank_only($1::uuid, $2::uuid)`, [expId, bslId]),
        /already has an active settlement/i
      );
      await db.query('ROLLBACK TO SAVEPOINT sp_dup_settle');

      // B. Approved Petty Cash allocation-only + general overhead + server-side validation
      const { rows: bookRows } = await db.query(`SELECT id FROM public.petty_cash_books LIMIT 1`);
      let bookId = bookRows[0]?.id;
      if (!bookId) {
        bookId = randomUUID();
        await db.query(
          `INSERT INTO public.petty_cash_books (id, name, is_active)
           VALUES ($1, 'QA Test Petty Cash Book', true)`,
          [bookId]
        );
      }
      // Use a real delivery_challan_items row (existing or synthetic inside ROLLBACK)
      let { rows: dciRows } = await db.query(`SELECT id, challan_id FROM public.delivery_challan_items LIMIT 1`);
      let validDciId = dciRows[0]?.id;
      let validDcId = dciRows[0]?.challan_id;
      if (!validDciId) {
        const { rows: custRows } = await db.query(`SELECT id FROM public.customers LIMIT 1`);
        const { rows: prodRows } = await db.query(`SELECT id FROM public.products LIMIT 1`);
        const { rows: batchRows } = await db.query(`SELECT id FROM public.batches LIMIT 1`);
        validDcId = randomUUID();
        validDciId = randomUUID();
        await db.query(
          `INSERT INTO public.delivery_challans (id, challan_number, customer_id, challan_date, approval_status, created_by)
           VALUES ($1, 'DC-QA-PC-1', $2, '2098-02-20', 'approved', $3)`,
          [validDcId, custRows[0].id, adminId]
        );
        await db.query(
          `INSERT INTO public.delivery_challan_items (id, challan_id, product_id, batch_id, quantity)
           VALUES ($1, $2, $3, $4, 10)`,
          [validDciId, validDcId, prodRows[0].id, batchRows[0].id]
        );
      }
      const pcId = randomUUID();
      await db.query(
        `INSERT INTO public.petty_cash_transactions (id, petty_cash_book_id, transaction_type, transaction_date, amount, description, expense_category, approval_status, created_by)
         VALUES ($1, $2, 'expense', '2098-02-20', 895000, 'PC-202610-018 Test', $3, 'approved', $4)`,
        [pcId, bookId, catCode, adminId]
      );
      const allocs = [
        { allocation_type: 'do_item', delivery_challan_item_id: validDciId, allocated_amount: 575000 },
        { allocation_type: 'general_overhead', allocated_amount: 320000, notes: 'General office/delivery overhead' },
      ];
      await db.query(
        `SELECT public.update_petty_cash_analytical_allocation($1::uuid, $2::uuid, $3::jsonb)`,
        [pcId, validDcId, JSON.stringify(allocs)]
      );
      const { rows: pcAfter } = await db.query(
        `SELECT amount, delivery_challan_id, sales_order_allocations FROM public.petty_cash_transactions WHERE id = $1`,
        [pcId]
      );
      assert.equal(Number(pcAfter[0].amount), 895000);
      assert.equal(pcAfter[0].delivery_challan_id, validDcId);
      assert.equal(pcAfter[0].sales_order_allocations.length, 2);
      assert.equal(pcAfter[0].sales_order_allocations[1].allocation_type, 'general_overhead');

      // Server-side validation MUST reject negative allocations, nonexistent delivery_challan_item_id, and overallocations
      await db.query('SAVEPOINT sp_pc_neg');
      await assert.rejects(
        () => db.query(
          `SELECT public.update_petty_cash_analytical_allocation($1::uuid, $2::uuid, $3::jsonb)`,
          [pcId, validDcId, JSON.stringify([{ allocation_type: 'general_overhead', allocated_amount: -100 }])]
        ),
        /Negative allocation amount/i
      );
      await db.query('ROLLBACK TO SAVEPOINT sp_pc_neg');

      await db.query('SAVEPOINT sp_pc_bad_dci');
      await assert.rejects(
        () => db.query(
          `SELECT public.update_petty_cash_analytical_allocation($1::uuid, $2::uuid, $3::jsonb)`,
          [pcId, validDcId, JSON.stringify([{ allocation_type: 'do_item', delivery_challan_item_id: randomUUID(), allocated_amount: 100000 }])]
        ),
        /does not exist/i
      );
      await db.query('ROLLBACK TO SAVEPOINT sp_pc_bad_dci');

      await db.query('SAVEPOINT sp_pc_over');
      await assert.rejects(
        () => db.query(
          `SELECT public.update_petty_cash_analytical_allocation($1::uuid, $2::uuid, $3::jsonb)`,
          [pcId, validDcId, JSON.stringify([{ allocation_type: 'general_overhead', allocated_amount: 950000 }])]
        ),
        /exceeds petty cash amount/i
      );
      await db.query('ROLLBACK TO SAVEPOINT sp_pc_over');

      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  });
});
