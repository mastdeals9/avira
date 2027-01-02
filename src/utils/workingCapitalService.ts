import { supabase } from '../lib/supabase';
import { fetchDynamicFundForecast, type DynamicFundForecastReport } from './financePlanningService';
import {
  buildWorkingCapitalReport,
  DEFAULT_CATEGORY_FUND_MAP,
  resolveWorkingCapitalIdrAmount,
  type TaxCashClassification,
  type WorkingCapitalFundCode,
  type WorkingCapitalMissingFxException,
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
    bankAccRes,
    pcBooksRes,
    expRes,
    pcRes,
    pvRes,
    tpRes,
    ftRes,
    bslRes,
    bsaRes,
    jeRes,
    forecast,
    wcReceiptsRes,
    wcAllocRes,
    wcCatRes,
  ] = await Promise.all([
    supabase.from('bank_accounts').select('id, currency, coa_id, opening_balance'),
    supabase.from('petty_cash_books').select('id, account_id'),
    readAllRows<any>((from, to) =>
      supabase
        .from('finance_expenses')
        .select(
          'id, voucher_number, expense_date, expense_category, description, amount, paid_amount, settlement_amount, ppn_amount, pph_amount, pph_treatment, approval_status, supplier_id, suppliers(company_name), petty_cash_transaction_id, import_container_id',
        )
        .in('approval_status', ['approved', 'posted'])
        .gte('expense_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('petty_cash_transactions')
        .select(
          'id, transaction_number, transaction_date, transaction_type, expense_category, description, amount, paid_to, approval_status, fund_transfer_id, finance_expense_id, payment_voucher_id',
        )
        .eq('approval_status', 'approved')
        .gte('transaction_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('payment_vouchers')
        .select(
          'id, voucher_number, voucher_date, party_type, payment_purpose, description, amount, actual_bank_debit, bank_amount, payment_currency, exchange_rate, is_posted, status, journal_entry_id, supplier_id, suppliers(company_name), petty_cash_book_id',
        )
        .eq('is_posted', true)
        .neq('status', 'cancelled')
        .gte('voucher_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_payments')
        .select(
          'id, tax_type, payment_date, amount, billing_code, ntpn, notes, payment_voucher_id, journal_entry_id, status, historical_source_document_type, historical_source_document_id',
        )
        .gte('payment_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('fund_transfers')
        .select('id, transfer_date, amount, from_amount, to_amount, from_account_type, to_account_type, from_bank_statement_line_id, to_bank_statement_line_id, status')
        .eq('status', 'posted')
        .gte('transfer_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('bank_statement_lines')
        .select(
          'id, bank_account_id, transaction_date, description, reference, currency, debit_amount, credit_amount, matching_status, reconciliation_status, manually_unlinked, matched_expense_id, matched_receipt_id, matched_payment_id, matched_fund_transfer_id, matched_petty_cash_id, matched_tax_payment_id, matched_entry_id',
        )
        .gte('transaction_date', historicalFloor)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('bank_statement_allocations')
        .select('id, bank_statement_line_id, document_type, document_id, journal_entry_id, allocation_amount, payment_kind')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('journal_entries')
        .select('id, entry_date, entry_number, source_module, reference_id, is_posted, is_reversed, is_cancelled, transaction_currency, exchange_rate, amounts_are_functional')
        .eq('is_posted', true)
        .eq('is_reversed', false)
        .eq('is_cancelled', false)
        .gte('entry_date', historicalFloor)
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
    if (isWorkingCapitalSchemaMissingError(wcReceiptsRes.error)) schemaPending = true;
    else throw wcReceiptsRes.error;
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

  const bankCurrencyById = new Map<string, string>();
  const bankCurrencyByCoaId = new Map<string, string>();
  const bankAndCashCoaIds = new Set<string>();
  for (const b of (bankAccRes.data ?? []) as any[]) {
    const cur = String(b.currency || 'IDR').toUpperCase();
    bankCurrencyById.set(b.id, cur);
    if (b.coa_id) {
      bankAndCashCoaIds.add(b.coa_id);
      bankCurrencyByCoaId.set(b.coa_id, cur);
    }
  }
  for (const pcb of (pcBooksRes.data ?? []) as any[]) {
    if (pcb.account_id) bankAndCashCoaIds.add(pcb.account_id);
  }

  // Independently query active posted journal_entry_lines for Bank & Petty Cash GL accounts
  const bankAndCashCoaList = Array.from(bankAndCashCoaIds);
  const glLinesRes =
    bankAndCashCoaList.length > 0
      ? await readAllRows<any>((from, to) =>
          supabase
            .from('journal_entry_lines')
            .select('journal_entry_id, account_id, debit, credit')
            .in('account_id', bankAndCashCoaList)
            .order('id', { ascending: true })
            .range(from, to),
        )
      : [];

  const activeJeById = new Map<string, any>();
  for (const je of jeRes) activeJeById.set(je.id, je);

  const bslById = new Map<string, any>();
  for (const bsl of bslRes) bslById.set(bsl.id, bsl);

  const expenseById = new Map<string, any>();
  for (const e of expRes) expenseById.set(e.id, e);

  const pvById = new Map<string, any>();
  for (const pv of pvRes) pvById.set(pv.id, pv);

  const tpById = new Map<string, any>();
  for (const tp of tpRes) tpById.set(tp.id, tp);

  const pcById = new Map<string, any>();
  for (const pc of pcRes) pcById.set(pc.id, pc);

  const receiptBankLineIds = new Set(
    receipts.map((r) => r.bankStatementLineId).filter((x): x is string => Boolean(x)),
  );

  const missingFxExceptions: WorkingCapitalMissingFxException[] = [];
  const missingFxSeen = new Set<string>();
  const addMissingFx = (ex: WorkingCapitalMissingFxException) => {
    const key = `${ex.sourceType}:${ex.sourceId}`;
    if (missingFxSeen.has(key)) return;
    missingFxSeen.add(key);
    missingFxExceptions.push(ex);
  };

  // Pre-compute net Bank & Petty Cash GL outflows per journal (with strict FX guard!)
  const glRawNetByJe = new Map<string, number>();
  const glAccCurByJe = new Map<string, string>();
  for (const jl of glLinesRes) {
    const je = activeJeById.get(jl.journal_entry_id);
    if (!je) continue;
    const netOut = Number(jl.credit || 0) - Number(jl.debit || 0);
    glRawNetByJe.set(je.id, (glRawNetByJe.get(je.id) ?? 0) + netOut);
    const coaCur = bankCurrencyByCoaId.get(jl.account_id);
    if (coaCur && coaCur !== 'IDR') glAccCurByJe.set(je.id, coaCur);
  }
  const glNetOutAllByJeId = new Map<string, number>();
  const flaggedFxJeIds = new Set<string>();
  for (const [jeId, rawNet] of glRawNetByJe.entries()) {
    const je = activeJeById.get(jeId);
    if (!je || Math.abs(rawNet) <= 0.01) continue;
    const cur = String(je.transaction_currency || 'IDR').toUpperCase();
    const accCur = glAccCurByJe.get(jeId) || 'IDR';
    const fxCheck = resolveWorkingCapitalIdrAmount({
      rawAmount: Math.abs(rawNet),
      currency: cur,
      exchangeRate: je.exchange_rate,
      amountsAreFunctional: je.amounts_are_functional,
      accountCurrency: accCur,
    });
    if (fxCheck.idrAmount === null) {
      flaggedFxJeIds.add(jeId);
      addMissingFx({
        sourceType: 'journal',
        sourceId: jeId,
        reference: je.entry_number || jeId,
        date: String(je.entry_date).slice(0, 10),
        currency: cur !== 'IDR' ? cur : accCur,
        rawAmount: Math.abs(rawNet),
        exchangeRate: Number(je.exchange_rate || 0) || null,
        reason: fxCheck.missingFxReason || 'Missing valid FX rate',
      });
      continue;
    }
    glNetOutAllByJeId.set(jeId, rawNet > 0 ? fxCheck.idrAmount : -fxCheck.idrAmount);
  }

  const toIdrBankAmount = (rawAmt: number, bsl: any, je?: any): number => {
    const cur = String(bsl?.currency || bankCurrencyById.get(bsl?.bank_account_id) || 'IDR').toUpperCase();
    if (cur === 'IDR') return Math.round(rawAmt * 100) / 100;
    const fx = resolveWorkingCapitalIdrAmount({
      rawAmount: rawAmt,
      currency: cur,
      exchangeRate: je?.exchange_rate,
      amountsAreFunctional: false,
    });
    if (fx.idrAmount === null) {
      addMissingFx({
        sourceType: 'bank_line',
        sourceId: bsl.id,
        reference: bsl.reference || bsl.description || bsl.id,
        date: String(bsl.transaction_date).slice(0, 10),
        currency: cur,
        rawAmount: rawAmt,
        exchangeRate: Number(je?.exchange_rate || 0) || null,
        reason: fx.missingFxReason || 'Missing valid bank FX rate',
      });
      return 0;
    }
    return fx.idrAmount;
  };

  const classifyExpenseTax = (e: any): TaxCashClassification => {
    const cat = String(e?.expense_category || '').toLowerCase();
    if (cat === 'fixed_asset') return 'capital_purchase';
    if (cat === 'deposit') return 'security_deposit';
    if (cat === 'bank_charges') return 'bank_charge';
    if (cat === 'bpjs') return 'bpjs_contribution';
    if (Number(e?.ppn_amount || 0) > 0) return 'recoverable_ppn';
    const treat = String(e?.pph_treatment || '').toLowerCase();
    if (Number(e?.pph_amount || 0) > 0 && (treat === 'add' || treat === 'company_borne' || treat === 'gross_up')) {
      return 'company_borne_tax';
    }
    return 'operating';
  };

  const classifyTaxPayment = (tp: any, linkedExp?: any): { taxClass: TaxCashClassification; category: string } => {
    const taxType = String(tp.tax_type || 'TAX').toUpperCase();
    if (taxType.includes('PPN')) {
      return {
        taxClass: 'recoverable_ppn',
        category: taxType.includes('IMPORT') || taxType.includes('PIB') ? 'pib_import' : 'tax_pph',
      };
    }
    if (taxType.includes('PPH22')) {
      return { taxClass: 'recoverable_ppn', category: 'pib_import' };
    }
    if (taxType.includes('BPJS')) {
      return { taxClass: 'bpjs_contribution', category: 'bpjs' };
    }
    if (linkedExp) {
      const treat = String(linkedExp.pph_treatment || '').toLowerCase();
      if (treat === 'add' || treat === 'company_borne' || treat === 'gross_up') {
        return { taxClass: 'company_borne_tax', category: linkedExp.expense_category || 'tax_pph' };
      }
      if (treat === 'deduct' || treat === 'deducted' || treat === 'withheld') {
        return { taxClass: 'withheld_deduction', category: linkedExp.expense_category || 'tax_pph' };
      }
    }
    if (taxType.includes('PPH21') || taxType.includes('PPH23')) {
      return { taxClass: 'withheld_deduction', category: 'tax_pph' };
    }
    return { taxClass: 'company_borne_tax', category: 'tax_pph' };
  };

  const events: WorkingCapitalRawCashEvent[] = [];
  const coveredBankLineIds = new Set<string>();
  const coveredExpenseIds = new Set<string>();
  const coveredPaymentIds = new Set<string>();
  const coveredTaxPaymentIds = new Set<string>();
  const coveredJournalIds = new Set<string>();

  let excludedInternalTransfersIdr = 0;
  let excludedCommercialCustomerReceiptsIdr = 0;
  let bankStatementDebitsIdr = 0;
  let bankStatementCreditsIdr = 0;
  let unmatchedBankDebitsIdr = 0;

  // Count allocations per document so partial payments across multiple months keep distinct settlement dates
  const allocCountByDoc = new Map<string, number>();
  for (const a of bsaRes) {
    const key = `${a.document_type}:${a.document_id}`;
    allocCountByDoc.set(key, (allocCountByDoc.get(key) ?? 0) + 1);
  }

  // Group allocations by bank_statement_line_id
  const allocsByLine = new Map<string, any[]>();
  for (const a of bsaRes) {
    const list = allocsByLine.get(a.bank_statement_line_id) ?? [];
    list.push(a);
    allocsByLine.set(a.bank_statement_line_id, list);
  }

  // Channel A: Canonical Bank Statement Allocations (uses actual payment date bsl.transaction_date!)
  for (const [lineId, allocs] of allocsByLine.entries()) {
    const bsl = bslById.get(lineId);
    if (!bsl) continue;
    const payDate = String(bsl.transaction_date).slice(0, 10);
    const isDebit = Number(bsl.debit_amount || 0) > 0.01;
    const isCredit = Number(bsl.credit_amount || 0) > 0.01;

    for (const alloc of allocs) {
      const je = alloc.journal_entry_id ? activeJeById.get(alloc.journal_entry_id) : null;
      if (!je) continue; // Ignore allocations without active posted journal

      const idrAmt = toIdrBankAmount(Number(alloc.allocation_amount || 0), bsl, je);
      if (idrAmt <= 0.01) continue;

      if (alloc.document_type === 'fund_transfer') {
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        if (isDebit && payDate >= params.startDate && payDate <= params.endDate) {
          excludedInternalTransfersIdr += idrAmt;
        }
        continue;
      }

      if (alloc.document_type === 'petty_cash') {
        const pc = pcById.get(alloc.document_id);
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        if (pc?.transaction_type === 'withdraw') {
          if (isDebit && payDate >= params.startDate && payDate <= params.endDate) {
            excludedInternalTransfersIdr += idrAmt;
          }
          continue;
        }
      }

      if (alloc.document_type === 'receipt') {
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        if (isCredit && payDate >= params.startDate && payDate <= params.endDate) {
          excludedCommercialCustomerReceiptsIdr += idrAmt;
        }
        continue;
      }

      if (receiptBankLineIds.has(lineId) && isCredit) {
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        continue;
      }

      if (alloc.document_type === 'expense') {
        const e = expenseById.get(alloc.document_id);
        coveredExpenseIds.add(alloc.document_id);
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        const sup = e ? (Array.isArray(e.suppliers) ? e.suppliers[0] : e.suppliers) : null;
        const isMultiPartial = (allocCountByDoc.get(`expense:${alloc.document_id}`) ?? 1) > 1;
        events.push({
          sourceType: isMultiPartial ? 'bank_allocation' : 'expense',
          sourceId: isMultiPartial ? alloc.id : `${alloc.document_id}`,
          date: payDate,
          subject: e ? `${e.voucher_number || 'EXP'} — ${e.description || e.expense_category || 'Expense'}` : (bsl.description || 'Bank Expense'),
          direction: isCredit ? 'credit' : 'debit',
          amountIdr: idrAmt,
          expenseCategory: e?.expense_category || null,
          taxClassification: isCredit ? 'refund_reversal' : classifyExpenseTax(e),
          referenceNumber: e?.voucher_number || bsl.reference || null,
          counterparty: sup?.company_name || null,
          drillDownTab: 'expenses',
          drillDownId: alloc.document_id,
        });
      } else if (alloc.document_type === 'payment') {
        const pv = pvById.get(alloc.document_id);
        coveredPaymentIds.add(alloc.document_id);
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        if (pv?.journal_entry_id) coveredJournalIds.add(pv.journal_entry_id);
        for (const tp of tpRes) {
          if (tp.payment_voucher_id === alloc.document_id) coveredTaxPaymentIds.add(tp.id);
        }
        const sup = pv ? (Array.isArray(pv.suppliers) ? pv.suppliers[0] : pv.suppliers) : null;
        events.push({
          sourceType: 'payment',
          sourceId: alloc.document_id,
          date: payDate,
          subject: pv ? `${pv.voucher_number || 'PV'} — ${pv.description || pv.payment_purpose || 'Payment Voucher'}` : (bsl.description || 'Payment'),
          direction: isCredit ? 'credit' : 'debit',
          amountIdr: idrAmt,
          expenseCategory: pv?.payment_purpose === 'salary_payroll' ? 'salary' : 'supplier_payment',
          taxClassification: pv?.party_type === 'customer' ? 'refund_reversal' : 'operating',
          referenceNumber: pv?.voucher_number || bsl.reference || null,
          counterparty: sup?.company_name || null,
          drillDownTab: 'payment',
          drillDownId: alloc.document_id,
        });
      } else if (alloc.document_type === 'tax_payment') {
        const tp = tpById.get(alloc.document_id);
        coveredTaxPaymentIds.add(alloc.document_id);
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(je.id);
        if (tp?.journal_entry_id) coveredJournalIds.add(tp.journal_entry_id);
        // Attribute supplier taxes to underlying expense category & treatment if linked
        const linkedExp =
          tp?.historical_source_document_type === 'expense' && tp?.historical_source_document_id
            ? expenseById.get(tp.historical_source_document_id)
            : null;
        const taxMeta = tp ? classifyTaxPayment(tp, linkedExp) : { taxClass: 'company_borne_tax' as TaxCashClassification, category: 'tax_pph' };
        events.push({
          sourceType: 'tax_payment',
          sourceId: alloc.document_id,
          date: payDate,
          subject: tp
            ? `Tax Payment (${String(tp.tax_type || 'TAX').toUpperCase()}) — ${tp.ntpn || tp.billing_code || tp.notes || 'DJP'}`
            : (bsl.description || 'Tax Payment'),
          direction: isCredit ? 'credit' : 'debit',
          amountIdr: idrAmt,
          expenseCategory: linkedExp?.expense_category || taxMeta.category,
          taxClassification: taxMeta.taxClass,
          referenceNumber: tp?.ntpn || tp?.billing_code || bsl.reference || null,
          counterparty: 'DJP / BPJS',
          drillDownTab: 'tax',
          drillDownId: alloc.document_id,
        });
      } else if (alloc.document_type === 'journal') {
        coveredBankLineIds.add(lineId);
        coveredJournalIds.add(alloc.document_id);
        events.push({
          sourceType: 'journal',
          sourceId: alloc.document_id,
          date: payDate,
          subject: bsl.description || je.entry_number || 'Direct Bank Journal',
          direction: isCredit ? 'credit' : 'debit',
          amountIdr: idrAmt,
          expenseCategory: String(bsl.description || '').toLowerCase().includes('bpjs') ? 'bpjs' : 'bank_charges',
          taxClassification: String(bsl.description || '').toLowerCase().includes('bpjs') ? 'bpjs_contribution' : 'bank_charge',
          referenceNumber: je.entry_number || bsl.reference || null,
          drillDownTab: 'journal',
          drillDownId: alloc.document_id,
        });
      }
    }
  }

  // Channel B & GL Bridge totals across all bank statement lines
  for (const bsl of bslRes) {
    const dt = String(bsl.transaction_date).slice(0, 10);
    const inPeriod = dt >= params.startDate && dt <= params.endDate;
    const rawDebit = Number(bsl.debit_amount || 0);
    const rawCredit = Number(bsl.credit_amount || 0);
    const je = bsl.matched_entry_id ? activeJeById.get(bsl.matched_entry_id) : null;
    const debitIdr = toIdrBankAmount(rawDebit, bsl, je);
    const creditIdr = toIdrBankAmount(rawCredit, bsl, je);

    if (inPeriod) {
      bankStatementDebitsIdr += debitIdr;
      bankStatementCreditsIdr += creditIdr;
    }

    if (coveredBankLineIds.has(bsl.id)) continue;

    if (bsl.matched_fund_transfer_id && !bsl.manually_unlinked) {
      if (inPeriod && debitIdr > 0) excludedInternalTransfersIdr += debitIdr;
      continue;
    }
    if (bsl.matched_receipt_id && !bsl.manually_unlinked) {
      if (inPeriod && creditIdr > 0) excludedCommercialCustomerReceiptsIdr += creditIdr;
      continue;
    }
    if (receiptBankLineIds.has(bsl.id) && creditIdr > 0) continue;

    if (bsl.matched_entry_id && flaggedFxJeIds.has(bsl.matched_entry_id)) {
      addMissingFx({
        sourceType: 'bank_line',
        sourceId: bsl.id,
        reference: bsl.reference || bsl.description || bsl.id,
        date: dt,
        currency: String(bsl.currency || je?.transaction_currency || 'USD').toUpperCase(),
        rawAmount: rawDebit > 0 ? rawDebit : rawCredit,
        exchangeRate: Number(je?.exchange_rate || 0) || null,
        reason: 'Bank statement line linked to journal with missing FX rate',
      });
      continue;
    }

    if (
      debitIdr > 0.01 &&
      !bsl.manually_unlinked &&
      je &&
      (bsl.reconciliation_status === 'recorded' || bsl.matching_status === 'confirmed')
    ) {
      coveredBankLineIds.add(bsl.id);
      coveredJournalIds.add(je.id);
      events.push({
        sourceType: 'bank_line',
        sourceId: bsl.id,
        date: dt,
        subject: bsl.description || 'Direct Bank Debit',
        direction: 'debit',
        amountIdr: debitIdr,
        expenseCategory: String(bsl.description || '').toLowerCase().includes('bpjs') ? 'bpjs' : 'bank_charges',
        taxClassification: String(bsl.description || '').toLowerCase().includes('bpjs') ? 'bpjs_contribution' : 'bank_charge',
        referenceNumber: bsl.reference || null,
        drillDownTab: 'bank_recon',
        drillDownId: bsl.id,
      });
    } else if (inPeriod && debitIdr > 0.01) {
      unmatchedBankDebitsIdr += debitIdr;
    }
  }

  // Channel C: Petty Cash External Spending (exclude 'withdraw' replenishments!)
  for (const p of pcRes) {
    if (p.transaction_type !== 'expense') continue;
    if (p.finance_expense_id && coveredExpenseIds.has(p.finance_expense_id)) continue;
    if (p.payment_voucher_id && coveredPaymentIds.has(p.payment_voucher_id)) continue;
    const amt = Math.max(0, Number(p.amount || 0));
    if (amt <= 0.01) continue;
    const dt = String(p.transaction_date).slice(0, 10);
    events.push({
      sourceType: 'petty_cash',
      sourceId: p.id,
      date: dt,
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

  // Channel D: Non-bank cash settlements (not covered by bank statement lines)
  for (const tp of tpRes) {
    const st = String(tp.status || '').toLowerCase();
    if (st === 'cancelled' || st === 'rejected' || st === 'draft') continue;
    if (coveredTaxPaymentIds.has(tp.id)) continue;
    if (tp.payment_voucher_id && coveredPaymentIds.has(tp.payment_voucher_id)) continue;
    if (tp.journal_entry_id && coveredJournalIds.has(tp.journal_entry_id)) continue;
    const amt = Math.max(0, Number(tp.amount || 0));
    if (amt <= 0.01) continue;
    const linkedExp =
      tp.historical_source_document_type === 'expense' && tp.historical_source_document_id
        ? expenseById.get(tp.historical_source_document_id)
        : null;
    const taxMeta = classifyTaxPayment(tp, linkedExp);
    events.push({
      sourceType: 'tax_payment',
      sourceId: tp.id,
      date: String(tp.payment_date).slice(0, 10),
      subject: `Tax Payment (${String(tp.tax_type || 'TAX').toUpperCase()}) — ${tp.ntpn || tp.billing_code || tp.notes || 'DJP'}`,
      direction: 'debit',
      amountIdr: Math.round(amt * 100) / 100,
      expenseCategory: linkedExp?.expense_category || taxMeta.category,
      taxClassification: taxMeta.taxClass,
      referenceNumber: tp.ntpn || tp.billing_code || null,
      counterparty: 'DJP / BPJS',
      drillDownTab: 'tax',
      drillDownId: tp.id,
    });
  }

  // Channel E: Valid non-bank journal-backed cash payments (MUST have actual posted Bank/Petty Cash GL credit > 0!)
  // Excludes non-cash salary advance settlements (e.g. PV/26-26/024, 007, 021, 022, 032, 033, 038, 039, 051)
  // and flags foreign-currency payments missing a valid FX rate (e.g. PV/25-26/003 USD @ 1.00).
  for (const pv of pvRes) {
    if (pv.party_type === 'transfer' || pv.petty_cash_book_id) continue;
    if (coveredPaymentIds.has(pv.id)) continue;
    if (pv.journal_entry_id && coveredJournalIds.has(pv.journal_entry_id)) continue;
    const je = pv.journal_entry_id ? activeJeById.get(pv.journal_entry_id) : null;
    if (!je) continue;

    const pvCur = String(pv.payment_currency || je.transaction_currency || 'IDR').toUpperCase();
    if (pvCur !== 'IDR') {
      const fxPv = resolveWorkingCapitalIdrAmount({
        rawAmount: Number(pv.actual_bank_debit || pv.bank_amount || pv.amount || 0),
        currency: pvCur,
        exchangeRate: Number(pv.exchange_rate) > 1.0001 ? pv.exchange_rate : je.exchange_rate,
        amountsAreFunctional: false,
      });
      if (fxPv.idrAmount === null) {
        addMissingFx({
          sourceType: 'payment',
          sourceId: pv.id,
          reference: `${pv.voucher_number || pv.id} (${je.entry_number || ''})`.trim(),
          date: String(je.entry_date || pv.voucher_date).slice(0, 10),
          currency: pvCur,
          rawAmount: Number(pv.actual_bank_debit || pv.bank_amount || pv.amount || 0),
          exchangeRate: Number(pv.exchange_rate || je.exchange_rate || 0) || null,
          reason: fxPv.missingFxReason || 'Missing valid FX rate',
        });
        coveredPaymentIds.add(pv.id);
        coveredJournalIds.add(je.id);
        continue;
      }
    }

    const glCashOut = glNetOutAllByJeId.get(je.id) ?? 0;
    if (glCashOut <= 0.01) continue; // Non-cash settlement (e.g. salary advance application)

    coveredPaymentIds.add(pv.id);
    coveredJournalIds.add(je.id);
    const sup = Array.isArray(pv.suppliers) ? pv.suppliers[0] : pv.suppliers;
    events.push({
      sourceType: 'payment',
      sourceId: pv.id,
      date: String(je.entry_date || pv.voucher_date).slice(0, 10),
      subject: `${pv.voucher_number || 'PV'} — ${pv.description || pv.payment_purpose || 'Payment Voucher'}`,
      direction: 'debit',
      amountIdr: Math.round(glCashOut * 100) / 100,
      expenseCategory: pv.payment_purpose === 'salary_payroll' ? 'salary' : 'supplier_payment',
      taxClassification: pv.party_type === 'customer' ? 'refund_reversal' : 'operating',
      referenceNumber: pv.voucher_number,
      counterparty: sup?.company_name || null,
      drillDownTab: 'payment',
      drillDownId: pv.id,
    });
  }

  for (const e of expRes) {
    if (coveredExpenseIds.has(e.id) || e.petty_cash_transaction_id) continue;
    const settlementJe = jeRes.find(
      (j) =>
        j.reference_id === e.id &&
        (j.source_module === 'expense_settlement' || j.source_module === 'expense_payment') &&
        !coveredJournalIds.has(j.id),
    );
    if (!settlementJe) continue;
    const glCashOut = glNetOutAllByJeId.get(settlementJe.id) ?? 0;
    if (glCashOut <= 0.01) continue;
    coveredExpenseIds.add(e.id);
    coveredJournalIds.add(settlementJe.id);
    const sup = Array.isArray(e.suppliers) ? e.suppliers[0] : e.suppliers;
    events.push({
      sourceType: 'expense',
      sourceId: e.id,
      date: String(settlementJe.entry_date || e.expense_date).slice(0, 10),
      subject: `${e.voucher_number || 'EXP'} — ${e.description || e.expense_category || 'Expense'}`,
      direction: 'debit',
      amountIdr: Math.round(glCashOut * 100) / 100,
      expenseCategory: e.expense_category,
      taxClassification: classifyExpenseTax(e),
      referenceNumber: e.voucher_number,
      counterparty: sup?.company_name || null,
      drillDownTab: 'expenses',
      drillDownId: e.id,
    });
  }

  // Independent GL Bank & Petty Cash Totals directly from active posted journal_entry_lines (FX-validated!)
  let glBankAndCashOutflowsIdr = 0;
  let glBankAndCashInflowsIdr = 0;
  let unmatchedGlOutflowsIdr = 0;
  for (const [jeId, netOut] of glNetOutAllByJeId.entries()) {
    const je = activeJeById.get(jeId);
    if (!je) continue;
    const dt = String(je.entry_date).slice(0, 10);
    if (dt < params.startDate || dt > params.endDate) continue;
    if (netOut > 0.01) {
      glBankAndCashOutflowsIdr += netOut;
      if (
        !coveredJournalIds.has(jeId) &&
        je?.source_module !== 'fund_transfer' &&
        je?.source_module !== 'contra' &&
        je?.source_module !== 'petty_cash_replenishment'
      ) {
        unmatchedGlOutflowsIdr += netOut;
      }
    } else if (netOut < -0.01) {
      glBankAndCashInflowsIdr += Math.abs(netOut);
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
    missingFxExceptions,
    glTotals: {
      glBankAndCashOutflowsIdr: Math.round(glBankAndCashOutflowsIdr * 100) / 100,
      glBankAndCashInflowsIdr: Math.round(glBankAndCashInflowsIdr * 100) / 100,
      bankStatementDebitsIdr: Math.round(bankStatementDebitsIdr * 100) / 100,
      bankStatementCreditsIdr: Math.round(bankStatementCreditsIdr * 100) / 100,
      excludedInternalTransfersIdr: Math.round(excludedInternalTransfersIdr * 100) / 100,
      excludedCommercialCustomerReceiptsIdr: Math.round(excludedCommercialCustomerReceiptsIdr * 100) / 100,
      unmatchedBankDebitsIdr: Math.round(unmatchedBankDebitsIdr * 100) / 100,
      unmatchedGlOutflowsIdr: Math.round(unmatchedGlOutflowsIdr * 100) / 100,
    },
  });

  if (missingFxExceptions.length > 0) {
    warnings.push(
      `${missingFxExceptions.length} foreign-currency cash transaction(s) lack a valid IDR exchange rate (e.g. rate = 1.00) and are excluded from IDR totals.`,
    );
  }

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
}): Promise<string> {
  const { data, error } = await supabase.rpc('save_working_capital_receipt', {
    p_receipt_date: input.receiptDate,
    p_sender: input.sender.trim(),
    p_fund_code: input.fundCode,
    p_usd_amount: input.usdAmount,
    p_exchange_rate: input.exchangeRate,
    p_idr_received: input.idrReceived,
    p_bank_charges_idr: input.bankChargesIdr || 0,
    p_bank_statement_line_id: input.bankStatementLineId || null,
    p_bank_reference: input.bankReference?.trim() || null,
    p_remarks: input.remarks?.trim() || null,
  });
  if (error) throw error;
  return String(data);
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
  const { error } = await supabase.rpc('save_working_capital_allocation_splits', {
    p_source_type: params.sourceType,
    p_source_id: params.sourceId,
    p_splits: params.splits.map((s) => ({
      fund_code: s.fundCode,
      allocated_idr: Math.round(Number(s.allocatedIdr) * 100) / 100,
      override_reason: s.overrideReason?.trim() || null,
    })),
  });
  if (error) throw error;
}
