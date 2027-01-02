export type WorkingCapitalFundCode =
  | 'office_operating'
  | 'warehouse_bizpark'
  | 'office_renovation'
  | 'product_import_logistics'
  | 'unallocated';

export type WorkingCapitalSourceType =
  | 'expense'
  | 'bank_allocation'
  | 'petty_cash'
  | 'payment'
  | 'tax_payment'
  | 'journal'
  | 'bank_line'
  | 'receipt';

export type TaxCashClassification =
  | 'operating'
  | 'company_borne_tax'
  | 'withheld_deduction'
  | 'recoverable_ppn'
  | 'bpjs_contribution'
  | 'capital_purchase'
  | 'security_deposit'
  | 'bank_charge'
  | 'refund_reversal'
  | 'partner_funding';

export interface WorkingCapitalFundMeta {
  code: WorkingCapitalFundCode;
  name: string;
  fundingSource: string;
  sortOrder: number;
}

export const WORKING_CAPITAL_FUNDS: WorkingCapitalFundMeta[] = [
  { code: 'office_operating', name: 'Office Operating', fundingSource: 'Funded by Partner (USD)', sortOrder: 1 },
  { code: 'warehouse_bizpark', name: 'Warehouse — Bizpark', fundingSource: 'Separately Funded', sortOrder: 2 },
  { code: 'office_renovation', name: 'Office Renovation & One-Time Office Costs', fundingSource: 'Separately Funded', sortOrder: 3 },
  { code: 'product_import_logistics', name: 'Product / Import / Logistics', fundingSource: 'Funded by Avira', sortOrder: 4 },
  { code: 'unallocated', name: 'Unallocated / Review', fundingSource: 'Pending Classification', sortOrder: 5 },
];

export const DEFAULT_CATEGORY_FUND_MAP: Record<string, WorkingCapitalFundCode> = {
  // Office Operating (Indian partner)
  office_admin: 'office_operating',
  travel_conveyance: 'office_operating',
  salary: 'office_operating',
  staff_welfare: 'office_operating',
  bank_charges: 'office_operating',
  internet_phone: 'office_operating',
  internet: 'office_operating',
  fuel: 'office_operating',
  facility_maintenance: 'office_operating',
  electricity: 'office_operating',
  professional_services: 'office_operating',
  non_permanent_employee_fee: 'office_operating',
  water: 'office_operating',
  marketing_advertising: 'office_operating',
  staff_overtime: 'office_operating',
  vehicle_maintenance: 'office_operating',
  employee_benefits: 'office_operating',
  staff_advance: 'office_operating',
  office_supplies: 'office_operating',
  donations: 'office_operating',
  utilities: 'office_operating',
  bpjs: 'office_operating',
  tax_pph: 'office_operating',
  // Warehouse — Bizpark (Separately funded)
  new_warehouse_renovation: 'warehouse_bizpark',
  warehouse_rent: 'warehouse_bizpark',
  new_warehouse_other: 'warehouse_bizpark',
  new_warehouse_cleaning: 'warehouse_bizpark',
  new_warehouse_rent: 'warehouse_bizpark',
  new_warehouse_electricity: 'warehouse_bizpark',
  rent: 'warehouse_bizpark',
  warehouse: 'warehouse_bizpark',
  // Office Renovation & One-Time Office Costs (Separately funded)
  office_shifting_renovation: 'office_renovation',
  fixed_asset: 'office_renovation',
  renovation: 'office_renovation',
  deposit: 'office_renovation',
  // Product / Import / Logistics (Funded by Avira)
  bpom_ski_fees: 'product_import_logistics',
  delivery_sales: 'product_import_logistics',
  loading_sales: 'product_import_logistics',
  loading_import: 'product_import_logistics',
  import_broker: 'product_import_logistics',
  pib_import: 'product_import_logistics',
  clearing_forwarding: 'product_import_logistics',
  port_charges: 'product_import_logistics',
  transport_import: 'product_import_logistics',
  freight_import: 'product_import_logistics',
  supplier_payment: 'product_import_logistics',
};

export interface WorkingCapitalReceiptRecord {
  id: string;
  receiptDate: string;
  sender: string;
  fundCode: Exclude<WorkingCapitalFundCode, 'unallocated'>;
  usdAmount: number;
  exchangeRate: number;
  idrReceived: number;
  bankChargesIdr: number;
  bankStatementLineId?: string | null;
  journalEntryId?: string | null;
  bankReference?: string | null;
  remarks?: string | null;
  documentUrl?: string | null;
}

export interface WorkingCapitalOverrideAllocation {
  sourceType: Exclude<WorkingCapitalSourceType, 'receipt'>;
  sourceId: string;
  fundCode: Exclude<WorkingCapitalFundCode, 'unallocated'>;
  allocatedIdr: number;
  overrideReason?: string | null;
}

export interface WorkingCapitalRawCashEvent {
  sourceType: Exclude<WorkingCapitalSourceType, 'receipt'>;
  sourceId: string;
  date: string;
  subject: string;
  direction: 'debit' | 'credit'; // debit = external cash outflow; credit = refund/reversal
  amountIdr: number;
  expenseCategory?: string | null;
  taxClassification: TaxCashClassification;
  referenceNumber?: string | null;
  counterparty?: string | null;
  drillDownTab?: 'expenses' | 'petty_cash' | 'payment' | 'journal' | 'bank_recon' | 'tax';
  drillDownId?: string;
  isInternalTransfer?: boolean;
  isUnpaidAccrual?: boolean;
}

export interface WorkingCapitalLedgerRow {
  id: string;
  sourceType: WorkingCapitalSourceType;
  sourceId: string;
  date: string;
  subject: string;
  fundCode: WorkingCapitalFundCode;
  creditIdr: number;
  debitIdr: number;
  balanceIdr: number;
  taxClassification: TaxCashClassification;
  referenceNumber?: string | null;
  counterparty?: string | null;
  isSplit?: boolean;
  isOverride?: boolean;
  drillDownTab?: 'expenses' | 'petty_cash' | 'payment' | 'journal' | 'bank_recon' | 'tax';
  drillDownId?: string;
}

export interface FundStatementSummary {
  fundCode: WorkingCapitalFundCode;
  fundName: string;
  fundingSource: string;
  openingBalanceIdr: number;
  totalCreditsIdr: number;
  totalDebitsIdr: number;
  closingBalanceIdr: number;
  openingBalanceUsd: number;
  totalCreditsUsd: number;
  totalDebitsUsd: number;
  closingBalanceUsd: number;
  rows: WorkingCapitalLedgerRow[];
  receiptsInPeriod: WorkingCapitalReceiptRecord[];
}

export interface WorkingCapitalMissingFxException {
  sourceType: WorkingCapitalSourceType;
  sourceId: string;
  reference: string;
  date: string;
  currency: string;
  rawAmount: number;
  exchangeRate: number | null;
  reason: string;
}

export interface WorkingCapitalGlBridge {
  glBankAndCashOutflowsIdr: number;
  glBankAndCashInflowsIdr: number;
  bankStatementDebitsIdr: number;
  bankStatementCreditsIdr: number;
  workingCapitalExternalDebitsIdr: number;
  workingCapitalPartnerCreditsIdr: number;
  workingCapitalRefundCreditsIdr: number;
  excludedInternalTransfersIdr: number;
  excludedCommercialCustomerReceiptsIdr: number;
  unmatchedBankDebitsIdr: number;
  unmatchedGlOutflowsIdr: number;
  unallocatedDebitsIdr: number;
  unexplainedVarianceIdr: number;
}

export interface WorkingCapitalRequestCalculation {
  fundCode: WorkingCapitalFundCode;
  currentBalanceIdr: number;
  upcomingUnpaidObligationsIdr: number;
  predictedFutureExpensesIdr: number;
  safetyBufferIdr: number;
  confirmedFutureReceiptsIdr: number;
  recommendedIdr: number;
  adjustedIdr: number;
  expectedUsdIdrRate: number;
  requestedUsd: number;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const round6 = (n: number) => Math.round((Number(n) || 0) * 1000000) / 1000000;

export function formatIdrCode(amount: number, decimals = 0): string {
  const n = Number(amount || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}IDR ${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function formatUsdCode(amount: number, decimals = 2): string {
  const n = Number(amount || 0);
  const sign = n < 0 ? '-' : '';
  return `${sign}USD ${Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function calculateEffectiveUsdIdrRate(usdAmount: number, idrReceived: number): number | null {
  const usd = Number(usdAmount || 0);
  const idr = Number(idrReceived || 0);
  if (!Number.isFinite(usd) || !Number.isFinite(idr) || usd <= 0 || idr <= 0) return null;
  return round6(idr / usd);
}

/**
 * Classifies an external cash event into one of the four canonical funds or 'unallocated'.
 * Uses explicit category mappings + conservative keyword/evidence checks.
 */
export function classifyCashEventToFund(
  event: WorkingCapitalRawCashEvent,
  categoryMap: Record<string, WorkingCapitalFundCode> = DEFAULT_CATEGORY_FUND_MAP,
): WorkingCapitalFundCode {
  const cat = String(event.expenseCategory ?? '').trim().toLowerCase();
  const text = `${event.subject || ''} ${event.counterparty || ''} ${event.referenceNumber || ''}`.toLowerCase();

  // Warehouse Bizpark evidence
  if (
    text.includes('bizpark') ||
    text.includes('warehouse') ||
    text.includes('gudang')
  ) {
    return 'warehouse_bizpark';
  }

  // Office Renovation / One-Time Costs / Deposits
  if (
    event.taxClassification === 'capital_purchase' ||
    event.taxClassification === 'security_deposit' ||
    text.includes('renovat') ||
    text.includes('interior') ||
    text.includes('furniture') ||
    text.includes('renovasi')
  ) {
    return 'office_renovation';
  }

  // Product / Import / Logistics evidence
  if (
    text.includes('pib') ||
    text.includes('bea cukai') ||
    text.includes('bpom') ||
    text.includes('ski ') ||
    text.includes('customs') ||
    text.includes('lalamove') ||
    text.includes('jne') ||
    text.includes('cargo') ||
    text.includes('freight') ||
    text.includes('container') ||
    text.includes('shipping') ||
    text.includes('import')
  ) {
    return 'product_import_logistics';
  }

  if (cat && categoryMap[cat]) {
    return categoryMap[cat];
  }

  // Office Operating evidence (payroll, BPJS, bank charges, office admin, PPh21/23)
  if (
    event.taxClassification === 'bpjs_contribution' ||
    event.taxClassification === 'bank_charge' ||
    text.includes('bpjs') ||
    text.includes('salary') ||
    text.includes('payroll') ||
    text.includes('gaji') ||
    text.includes('telkom') ||
    text.includes('internet') ||
    text.includes('bank charge') ||
    text.includes('biaya admin')
  ) {
    return 'office_operating';
  }

  return 'unallocated';
}

export function resolveWorkingCapitalIdrAmount(params: {
  rawAmount: number;
  currency?: string | null;
  exchangeRate?: number | null;
  amountsAreFunctional?: boolean | null;
  accountCurrency?: string | null;
}): { idrAmount: number | null; missingFxReason?: string } {
  const amt = Number(params.rawAmount || 0);
  if (!Number.isFinite(amt) || amt <= 0) return { idrAmount: 0 };
  const cur = String(params.currency || 'IDR').trim().toUpperCase();
  const accCur = String(params.accountCurrency || 'IDR').trim().toUpperCase();
  if (cur === 'IDR' && accCur === 'IDR') return { idrAmount: round2(amt) };

  // Contrary foreign currency evidence exists (cur !== 'IDR' or accountCurrency !== 'IDR'):
  // Never trust amountsAreFunctional alone when exchange_rate <= 1.0001 (e.g. JE2603-0035 USD @ 1.00).
  const rate = Number(params.exchangeRate);
  if (!Number.isFinite(rate) || rate <= 1.0001) {
    const fxCur = cur !== 'IDR' ? cur : accCur;
    return {
      idrAmount: null,
      missingFxReason: `Missing valid ${fxCur}-to-IDR exchange rate (rate=${Number.isFinite(rate) ? rate : 'null'}, amounts_are_functional=${Boolean(params.amountsAreFunctional)})`,
    };
  }
  if (params.amountsAreFunctional) return { idrAmount: round2(amt) };
  return { idrAmount: round2(amt * rate) };
}

export interface BuildWorkingCapitalReportInput {
  startDate: string;
  endDate: string;
  events: WorkingCapitalRawCashEvent[];
  receipts: WorkingCapitalReceiptRecord[];
  overrides: WorkingCapitalOverrideAllocation[];
  categoryMap?: Record<string, WorkingCapitalFundCode>;
  displayUsdIdrRate: number;
  missingFxExceptions?: WorkingCapitalMissingFxException[];
  glTotals?: {
    glBankAndCashOutflowsIdr: number;
    glBankAndCashInflowsIdr: number;
    bankStatementDebitsIdr: number;
    bankStatementCreditsIdr: number;
    excludedInternalTransfersIdr: number;
    excludedCommercialCustomerReceiptsIdr: number;
    unmatchedBankDebitsIdr?: number;
    unmatchedGlOutflowsIdr?: number;
  };
}

export interface WorkingCapitalReportResult {
  startDate: string;
  endDate: string;
  displayUsdIdrRate: number;
  fundSummaries: FundStatementSummary[];
  consolidatedSummary: FundStatementSummary;
  glBridge: WorkingCapitalGlBridge;
  unallocatedRows: WorkingCapitalLedgerRow[];
  missingFxExceptions: WorkingCapitalMissingFxException[];
  isProvisional: boolean;
}

export function buildWorkingCapitalReport(
  input: BuildWorkingCapitalReportInput,
): WorkingCapitalReportResult {
  const categoryMap = input.categoryMap ?? DEFAULT_CATEGORY_FUND_MAP;
  const displayRate = Number(input.displayUsdIdrRate) > 0 ? Number(input.displayUsdIdrRate) : 16000;

  // Index overrides by sourceType:sourceId
  const overrideMap = new Map<string, WorkingCapitalOverrideAllocation[]>();
  for (const ov of input.overrides) {
    const key = `${ov.sourceType}:${ov.sourceId}`;
    const list = overrideMap.get(key) ?? [];
    list.push(ov);
    overrideMap.set(key, list);
  }

  // Deduplicate raw cash events by sourceType:sourceId and filter out internal transfers & unpaid accruals
  const seenSources = new Set<string>();
  const resolvedEntries: Array<{
    date: string;
    subject: string;
    sourceType: WorkingCapitalSourceType;
    sourceId: string;
    fundCode: WorkingCapitalFundCode;
    creditIdr: number;
    debitIdr: number;
    historicalUsd?: number | null;
    taxClassification: TaxCashClassification;
    referenceNumber?: string | null;
    counterparty?: string | null;
    isSplit?: boolean;
    isOverride?: boolean;
    drillDownTab?: WorkingCapitalLedgerRow['drillDownTab'];
    drillDownId?: string;
  }> = [];

  for (const ev of input.events) {
    if (ev.isInternalTransfer || ev.isUnpaidAccrual || ev.amountIdr <= 0.005) continue;
    const key = `${ev.sourceType}:${ev.sourceId}`;
    if (seenSources.has(key)) continue;
    seenSources.add(key);

    const ovList = overrideMap.get(key);
    if (ovList && ovList.length > 0) {
      const ovTotal = round2(ovList.reduce((s, o) => s + Number(o.allocatedIdr || 0), 0));
      if (ovTotal > ev.amountIdr + 0.01) {
        throw new Error(
          `Over-allocation detected for ${key}: split total (${ovTotal}) exceeds settled cash amount (${ev.amountIdr})`,
        );
      }
      const isSplit = ovList.length > 1 || ovTotal < ev.amountIdr - 0.01;
      for (const ov of ovList) {
        const amt = round2(Math.min(ev.amountIdr, Number(ov.allocatedIdr || 0)));
        if (amt <= 0.005) continue;
        resolvedEntries.push({
          date: ev.date,
          subject: isSplit ? `${ev.subject} (Split)` : ev.subject,
          sourceType: ev.sourceType,
          sourceId: ev.sourceId,
          fundCode: ov.fundCode,
          creditIdr: ev.direction === 'credit' ? amt : 0,
          debitIdr: ev.direction === 'debit' ? amt : 0,
          taxClassification: ev.taxClassification,
          referenceNumber: ev.referenceNumber,
          counterparty: ev.counterparty,
          isSplit,
          isOverride: true,
          drillDownTab: ev.drillDownTab,
          drillDownId: ev.drillDownId,
        });
      }
      const remainder = round2(ev.amountIdr - ovTotal);
      if (remainder > 0.01) {
        const fallbackFund = classifyCashEventToFund(ev, categoryMap);
        resolvedEntries.push({
          date: ev.date,
          subject: `${ev.subject} (Remainder)`,
          sourceType: ev.sourceType,
          sourceId: ev.sourceId,
          fundCode: fallbackFund,
          creditIdr: ev.direction === 'credit' ? remainder : 0,
          debitIdr: ev.direction === 'debit' ? remainder : 0,
          taxClassification: ev.taxClassification,
          referenceNumber: ev.referenceNumber,
          counterparty: ev.counterparty,
          isSplit: true,
          drillDownTab: ev.drillDownTab,
          drillDownId: ev.drillDownId,
        });
      }
      continue;
    }

    const fundCode = classifyCashEventToFund(ev, categoryMap);
    resolvedEntries.push({
      date: ev.date,
      subject: ev.subject,
      sourceType: ev.sourceType,
      sourceId: ev.sourceId,
      fundCode,
      creditIdr: ev.direction === 'credit' ? round2(ev.amountIdr) : 0,
      debitIdr: ev.direction === 'debit' ? round2(ev.amountIdr) : 0,
      taxClassification: ev.taxClassification,
      referenceNumber: ev.referenceNumber,
      counterparty: ev.counterparty,
      drillDownTab: ev.drillDownTab,
      drillDownId: ev.drillDownId,
    });
  }

  // Add Partner USD Fund Receipts (idrReceived is already net IDR credited; do NOT deduct bankChargesIdr twice)
  for (const rc of input.receipts) {
    const feeNote =
      Number(rc.bankChargesIdr || 0) > 0.005
        ? ` [Bank Charges: ${formatIdrCode(rc.bankChargesIdr)}]`
        : '';
    resolvedEntries.push({
      date: rc.receiptDate,
      subject: `Funds Received (${rc.sender}) — ${formatUsdCode(rc.usdAmount)} @ ${rc.exchangeRate.toLocaleString('en-US', { maximumFractionDigits: 2 })}${feeNote}`,
      sourceType: 'receipt',
      sourceId: rc.id,
      fundCode: rc.fundCode,
      creditIdr: round2(rc.idrReceived),
      debitIdr: 0,
      historicalUsd: round2(rc.usdAmount),
      taxClassification: 'partner_funding',
      referenceNumber: rc.bankReference,
      counterparty: rc.sender,
      drillDownTab: rc.bankStatementLineId ? 'bank_recon' : undefined,
      drillDownId: rc.bankStatementLineId ?? undefined,
    });
  }

  resolvedEntries.sort((a, b) => a.date.localeCompare(b.date) || a.subject.localeCompare(b.subject));

  const buildSummary = (
    fundCode: WorkingCapitalFundCode | 'consolidated',
    fundName: string,
    fundingSource: string,
  ): FundStatementSummary => {
    const scoped =
      fundCode === 'consolidated'
        ? resolvedEntries
        : resolvedEntries.filter((e) => e.fundCode === fundCode);

    const prior = scoped.filter((e) => e.date < input.startDate);
    const inPeriod = scoped.filter((e) => e.date >= input.startDate && e.date <= input.endDate);

    const openingIdr = round2(prior.reduce((s, e) => s + e.creditIdr - e.debitIdr, 0));
    const totalCreditsIdr = round2(inPeriod.reduce((s, e) => s + e.creditIdr, 0));
    const totalDebitsIdr = round2(inPeriod.reduce((s, e) => s + e.debitIdr, 0));
    const closingIdr = round2(openingIdr + totalCreditsIdr - totalDebitsIdr);

    // Historical USD preserved for actual receipts; display rate used for IDR balances/utilisations
    const receiptsInPeriod = input.receipts.filter(
      (r) =>
        r.receiptDate >= input.startDate &&
        r.receiptDate <= input.endDate &&
        (fundCode === 'consolidated' || r.fundCode === fundCode),
    );
    const receiptCreditsUsd = round2(receiptsInPeriod.reduce((s, r) => s + Number(r.usdAmount || 0), 0));
    const receiptCreditsIdr = round2(receiptsInPeriod.reduce((s, r) => s + Number(r.idrReceived || 0), 0));
    const nonReceiptCreditsIdr = Math.max(0, round2(totalCreditsIdr - receiptCreditsIdr));

    const openingBalanceUsd = round2(openingIdr / displayRate);
    const totalCreditsUsd = round2(receiptCreditsUsd + nonReceiptCreditsIdr / displayRate);
    const totalDebitsUsd = round2(totalDebitsIdr / displayRate);
    const closingBalanceUsd = round2(closingIdr / displayRate);

    let running = openingIdr;
    const rows: WorkingCapitalLedgerRow[] = inPeriod.map((e, idx) => {
      running = round2(running + e.creditIdr - e.debitIdr);
      return {
        id: `${e.sourceType}:${e.sourceId}:${idx}`,
        sourceType: e.sourceType,
        sourceId: e.sourceId,
        date: e.date,
        subject: e.subject,
        fundCode: e.fundCode,
        creditIdr: e.creditIdr,
        debitIdr: e.debitIdr,
        balanceIdr: running,
        taxClassification: e.taxClassification,
        referenceNumber: e.referenceNumber,
        counterparty: e.counterparty,
        isSplit: e.isSplit,
        isOverride: e.isOverride,
        drillDownTab: e.drillDownTab,
        drillDownId: e.drillDownId,
      };
    });

    return {
      fundCode: fundCode === 'consolidated' ? 'office_operating' : fundCode,
      fundName,
      fundingSource,
      openingBalanceIdr: openingIdr,
      totalCreditsIdr,
      totalDebitsIdr,
      closingBalanceIdr: closingIdr,
      openingBalanceUsd,
      totalCreditsUsd,
      totalDebitsUsd,
      closingBalanceUsd,
      rows,
      receiptsInPeriod,
    };
  };

  const fundSummaries = WORKING_CAPITAL_FUNDS.map((f) =>
    buildSummary(f.code, f.name, f.fundingSource),
  );
  const consolidatedSummary = buildSummary(
    'consolidated',
    'Consolidated Working Capital (All Funds)',
    'All Sources',
  );

  const unallocatedSummary = fundSummaries.find((f) => f.fundCode === 'unallocated');
  const unallocatedDebitsIdr = unallocatedSummary?.totalDebitsIdr ?? 0;

  const glOutflows = round2(input.glTotals?.glBankAndCashOutflowsIdr ?? consolidatedSummary.totalDebitsIdr);
  const glInflows = round2(input.glTotals?.glBankAndCashInflowsIdr ?? consolidatedSummary.totalCreditsIdr);
  const stmtDebits = round2(input.glTotals?.bankStatementDebitsIdr ?? consolidatedSummary.totalDebitsIdr);
  const stmtCredits = round2(input.glTotals?.bankStatementCreditsIdr ?? consolidatedSummary.totalCreditsIdr);
  const exclTransfers = round2(input.glTotals?.excludedInternalTransfersIdr ?? 0);
  const exclCommercial = round2(input.glTotals?.excludedCommercialCustomerReceiptsIdr ?? 0);
  const unmatchedBankDebits = round2(input.glTotals?.unmatchedBankDebitsIdr ?? 0);
  const unmatchedGlOutflows = round2(input.glTotals?.unmatchedGlOutflowsIdr ?? 0);
  const partnerCredits = round2(
    consolidatedSummary.receiptsInPeriod.reduce((s, r) => s + Number(r.idrReceived || 0), 0),
  );
  const refundCredits = round2(Math.max(0, consolidatedSummary.totalCreditsIdr - partnerCredits));

  // glOutflows is already netted across Bank & Petty Cash GL accounts (internal transfers net to 0).
  // Do NOT subtract exclTransfers again from glOutflows.
  const unexplainedVarianceIdr = round2(
    glOutflows - unmatchedGlOutflows - consolidatedSummary.totalDebitsIdr,
  );

  return {
    startDate: input.startDate,
    endDate: input.endDate,
    displayUsdIdrRate: displayRate,
    fundSummaries,
    consolidatedSummary,
    glBridge: {
      glBankAndCashOutflowsIdr: glOutflows,
      glBankAndCashInflowsIdr: glInflows,
      bankStatementDebitsIdr: stmtDebits,
      bankStatementCreditsIdr: stmtCredits,
      workingCapitalExternalDebitsIdr: consolidatedSummary.totalDebitsIdr,
      workingCapitalPartnerCreditsIdr: partnerCredits,
      workingCapitalRefundCreditsIdr: refundCredits,
      excludedInternalTransfersIdr: exclTransfers,
      excludedCommercialCustomerReceiptsIdr: exclCommercial,
      unmatchedBankDebitsIdr: unmatchedBankDebits,
      unmatchedGlOutflowsIdr: unmatchedGlOutflows,
      unallocatedDebitsIdr,
      unexplainedVarianceIdr,
    },
    unallocatedRows: unallocatedSummary?.rows ?? [],
    missingFxExceptions: input.missingFxExceptions ?? [],
    isProvisional: (input.missingFxExceptions?.length ?? 0) > 0,
  };
}

export function calculateWorkingCapitalRequest(params: {
  fundCode: WorkingCapitalFundCode;
  currentBalanceIdr: number;
  upcomingUnpaidObligationsIdr: number;
  predictedFutureExpensesIdr: number;
  safetyBufferIdr: number;
  confirmedFutureReceiptsIdr: number;
  expectedUsdIdrRate: number;
  manualOverrideIdr?: number | null;
}): WorkingCapitalRequestCalculation {
  const rate = Number(params.expectedUsdIdrRate) > 0 ? Number(params.expectedUsdIdrRate) : 16000;
  // Current shortage (or available surplus reduces need):
  // Need = -currentBalance + upcomingUnpaid + predictedFuture + safetyBuffer - confirmedFutureReceipts
  const rawRecommended = round2(
    -Number(params.currentBalanceIdr || 0) +
      Number(params.upcomingUnpaidObligationsIdr || 0) +
      Number(params.predictedFutureExpensesIdr || 0) +
      Number(params.safetyBufferIdr || 0) -
      Number(params.confirmedFutureReceiptsIdr || 0),
  );
  const recommendedIdr = Math.max(0, rawRecommended);
  const adjustedIdr =
    params.manualOverrideIdr != null && Number.isFinite(Number(params.manualOverrideIdr))
      ? Math.max(0, round2(Number(params.manualOverrideIdr)))
      : recommendedIdr;
  const requestedUsd = round2(adjustedIdr / rate);

  return {
    fundCode: params.fundCode,
    currentBalanceIdr: round2(params.currentBalanceIdr),
    upcomingUnpaidObligationsIdr: round2(params.upcomingUnpaidObligationsIdr),
    predictedFutureExpensesIdr: round2(params.predictedFutureExpensesIdr),
    safetyBufferIdr: round2(params.safetyBufferIdr),
    confirmedFutureReceiptsIdr: round2(params.confirmedFutureReceiptsIdr),
    recommendedIdr,
    adjustedIdr,
    expectedUsdIdrRate: rate,
    requestedUsd,
  };
}
