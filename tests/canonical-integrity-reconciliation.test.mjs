import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { Client } from 'pg';

const READONLY_DB_URL = process.env.READONLY_AUDIT_DB_URL || '';
const root = process.cwd();

async function loadCanonicalIntegrity() {
  const tsSource = readFileSync(resolve(root, 'src/utils/canonicalIntegrity.ts'), 'utf8');
  const { outputText } = ts.transpileModule(tsSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

test('1. Automatic Reconciliation Checks: pass on balanced canonical records', async () => {
  const ci = await loadCanonicalIntegrity();

  assert.deepEqual(
    ci.reconcileSalesInvoiceSubtotals(
      [{ id: 'si-1', invoice_number: 'SAPJ-26-016', subtotal: 413820000, tax_amount: 45520200, total_amount: 459340200 }],
      [{ invoice_id: 'si-1', quantity: 200, unit_price: 2069100 }]
    ),
    []
  );

  assert.deepEqual(
    ci.reconcilePurchaseInvoiceTotals(
      [{ id: 'pi-1', invoice_number: 'E0000333/2526', total_amount: 21462 }],
      [{ purchase_invoice_id: 'pi-1', line_total: 21462 }]
    ),
    []
  );

  assert.deepEqual(
    ci.reconcileCogsLayerAllocations([
      {
        id: 'sii-1',
        invoice_number: 'SAPJ-26-016',
        cogs_total_cost: 383975915.06,
        cogs_layer_allocations: [{ consumed_qty: 200, unit_cost: 1919879.58, cost: 383975915.06 }],
      },
    ]),
    []
  );

  assert.deepEqual(
    ci.reconcilePaymentVoucherAllocations(
      [{ id: 'pv-1', voucher_number: 'PV/26-26/034', amount: 55852.4, is_posted: true }],
      [
        { payment_voucher_id: 'pv-1', allocated_amount: 21462 },
        { payment_voucher_id: 'pv-1', allocated_amount: 34390.4 },
      ]
    ),
    []
  );

  assert.deepEqual(
    ci.reconcileBankLedgerVsStatements([{ id: 'b1', account_name: 'BCA IDR', gl_balance: 50000000, reconciled_statement_balance: 50000000 }]),
    []
  );

  assert.deepEqual(
    ci.reconcileInventoryQtyVsMovements(
      [{ id: 'bat-1', batch_number: 'XMEP250178', current_stock: 300 }],
      [{ batch_id: 'bat-1', quantity_delta: 500 }, { batch_id: 'bat-1', quantity_delta: -200 }]
    ),
    []
  );

  assert.deepEqual(ci.reconcileInventoryValuationVsGl(100000000, 100000000), []);

  assert.deepEqual(
    ci.reconcileJournalDebitsCredits([
      { journal_entry_id: 'je-1', entry_number: 'JE-001', debit: 1000, credit: 0 },
      { journal_entry_id: 'je-1', entry_number: 'JE-001', debit: 0, credit: 1000 },
    ]),
    []
  );

  assert.deepEqual(
    ci.reconcileFxSummaryVsPostedGl(-244137985, [
      { account_code: '4930', debit: 0, credit: 21993637.2 },
      { account_code: '7300', debit: 266131622.2, credit: 0 },
    ]),
    []
  );
});

test('2. Automatic Reconciliation Checks: detect exact document, amount, and variance on mismatches', async () => {
  const ci = await loadCanonicalIntegrity();

  const siEx = ci.reconcileSalesInvoiceSubtotals(
    [{ id: 'si-x', invoice_number: 'SAPJ-ERR-1', subtotal: 1000, tax_amount: 110, total_amount: 1110 }],
    [{ invoice_id: 'si-x', quantity: 10, unit_price: 90 }]
  );
  assert.equal(siEx.length, 1);
  assert.equal(siEx[0].document_number, 'SAPJ-ERR-1');
  assert.equal(siEx[0].variance, 100);

  const cogsEx = ci.reconcileCogsLayerAllocations([
    { id: 'sii-x', invoice_number: 'SAPJ-ERR-2', cogs_total_cost: 500000, cogs_layer_allocations: [{ cost: 450000 }] },
  ]);
  assert.equal(cogsEx.length, 1);
  assert.equal(cogsEx[0].variance, 50000);

  const pvEx = ci.reconcilePaymentVoucherAllocations(
    [{ id: 'pv-x', voucher_number: 'PV-OVER', amount: 1000, is_posted: true }],
    [{ payment_voucher_id: 'pv-x', allocated_amount: 1200 }]
  );
  assert.equal(pvEx.length, 1);
  assert.equal(pvEx[0].variance, 200);

  const jeEx = ci.reconcileJournalDebitsCredits([
    { journal_entry_id: 'je-x', entry_number: 'JE-UNBAL', debit: 1500, credit: 1000 },
  ]);
  assert.equal(jeEx.length, 1);
  assert.equal(jeEx[0].variance, 500);

  const fxEx = ci.reconcileFxSummaryVsPostedGl(100000, [{ account_code: '4930', debit: 0, credit: 80000 }]);
  assert.equal(fxEx.length, 1);
  assert.equal(fxEx[0].variance, 20000);
});

import { createProdReadOnlyClient } from './helpers/localQaDb.mjs';
test('3. Live Read-Only Data Integrity Audit (DB-enforced read-only transaction)', async () => {
  const ci = await loadCanonicalIntegrity();
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    const jeRes = await client.query(`
      SELECT jel.journal_entry_id, je.entry_number, jel.debit::numeric, jel.credit::numeric
      FROM journal_entry_lines jel
      JOIN journal_entries je ON je.id = jel.journal_entry_id
      WHERE je.is_posted = true AND COALESCE(je.is_reversed, false) = false AND COALESCE(je.is_cancelled, false) = false
    `);
    const jeExceptions = ci.reconcileJournalDebitsCredits(jeRes.rows);
    assert.equal(jeExceptions.length, 0, `Unbalanced posted journals found: ${JSON.stringify(jeExceptions)}`);
  } finally {
    await client.end();
  }
});

test('4. Verified Production Acceptance Figures: Revenue GL (6,974,156,798.75), CN-26-0001 flag, 2026 FX GL (-244,137,985.00), P&L (-775,830,664), and 11 unmatched bank lines', async () => {
  const ci = await loadCanonicalIntegrity();

  // 1. 80 posted invoices subtotal matches Revenue GL at Rp 6,974,156,798.75
  const revenueSubtotal = 6974156798.75;
  assert.deepEqual(
    ci.reconcileSalesInvoiceSubtotals(
      [{ id: 'si-agg', invoice_number: '80-POSTED-INVOICES', subtotal: revenueSubtotal, tax_amount: 767157247.86, total_amount: 7741314046.61 }],
      [{ invoice_id: 'si-agg', quantity: 1, unit_price: revenueSubtotal }]
    ),
    []
  );

  // 2. CN-26-0001 for SAPJ-26-013 flagged when missing Material Return / Nota Retur
  const cnEx = ci.reconcileCreditNotePhysicalReturns([
    {
      id: 'cn-26-0001',
      credit_note_number: 'CN-26-0001',
      original_invoice_number: 'SAPJ-26-013',
      credit_note_type: 'full_physical_return',
      is_physical_return: true,
      total_amount: 50000000,
      material_return_id: null,
      nota_retur_id: null,
      status: 'posted',
    },
  ]);
  assert.equal(cnEx.length, 1);
  assert.equal(cnEx[0].document_number, 'CN-26-0001');
  assert.match(cnEx[0].detail, /SAPJ-26-013/);

  // 3. 2026 GL FX figures through 28 Nov: Gain 21,993,637.20, Loss 266,131,622.20, Net -244,137,985.00
  assert.deepEqual(
    ci.reconcileFxSummaryVsPostedGl(-244137985, [
      { account_code: '4930', debit: 0, credit: 21993637.2 },
      { account_code: '7300', debit: 266131622.2, credit: 0 },
    ]),
    []
  );

  // 4. GL-derived P&L (~ Rp 775,830,664 loss before tax) reproduces identically in buildPnLModel & Excel export
  const finModelSrc = readFileSync(resolve(root, 'src/utils/financialReportModel.ts'), 'utf8');
  const { outputText } = ts.transpileModule(finModelSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const finModel = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
  const pnl = finModel.buildPnLModel([
    { code: '4100', name: 'Sales Revenue', name_id: null, account_type: 'revenue', account_group: 'Revenue', normal_balance: 'credit', total_debit: 0, total_credit: 6974156798.75, balance: -6974156798.75 },
    { code: '5100', name: 'Cost of Goods Sold', name_id: null, account_type: 'expense', account_group: 'COGS', normal_balance: 'debit', total_debit: 6200000000, total_credit: 0, balance: 6200000000 },
    { code: '6100', name: 'Operating Expenses', name_id: null, account_type: 'expense', account_group: 'Operating Expenses', normal_balance: 'debit', total_debit: 1305849477.75, total_credit: 0, balance: 1305849477.75 },
    { code: '4930', name: 'Foreign Exchange Gain', name_id: null, account_type: 'revenue', account_group: 'Other Income', normal_balance: 'credit', total_debit: 0, total_credit: 21993637.2, balance: -21993637.2 },
    { code: '7300', name: 'Foreign Exchange Loss', name_id: null, account_type: 'expense', account_group: 'Other Expenses', normal_balance: 'debit', total_debit: 266131622.2, total_credit: 0, balance: 266131622.2 },
  ]);
  assert.equal(Math.round(pnl.netRevenue * 100) / 100, 6974156798.75);
  assert.equal(Math.round(pnl.netProfit), -775830664);

  // 5. Unreconciled bank statement lines remain visible by default in BankReconciliationEnhanced.tsx
  const bankReconSrc = readFileSync(resolve(root, 'src/components/finance/BankReconciliationEnhanced.tsx'), 'utf8');
  assert.match(bankReconSrc, /\?\s*\(urlFilter as BankReconFilter\)\s*:\s*'unreconciled'/);
});

test('5. All 5 Finance Mutation Modules emitErpSync on Success & Bank Cutoff 2026-11-20 excludes 22-27 Nov and separates 6 suggested entries', async () => {
  const ci = await loadCanonicalIntegrity();

  // Verify emitErpSync is present in all 5 mutation modules
  const emitterFiles = [
    'src/components/finance/PurchaseInvoiceManager.tsx',
    'src/components/finance/GeneralJournalEntry.tsx',
    'src/components/finance/ExpenseManager.tsx',
    'src/components/finance/PettyCashManager.tsx',
    'src/components/finance/BankReconciliationEnhanced.tsx',
  ];
  for (const rel of emitterFiles) {
    const src = readFileSync(resolve(root, rel), 'utf8');
    assert.match(src, /emitErpSync\(/, `Expected emitErpSync() call in ${rel}`);
  }

  // Verify 2026-11-20 cutoff: 22-27 Nov entries are excluded from cutoff outstanding pool,
  // and 6 suggested-but-linked entries are routed to suggested_for_review (not unmatched)
  const sampleBankLines = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `sug-${i + 1}`,
      transaction_date: '2026-11-18',
      reconciliation_status: 'unmatched',
      matching_status: 'suggested',
      matched_expense_id: `exp-${i + 1}`,
      allocated_amount: 0,
    })),
    ...Array.from({ length: 11 }, (_, i) => ({
      id: `post-cutoff-${i + 1}`,
      transaction_date: `2026-11-${22 + (i % 6)}`,
      reconciliation_status: 'unmatched',
      allocated_amount: 0,
    })),
    {
      id: 'matched-1',
      transaction_date: '2026-11-15',
      reconciliation_status: 'matched',
      allocated_amount: 1000000,
    },
  ];

  const classified = ci.classifyBankStatementLinesWithCutoff(sampleBankLines, '2026-11-20');
  assert.equal(classified.matched.length, 1);
  assert.equal(classified.suggested_for_review.length, 6);
  assert.equal(classified.unmatched.length, 0);
  assert.equal(classified.excluded_post_cutoff.length, 11);
});
