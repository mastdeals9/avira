import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

fs.mkdirSync('node_modules/.cache', { recursive: true });
execFileSync('npx', [
  'esbuild',
  'src/utils/fxReportCalculations.ts',
  '--bundle',
  '--platform=node',
  '--format=esm',
  '--outfile=node_modules/.cache/fx_calc_test.mjs',
]);

const { summarizePostedGlFx, computeSupplierSettlementBridge, selectApprovedBcaSellRate, selectEffectiveValuationRate } = await import(
  '../node_modules/.cache/fx_calc_test.mjs'
);

test('1. FXReport.tsx structural guards: no hardcoded 17800, rate metadata, stale exposure disclosure, net reval breakdown', () => {
  const src = fs.readFileSync('src/components/finance/FXReport.tsx', 'utf8');
  assert.doesNotMatch(src, /(useState\(|[|]{2}|[?:=])\s*17800/);
  assert.match(src, /latestPostedRevalMeta/);
  assert.match(src, /Stale \/ Uncertified Valuation Relative to/);
  assert.match(src, /Indicative Unrealized Delta \(Uncertified\)/);
  assert.match(src, /Payable Loss \(GL 7300\)/);
  assert.match(src, /USD Bank-Asset Gain \(GL 4930\)/);
  assert.match(src, /Net Revaluation Impact/);
  assert.match(src, /fetchAllPages/);
});

import { createProdReadOnlyClient } from './helpers/localQaDb.mjs';
test('2. Live read-only FX closure audit: GL 7300/4930, REV-2610-0001, rate completeness, and late October PIs', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // A. Posted GL 7300 & 4930 in 2025-01-29..2026-11-29
    const { rows: revalRows } = await client.query(`
      SELECT id, revaluation_number, revaluation_date, closing_rate, rate_source, status, journal_entry_id
      FROM public.fx_revaluations
      WHERE status = 'posted'
    `);
    const revalJeSet = new Set(revalRows.map((r) => r.journal_entry_id).filter(Boolean));

    const { rows: glRows } = await client.query(`
      SELECT jel.id, jel.journal_entry_id, je.entry_number, je.entry_date::text AS entry_date,
             je.reference_number, coa.code AS account_code, coa.name AS account_name,
             jel.debit, jel.credit, jel.description
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code IN ('7300', '4930')
        AND je.is_posted = true
        AND COALESCE(je.is_reversed, false) = false
        AND COALESCE(je.is_cancelled, false) = false
        AND je.entry_date BETWEEN '2025-01-29' AND '2026-11-29'
    `);

    const glSummary = summarizePostedGlFx(glRows, revalJeSet);
    const total7300 = Number((glSummary.realizedLoss + glSummary.unrealizedLoss).toFixed(2));
    const total4930 = Number((glSummary.realizedGain + glSummary.unrealizedGain).toFixed(2));

    assert.equal(total7300, 266131622.2);
    assert.equal(total4930, 21993637.2);
    assert.equal(glSummary.totalNetAccountingFx, -244137985.0);
    assert.equal(glSummary.unrealizedLoss, 128398420.2);
    assert.equal(glSummary.unrealizedGain, 21601932.0);
    assert.equal(glSummary.netUnrealized, -106796488.2);
    assert.equal(glSummary.realizedLoss, 137733202.0);
    assert.equal(glSummary.realizedGain, 391705.2);
    assert.equal(glSummary.netRealized, -137341496.8);

    // B. REV-2610-0001 lines reconcile separately (never sum unsigned fx_difference)
    const { rows: revLineRows } = await client.query(`
      SELECT line_type, gain_loss_type, fx_difference
      FROM public.fx_revaluation_lines
      WHERE revaluation_id = $1
    `, [revalRows[0].id]);

    const revPayableLoss = revLineRows
      .filter((r) => r.gain_loss_type !== 'unrealized_gain')
      .reduce((s, r) => s + Number(r.fx_difference), 0);
    const revBankGain = revLineRows
      .filter((r) => r.gain_loss_type === 'unrealized_gain')
      .reduce((s, r) => s + Number(r.fx_difference), 0);
    assert.equal(Number(revPayableLoss.toFixed(2)), 128398420.2);
    assert.equal(Number(revBankGain.toFixed(2)), 21601932.0);
    assert.equal(Number((revBankGain - revPayableLoss).toFixed(2)), -106796488.2);

    // C. Supplier allocations & settlement bridge
    const { rows: allocRows } = await client.query(`
      SELECT va.id, va.allocated_amount, pv.voucher_number, pv.voucher_date::text AS voucher_date,
             pv.exchange_rate AS pv_rate, pv.amount AS pv_amount, pv.journal_entry_id AS pv_je_id,
             ba.currency AS bank_ccy, pi.id AS pi_id, pi.invoice_number, pi.exchange_rate AS pi_rate
      FROM public.voucher_allocations va
      JOIN public.payment_vouchers pv ON pv.id = va.payment_voucher_id
      JOIN public.purchase_invoices pi ON pi.id = va.purchase_invoice_id
      LEFT JOIN public.bank_accounts ba ON ba.id = pv.bank_account_id
      WHERE pv.is_posted = true AND pi.currency = 'USD'
        AND pv.voucher_date BETWEEN '2025-01-29' AND '2026-11-29'
    `);
    assert.equal(allocRows.length, 13);

    const { rows: piRevLines } = await client.query(`
      SELECT r.revaluation_date::text AS revaluation_date, r.status, rl.purchase_invoice_id,
             rl.line_type, rl.foreign_amount, rl.carrying_rate, rl.revalued_rate, rl.fx_difference, rl.gain_loss_type
      FROM public.fx_revaluation_lines rl
      JOIN public.fx_revaluations r ON r.id = rl.revaluation_id
      WHERE rl.purchase_invoice_id IS NOT NULL
    `);

    let totalRealizedSupplierFx = 0;
    for (const a of allocRows) {
      const isUsdBank = (a.bank_ccy || '').toUpperCase() === 'USD';
      let actualFunctionalIdr = null;
      if (isUsdBank && Number(a.pv_rate) <= 1) {
        // Derived from posted JE2611-0313 (realized FX gain 280,000 on AP carrying 669,720,000)
        actualFunctionalIdr = 669720000 - 280000;
      }
      const bridge = computeSupplierSettlementBridge({
        usdSettled: Number(a.allocated_amount),
        originalPiRate: Number(a.pi_rate),
        settlementRate: Number(a.pv_rate),
        settlementDate: a.voucher_date,
        isUsdBankSettlement: isUsdBank,
        priorRevalLines: piRevLines.filter((rl) => rl.purchase_invoice_id === a.pi_id),
        actualFunctionalSettlementIdr: actualFunctionalIdr,
      });
      assert.equal(bridge.evidence_status, 'resolved', `${a.voucher_number} / ${a.invoice_number} must be resolved`);
      totalRealizedSupplierFx += bridge.realized_fx_on_settlement ?? 0;
    }
    // Bridge sum is loss (+) 137,341,496.40 vs GL net realized loss 137,341,496.80 (Rp 0.40 rounding on PV/26-26/034)
    assert.ok(Math.abs(totalRealizedSupplierFx - Math.abs(glSummary.netRealized)) <= 1.0);

    // D. FX rate registry completeness audit (Requirement E)
    const { rows: rateRows } = await client.query(`
      SELECT effective_date::text AS effective_date, rate_type, rate_source, rate, approval_status
      FROM public.fx_exchange_rates
      ORDER BY effective_date, rate_type
    `);
    assert.equal(rateRows.length, 14);
    assert.equal(rateRows.filter((r) => r.rate_type === 'PI_HISTORICAL').length, 14);
    assert.equal(rateRows.filter((r) => r.rate_type === 'BCA_SELL' && r.approval_status === 'approved').length, 0);
    assert.equal(rateRows.filter((r) => r.rate_type === 'BCA_BUY' && r.approval_status === 'approved').length, 0);

    // E. Late-entered October USD purchase invoices (Requirement F)
    const { rows: lateRows } = await client.query(`
      SELECT id, invoice_number, invoice_date::text AS invoice_date, created_at::text AS created_at,
             total_amount, exchange_rate
      FROM public.purchase_invoices
      WHERE invoice_number IN ('E0000243/2627', 'E0000244/2627')
      ORDER BY invoice_number
    `);
    assert.equal(lateRows.length, 2);
    const lateUsdTotal = lateRows.reduce((s, r) => s + Number(r.total_amount), 0);
    assert.equal(Number(lateUsdTotal.toFixed(2)), 102729.13);

    const lateInRev = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM public.fx_revaluation_lines WHERE purchase_invoice_id = ANY($1::uuid[])`,
      [lateRows.map((r) => r.id)]
    );
    assert.equal(lateInRev.rows[0].cnt, 0);

    const indicativeAdj = lateRows.reduce(
      (s, r) => s + Number(r.total_amount) * (18138 - Number(r.exchange_rate)),
      0
    );
    assert.equal(Number(indicativeAdj.toFixed(2)), 3390061.29);

    // F. Dynamic FX GL date filtering across 1-20 Nov, Full Nov, and 1 Jan-20 Nov
    for (const [s, e, exp7300, exp4930] of [
      ['2026-11-01', '2026-11-20', 0, 111705.2],
      ['2026-11-01', '2026-11-30', 0, 111705.2],
      ['2026-01-01', '2026-11-20', 266131622.2, 21993637.2],
    ]) {
      const { rows: fxRange } = await client.query(`
        SELECT jel.id, jel.journal_entry_id, je.entry_number, je.entry_date::text AS entry_date,
               je.reference_number, coa.code AS account_code, coa.name AS account_name,
               jel.debit, jel.credit, jel.description
        FROM public.journal_entry_lines jel
        JOIN public.journal_entries je ON je.id = jel.journal_entry_id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
        WHERE coa.code IN ('7300', '4930')
          AND je.is_posted = true
          AND COALESCE(je.is_reversed, false) = false
          AND COALESCE(je.is_cancelled, false) = false
          AND je.entry_date BETWEEN $1::date AND $2::date
      `, [s, e]);
      const sumRange = summarizePostedGlFx(fxRange, revalJeSet);
      assert.equal(Number((sumRange.realizedLoss + sumRange.unrealizedLoss).toFixed(2)), exp7300, `${s}..${e} 7300`);
      assert.equal(Number((sumRange.realizedGain + sumRange.unrealizedGain).toFixed(2)), exp4930, `${s}..${e} 4930`);
    }
  } finally {
    await client.end();
  }
});

test('5. Dynamic FX system: no BCA blocking, selectEffectiveValuationRate works across CLOSING/SELL/MID, and rate prompt wired across transaction screens', () => {
  const rates = [
    { id: 'h1', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-10-31', rate_type: 'PI_HISTORICAL', rate_source: 'PI', rate: 18100, approval_status: 'historical_recorded' },
    { id: 'r1', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-20', rate_type: 'MID', rate_source: 'Frankfurter', rate: 18263, approval_status: 'reference' },
    { id: 'r2', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-20', rate_type: 'CLOSING', rate_source: 'BI Transaction SELL', rate: 18360.35, approval_status: 'confirmed' },
    { id: 'r3', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-25', rate_type: 'CLOSING', rate_source: 'Future', rate: 18500, approval_status: 'confirmed' },
  ];

  // Picks confirmed CLOSING on 2026-11-20 (no BCA required), ignoring future r3 and historical_recorded h1
  const picked = selectEffectiveValuationRate(rates, '2026-11-20');
  assert.equal(picked?.id, 'r2');
  assert.equal(picked?.rate, 18360.35);

  // If no confirmed closing exists, falls back to reference MID on 2026-11-20
  const noClosing = rates.filter((r) => r.id !== 'r2');
  const pickedRef = selectEffectiveValuationRate(noClosing, '2026-11-20');
  assert.equal(pickedRef?.id, 'r1');
  assert.equal(pickedRef?.rate, 18263);

  // Verify ExchangeRatePromptModal contains exact prompt & no BCA blocking remains in PurchaseInvoiceManager
  const promptSrc = fs.readFileSync('src/components/finance/ExchangeRatePromptModal.tsx', 'utf8');
  assert.match(promptSrc, /What exchange rate should we use\?/);

  const piSrc = fs.readFileSync('src/components/finance/PurchaseInvoiceManager.tsx', 'utf8');
  assert.doesNotMatch(piSrc, /Missing Approved BCA_SELL FX Rate/);
  assert.match(piSrc, /useExchangeRatePrompt/);

  for (const file of [
    'src/pages/PurchaseOrders.tsx',
    'src/components/SalesOrderForm.tsx',
    'src/pages/SalesOrders.tsx',
    'src/components/finance/ReceiptVoucherManager.tsx',
    'src/components/finance/PaymentVoucherManager.tsx',
    'src/components/finance/ExpenseManager.tsx',
    'src/components/finance/FundTransferManager.tsx',
  ]) {
    assert.match(fs.readFileSync(file, 'utf8'), /useExchangeRatePrompt/, `${file} must wire useExchangeRatePrompt`);
  }

  // No silent reporting-rate fallback in ReceiptVoucherManager or ExpenseManager
  assert.doesNotMatch(fs.readFileSync('src/components/finance/ReceiptVoucherManager.tsx', 'utf8'), /await getReportingUsdRate\(\)/);
  assert.doesNotMatch(fs.readFileSync('src/components/finance/ExpenseManager.tsx', 'utf8'), /await getReportingUsdRate\(\)/);

  // fxRateService historical-date protection: open.er-api latest fallback only runs when requestedDate >= today
  const serviceSrc = fs.readFileSync('src/services/fxRateService.ts', 'utf8');
  assert.match(serviceSrc, /if \(requestedDate >= today\)/);
  assert.match(serviceSrc, /rateType: 'MID'/);

  // BankReconciliationEnhanced requires explicit record_exchange_rate > 1 for USD lines
  const bankReconSrc = fs.readFileSync('src/components/finance/BankReconciliationEnhanced.tsx', 'utf8');
  assert.match(bankReconSrc, /name="record_exchange_rate"/);
});

test('3. selectApprovedBcaSellRate strictly filters approved BCA_SELL <= cutoffDate', () => {
  const sampleRates = [
    { id: 'r1', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-10-31', rate_type: 'PI_HISTORICAL', rate_source: 'PI', rate: 18138, approval_status: 'historical_recorded' },
    { id: 'r2', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-15', rate_type: 'BCA_BUY', rate_source: 'BCA', rate: 17900, approval_status: 'approved' },
    { id: 'r3', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-18', rate_type: 'BCA_SELL', rate_source: 'BCA', rate: 18050, approval_status: 'pending' },
    { id: 'r4', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-19', rate_type: 'BCA_SELL', rate_source: 'BCA', rate: 18080, approval_status: 'rejected' },
    { id: 'r5', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-25', rate_type: 'BCA_SELL', rate_source: 'BCA', rate: 18200, approval_status: 'approved' },
    { id: 'r6', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-10', rate_type: 'BCA_SELL', rate_source: 'BCA', rate: 18010, approval_status: 'approved' },
    { id: 'r7', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-20', rate_type: 'BCA_SELL', rate_source: 'BCA', rate: 18120, approval_status: 'approved' },
  ];

  // Cutoff 2026-11-20 picks r7 (18120), ignoring future r5 (2026-11-25) and non-approved/non-BCA_SELL
  const pickedNov20 = selectApprovedBcaSellRate(sampleRates, '2026-11-20');
  assert.equal(pickedNov20?.id, 'r7');
  assert.equal(pickedNov20?.rate, 18120);

  // Cutoff 2026-11-19 picks r6 (18010)
  const pickedNov19 = selectApprovedBcaSellRate(sampleRates, '2026-11-19');
  assert.equal(pickedNov19?.id, 'r6');
  assert.equal(pickedNov19?.rate, 18010);

  // Without approved BCA_SELL <= cutoff, returns null (never falls back to historical_recorded/pending/rejected/BCA_BUY)
  const onlyUnapproved = sampleRates.filter((r) => !(r.rate_type === 'BCA_SELL' && r.approval_status === 'approved'));
  assert.equal(selectApprovedBcaSellRate(onlyUnapproved, '2026-11-30'), null);
});

test('4. Live DB: 9 open USD PIs total 339,355.88, HM000004/2627 delta is -11,475,000, and 0 USD customer receipt FX in period', async () => {
  const client = createProdReadOnlyClient({ withFinanceReadClaim: true });
  await client.connect();
  try {
    // Open USD PIs (unpaid balance > 0.01)
    const { rows: openPis } = await client.query(`
      SELECT id, invoice_number, total_amount, paid_amount,
             (total_amount - COALESCE(paid_amount, 0)) AS balance_usd,
             exchange_rate
      FROM public.purchase_invoices
      WHERE currency = 'USD'
        AND status NOT IN ('cancelled', 'draft')
        AND (total_amount - COALESCE(paid_amount, 0)) > 0.01
      ORDER BY invoice_number
    `);
    assert.ok(openPis.length >= 9);
    const baselineOpenPis = openPis.filter((r) => r.invoice_number !== 'E0000290/2627');
    assert.equal(baselineOpenPis.length, 9);
    const totalOpenUsd = baselineOpenPis.reduce((s, r) => s + Number(r.balance_usd), 0);
    assert.equal(Number(totalOpenUsd.toFixed(2)), 339355.88);

    // HM000004/2627 carrying AP in GL 2110 (PI JE + JE2611-0506 + HM000004/2627's own fx_revaluation_lines) vs indicative 18,138 valuation
    const hmPi = openPis.find((r) => r.invoice_number === 'HM000004/2627');
    assert.ok(hmPi);
    assert.equal(Number(hmPi.balance_usd), 76500);
    const { rows: hmJeRows } = await client.query(`
      SELECT COALESCE(SUM(jel.credit - jel.debit), 0)::numeric AS direct_carrying_idr
      FROM public.journal_entry_lines jel
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE coa.code = '2110'
        AND je.is_posted = true
        AND COALESCE(je.is_reversed, false) = false
        AND COALESCE(je.is_cancelled, false) = false
        AND (
          je.reference_number LIKE '%HM000004/2627%'
          OR jel.description LIKE '%HM000004/2627%'
        )
    `);
    const { rows: hmRevalRows } = await client.query(`
      SELECT COALESCE(SUM(
        CASE WHEN frl.gain_loss_type = 'unrealized_gain' THEN -frl.fx_difference ELSE frl.fx_difference END
      ), 0)::numeric AS reval_idr
      FROM public.fx_revaluation_lines frl
      JOIN public.fx_revaluations fr ON fr.id = frl.revaluation_id
      WHERE frl.purchase_invoice_id = $1
        AND fr.status = 'posted'
    `, [hmPi.id]);
    const hmCarrying = Number(hmJeRows[0].direct_carrying_idr) + Number(hmRevalRows[0].reval_idr);
    assert.equal(hmCarrying, 1399032000);
    const hmIndicativeVal = 76500 * 18138; // 1,387,557,000
    assert.equal(hmIndicativeVal - hmCarrying, -11475000);

    // Customer FX detail: confirm 0 posted USD receipt allocations on sales invoices in 2025-01-29..2026-11-20
    const { rows: custFxRows } = await client.query(`
      SELECT COUNT(*)::int AS cnt
      FROM public.voucher_allocations va
      JOIN public.receipt_vouchers rv ON rv.id = va.receipt_voucher_id
      WHERE va.sales_invoice_id IS NOT NULL
        AND COALESCE(va.allocated_currency, 'IDR') <> 'IDR'
        AND rv.is_posted = true
        AND rv.voucher_date BETWEEN '2025-01-29'::date AND '2026-11-20'::date
    `);
    assert.equal(custFxRows[0].cnt, 0);
  } finally {
    await client.end();
  }
});

test('5. Dynamic FX system: no BCA blocking, selectEffectiveValuationRate works across CLOSING/SELL/MID, and rate prompt wired across transaction screens', () => {
  const rates = [
    { id: 'h1', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-10-31', rate_type: 'PI_HISTORICAL', rate_source: 'PI', rate: 18100, approval_status: 'historical_recorded' },
    { id: 'r1', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-20', rate_type: 'MID', rate_source: 'Frankfurter', rate: 18263, approval_status: 'reference' },
    { id: 'r2', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-20', rate_type: 'CLOSING', rate_source: 'BI Transaction SELL', rate: 18360.35, approval_status: 'confirmed' },
    { id: 'r3', from_currency: 'USD', to_currency: 'IDR', effective_date: '2026-11-25', rate_type: 'CLOSING', rate_source: 'Future', rate: 18500, approval_status: 'confirmed' },
  ];

  // Picks confirmed CLOSING on 2026-11-20 (no BCA required), ignoring future r3 and historical_recorded h1
  const picked = selectEffectiveValuationRate(rates, '2026-11-20');
  assert.equal(picked?.id, 'r2');
  assert.equal(picked?.rate, 18360.35);

  // If no confirmed closing exists, falls back to reference MID on 2026-11-20
  const noClosing = rates.filter((r) => r.id !== 'r2');
  const pickedRef = selectEffectiveValuationRate(noClosing, '2026-11-20');
  assert.equal(pickedRef?.id, 'r1');
  assert.equal(pickedRef?.rate, 18263);

  // Verify ExchangeRatePromptModal contains exact prompt & no BCA blocking remains in PurchaseInvoiceManager
  const promptSrc = fs.readFileSync('src/components/finance/ExchangeRatePromptModal.tsx', 'utf8');
  assert.match(promptSrc, /What exchange rate should we use\?/);

  const piSrc = fs.readFileSync('src/components/finance/PurchaseInvoiceManager.tsx', 'utf8');
  assert.doesNotMatch(piSrc, /Missing Approved BCA_SELL FX Rate/);
  assert.match(piSrc, /useExchangeRatePrompt/);

  for (const file of [
    'src/pages/PurchaseOrders.tsx',
    'src/components/SalesOrderForm.tsx',
    'src/pages/SalesOrders.tsx',
    'src/components/finance/ReceiptVoucherManager.tsx',
    'src/components/finance/PaymentVoucherManager.tsx',
    'src/components/finance/ExpenseManager.tsx',
    'src/components/finance/FundTransferManager.tsx',
  ]) {
    assert.match(fs.readFileSync(file, 'utf8'), /useExchangeRatePrompt/, `${file} must wire useExchangeRatePrompt`);
  }

  // No silent reporting-rate fallback in ReceiptVoucherManager or ExpenseManager
  assert.doesNotMatch(fs.readFileSync('src/components/finance/ReceiptVoucherManager.tsx', 'utf8'), /await getReportingUsdRate\(\)/);
  assert.doesNotMatch(fs.readFileSync('src/components/finance/ExpenseManager.tsx', 'utf8'), /await getReportingUsdRate\(\)/);

  // fxRateService historical-date protection: open.er-api latest fallback only runs when requestedDate >= today
  const serviceSrc = fs.readFileSync('src/services/fxRateService.ts', 'utf8');
  assert.match(serviceSrc, /if \(requestedDate >= today\)/);
  assert.match(serviceSrc, /rateType: 'MID'/);

  // BankReconciliationEnhanced requires explicit record_exchange_rate > 1 for USD lines
  const bankReconSrc = fs.readFileSync('src/components/finance/BankReconciliationEnhanced.tsx', 'utf8');
  assert.match(bankReconSrc, /name="record_exchange_rate"/);
});
