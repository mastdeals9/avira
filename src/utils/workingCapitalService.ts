import { supabase } from '../lib/supabase';
import { fetchDynamicFundForecast, type DynamicFundForecastReport } from './financePlanningService';
import {
  buildWorkingCapitalReport,
  DEFAULT_CATEGORY_FUND_MAP,
  type TaxCashClassification,
  type WorkingCapitalFundCode,
  type WorkingCapitalOverrideAllocation,
  type WorkingCapitalRawCashEvent,
  type WorkingCapitalReceiptRecord,
  type WorkingCapitalReportResult,
} from './workingCapitalEngine';

async function readAllRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
  pageSize = 1000,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1);
    if (error) throw error;
    const chunk = data ?? [];
    all.push(...chunk);
    if (chunk.length < pageSize) break;
  }
  return all;
}

export function isWorkingCapitalSchemaMissingError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    msg.includes('working_capital_') &&
    (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('42p01'))
  );
}

export interface WorkingCapitalLoadedBundle {
  report: WorkingCapitalReportResult;
  forecast: DynamicFundForecastReport;
  categoryMap: Record<string, WorkingCapitalFundCode>;
  schemaPending: boolean;
  warnings: string[];
  dataAsOfDate: string;
}

export async function fetchWorkingCapitalReport(params: {
  startDate: string;
  endDate: string;
  displayUsdIdrRate: number;
}): Promise<WorkingCapitalLoadedBundle> {
  const warnings: string[] = [];
  let schemaPending = false;
  const historicalFloor = '2025-01-01';

  const [
    expRes,
    pcRes,
    pvRes,
    tpRes,
    ftRes,
    bslRes,
    bsaRes,
    forecast,
    wcReceiptsRes,
    wcAllocRes,
    wcCatRes,
  ] = await Promise.all([
    readAllRows<any>((from, to) =>
      supabase
        .from('finance_expenses')
        .select(
          'id, voucher_number, expense_date, expense_category, description, amount, paid_amount, ppn_amount, pph_amount, pph_treatment, bank_charges_amount, approval_status, supplier_id, suppliers(company_name)',
        )
        .in('approval_status', ['approved', 'posted'])
        .gte('expense_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('petty_cash_transactions')
        .select('id, transaction_number, transaction_date, transaction_type, expense_category, description, amount, paid_to, approval_status, fund_transfer_id')
        .eq('approval_status', 'approved')
        .gte('transaction_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('payment_vouchers')
        .select('id, voucher_number, voucher_date, voucher_type, payment_purpose, description, amount, actual_bank_debit, bank_amount, currency, exchange_rate, approval_status, supplier_id, suppliers(company_name)')
        .in('approval_status', ['approved', 'posted'])
        .gte('voucher_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_payments')
        .select('id, tax_type, payment_date, amount, billing_code, ntpn, status, notes')
        .gte('payment_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('fund_transfers')
        .select('id, transfer_date, amount, status')
        .eq('status', 'posted')
        .gte('transfer_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('bank_statement_lines')
        .select('id, transaction_date, description, reference, debit_amount, credit_amount, matching_status, reconciliation_status, matched_expense_id, matched_receipt_id, matched_payment_id, matched_fund_transfer_id, matched_petty_cash_id, matched_tax_payment_id, matched_entry_id')
        .gte('transaction_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('bank_statement_allocations')
        .select('id, bank_statement_line_id, document_type, document_id, allocation_amount')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchDynamicFundForecast(),
    supabase
      .from('working_capital_receipts')
      .select('*')
      .eq('is_cancelled', false)
      .order('receipt_date', { ascending: true }),
    supabase.from('working_capital_allocations').select('*'),
    supabase.from('working_capital_category_mappings').select('expense_category, fund_code'),
  ]);

  let receipts: WorkingCapitalReceiptRecord[] = [];
  if (wcReceiptsRes.error) {
    if (isWorkingCapitalSchemaMissingError(wcReceiptsRes.error)) {
      schemaPending = true;
    } else {
      throw wcReceiptsRes.error;
    }
  } else {
    receipts = ((wcReceiptsRes.data ?? []) as any[]).map((r) => ({
      id: r.id,
      receiptDate: String(r.receipt_date).slice(0, 10),
      sender: String(r.sender),
      fundCode: r.fund_code,
      usdAmount: Number(r.usd_amount),
      exchangeRate: Number(r.exchange_rate),
      idrReceived: Number(r.idr_received),
      bankChargesIdr: Number(r.bank_charges_idr || 0),
      bankStatementLineId: r.bank_statement_line_id,
      journalEntryId: r.journal_entry_id,
      bankReference: r.bank_reference,
      remarks: r.remarks,
      documentUrl: r.document_url,
    }));
  }

  let overrides: WorkingCapitalOverrideAllocation[] = [];
  if (wcAllocRes.error) {
    if (isWorkingCapitalSchemaMissingError(wcAllocRes.error)) schemaPending = true;
    else throw wcAllocRes.error;
  } else {
    overrides = ((wcAllocRes.data ?? []) as any[]).map((o) => ({
      sourceType: o.source_type,
      sourceId: o.source_id,
      fundCode: o.fund_code,
      allocatedIdr: Number(o.allocated_idr),
      overrideReason: o.override_reason,
    }));
  }

  const categoryMap: Record<string, WorkingCapitalFundCode> = { ...DEFAULT_CATEGORY_FUND_MAP };
  if (wcCatRes.error) {
    if (isWorkingCapitalSchemaMissingError(wcCatRes.error)) schemaPending = true;
    else throw wcCatRes.error;
  } else {
    for (const m of (wcCatRes.data ?? []) as any[]) {
      if (m.expense_category && m.fund_code) {
        categoryMap[String(m.expense_category).toLowerCase()] = m.fund_code;
      }
    }
  }

  if (schemaPending) {
    warnings.push(
      'Proposal 20270102_06 SQL tables are not yet applied in this database; showing live ERP cash utilisation with default category mappings. Apply Proposal 06 to persist USD remittances and split overrides.',
    );
  }

  // Track bank-allocated amounts by document to recognize canonical bank-linked payments
  const bankAllocatedByDoc = new Map<string, number>();
  const allocatedLineIds = new Set<string>();
  for (const a of bsaRes) {
    allocatedLineIds.add(a.bank_statement_line_id);
    const key = `${a.document_type}:${a.document_id}`;
    bankAllocatedByDoc.set(key, (bankAllocatedByDoc.get(key) ?? 0) + Number(a.allocation_amount || 0));
  }

  const events: WorkingCapitalRawCashEvent[] = [];

  // 1. Finance Expenses (paid cash only — unpaid accruals excluded from utilisation)
  for (const e of expRes) {
    const bankLinkedAmt = bankAllocatedByDoc.get(`expense:${e.id}`) ?? 0;
    const paidAmt = Math.max(Number(e.paid_amount || 0), bankLinkedAmt);
    if (paidAmt <= 0.01) continue; // unpaid expense belongs only in future obligations

    const sup = Array.isArray(e.suppliers) ? e.suppliers[0] : e.suppliers;
    const cat = String(e.expense_category || '').toLowerCase();
    let taxClass: TaxCashClassification = 'operating';
    if (cat === 'fixed_asset') taxClass = 'capital_purchase';
    else if (cat === 'deposit') taxClass = 'security_deposit';
    else if (cat === 'bank_charges') taxClass = 'bank_charge';
    else if (cat === 'bpjs') taxClass = 'bpjs_contribution';
    else if (Number(e.ppn_amount || 0) > 0) taxClass = 'recoverable_ppn';

    events.push({
      sourceType: 'expense',
      sourceId: e.id,
      date: String(e.expense_date).slice(0, 10),
      subject: `${e.voucher_number || 'EXP'} — ${e.description || e.expense_category || 'Expense'}`,
      direction: 'debit',
      amountIdr: Math.round(paidAmt * 100) / 100,
      expenseCategory: e.expense_category,
      taxClassification: taxClass,
      referenceNumber: e.voucher_number,
      counterparty: sup?.company_name || null,
      drillDownTab: 'expenses',
      drillDownId: e.id,
    });
  }

  // 2. Petty Cash (actual external expenses only; exclude 'withdraw' replenishments)
  for (const p of pcRes) {
    if (p.transaction_type !== 'expense') continue;
    const amt = Math.max(0, Number(p.amount || 0));
    if (amt <= 0.01) continue;
    events.push({
      sourceType: 'petty_cash',
      sourceId: p.id,
      date: String(p.transaction_date).slice(0, 10),
      subject: `${p.transaction_number || 'PC'} — ${p.description || 'Petty Cash Expense'}`,
      direction: 'debit',
      amountIdr: Math.round(amt * 100) / 100,
      expenseCategory: p.expense_category,
      taxClassification: 'operating',
      referenceNumber: p.transaction_number,
      counterparty: p.paid_to || null,
      drillDownTab: 'petty_cash',
      drillDownId: p.id,
    });
  }

  // 3. Payment Vouchers (supplier / employee / other external settlements)
  for (const pv of pvRes) {
    if (pv.voucher_type === 'transfer' || pv.voucher_type === 'contra') continue;
    const bankVal = Number(pv.actual_bank_debit || pv.bank_amount || 0);
    const idrAmt =
      bankVal > 0
        ? bankVal
        : String(pv.currency || 'IDR').toUpperCase() === 'IDR'
          ? Number(pv.amount || 0)
          : Number(pv.amount || 0) * Number(pv.exchange_rate || 0);
    if (idrAmt <= 0.01) continue;
    const sup = Array.isArray(pv.suppliers) ? pv.suppliers[0] : pv.suppliers;
    events.push({
      sourceType: 'payment',
      sourceId: pv.id,
      date: String(pv.voucher_date).slice(0, 10),
      subject: `${pv.voucher_number || 'PV'} — ${pv.description || pv.payment_purpose || 'Payment Voucher'}`,
      direction: 'debit',
      amountIdr: Math.round(idrAmt * 100) / 100,
      expenseCategory: pv.payment_purpose === 'salary_payroll' ? 'salary' : 'supplier_payment',
      taxClassification: pv.voucher_type === 'customer' ? 'refund_reversal' : 'operating',
      referenceNumber: pv.voucher_number,
      counterparty: sup?.company_name || null,
      drillDownTab: 'payment',
      drillDownId: pv.id,
    });
  }

  // 4. Tax & BPJS Cash Remittances (PPh21/22/23/26/4(2), PPN, BPJS)
  for (const tp of tpRes) {
    const st = String(tp.status || '').toLowerCase();
    if (st === 'cancelled' || st === 'rejected' || st === 'draft') continue;
    const amt = Math.max(0, Number(tp.amount || 0));
    if (amt <= 0.01) continue;
    const taxType = String(tp.tax_type || 'TAX').toUpperCase();
    let taxClass: TaxCashClassification = 'company_borne_tax';
    let defaultCat = 'tax_pph';
    if (taxType.includes('PPN')) {
      taxClass = 'recoverable_ppn';
      defaultCat = taxType.includes('IMPORT') || taxType.includes('PIB') ? 'pib_import' : 'tax_pph';
    } else if (taxType.includes('PPH22')) {
      taxClass = 'recoverable_ppn';
      defaultCat = 'pib_import';
    } else if (taxType.includes('PPH21') || taxType.includes('PPH23')) {
      taxClass = 'withheld_deduction';
    } else if (taxType.includes('BPJS')) {
      taxClass = 'bpjs_contribution';
      defaultCat = 'bpjs';
    }

    events.push({
      sourceType: 'tax_payment',
      sourceId: tp.id,
      date: String(tp.payment_date).slice(0, 10),
      subject: `Tax Payment (${taxType}) — ${tp.ntpn || tp.billing_code || tp.notes || 'DJP'}`,
      direction: 'debit',
      amountIdr: Math.round(amt * 100) / 100,
      expenseCategory: defaultCat,
      taxClassification: taxClass,
      referenceNumber: tp.ntpn || tp.billing_code || null,
      counterparty: 'DJP / BPJS',
      drillDownTab: 'tax',
      drillDownId: tp.id,
    });
  }

  // 5. Direct Bank-GL Cash Outflows not backed by expense/payment/tax/petty_cash/fund_transfer
  // (e.g. bank charges, direct BPJS journals like JE2612-0136)
  let excludedInternalTransfersIdr = 0;
  let excludedCommercialCustomerReceiptsIdr = 0;
  let postedBankAndCashDebitsIdr = 0;
  let postedBankAndCashCreditsIdr = 0;

  for (const ft of ftRes) {
    if (
      String(ft.transfer_date).slice(0, 10) >= params.startDate &&
      String(ft.transfer_date).slice(0, 10) <= params.endDate
    ) {
      excludedInternalTransfersIdr += Number(ft.amount || 0);
    }
  }
  for (const p of pcRes) {
    if (
      p.transaction_type === 'withdraw' &&
      String(p.transaction_date).slice(0, 10) >= params.startDate &&
      String(p.transaction_date).slice(0, 10) <= params.endDate
    ) {
      excludedInternalTransfersIdr += Number(p.amount || 0);
    }
  }

  for (const bsl of bslRes) {
    const dt = String(bsl.transaction_date).slice(0, 10);
    const inPeriod = dt >= params.startDate && dt <= params.endDate;
    const debit = Number(bsl.debit_amount || 0);
    const credit = Number(bsl.credit_amount || 0);
    if (inPeriod) {
      postedBankAndCashDebitsIdr += debit;
      postedBankAndCashCreditsIdr += credit;
      if (credit > 0 && bsl.matched_receipt_id) {
        excludedCommercialCustomerReceiptsIdr += credit;
      }
    }

    const hasDocAlloc = allocatedLineIds.has(bsl.id);
    if (
      !hasDocAlloc &&
      debit > 0.01 &&
      bsl.matched_entry_id &&
      !bsl.matched_expense_id &&
      !bsl.matched_payment_id &&
      !bsl.matched_fund_transfer_id &&
      !bsl.matched_petty_cash_id &&
      !bsl.matched_tax_payment_id &&
      (bsl.reconciliation_status === 'recorded' || bsl.matching_status === 'confirmed')
    ) {
      events.push({
        sourceType: 'bank_line',
        sourceId: bsl.id,
        date: dt,
        subject: bsl.description || 'Direct Bank Debit',
        direction: 'debit',
        amountIdr: Math.round(debit * 100) / 100,
        expenseCategory: String(bsl.description || '').toLowerCase().includes('bpjs') ? 'bpjs' : 'bank_charges',
        taxClassification: String(bsl.description || '').toLowerCase().includes('bpjs') ? 'bpjs_contribution' : 'bank_charge',
        referenceNumber: bsl.reference || null,
        drillDownTab: 'bank_recon',
        drillDownId: bsl.id,
      });
    }
  }

  const report = buildWorkingCapitalReport({
    startDate: params.startDate,
    endDate: params.endDate,
    events,
    receipts,
    overrides,
    categoryMap,
    displayUsdIdrRate: params.displayUsdIdrRate,
    glTotals: {
      postedBankAndCashDebitsIdr: Math.round(postedBankAndCashDebitsIdr * 100) / 100,
      postedBankAndCashCreditsIdr: Math.round(postedBankAndCashCreditsIdr * 100) / 100,
      excludedInternalTransfersIdr: Math.round(excludedInternalTransfersIdr * 100) / 100,
      excludedCommercialCustomerReceiptsIdr: Math.round(excludedCommercialCustomerReceiptsIdr * 100) / 100,
    },
  });

  if (report.unallocatedRows.length > 0) {
    warnings.push(
      `${report.unallocatedRows.length} external cash transaction(s) are in Unallocated / Review and need fund classification.`,
    );
  }

  return {
    report,
    forecast,
    categoryMap,
    schemaPending,
    warnings: [...warnings, ...forecast.warnings],
    dataAsOfDate: new Date().toISOString().slice(0, 10),
  };
}

export async function saveWorkingCapitalReceipt(input: {
  receiptDate: string;
  sender: string;
  fundCode: Exclude<WorkingCapitalFundCode, 'unallocated'>;
  usdAmount: number;
  exchangeRate: number;
  idrReceived: number;
  bankChargesIdr: number;
  bankReference?: string;
  remarks?: string;
  bankStatementLineId?: string | null;
}): Promise<void> {
  const { error } = await supabase.from('working_capital_receipts').insert([
    {
      receipt_date: input.receiptDate,
      sender: input.sender.trim(),
      fund_code: input.fundCode,
      usd_amount: input.usdAmount,
      exchange_rate: input.exchangeRate,
      idr_received: input.idrReceived,
      bank_charges_idr: input.bankChargesIdr || 0,
      bank_reference: input.bankReference?.trim() || null,
      remarks: input.remarks?.trim() || null,
      bank_statement_line_id: input.bankStatementLineId || null,
    },
  ]);
  if (error) throw error;
}

export async function saveWorkingCapitalOverride(params: {
  sourceType: Exclude<WorkingCapitalRawCashEvent['sourceType'], 'receipt'>;
  sourceId: string;
  splits: Array<{
    fundCode: Exclude<WorkingCapitalFundCode, 'unallocated'>;
    allocatedIdr: number;
    overrideReason?: string;
  }>;
}): Promise<void> {
  const { error: delErr } = await supabase
    .from('working_capital_allocations')
    .delete()
    .eq('source_type', params.sourceType)
    .eq('source_id', params.sourceId);
  if (delErr) throw delErr;

  const valid = params.splits.filter((s) => Number(s.allocatedIdr) > 0.01);
  if (valid.length === 0) return;

  const { error: insErr } = await supabase.from('working_capital_allocations').insert(
    valid.map((s) => ({
      source_type: params.sourceType,
      source_id: params.sourceId,
      fund_code: s.fundCode,
      allocated_idr: Math.round(Number(s.allocatedIdr) * 100) / 100,
      override_reason: s.overrideReason?.trim() || null,
    })),
  );
  if (insErr) throw insErr;
}
