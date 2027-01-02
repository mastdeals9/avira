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
  await t.test('1. Authoritative evaluation handles unmatched, partial, overallocated, invalid journals, and direct journal matches', () => {
    const entryMap = new Map([
      ['je-active', { id: 'je-active', entry_number: 'JE2612-0136', is_posted: true, is_reversed: false, is_cancelled: false }],
      ['je-rev', { id: 'je-rev', entry_number: 'JE2612-0999', is_posted: true, is_reversed: true, is_cancelled: false }],
      ['je-unposted', { id: 'je-unposted', entry_number: 'JE2612-0888', is_posted: false, is_reversed: false, is_cancelled: false }],
    ]);

    // A. Partial payment / small mismatch (e.g., 5,354,000 bank vs 5,345,000 linked = 9,000 pending)
    const partial = evaluateBankLineReconciliation({
      debitAmount: 5354000,
      creditAmount: 0,
      allocations: [{ id: 'a1', document_type: 'expense', document_id: 'e1', journal_entry_id: 'je-active', allocation_amount: 5345000 }],
      entryMap,
      reconciliationStatus: 'matched', // even if stale status says matched, authoritative evidence marks unreconciled!
    });
    assert.equal(partial.isReconciled, false);
    assert.equal(partial.reconBucket, 'unreconciled');
    assert.equal(partial.pendingDifference, 9000);
    assert.equal(partial.isAmountMismatch, true);
    assert.match(partial.exceptionReason || '', /9\.000|9,000/);

    // B. Overallocation (bank 1,000,000 vs linked 1,250,000 = -250,000)
    const over = evaluateBankLineReconciliation({
      debitAmount: 1000000,
      creditAmount: 0,
      allocations: [{ id: 'a2', document_type: 'expense', document_id: 'e2', journal_entry_id: 'je-active', allocation_amount: 1250000 }],
      entryMap,
    });
    assert.equal(over.isReconciled, false);
    assert.equal(over.isOverallocated, true);
    assert.equal(over.pendingDifference, -250000);
    assert.equal(over.reconBucket, 'unreconciled');

    // C. Invalid / reversed journal link
    const invalidJe = evaluateBankLineReconciliation({
      debitAmount: 767520,
      creditAmount: 0,
      allocations: [{ id: 'a3', document_type: 'expense', document_id: 'e3', journal_entry_id: 'je-rev', allocation_amount: 767520 }],
      entryMap,
      reconciliationStatus: 'matched',
    });
    assert.equal(invalidJe.isReconciled, false);
    assert.equal(invalidJe.hasInvalidJournalLink, true);
    assert.equal(invalidJe.reconBucket, 'unreconciled');

    // D. Valid direct journal match without redundant allocations (BPJS Rp 767,520 JE2612-0136)
    const directBpjs = evaluateBankLineReconciliation({
      debitAmount: 767520,
      creditAmount: 0,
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

    // E. Suggested review exception
    const suggested = evaluateBankLineReconciliation({
      debitAmount: 0,
      creditAmount: 48364920,
      allocations: [],
      entryMap,
      matchingStatus: 'suggested',
      hasLegacyLink: true,
    });
    assert.equal(suggested.isReconciled, false);
    assert.equal(suggested.isSuggestedReview, true);
    assert.equal(suggested.reconBucket, 'unreconciled');
  });

  await t.test('2. Reconciliation bridge & historical cutoff dates preserve exact accounting equation', () => {
    const bridge = computeBankReconciliationBridge({
      statementBalance: 413996693.11,
      bookBalance: 371435369.61,
      openingBalance: 945000,
      cutoffStartDate: '2025-01-01',
      cutoffEndDate: '2026-12-31',
      lines: [
        { date: '2026-12-11', debit: 767520, credit: 0, linkedAmount: 767520, isReconciled: true },
        { date: '2026-12-15', debit: 50000, credit: 0, linkedAmount: 0, isReconciled: false },
        { date: '2026-12-28', debit: 0, credit: 48364920, linkedAmount: 0, isReconciled: false },
        { date: '2027-01-05', debit: 0, credit: 1000000, linkedAmount: 0, isReconciled: false }, // outside cutoff
      ],
    });
    assert.equal(bridge.unreconciledCount, 2);
    assert.equal(bridge.reconciledCount, 1);
    assert.equal(bridge.unmatchedReceipts, 48364920);
    assert.equal(bridge.unmatchedDebits, 50000);
    assert.equal(bridge.totalDifference, 42561323.5);
    assert.equal(bridge.invalidOrTimingGlDifference, -5753596.5);
    assert.equal(bridge.unexplainedResidual, 0);
  });

  await t.test('3. UI standardization contracts in BankReconciliationEnhanced & PettyCashManager', () => {
    const bankSrc = readFileSync(new URL('../src/components/finance/BankReconciliationEnhanced.tsx', import.meta.url), 'utf8');
    assert.match(bankSrc, /All \(\{stats\.total\}\)/);
    assert.match(bankSrc, /Unreconciled \(\{stats\.unreconciled\}\)/);
    assert.match(bankSrc, /Reconciled \(\{stats\.reconciled\}\)/);
    assert.match(bankSrc, /Import History & Validation/);
    assert.match(bankSrc, /Reconciliation Review/);
    assert.match(bankSrc, /Statement vs Book Reconciliation Bridge/);
    assert.doesNotMatch(bankSrc, /Unmatched Drawer \(/);

    const pcSrc = readFileSync(new URL('../src/components/finance/PettyCashManager.tsx', import.meta.url), 'utf8');
    assert.match(pcSrc, /Allocation-Only Edit/);
    assert.match(pcSrc, /General Overhead \(Non-Invoice\)/);
  });

  await t.test('4. Local QA: settlement-only on filed PPh23 expense & approved petty cash allocation-only + general overhead', async () => {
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

      // A. Settlement-only update on filed PPh23 period (Proposal 04)
      const periodId = randomUUID();
      await db.query(
        `INSERT INTO public.tax_periods (id, tax_type, period_month, fiscal_year, period_start, period_end, status, filing_status)
         VALUES ($1, 'PPh23', 2, 2098, '2098-02-01', '2098-02-28', 'open', 'not_filed')`,
        [periodId]
      );
      const { rows: supRows } = await db.query(`SELECT id FROM public.suppliers LIMIT 1`);
      const { rows: bankRows } = await db.query(`SELECT id FROM public.bank_accounts LIMIT 1`);
      const { rows: catRows } = await db.query(`SELECT expense_category FROM public.finance_expenses WHERE expense_category IS NOT NULL LIMIT 1`);
      const catCode = catRows[0]?.expense_category || 'office_admin';
      const { rows: pphCoa } = await db.query(`SELECT id FROM public.chart_of_accounts WHERE code IN ('2131', '2132') LIMIT 1`);
      if (pphCoa.length === 0) {
        await db.query(
          `INSERT INTO public.chart_of_accounts (id, code, name, account_type, normal_balance, is_active)
           VALUES ($1, '2131', 'PPh Payable', 'liability', 'credit', true),
                  ($2, '2132', 'PPh 23 Payable', 'liability', 'credit', true)
           ON CONFLICT DO NOTHING`,
          [randomUUID(), randomUUID()]
        );
      }
      const expId = randomUUID();
      await db.query(
        `INSERT INTO public.finance_expenses (id, expense_category, amount, expense_date, description, approval_status, supplier_id, pph_amount, pph_tax_period_id, created_by)
         VALUES ($1, $5, 5753597, '2098-02-20', 'EXP/26/103 Test Fixture', 'pending_approval', $2, 18000, $3, $4)`,
        [expId, supRows[0].id, periodId, adminId, catCode]
      );
      await db.query(`UPDATE public.tax_periods SET filing_status = 'filed' WHERE id = $1`, [periodId]);

      // Protected tax/basis change must STILL be blocked
      await db.query('SAVEPOINT sp_tax_block');
      await assert.rejects(
        () => db.query(`UPDATE public.finance_expenses SET pph_amount = 20000 WHERE id = $1`, [expId]),
        /PPh tax period is filed/i
      );
      await db.query('ROLLBACK TO SAVEPOINT sp_tax_block');

      // Settlement-only update MUST succeed without modifying PPh23 or reopening period
      await db.query(
        `UPDATE public.finance_expenses
         SET payment_method = 'cash', paid_by = 'cash', paid_amount = 5753597, payment_reference = 'SETTLE-103'
         WHERE id = $1`,
        [expId]
      );
      const { rows: settledRow } = await db.query(
        `SELECT paid_amount, pph_amount, payment_reference FROM public.finance_expenses WHERE id = $1`,
        [expId]
      );
      assert.equal(Number(settledRow[0].paid_amount), 5753597);
      assert.equal(Number(settledRow[0].pph_amount), 18000);
      assert.equal(settledRow[0].payment_reference, 'SETTLE-103');

      // B. Approved Petty Cash allocation-only + general overhead via update_petty_cash_analytical_allocation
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
      const pcId = randomUUID();
      await db.query(
        `INSERT INTO public.petty_cash_transactions (id, petty_cash_book_id, transaction_type, transaction_date, amount, description, expense_category, approval_status, created_by)
         VALUES ($1, $2, 'expense', '2098-02-20', 895000, 'PC-202610-018 Test', $3, 'approved', $4)`,
        [pcId, bookId, catCode, adminId]
      );
      const allocs = [
        { allocation_type: 'do_item', delivery_challan_item_id: randomUUID(), allocated_amount: 575000 },
        { allocation_type: 'general_overhead', allocated_amount: 320000, notes: 'General office/delivery overhead' },
      ];
      await db.query(
        `SELECT public.update_petty_cash_analytical_allocation($1::uuid, NULL::uuid, $2::jsonb)`,
        [pcId, JSON.stringify(allocs)]
      );
      const { rows: pcAfter } = await db.query(
        `SELECT amount, sales_order_allocations FROM public.petty_cash_transactions WHERE id = $1`,
        [pcId]
      );
      assert.equal(Number(pcAfter[0].amount), 895000);
      assert.equal(pcAfter[0].sales_order_allocations.length, 2);
      assert.equal(pcAfter[0].sales_order_allocations[1].allocation_type, 'general_overhead');

      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  });
});
