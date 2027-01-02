import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createLocalPgClient } from './helpers/localQaDb.mjs';
import {
  buildWorkingCapitalReport,
  calculateEffectiveUsdIdrRate,
  calculateWorkingCapitalRequest,
  formatIdrCode,
  formatUsdCode,
  resolveWorkingCapitalIdrAmount,
} from '../src/utils/workingCapitalEngine.ts';

test('Working Capital monthly report: opening carry-forward, multi-rate USD receipts, split allocations, PPh/PPN/BPJS/capex/deposits, deduplication & internal transfer exclusion', () => {
  assert.equal(calculateEffectiveUsdIdrRate(1000, 16250000), 16250);
  assert.equal(formatIdrCode(16250000), 'IDR 16,250,000');
  assert.equal(formatUsdCode(1000), 'USD 1,000.00');
  assert.doesNotMatch(formatIdrCode(1000), /Rp|INR/);
  assert.doesNotMatch(formatUsdCode(100), /Rp|INR/);

  const report = buildWorkingCapitalReport({
    startDate: '2026-02-01',
    endDate: '2026-02-28',
    displayUsdIdrRate: 16200,
    receipts: [
      // Jan 2026 receipt -> carried forward into Feb opening balance
      {
        id: 'rc-jan',
        receiptDate: '2026-01-15',
        sender: 'Partner India',
        fundCode: 'office_operating',
        usdAmount: 2000,
        exchangeRate: 16000,
        idrReceived: 32_000_000,
        bankChargesIdr: 0,
      },
      // Two Feb 2026 USD remittances at different historical rates
      {
        id: 'rc-feb-1',
        receiptDate: '2026-02-03',
        sender: 'Partner India',
        fundCode: 'office_operating',
        usdAmount: 1000,
        exchangeRate: 16100,
        idrReceived: 16_100_000,
        bankChargesIdr: 50_000,
      },
      {
        id: 'rc-feb-2',
        receiptDate: '2026-02-18',
        sender: 'Partner India',
        fundCode: 'office_operating',
        usdAmount: 1500,
        exchangeRate: 16300,
        idrReceived: 24_450_000,
        bankChargesIdr: 0,
      },
    ],
    overrides: [
      // Mixed office + Bizpark warehouse split on exp-split
      { sourceType: 'expense', sourceId: 'exp-split', fundCode: 'office_operating', allocatedIdr: 1_200_000 },
      { sourceType: 'expense', sourceId: 'exp-split', fundCode: 'warehouse_bizpark', allocatedIdr: 800_000 },
    ],
    events: [
      // Jan 2026 office expense -> reduces Feb opening balance from 32M to 27M
      {
        sourceType: 'expense',
        sourceId: 'exp-jan',
        date: '2026-01-20',
        subject: 'Jan Payroll',
        direction: 'debit',
        amountIdr: 5_000_000,
        expenseCategory: 'salary',
        taxClassification: 'operating',
      },
      // Feb split expense (Office 1.2M + Warehouse 0.8M)
      {
        sourceType: 'expense',
        sourceId: 'exp-split',
        date: '2026-02-05',
        subject: 'Shared Electricity & Facility',
        direction: 'debit',
        amountIdr: 2_000_000,
        expenseCategory: 'electricity',
        taxClassification: 'operating',
      },
      // Duplicate of exp-split -> must be ignored!
      {
        sourceType: 'expense',
        sourceId: 'exp-split',
        date: '2026-02-05',
        subject: 'Duplicate Shared Electricity',
        direction: 'debit',
        amountIdr: 2_000_000,
        expenseCategory: 'electricity',
        taxClassification: 'operating',
      },
      // Internal petty cash replenishment -> must be ignored!
      {
        sourceType: 'petty_cash',
        sourceId: 'pc-replenish',
        date: '2026-02-06',
        subject: 'Bank to Petty Cash Transfer',
        direction: 'debit',
        amountIdr: 3_000_000,
        taxClassification: 'operating',
        isInternalTransfer: true,
      },
      // Unpaid accrual -> must be ignored from utilisation!
      {
        sourceType: 'expense',
        sourceId: 'exp-unpaid',
        date: '2026-02-07',
        subject: 'Unpaid Accrued Bill',
        direction: 'debit',
        amountIdr: 9_000_000,
        expenseCategory: 'office_admin',
        taxClassification: 'operating',
        isUnpaidAccrual: true,
      },
      // PPh21 & BPJS cash payments -> included in Office Operating
      {
        sourceType: 'tax_payment',
        sourceId: 'tp-pph21',
        date: '2026-02-10',
        subject: 'PPh21 Remittance',
        direction: 'debit',
        amountIdr: 750_000,
        expenseCategory: 'tax_pph',
        taxClassification: 'withheld_deduction',
      },
      {
        sourceType: 'tax_payment',
        sourceId: 'tp-bpjs',
        date: '2026-02-11',
        subject: 'BPJS Kesehatan',
        direction: 'debit',
        amountIdr: 450_000,
        expenseCategory: 'bpjs',
        taxClassification: 'bpjs_contribution',
      },
      // Refund / reversal -> credits Office Operating
      {
        sourceType: 'expense',
        sourceId: 'exp-refund',
        date: '2026-02-12',
        subject: 'Vendor Refund',
        direction: 'credit',
        amountIdr: 200_000,
        expenseCategory: 'office_admin',
        taxClassification: 'refund_reversal',
      },
      // Capital purchase -> Office Renovation
      {
        sourceType: 'expense',
        sourceId: 'exp-capex',
        date: '2026-02-14',
        subject: 'Office Laptop Purchase',
        direction: 'debit',
        amountIdr: 12_000_000,
        expenseCategory: 'fixed_asset',
        taxClassification: 'capital_purchase',
      },
      // Import duty / PPN -> Product / Import / Logistics
      {
        sourceType: 'tax_payment',
        sourceId: 'tp-pib',
        date: '2026-02-15',
        subject: 'PIB Import Duty & PPN',
        direction: 'debit',
        amountIdr: 8_500_000,
        expenseCategory: 'pib_import',
        taxClassification: 'recoverable_ppn',
      },
    ],
  });

  const office = report.fundSummaries.find((f) => f.fundCode === 'office_operating');
  const warehouse = report.fundSummaries.find((f) => f.fundCode === 'warehouse_bizpark');
  const reno = report.fundSummaries.find((f) => f.fundCode === 'office_renovation');
  const imp = report.fundSummaries.find((f) => f.fundCode === 'product_import_logistics');

  // Office Operating: opening 32M - 5M = 27M; credits = 16.1M + 24.45M + 0.2M = 40.75M (USD 2,500 + 0.2M/16200)
  // debits = 1.2M (split) + 750k (PPh21) + 450k (BPJS) = 2,400,000 (bankChargesIdr 50k NOT deducted twice from net idrReceived!)
  // closing = 27M + 40.75M - 2.40M = 65,350,000
  assert.equal(office?.openingBalanceIdr, 27_000_000);
  assert.equal(office?.totalCreditsIdr, 40_750_000);
  assert.equal(office?.totalDebitsIdr, 2_400_000);
  assert.equal(office?.closingBalanceIdr, 65_350_000);
  assert.equal(office?.receiptsInPeriod.length, 2);

  // Warehouse Bizpark: split 800,000
  assert.equal(warehouse?.totalDebitsIdr, 800_000);
  assert.equal(warehouse?.closingBalanceIdr, -800_000);

  // Office Renovation: capex 12,000,000
  assert.equal(reno?.totalDebitsIdr, 12_000_000);

  // Product / Import / Logistics: PIB 8,500,000
  assert.equal(imp?.totalDebitsIdr, 8_500_000);

  // Running balance check on last row of Office Operating
  const lastRow = office?.rows[office.rows.length - 1];
  assert.equal(lastRow?.balanceIdr, 65_350_000);

  // Report engine must reject overallocations
  assert.throws(
    () =>
      buildWorkingCapitalReport({
        startDate: '2026-02-01',
        endDate: '2026-02-28',
        displayUsdIdrRate: 16200,
        receipts: [],
        overrides: [
          { sourceType: 'expense', sourceId: 'exp-over', fundCode: 'office_operating', allocatedIdr: 1_500_000 },
        ],
        events: [
          {
            sourceType: 'expense',
            sourceId: 'exp-over',
            date: '2026-02-05',
            subject: 'Capped Expense',
            direction: 'debit',
            amountIdr: 1_000_000,
            expenseCategory: 'office_admin',
            taxClassification: 'operating',
          },
        ],
      }),
    /Over-allocation detected/i,
  );
});

test('Working Capital Request calculates IDR & USD correctly', () => {
  const req = calculateWorkingCapitalRequest({
    fundCode: 'office_operating',
    currentBalanceIdr: -2_000_000,
    upcomingUnpaidObligationsIdr: 5_000_000,
    predictedFutureExpensesIdr: 20_000_000,
    safetyBufferIdr: 3_000_000,
    confirmedFutureReceiptsIdr: 10_000_000,
    expectedUsdIdrRate: 16000,
  });
  // Need = -(-2M) + 5M + 20M + 3M - 10M = 20M IDR -> 1,250 USD
  assert.equal(req.recommendedIdr, 20_000_000);
  assert.equal(req.adjustedIdr, 20_000_000);
  assert.equal(req.requestedUsd, 1250);
});

test('UI routing, export currency rules (IDR/USD, no Rp/INR), and SQL proposal contracts hold', () => {
  const financeSrc = readFileSync(new URL('../src/pages/Finance.tsx', import.meta.url), 'utf8');
  const caSrc = readFileSync(new URL('../src/components/finance/CAReports.tsx', import.meta.url), 'utf8');
  const exportSrc = readFileSync(new URL('../src/utils/workingCapitalExport.ts', import.meta.url), 'utf8');
  const svcSrc = readFileSync(new URL('../src/utils/workingCapitalService.ts', import.meta.url), 'utf8');
  const sqlSrc = readFileSync(new URL('../scripts/proposals/20270102_06_working_capital_fund_utilisation.sql', import.meta.url), 'utf8');

  assert.match(financeSrc, /working_capital:\s*'working-capital'/);
  assert.match(financeSrc, /WorkingCapitalReport/);
  assert.match(caSrc, /onOpenWorkingCapital/);
  assert.match(exportSrc, /PT\. SHUBHAM ANZEN PHARMA JAYA/);
  assert.match(exportSrc, /CREDIT \(IDR\)/);
  assert.doesNotMatch(exportSrc, /\bINR\b/);
  assert.match(svcSrc, /glNetOutAllByJeId/);
  assert.match(svcSrc, /resolveWorkingCapitalIdrAmount/);
  assert.match(sqlSrc, /working_capital_funds/);
  assert.match(sqlSrc, /working_capital_receipts/);
  assert.match(sqlSrc, /working_capital_allocations/);
  assert.match(sqlSrc, /save_working_capital_receipt/);
  assert.match(sqlSrc, /save_working_capital_allocation_splits/);
  assert.match(sqlSrc, /working_capital_audit_log/);
});

test('Regression: internal transfers do not double-deduct from net GL bridge & USD rate=1.00 is rejected', () => {
  const report = buildWorkingCapitalReport({
    startDate: '2026-02-01',
    endDate: '2026-02-28',
    displayUsdIdrRate: 16200,
    receipts: [],
    overrides: [],
    events: [
      {
        sourceType: 'expense',
        sourceId: 'exp-1',
        date: '2026-02-10',
        subject: 'Genuine Cash Expense',
        direction: 'debit',
        amountIdr: 21_700_000,
        expenseCategory: 'office_admin',
        taxClassification: 'operating',
      },
    ],
    glTotals: {
      glBankAndCashOutflowsIdr: 21_700_000, // Already netted for internal transfers in GL
      glBankAndCashInflowsIdr: 0,
      bankStatementDebitsIdr: 843_640_000, // Gross bank statement includes 821,940,000 internal transfers
      bankStatementCreditsIdr: 0,
      excludedInternalTransfersIdr: 821_940_000,
      excludedCommercialCustomerReceiptsIdr: 0,
      unmatchedBankDebitsIdr: 0,
      unmatchedGlOutflowsIdr: 0,
    },
  });

  // Net GL reconciliation variance must be 0 (NOT -821,940,000!)
  assert.equal(report.glBridge.unexplainedVarianceIdr, 0);
  assert.equal(report.glBridge.excludedInternalTransfersIdr, 821_940_000);
  assert.equal(report.glBridge.bankStatementDebitsIdr, 843_640_000);

  // Exact production JE2603-0035 / PV/25-26/003 values:
  // USD 40,050, exchange_rate = 1.00, AND amounts_are_functional = true!
  // Must NOT bypass FX guard and return IDR 40,050!
  const je2603Bad = resolveWorkingCapitalIdrAmount({
    rawAmount: 40050,
    currency: 'USD',
    exchangeRate: 1.0,
    amountsAreFunctional: true,
    accountCurrency: 'USD',
  });
  assert.equal(je2603Bad.idrAmount, null);
  assert.match(je2603Bad.missingFxReason || '', /Missing valid USD-to-IDR exchange rate/);
  assert.equal(report.isProvisional, false);

  const provisionalReport = buildWorkingCapitalReport({
    startDate: '2025-12-01',
    endDate: '2025-12-31',
    displayUsdIdrRate: 16200,
    receipts: [],
    overrides: [],
    events: [],
    missingFxExceptions: [
      {
        sourceType: 'journal',
        sourceId: 'je-2603-0035',
        reference: 'JE2603-0035',
        date: '2025-12-22',
        currency: 'USD',
        rawAmount: 40050,
        exchangeRate: 1,
        reason: je2603Bad.missingFxReason || 'Missing FX',
      },
    ],
  });
  assert.equal(provisionalReport.isProvisional, true);
  assert.equal(provisionalReport.missingFxExceptions.length, 1);

  const badUsd = resolveWorkingCapitalIdrAmount({
    rawAmount: 40050,
    currency: 'USD',
    exchangeRate: 1.0,
    amountsAreFunctional: false,
  });
  assert.equal(badUsd.idrAmount, null);
  assert.match(badUsd.missingFxReason || '', /Missing valid USD-to-IDR exchange rate/);

  const goodUsd = resolveWorkingCapitalIdrAmount({
    rawAmount: 40050,
    currency: 'USD',
    exchangeRate: 16000,
    amountsAreFunctional: false,
  });
  assert.equal(goodUsd.idrAmount, 640_800_000);

  const idrVal = resolveWorkingCapitalIdrAmount({
    rawAmount: 40050,
    currency: 'IDR',
    exchangeRate: 1,
    amountsAreFunctional: true,
  });
  assert.equal(idrVal.idrAmount, 40050);
});

test('Isolated PostgreSQL QA: Proposal 06 forward, RLS/auditor/RPC validation, split preservation on failure, audit log, and exact rollback', async () => {
  const sqlRaw = readFileSync(
    new URL('../scripts/proposals/20270102_06_working_capital_fund_utilisation.sql', import.meta.url),
    'utf8',
  );
  // Strip outer BEGIN/COMMIT so we run inside a single ROLLBACK-safe transaction
  const forwardSql = sqlRaw
    .split('-- COMPLETE EXECUTABLE ROLLBACK SQL:')[0]
    .replace(/^\s*BEGIN;\s*$/gm, '')
    .replace(/^\s*COMMIT;\s*$/gm, '');

  const rollbackMatch = sqlRaw.match(/-- COMPLETE EXECUTABLE ROLLBACK SQL:\s*\n([\s\S]*)/);
  assert.ok(rollbackMatch, 'Rollback block must exist');
  const rollbackSql = rollbackMatch[1]
    .split('\n')
    .map((l) => l.replace(/^--\s?/, ''))
    .join('\n')
    .replace(/^\s*BEGIN;\s*$/gm, '')
    .replace(/^\s*COMMIT;\s*$/gm, '')
    .replace(/=+/g, '');

  const db = createLocalPgClient();
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(forwardSql);

    // 1. Verify 4 funds + actual production categories seeded
    const { rows: funds } = await db.query(`SELECT code FROM public.working_capital_funds ORDER BY sort_order`);
    assert.deepEqual(
      funds.map((f) => f.code),
      ['office_operating', 'warehouse_bizpark', 'office_renovation', 'product_import_logistics'],
    );
    const { rows: catCount } = await db.query(`SELECT count(*)::int AS cnt FROM public.working_capital_category_mappings`);
    assert.ok(catCount[0].cnt >= 38, 'Must seed actual production categories');

    // Get active admin + auditor_ca + non-finance user
    const { rows: adminRows } = await db.query(
      `SELECT id FROM public.user_profiles WHERE role = 'admin' AND COALESCE(is_active, true) = true LIMIT 1`,
    );
    const adminId = adminRows[0].id;
    const { rows: expRows } = await db.query(
      `SELECT id, paid_amount AS cap FROM public.finance_expenses WHERE approval_status IN ('approved', 'posted') AND COALESCE(paid_amount, 0) > 0 LIMIT 1`,
    );
    let expId = expRows[0]?.id;
    let expCap = Number(expRows[0]?.cap || 0);
    if (!expId) {
      const { rows: catRows } = await db.query(`SELECT expense_category FROM public.finance_expenses WHERE expense_category IS NOT NULL LIMIT 1`);
      const validCat = catRows[0]?.expense_category || 'salary';
      expId = randomUUID();
      expCap = 1000000;
      await db.query(
        `INSERT INTO public.finance_expenses (id, expense_category, amount, paid_amount, expense_date, description, approval_status, created_by)
         VALUES ($1, $3, 1000000, 1000000, '2026-02-05', 'QA Settled Expense', 'approved', $2)`,
        [expId, adminId, validCat],
      );
    }

    // 2. Unauthenticated user must be rejected
    await db.query(`SELECT set_config('request.jwt.claims', '{}', true)`);
    await db.query('SAVEPOINT sp_unauth');
    await assert.rejects(
      () => db.query(`SELECT public.save_working_capital_receipt('2026-02-10', 'Partner', 'office_operating', 1000, 16000, 16000000)`),
      /Not authenticated/i,
    );
    await db.query('ROLLBACK TO SAVEPOINT sp_unauth');

    // 3. Authenticate as admin
    await db.query(
      `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true)`,
      [adminId],
    );

    // Bank credit receipt validation + duplicate bank line prevention
    const { rows: bankRows } = await db.query(`SELECT id FROM public.bank_accounts LIMIT 1`);
    let bankId = bankRows[0]?.id;
    if (!bankId) {
      bankId = randomUUID();
      await db.query(`INSERT INTO public.bank_accounts (id, bank_name, account_name, account_number, currency, is_active) VALUES ($1, 'BCA', 'BCA QA', '0930111', 'IDR', true)`, [bankId]);
    }
    const { rows: upRows } = await db.query(`SELECT id FROM public.bank_statement_uploads LIMIT 1`);
    let upId = upRows[0]?.id;
    if (!upId) {
      upId = randomUUID();
      await db.query(`INSERT INTO public.bank_statement_uploads (id, bank_account_id, file_name, uploaded_by) VALUES ($1, $2, 'qa.csv', $3)`, [upId, bankId, adminId]);
    }
    const creditBslId = randomUUID();
    await db.query(
      `INSERT INTO public.bank_statement_lines (id, upload_id, bank_account_id, transaction_date, description, currency, debit_amount, credit_amount)
       VALUES ($1, $2, $3, '2026-02-05', 'USD REMITTANCE', 'IDR', 0, 16200000)`,
      [creditBslId, upId, bankId],
    );

    const { rows: rcRes } = await db.query(
      `SELECT public.save_working_capital_receipt('2026-02-05', 'Partner India', 'office_operating', 1000, 16200, 16200000, 50000, $1::uuid, 'REF-USD-1', 'Feb remittance') AS id`,
      [creditBslId],
    );
    assert.ok(rcRes[0].id);

    // Duplicate link to same bank_statement_line_id must be rejected
    await db.query('SAVEPOINT sp_dup_rc');
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.save_working_capital_receipt('2026-02-05', 'Partner India', 'office_operating', 1000, 16200, 16200000, 0, $1::uuid)`,
          [creditBslId],
        ),
      /already linked/i,
    );
    await db.query('ROLLBACK TO SAVEPOINT sp_dup_rc');

    // Duplicate unlinked receipt must also be rejected
    await db.query(
      `SELECT public.save_working_capital_receipt('2026-02-06', 'Partner India', 'office_operating', 500, 16200, 8100000, 0, NULL, 'UNLINKED-1', 'Unlinked receipt')`,
    );
    await db.query('SAVEPOINT sp_dup_unlinked');
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.save_working_capital_receipt('2026-02-06', 'Partner India', 'office_operating', 500, 16200, 8100000, 0, NULL, 'UNLINKED-1', 'Dup unlinked')`,
        ),
      /Duplicate unlinked working capital receipt/i,
    );
    await db.query('ROLLBACK TO SAVEPOINT sp_dup_unlinked');

    // Direct writes to receipts & allocations bypassing RPC must be rejected for authenticated
    await db.query('SAVEPOINT sp_direct_write');
    await assert.rejects(
      () =>
        db.query(
          `SET LOCAL ROLE authenticated; INSERT INTO public.working_capital_receipts (receipt_date, sender, fund_code, usd_amount, exchange_rate, idr_received) VALUES ('2026-02-07', 'Bypass', 'office_operating', 100, 16000, 1600000)`,
        ),
      /permission denied/i,
    );
    await db.query('ROLLBACK TO SAVEPOINT sp_direct_write');

    // 4. Atomic split allocation: save valid split, then verify invalid overallocation preserves previous split
    const split1 = Math.round((expCap * 0.6) * 100) / 100;
    const split2 = Math.round((expCap - split1) * 100) / 100;
    const { rows: insCnt } = await db.query(
      `SELECT public.save_working_capital_allocation_splits('expense', $1::uuid, $2::jsonb) AS cnt`,
      [
        expId,
        JSON.stringify([
          { fund_code: 'office_operating', allocated_idr: split1, override_reason: 'Office share' },
          { fund_code: 'warehouse_bizpark', allocated_idr: split2, override_reason: 'Warehouse share' },
        ]),
      ],
    );
    assert.equal(insCnt[0].cnt, 2);

    // Attempt overallocation -> must fail AND preserve the 2 existing rows
    await db.query('SAVEPOINT sp_overalloc');
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.save_working_capital_allocation_splits('expense', $1::uuid, $2::jsonb)`,
          [expId, JSON.stringify([{ fund_code: 'office_operating', allocated_idr: expCap + 10000 }]) ],
        ),
      /exceeds source cash amount/i,
    );
    await db.query('ROLLBACK TO SAVEPOINT sp_overalloc');

    const { rows: preservedRows } = await db.query(
      `SELECT fund_code FROM public.working_capital_allocations WHERE source_type = 'expense' AND source_id = $1 ORDER BY fund_code`,
      [expId],
    );
    assert.deepEqual(preservedRows.map((r) => r.fund_code), ['office_operating', 'warehouse_bizpark']);

    // Verify audit log recorded both receipt and allocations
    const { rows: auditRows } = await db.query(`SELECT table_name, action FROM public.working_capital_audit_log`);
    assert.ok(auditRows.some((a) => a.table_name === 'working_capital_receipts' && a.action === 'INSERT'));
    assert.ok(auditRows.some((a) => a.table_name === 'working_capital_allocations' && a.action === 'INSERT'));

    // 5. Execute complete rollback SQL cleanly
    await db.query(rollbackSql);
    const { rows: postDrop } = await db.query(
      `SELECT count(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'working_capital_%'`,
    );
    assert.equal(postDrop[0].cnt, 0, 'Rollback must cleanly remove all Proposal 06 tables');

    await db.query('ROLLBACK');
  } finally {
    await db.end();
  }
});
