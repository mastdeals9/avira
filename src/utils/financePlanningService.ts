import { supabase } from '../lib/supabase';
import type { MonthEndCloseItem, PlanningInputRow } from './financePlanningModels';
import {
  addDaysUtc,
  computeDynamicFundForecast,
  diffDaysUtc,
  type DynamicFundForecastResult,
  type PettyCashBookInput,
  type ScheduledFundItem,
} from './fundForecastEngine';

export interface PlanningDbRowMeta {
  id: string;
  table:
    | 'finance_fixed_assets'
    | 'finance_prepaid_schedules'
    | 'finance_accrual_schedules'
    | 'finance_budget_lines'
    | 'finance_cash_forecast_items'
    | 'finance_month_end_close_items';
  rowVersion: number;
  updatedAt: string;
  updatedBy: string | null;
}

export interface PersistedPlanningRow extends PlanningInputRow {
  id: string;
  dbTable: PlanningDbRowMeta['table'];
  rowVersion: number;
  updatedAt?: string;
}

export interface PersistedCloseItem extends MonthEndCloseItem {
  dbId?: string;
  rowVersion: number;
  signedOffSourceSignature: string | null;
  liveSourceSignature?: string | null;
}

export interface PlanningAuditLogRow {
  id: string;
  table_name: string;
  record_id: string;
  action: 'INSERT' | 'UPDATE' | 'DELETE';
  actor_id: string | null;
  changed_at: string;
}

export interface GlAccountActual {
  accountCode: string;
  accountName: string;
  accountType: string;
  monthAmountIdr: number;
  ytdAmountIdr: number;
}

export interface MissingFxException {
  source: 'purchase_invoice' | 'purchase_order' | 'finance_expense';
  reference: string;
  currency: string;
  amount: number;
}

export interface LiveCashForecastSources {
  asOfDate: string;
  arOutstandingIdr: number;
  arInvoiceCount: number;
  apOutstandingIdr: number;
  apInvoiceCount: number;
  openExpensesIdr: number;
  openExpenseCount: number;
  expenseWithholdingDeductedIdr: number;
  openTaxLiabilityIdr: number;
  openTaxPeriodCount: number;
  taxPaymentsDeductedIdr: number;
  committedPoNetIdr: number;
  committedPoCount: number;
  deductedInvoicedPoIdr: number;
  netProjectedIdr: number;
  missingFxExceptions: MissingFxException[];
  hasIncompleteTotals: boolean;
  warnings: string[];
}

export interface CloseSourceSignatures {
  bankRecon: string;
  arAp: string;
  invCutoff: string;
  prepaidDep: string;
  accruals: string;
  taxFaktur: string;
  tbFs: string;
}

const PAGE_SIZE = 1000;

/**
 * Deterministic paginated reader that eliminates silent Supabase 1,000-row truncation.
 */
async function readAllRows<T>(
  buildPageQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
): Promise<T[]> {
  const all: T[] = [];
  let from = 0;
  while (true) {
    const { data, error } = await buildPageQuery(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const chunk = (data ?? []) as T[];
    all.push(...chunk);
    if (chunk.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return all;
}

/**
 * Strict FX conversion: ONLY IDR may use rate 1.
 * Any foreign currency missing a valid positive exchange rate returns null so callers
 * record a visible exception instead of fabricating a misleading 1:1 IDR total.
 */
export function convertToIdrStrict(
  amount: number,
  currency: string | null | undefined,
  exchangeRate: number | null | undefined,
): number | null {
  const cur = String(currency ?? 'IDR').trim().toUpperCase();
  if (cur === 'IDR') return amount;
  const fx = Number(exchangeRate);
  if (!Number.isFinite(fx) || fx <= 0) return null;
  return amount * fx;
}

export function isPlanningSchemaMissingError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === '42P01' ||
    e.code === 'PGRST205' ||
    /does not exist|Could not find the table/i.test(String(e.message ?? ''))
  );
}

export function formatConcurrencyConflict(label: string): string {
  return `Conflict saving "${label}": this record was modified by another user. Please refresh and try again.`;
}

function monthBounds(periodMonth: string): { yearStart: string; monthStart: string; monthEnd: string } {
  const [y, m] = periodMonth.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    yearStart: `${y}-01-01`,
    monthStart: `${periodMonth}-01`,
    monthEnd: `${periodMonth}-${String(lastDay).padStart(2, '0')}`,
  };
}

/**
 * Loads all persisted rows from the 6 proposed planning tables + audit log.
 * Throws cleanly if the schema is missing or RLS denies access — zero localStorage fallback.
 */
export async function loadAllPlanningData(periodMonth: string): Promise<{
  rows: PersistedPlanningRow[];
  closeItems: PersistedCloseItem[];
  auditLogs: PlanningAuditLogRow[];
}> {
  const [assetsRes, prepaidsRes, accrualsRes, budgetRes, cashRes, closeRes, auditRes] = await Promise.all([
    supabase.from('finance_fixed_assets').select('*').order('asset_code', { ascending: true }),
    supabase.from('finance_prepaid_schedules').select('*').order('reference_code', { ascending: true }),
    supabase.from('finance_accrual_schedules').select('*').order('period_month', { ascending: true }),
    supabase.from('finance_budget_lines').select('*').order('period_month', { ascending: true }),
    supabase.from('finance_cash_forecast_items').select('*').order('period_key', { ascending: true }),
    supabase
      .from('finance_month_end_close_items')
      .select('*')
      .eq('period_month', periodMonth)
      .order('step_order', { ascending: true }),
    supabase
      .from('finance_planning_audit_log')
      .select('id, table_name, record_id, action, actor_id, changed_at')
      .order('changed_at', { ascending: false })
      .limit(50),
  ]);

  const firstError =
    assetsRes.error ||
    prepaidsRes.error ||
    accrualsRes.error ||
    budgetRes.error ||
    cashRes.error ||
    closeRes.error ||
    auditRes.error;
  if (firstError) throw firstError;

  const rows: PersistedPlanningRow[] = [];

  for (const r of (assetsRes.data ?? []) as any[]) {
    rows.push({
      id: r.id,
      dbTable: 'finance_fixed_assets',
      rowVersion: Number(r.row_version ?? 1),
      updatedAt: r.updated_at,
      kind: 'Asset',
      reference: String(r.asset_code),
      startMonth: String(r.in_service_month),
      amount: String(r.cost_idr),
      lifeMonths: Number(r.useful_life_months ?? 1),
      residualAmount: String(r.residual_idr ?? '0'),
      debitAccount: String(r.depreciation_expense_account_code ?? ''),
      creditAccount: String(r.accumulated_depreciation_account_code ?? ''),
      description: String(r.notes ?? r.asset_name ?? ''),
    });
  }

  for (const r of (prepaidsRes.data ?? []) as any[]) {
    rows.push({
      id: r.id,
      dbTable: 'finance_prepaid_schedules',
      rowVersion: Number(r.row_version ?? 1),
      updatedAt: r.updated_at,
      kind: 'Prepaid',
      reference: String(r.reference_code),
      startMonth: String(r.start_month),
      amount: String(r.total_amount_idr),
      lifeMonths: Number(r.amortization_months ?? 1),
      residualAmount: '0',
      debitAccount: String(r.expense_account_code ?? ''),
      creditAccount: String(r.prepaid_account_code ?? ''),
      description: String(r.description ?? ''),
    });
  }

  for (const r of (accrualsRes.data ?? []) as any[]) {
    rows.push({
      id: r.id,
      dbTable: 'finance_accrual_schedules',
      rowVersion: Number(r.row_version ?? 1),
      updatedAt: r.updated_at,
      kind: 'Accrual',
      reference: String(r.reference_code),
      startMonth: String(r.period_month),
      amount: String(r.accrued_amount_idr),
      lifeMonths: 1,
      residualAmount: '0',
      debitAccount: String(r.expense_account_code ?? ''),
      creditAccount: String(r.accrual_liability_account_code ?? ''),
      description: String(r.description ?? ''),
    });
  }

  for (const r of (budgetRes.data ?? []) as any[]) {
    rows.push({
      id: r.id,
      dbTable: 'finance_budget_lines',
      rowVersion: Number(r.row_version ?? 1),
      updatedAt: r.updated_at,
      kind: 'Budget',
      reference: String(r.line_reference),
      startMonth: String(r.period_month),
      amount: String(r.budget_amount_idr),
      lifeMonths: 1,
      residualAmount: '0',
      debitAccount: String(r.account_code ?? ''),
      description: String(r.notes ?? ''),
    });
  }

  for (const r of (cashRes.data ?? []) as any[]) {
    if (r.forecast_horizon !== '12_months') continue;
    const kind =
      r.direction === 'opening' ? 'Opening cash' : r.direction === 'inflow' ? 'Cash in' : 'Cash out';
    rows.push({
      id: r.id,
      dbTable: 'finance_cash_forecast_items',
      rowVersion: Number(r.row_version ?? 1),
      updatedAt: r.updated_at,
      kind,
      reference: String(r.reference_code),
      startMonth: String(r.period_key),
      amount: String(r.amount_idr),
      lifeMonths: 1,
      residualAmount: '0',
      description: String(r.notes ?? ''),
    });
  }

  const closeItems: PersistedCloseItem[] = ((closeRes.data ?? []) as any[]).map((r) => ({
    id: r.id,
    dbId: r.id,
    stepOrder: Number(r.step_order),
    category: r.category,
    title: String(r.title),
    description: String(r.description ?? ''),
    status: r.status,
    evidenceRef: String(r.evidence_ref ?? ''),
    reviewer: String(r.reviewer_name ?? ''),
    signedOffAt: r.signed_off_at ?? null,
    sourceVersion: Number(r.source_version ?? 1),
    signedOffSourceVersion: r.signed_off_source_version ?? null,
    signedOffSourceSignature: r.signed_off_source_signature ?? null,
    rowVersion: Number(r.row_version ?? 1),
  }));

  return {
    rows,
    closeItems,
    auditLogs: (auditRes.data ?? []) as PlanningAuditLogRow[],
  };
}

export async function insertPlanningRow(row: PlanningInputRow): Promise<PersistedPlanningRow> {
  const ref = row.reference.trim();
  const amountNum = Number(row.amount);
  const residualNum = Number(row.residualAmount ?? 0);

  if (row.kind === 'Asset') {
    const { data, error } = await supabase
      .from('finance_fixed_assets')
      .insert({
        asset_code: ref,
        asset_name: row.description?.trim() || ref,
        in_service_month: row.startMonth,
        cost_idr: amountNum,
        residual_idr: residualNum,
        useful_life_months: row.lifeMonths ?? 12,
        asset_account_code: '1210',
        depreciation_expense_account_code: row.debitAccount?.trim(),
        accumulated_depreciation_account_code: row.creditAccount?.trim(),
        notes: row.description?.trim() || null,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      ...row,
      id: data.id,
      dbTable: 'finance_fixed_assets',
      rowVersion: Number(data.row_version ?? 1),
      updatedAt: data.updated_at,
    };
  }

  if (row.kind === 'Prepaid') {
    const { data, error } = await supabase
      .from('finance_prepaid_schedules')
      .insert({
        reference_code: ref,
        description: row.description?.trim() || ref,
        start_month: row.startMonth,
        total_amount_idr: amountNum,
        amortization_months: row.lifeMonths ?? 12,
        expense_account_code: row.debitAccount?.trim(),
        prepaid_account_code: row.creditAccount?.trim(),
        notes: row.description?.trim() || null,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      ...row,
      id: data.id,
      dbTable: 'finance_prepaid_schedules',
      rowVersion: Number(data.row_version ?? 1),
      updatedAt: data.updated_at,
    };
  }

  if (row.kind === 'Accrual') {
    const { data, error } = await supabase
      .from('finance_accrual_schedules')
      .insert({
        reference_code: ref,
        period_month: row.startMonth,
        description: row.description?.trim() || ref,
        accrued_amount_idr: amountNum,
        expense_account_code: row.debitAccount?.trim(),
        accrual_liability_account_code: row.creditAccount?.trim(),
        notes: row.description?.trim() || null,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      ...row,
      id: data.id,
      dbTable: 'finance_accrual_schedules',
      rowVersion: Number(data.row_version ?? 1),
      updatedAt: data.updated_at,
    };
  }

  if (row.kind === 'Budget') {
    const fiscalYear = Number(row.startMonth.slice(0, 4));
    const { data, error } = await supabase
      .from('finance_budget_lines')
      .insert({
        fiscal_year: fiscalYear,
        period_month: row.startMonth,
        line_reference: ref,
        account_code: row.debitAccount?.trim() || null,
        budget_amount_idr: amountNum,
        notes: row.description?.trim() || null,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      ...row,
      id: data.id,
      dbTable: 'finance_budget_lines',
      rowVersion: Number(data.row_version ?? 1),
      updatedAt: data.updated_at,
    };
  }

  if (row.kind === 'Opening cash' || row.kind === 'Cash in' || row.kind === 'Cash out') {
    const direction =
      row.kind === 'Opening cash' ? 'opening' : row.kind === 'Cash in' ? 'inflow' : 'outflow';
    const { data, error } = await supabase
      .from('finance_cash_forecast_items')
      .insert({
        forecast_horizon: '12_months',
        period_key: row.startMonth,
        direction,
        category: row.category ?? (direction === 'opening' ? 'opening' : 'other'),
        reference_code: ref,
        amount_idr: amountNum,
        notes: row.description?.trim() || null,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      ...row,
      id: data.id,
      dbTable: 'finance_cash_forecast_items',
      rowVersion: Number(data.row_version ?? 1),
      updatedAt: data.updated_at,
    };
  }

  throw new Error('Actuals are pulled dynamically from active GL and are not manually inserted here.');
}

export async function deletePlanningRow(row: PersistedPlanningRow): Promise<void> {
  const { error, count } = await supabase
    .from(row.dbTable)
    .delete({ count: 'exact' })
    .eq('id', row.id)
    .eq('row_version', row.rowVersion);
  if (error) throw error;
  if (count === 0) {
    throw new Error(formatConcurrencyConflict(row.reference));
  }
}

export async function upsertCloseItemWithConcurrency(
  periodMonth: string,
  item: PersistedCloseItem,
  patch: {
    status?: MonthEndCloseItem['status'];
    evidenceRef?: string;
    reviewerName?: string | null;
    signedOffAt?: string | null;
    sourceVersion?: number;
    signedOffSourceVersion?: number | null;
    signedOffSourceSignature?: string | null;
  },
): Promise<PersistedCloseItem> {
  if (!item.dbId) {
    const { data, error } = await supabase
      .from('finance_month_end_close_items')
      .insert({
        period_month: periodMonth,
        step_order: item.stepOrder,
        category: item.category,
        title: item.title,
        description: item.description,
        status: patch.status ?? item.status,
        evidence_ref: patch.evidenceRef ?? item.evidenceRef,
        reviewer_name: patch.reviewerName ?? (item.reviewer || null),
        signed_off_at: patch.signedOffAt ?? item.signedOffAt,
        source_version: patch.sourceVersion ?? item.sourceVersion,
        signed_off_source_version: patch.signedOffSourceVersion ?? item.signedOffSourceVersion,
        signed_off_source_signature: patch.signedOffSourceSignature ?? item.signedOffSourceSignature,
      })
      .select()
      .single();
    if (error) throw error;
    return {
      ...item,
      id: data.id,
      dbId: data.id,
      status: data.status,
      evidenceRef: String(data.evidence_ref ?? ''),
      reviewer: String(data.reviewer_name ?? ''),
      signedOffAt: data.signed_off_at ?? null,
      sourceVersion: Number(data.source_version ?? 1),
      signedOffSourceVersion: data.signed_off_source_version ?? null,
      signedOffSourceSignature: data.signed_off_source_signature ?? null,
      rowVersion: Number(data.row_version ?? 1),
    };
  }

  const { data, error } = await supabase
    .from('finance_month_end_close_items')
    .update({
      status: patch.status ?? item.status,
      evidence_ref: patch.evidenceRef ?? item.evidenceRef,
      reviewer_name: patch.reviewerName ?? (item.reviewer || null),
      signed_off_at: patch.signedOffAt ?? item.signedOffAt,
      source_version: patch.sourceVersion ?? item.sourceVersion,
      signed_off_source_version: patch.signedOffSourceVersion ?? item.signedOffSourceVersion,
      signed_off_source_signature: patch.signedOffSourceSignature ?? item.signedOffSourceSignature,
    })
    .eq('id', item.dbId)
    .eq('row_version', item.rowVersion)
    .select()
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    throw new Error(formatConcurrencyConflict(item.title));
  }
  return {
    ...item,
    status: data.status,
    evidenceRef: String(data.evidence_ref ?? ''),
    reviewer: String(data.reviewer_name ?? ''),
    signedOffAt: data.signed_off_at ?? null,
    sourceVersion: Number(data.source_version ?? 1),
    signedOffSourceVersion: data.signed_off_source_version ?? null,
    signedOffSourceSignature: data.signed_off_source_signature ?? null,
    rowVersion: Number(data.row_version ?? 1),
  };
}

/**
 * Dynamically aggregates active posted GL movements for Budget vs Actual (month + YTD).
 */
export async function fetchGlActualsByAccount(periodMonth: string): Promise<GlAccountActual[]> {
  const { yearStart, monthStart, monthEnd } = monthBounds(periodMonth);
  const byCode = new Map<string, GlAccountActual>();

  const rows = await readAllRows<any>((from, to) =>
    supabase
      .from('journal_entry_lines')
      .select('id, debit, credit, journal_entries!inner(entry_date, is_posted, is_reversed, is_cancelled), chart_of_accounts!inner(code, name, account_type)')
      .gte('journal_entries.entry_date', yearStart)
      .lte('journal_entries.entry_date', monthEnd)
      .eq('journal_entries.is_posted', true)
      .eq('journal_entries.is_reversed', false)
      .eq('journal_entries.is_cancelled', false)
      .order('id', { ascending: true })
      .range(from, to),
  );

  for (const r of rows) {
    const je = Array.isArray(r.journal_entries) ? r.journal_entries[0] : r.journal_entries;
    const coa = Array.isArray(r.chart_of_accounts) ? r.chart_of_accounts[0] : r.chart_of_accounts;
    if (!je || !coa) continue;
    const code = String(coa.code ?? '');
    const type = String(coa.account_type ?? '').toLowerCase();
    const dr = Number(r.debit ?? 0);
    const cr = Number(r.credit ?? 0);
    const signed = type === 'revenue' || type === 'liability' || type === 'equity' ? cr - dr : dr - cr;

    const existing = byCode.get(code) ?? {
      accountCode: code,
      accountName: String(coa.name ?? ''),
      accountType: type,
      monthAmountIdr: 0,
      ytdAmountIdr: 0,
    };
    existing.ytdAmountIdr += signed;
    if (String(je.entry_date) >= monthStart && String(je.entry_date) <= monthEnd) {
      existing.monthAmountIdr += signed;
    }
    byCode.set(code, existing);
  }

  return Array.from(byCode.values())
    .map((x) => ({
      ...x,
      monthAmountIdr: Math.round(x.monthAmountIdr * 100) / 100,
      ytdAmountIdr: Math.round(x.ytdAmountIdr * 100) / 100,
    }))
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode));
}

/**
 * Pulls live operational cash forecast sources with:
 * - Deterministic pagination (zero silent 1,000-row truncation)
 * - Strict FX conversion (only IDR uses 1; missing foreign FX flags visible exceptions)
 * - Actual tax_payments deducted per tax_period_id
 * - Expense withholding (pph_amount / pph_paid_amount) and partial payments accounted for
 * - Already-invoiced PO totals deducted from committed POs to prevent AP double-counting
 */
export async function fetchLiveCashForecastSources(): Promise<LiveCashForecastSources> {
  const warnings: string[] = [];
  const missingFxExceptions: MissingFxException[] = [];

  const [arRowsRaw, apRowsRaw, expRowsRaw, taxPeriodRows, taxPaymentRows, poRowsRaw] = await Promise.all([
    readAllRows<any>((from, to) =>
      supabase
        .from('sales_invoices')
        .select('id, invoice_number, balance_amount, payment_status, document_status')
        .gt('balance_amount', 0)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('purchase_invoices')
        .select('id, invoice_number, purchase_order_id, currency, exchange_rate, balance_amount, total_amount, status')
        .neq('status', 'cancelled')
        .neq('status', 'draft')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('finance_expenses')
        .select('id, voucher_number, amount, paid_amount, pph_amount, pph_paid_amount, pph_treatment, currency_code, transaction_currency, exchange_rate, approval_status')
        .in('approval_status', ['approved', 'posted'])
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_periods')
        .select('id, status, net_ppn, pph_total')
        .neq('status', 'paid')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_payments')
        .select('id, tax_period_id, amount, status')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('purchase_orders')
        .select('id, po_number, currency, exchange_rate, total_amount, status')
        .in('status', ['approved', 'sent', 'partially_received'])
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);

  const arRows = arRowsRaw.filter(
    (r) => r.payment_status !== 'cancelled' && r.document_status !== 'cancelled' && r.document_status !== 'draft',
  );
  const arOutstandingIdr = Math.round(
    arRows.reduce((s, r) => s + Math.max(0, Number(r.balance_amount ?? 0)), 0) * 100,
  ) / 100;

  // Open AP + map already-invoiced totals per PO
  const invoicedByPoId = new Map<string, number>();
  let apOutstandingIdr = 0;
  let apInvoiceCount = 0;
  for (const r of apRowsRaw) {
    const rawBal = Math.max(0, Number(r.balance_amount ?? 0));
    const rawTotal = Math.max(0, Number(r.total_amount ?? 0));
    const cur = String(r.currency ?? 'IDR').trim().toUpperCase();
    const balIdr = convertToIdrStrict(rawBal, cur, r.exchange_rate);
    const totalIdr = convertToIdrStrict(rawTotal, cur, r.exchange_rate);

    if (rawBal > 0 && balIdr === null) {
      missingFxExceptions.push({
        source: 'purchase_invoice',
        reference: String(r.invoice_number ?? r.id),
        currency: cur,
        amount: rawBal,
      });
    } else if (balIdr !== null && balIdr > 0) {
      apOutstandingIdr += balIdr;
      apInvoiceCount += 1;
    }

    if (r.purchase_order_id && totalIdr !== null) {
      invoicedByPoId.set(r.purchase_order_id, (invoicedByPoId.get(r.purchase_order_id) ?? 0) + totalIdr);
    }
  }
  apOutstandingIdr = Math.round(apOutstandingIdr * 100) / 100;

  // Open approved/posted expenses net of partial payments and withheld PPh still unpaid separately
  let openExpensesIdr = 0;
  let openExpenseCount = 0;
  let expenseWithholdingDeductedIdr = 0;
  for (const r of expRowsRaw) {
    const cur = String(r.transaction_currency ?? r.currency_code ?? 'IDR').trim().toUpperCase();
    const gross = Math.max(0, Number(r.amount ?? 0));
    const paid = Math.max(0, Number(r.paid_amount ?? 0));
    const pph = Math.max(0, Number(r.pph_amount ?? 0));
    const pphPaid = Math.max(0, Number(r.pph_paid_amount ?? 0));
    const isWithheldFromVendor = String(r.pph_treatment ?? '').toLowerCase() === 'deducted' || String(r.pph_treatment ?? '').toLowerCase() === 'withheld';
    const withheldRemaining = isWithheldFromVendor ? Math.max(0, pph - pphPaid) : 0;
    const rawRemaining = Math.max(0, gross - paid - withheldRemaining);

    if (rawRemaining <= 0) continue;
    const remIdr = convertToIdrStrict(rawRemaining, cur, r.exchange_rate);
    if (remIdr === null) {
      missingFxExceptions.push({
        source: 'finance_expense',
        reference: String(r.voucher_number ?? r.id),
        currency: cur,
        amount: rawRemaining,
      });
      continue;
    }
    openExpensesIdr += remIdr;
    openExpenseCount += 1;
    if (withheldRemaining > 0) {
      const whIdr = convertToIdrStrict(withheldRemaining, cur, r.exchange_rate) ?? 0;
      expenseWithholdingDeductedIdr += whIdr;
    }
  }
  openExpensesIdr = Math.round(openExpensesIdr * 100) / 100;
  expenseWithholdingDeductedIdr = Math.round(expenseWithholdingDeductedIdr * 100) / 100;

  // Actual tax payments per tax_period_id (excluding cancelled/rejected/draft)
  const paidByTaxPeriod = new Map<string, number>();
  for (const tp of taxPaymentRows) {
    const st = String(tp.status ?? '').toLowerCase();
    if (st === 'cancelled' || st === 'rejected' || st === 'draft' || !tp.tax_period_id) continue;
    const amt = Math.max(0, Number(tp.amount ?? 0));
    paidByTaxPeriod.set(tp.tax_period_id, (paidByTaxPeriod.get(tp.tax_period_id) ?? 0) + amt);
  }

  let openTaxLiabilityIdr = 0;
  let openTaxPeriodCount = 0;
  let taxPaymentsDeductedIdr = 0;
  for (const r of taxPeriodRows) {
    const grossTax = Math.max(0, Number(r.net_ppn ?? 0)) + Math.max(0, Number(r.pph_total ?? 0));
    const alreadyPaid = paidByTaxPeriod.get(r.id) ?? 0;
    const remainingTax = Math.max(0, grossTax - alreadyPaid);
    taxPaymentsDeductedIdr += Math.min(grossTax, alreadyPaid);
    if (remainingTax > 0) {
      openTaxLiabilityIdr += remainingTax;
      openTaxPeriodCount += 1;
    }
  }
  openTaxLiabilityIdr = Math.round(openTaxLiabilityIdr * 100) / 100;
  taxPaymentsDeductedIdr = Math.round(taxPaymentsDeductedIdr * 100) / 100;

  // Committed POs net of already-invoiced totals (strict FX)
  let committedPoNetIdr = 0;
  let deductedInvoicedPoIdr = 0;
  let committedPoCount = 0;
  for (const r of poRowsRaw) {
    const cur = String(r.currency ?? 'IDR').trim().toUpperCase();
    const rawTotal = Math.max(0, Number(r.total_amount ?? 0));
    const poTotalIdr = convertToIdrStrict(rawTotal, cur, r.exchange_rate);
    if (poTotalIdr === null) {
      missingFxExceptions.push({
        source: 'purchase_order',
        reference: String(r.po_number ?? r.id),
        currency: cur,
        amount: rawTotal,
      });
      continue;
    }
    const alreadyInvoiced = invoicedByPoId.get(r.id) ?? 0;
    const remaining = Math.max(0, poTotalIdr - alreadyInvoiced);
    deductedInvoicedPoIdr += Math.min(poTotalIdr, alreadyInvoiced);
    if (remaining > 0) {
      committedPoNetIdr += remaining;
      committedPoCount += 1;
    }
  }
  committedPoNetIdr = Math.round(committedPoNetIdr * 100) / 100;
  deductedInvoicedPoIdr = Math.round(deductedInvoicedPoIdr * 100) / 100;

  if (deductedInvoicedPoIdr > 0) {
    warnings.push(
      `Excluded Rp ${deductedInvoicedPoIdr.toLocaleString('en-US', { minimumFractionDigits: 2 })} already invoiced on POs to prevent double-counting with Open AP.`,
    );
  }
  if (taxPaymentsDeductedIdr > 0) {
    warnings.push(
      `Deducted Rp ${taxPaymentsDeductedIdr.toLocaleString('en-US', { minimumFractionDigits: 2 })} in recorded tax payments from open tax periods.`,
    );
  }
  if (expenseWithholdingDeductedIdr > 0) {
    warnings.push(
      `Deducted Rp ${expenseWithholdingDeductedIdr.toLocaleString('en-US', { minimumFractionDigits: 2 })} in withheld PPh from vendor-payable expense balances (tracked under tax liabilities).`,
    );
  }
  if (missingFxExceptions.length > 0) {
    warnings.push(
      `${missingFxExceptions.length} foreign-currency record(s) are missing a valid exchange rate and are excluded from totals (never defaulted to 1:1).`,
    );
  }

  return {
    asOfDate: new Date().toISOString().slice(0, 10),
    arOutstandingIdr,
    arInvoiceCount: arRows.length,
    apOutstandingIdr,
    apInvoiceCount,
    openExpensesIdr,
    openExpenseCount,
    expenseWithholdingDeductedIdr,
    openTaxLiabilityIdr,
    openTaxPeriodCount,
    taxPaymentsDeductedIdr,
    committedPoNetIdr,
    committedPoCount,
    deductedInvoicedPoIdr,
    netProjectedIdr:
      Math.round((arOutstandingIdr - apOutstandingIdr - openExpensesIdr - openTaxLiabilityIdr - committedPoNetIdr) * 100) / 100,
    missingFxExceptions,
    hasIncompleteTotals: missingFxExceptions.length > 0,
    warnings,
  };
}

/**
 * Computes deterministic source signatures using authoritative production columns:
 * - journal_entries: posted_at / created_at / cancelled_at (NO updated_at column)
 * - bank_statement_lines: reconciliation_status (NO status column)
 * - sales_invoices / purchase_invoices / inventory_transactions / tax_periods / faktur_pajak
 */
export async function fetchCloseSourceSignatures(periodMonth: string): Promise<CloseSourceSignatures> {
  const { monthStart, monthEnd } = monthBounds(periodMonth);
  const [jeRows, bankRows, siRows, piRows, invRows, taxRows, fpRows] = await Promise.all([
    readAllRows<any>((from, to) =>
      supabase
        .from('journal_entries')
        .select('id, total_debit, posted_at, created_at, cancelled_at')
        .gte('entry_date', monthStart)
        .lte('entry_date', monthEnd)
        .eq('is_posted', true)
        .eq('is_cancelled', false)
        .eq('is_reversed', false)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('bank_statement_lines')
        .select('id, reconciliation_status, matching_status')
        .gte('transaction_date', monthStart)
        .lte('transaction_date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('sales_invoices')
        .select('id, total_amount, balance_amount')
        .gte('invoice_date', monthStart)
        .lte('invoice_date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('purchase_invoices')
        .select('id, total_amount, balance_amount')
        .gte('invoice_date', monthStart)
        .lte('invoice_date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('inventory_transactions')
        .select('id, quantity')
        .gte('transaction_date', monthStart)
        .lte('transaction_date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_periods')
        .select('id, status, updated_at')
        .lte('period_start', monthEnd)
        .gte('period_end', monthStart)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('faktur_pajak')
        .select('id, tax_period_id')
        .gte('issue_date', monthStart)
        .lte('issue_date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);

  const jeSum = jeRows.reduce((s, r) => s + Number(r.total_debit ?? 0), 0).toFixed(2);
  const jeMaxTs = jeRows.reduce((m, r) => {
    const candidate = String(r.cancelled_at ?? r.posted_at ?? r.created_at ?? '');
    return candidate > m ? candidate : m;
  }, '');
  const bankUnmatched = bankRows.filter((r) => String(r.reconciliation_status ?? '').toLowerCase() === 'unmatched').length;
  const siSum = siRows.reduce((s, r) => s + Number(r.balance_amount ?? 0), 0).toFixed(2);
  const piSum = piRows.reduce((s, r) => s + Number(r.balance_amount ?? 0), 0).toFixed(2);
  const invSum = invRows.reduce((s, r) => s + Number(r.quantity ?? 0), 0).toFixed(3);
  const taxSig = taxRows.map((r) => `${r.id}:${r.status}:${r.updated_at}`).sort().join('|');
  const fpUnlinked = fpRows.filter((r) => !r.tax_period_id).length;

  return {
    bankRecon: `bank:${bankRows.length}:unmatched:${bankUnmatched}`,
    arAp: `ar:${siRows.length}:${siSum}|ap:${piRows.length}:${piSum}`,
    invCutoff: `inv:${invRows.length}:${invSum}`,
    prepaidDep: `je:${jeRows.length}:${jeSum}`,
    accruals: `je:${jeRows.length}:${jeSum}:${jeMaxTs}`,
    taxFaktur: `tax:${taxRows.length}:${taxSig}|fp:${fpRows.length}:${fpUnlinked}`,
    tbFs: `tb:${jeRows.length}:${jeSum}:${jeMaxTs}`,
  };
}

export function signatureForCloseStep(stepOrder: number, sigs: CloseSourceSignatures): string {
  switch (stepOrder) {
    case 1: return sigs.bankRecon;
    case 2: return sigs.arAp;
    case 3: return sigs.invCutoff;
    case 4: return sigs.prepaidDep;
    case 5: return sigs.accruals;
    case 6: return sigs.taxFaktur;
    default: return sigs.tbFs;
  }
}

export interface DynamicFundForecastReport extends DynamicFundForecastResult {
  missingFxExceptions: MissingFxException[];
  hasIncompleteTotals: boolean;
  warnings: string[];
}

/**
 * Loads live canonical ERP data (Bank GL, Petty Cash, AR, AP, Committed POs,
 * Open Expenses, Unsettled Import/Duty Estimates, Open Tax Periods, and
 * 90-day historical Payroll/Recurring averages) to produce the 7/15/30/60/90-day
 * dynamic fund requirement & shortage forecast. Strictly read-only.
 */
export async function fetchDynamicFundForecast(): Promise<DynamicFundForecastReport> {
  const asOfDate = new Date().toISOString().slice(0, 10);
  const lookbackStart = addDaysUtc(asOfDate, -90);
  const warnings: string[] = [];
  const missingFxExceptions: MissingFxException[] = [];

  const [
    bankBalRes,
    pcBooksRes,
    pcTxRes,
    arRowsRaw,
    apRowsRaw,
    expRowsRaw,
    recentExpRowsRaw,
    taxPeriodRows,
    taxPaymentRows,
    poRowsRaw,
    importEstRes,
  ] = await Promise.all([
    supabase.rpc('get_bank_account_balances', { p_as_of_date: asOfDate }),
    supabase.from('petty_cash_books').select('id, name, current_balance, is_active').eq('is_active', true),
    readAllRows<any>((from, to) =>
      supabase
        .from('petty_cash_transactions')
        .select('id, petty_cash_book_id, transaction_type, transaction_date, amount')
        .eq('transaction_type', 'expense')
        .gte('transaction_date', lookbackStart)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('sales_invoices')
        .select('id, invoice_number, invoice_date, due_date, balance_amount, payment_status, document_status, customers(company_name)')
        .gt('balance_amount', 0)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('purchase_invoices')
        .select('id, invoice_number, invoice_date, due_date, purchase_order_id, currency, exchange_rate, balance_amount, total_amount, status, suppliers(company_name)')
        .neq('status', 'cancelled')
        .neq('status', 'draft')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('finance_expenses')
        .select('id, voucher_number, expense_date, due_date, expense_category, amount, paid_amount, pph_amount, pph_paid_amount, pph_treatment, currency_code, transaction_currency, exchange_rate, approval_status, suppliers(company_name)')
        .in('approval_status', ['approved', 'posted'])
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('finance_expenses')
        .select('id, expense_date, expense_category, amount, currency_code, transaction_currency, exchange_rate, approval_status')
        .in('approval_status', ['approved', 'posted'])
        .gte('expense_date', lookbackStart)
        .in('expense_category', ['salary', 'electricity', 'internet', 'rent', 'bpjs', 'office_admin'])
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_periods')
        .select('id, tax_type, period_month, fiscal_year, period_end, status, net_ppn, pph_total')
        .neq('status', 'paid')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('tax_payments')
        .select('id, tax_period_id, amount, status')
        .order('id', { ascending: true })
        .range(from, to),
    ),
    readAllRows<any>((from, to) =>
      supabase
        .from('purchase_orders')
        .select('id, po_number, po_date, expected_delivery_date, currency, exchange_rate, total_amount, status, suppliers(company_name)')
        .in('status', ['approved', 'sent', 'partially_received'])
        .order('id', { ascending: true })
        .range(from, to),
    ),
    supabase
      .from('import_cost_estimates')
      .select('id, label, cost_category, estimated_amount, settled_amount, accounting_status, import_container_id, import_containers(container_ref, eta, status)')
      .in('accounting_status', ['forecast', 'accrued']),
  ]);

  // 1. Live IDR Bank Book Balances
  let openingBankBalanceIdr = 0;
  if (!bankBalRes.error && Array.isArray(bankBalRes.data)) {
    for (const row of bankBalRes.data as any[]) {
      const cur = String(row.currency ?? 'IDR').trim().toUpperCase();
      if (cur === 'IDR') {
        openingBankBalanceIdr += Number(row.book_balance ?? 0);
      }
    }
  }
  openingBankBalanceIdr = Math.round(openingBankBalanceIdr * 100) / 100;

  // 2. Petty Cash Books & 90-day Burn Rate
  const pcBurnByBook = new Map<string, number>();
  for (const tx of pcTxRes) {
    const bookId = String(tx.petty_cash_book_id || 'default');
    pcBurnByBook.set(bookId, (pcBurnByBook.get(bookId) ?? 0) + Math.max(0, Number(tx.amount ?? 0)));
  }
  const pettyCashBooks: PettyCashBookInput[] = ((pcBooksRes.data ?? []) as any[]).map((b) => ({
    bookId: b.id,
    bookName: b.name || 'Petty Cash',
    currentBalanceIdr: Number(b.current_balance ?? 0),
    expensesLast90dIdr: pcBurnByBook.get(b.id) ?? 0,
    lookbackDays: 90,
  }));

  const scheduledItems: ScheduledFundItem[] = [];

  // 3. Expected Customer Collections (AR)
  for (const r of arRowsRaw) {
    if (r.payment_status === 'cancelled' || r.document_status === 'cancelled' || r.document_status === 'draft') continue;
    const amt = Math.max(0, Number(r.balance_amount ?? 0));
    if (amt <= 0.01) continue;
    const isEstimated = !r.due_date;
    const dueDate = r.due_date
      ? String(r.due_date).slice(0, 10)
      : addDaysUtc(String(r.invoice_date || asOfDate).slice(0, 10), 30);
    const dueDays = diffDaysUtc(asOfDate, dueDate);
    const cust = Array.isArray(r.customers) ? r.customers[0] : r.customers;
    scheduledItems.push({
      id: `ar-${r.id}`,
      direction: 'inflow',
      category: 'customer_collection',
      reference: String(r.invoice_number || r.id),
      counterparty: cust?.company_name || 'Customer',
      dueDate,
      dueDaysFromAsOf: dueDays,
      amountIdr: Math.round(amt * 100) / 100,
      isOverdue: dueDays < 0,
      isEstimatedDate: isEstimated,
    });
  }

  // 4. Upcoming Supplier AP + Invoiced-by-PO Map
  const invoicedByPoId = new Map<string, number>();
  for (const r of apRowsRaw) {
    const rawBal = Math.max(0, Number(r.balance_amount ?? 0));
    const rawTotal = Math.max(0, Number(r.total_amount ?? 0));
    const cur = String(r.currency ?? 'IDR').trim().toUpperCase();
    const balIdr = convertToIdrStrict(rawBal, cur, r.exchange_rate);
    const totalIdr = convertToIdrStrict(rawTotal, cur, r.exchange_rate);

    if (rawBal > 0 && balIdr === null) {
      missingFxExceptions.push({
        source: 'purchase_invoice',
        reference: String(r.invoice_number ?? r.id),
        currency: cur,
        amount: rawBal,
      });
    } else if (balIdr !== null && balIdr > 0.01) {
      const isEstimated = !r.due_date;
      const dueDate = r.due_date
        ? String(r.due_date).slice(0, 10)
        : addDaysUtc(String(r.invoice_date || asOfDate).slice(0, 10), 30);
      const dueDays = diffDaysUtc(asOfDate, dueDate);
      const sup = Array.isArray(r.suppliers) ? r.suppliers[0] : r.suppliers;
      scheduledItems.push({
        id: `ap-${r.id}`,
        direction: 'outflow',
        category: 'supplier_ap',
        reference: String(r.invoice_number || r.id),
        counterparty: sup?.company_name || 'Supplier',
        dueDate,
        dueDaysFromAsOf: dueDays,
        amountIdr: Math.round(balIdr * 100) / 100,
        isOverdue: dueDays < 0,
        isEstimatedDate: isEstimated,
      });
    }
    if (r.purchase_order_id && totalIdr !== null) {
      invoicedByPoId.set(r.purchase_order_id, (invoicedByPoId.get(r.purchase_order_id) ?? 0) + totalIdr);
    }
  }

  // 5. Net Committed POs (deducting already-invoiced totals)
  let deductedInvoicedPoIdr = 0;
  for (const r of poRowsRaw) {
    const cur = String(r.currency ?? 'IDR').trim().toUpperCase();
    const rawTotal = Math.max(0, Number(r.total_amount ?? 0));
    const poTotalIdr = convertToIdrStrict(rawTotal, cur, r.exchange_rate);
    if (poTotalIdr === null) {
      missingFxExceptions.push({
        source: 'purchase_order',
        reference: String(r.po_number ?? r.id),
        currency: cur,
        amount: rawTotal,
      });
      continue;
    }
    const alreadyInvoiced = invoicedByPoId.get(r.id) ?? 0;
    const remaining = Math.max(0, poTotalIdr - alreadyInvoiced);
    deductedInvoicedPoIdr += Math.min(poTotalIdr, alreadyInvoiced);
    if (remaining > 0.01) {
      const isEstimated = !r.expected_delivery_date;
      const dueDate = r.expected_delivery_date
        ? String(r.expected_delivery_date).slice(0, 10)
        : addDaysUtc(asOfDate, 30);
      const dueDays = diffDaysUtc(asOfDate, dueDate);
      const sup = Array.isArray(r.suppliers) ? r.suppliers[0] : r.suppliers;
      scheduledItems.push({
        id: `po-${r.id}`,
        direction: 'outflow',
        category: 'committed_po',
        reference: String(r.po_number || r.id),
        counterparty: sup?.company_name || 'Supplier',
        dueDate,
        dueDaysFromAsOf: dueDays,
        amountIdr: Math.round(remaining * 100) / 100,
        isOverdue: dueDays < 0,
        isEstimatedDate: isEstimated,
      });
    }
  }

  // 6. Open Approved Expenses
  for (const r of expRowsRaw) {
    const cur = String(r.transaction_currency ?? r.currency_code ?? 'IDR').trim().toUpperCase();
    const gross = Math.max(0, Number(r.amount ?? 0));
    const paid = Math.max(0, Number(r.paid_amount ?? 0));
    const pph = Math.max(0, Number(r.pph_amount ?? 0));
    const pphPaid = Math.max(0, Number(r.pph_paid_amount ?? 0));
    const treat = String(r.pph_treatment ?? '').toLowerCase();
    const isWithheld = treat === 'deduct' || treat === 'deducted' || treat === 'withheld';
    const withheldRemaining = isWithheld ? Math.max(0, pph - pphPaid) : 0;
    const rawRemaining = Math.max(0, gross - paid - withheldRemaining);
    if (rawRemaining <= 0.01) continue;
    const remIdr = convertToIdrStrict(rawRemaining, cur, r.exchange_rate);
    if (remIdr === null) {
      missingFxExceptions.push({
        source: 'finance_expense',
        reference: String(r.voucher_number ?? r.id),
        currency: cur,
        amount: rawRemaining,
      });
      continue;
    }
    const isEstimated = !r.due_date;
    const dueDate = r.due_date
      ? String(r.due_date).slice(0, 10)
      : String(r.expense_date || asOfDate).slice(0, 10);
    const dueDays = diffDaysUtc(asOfDate, dueDate);
    const sup = Array.isArray(r.suppliers) ? r.suppliers[0] : r.suppliers;
    scheduledItems.push({
      id: `exp-${r.id}`,
      direction: 'outflow',
      category: 'open_expense',
      reference: String(r.voucher_number || r.id),
      counterparty: sup?.company_name || r.expense_category || 'Expense',
      dueDate,
      dueDaysFromAsOf: dueDays,
      amountIdr: Math.round(remIdr * 100) / 100,
      isOverdue: dueDays < 0,
      isEstimatedDate: isEstimated,
    });
  }

  // 7. Unsettled Import Shipment & Duty Estimates
  if (!importEstRes.error && Array.isArray(importEstRes.data)) {
    for (const est of importEstRes.data as any[]) {
      const container = Array.isArray(est.import_containers) ? est.import_containers[0] : est.import_containers;
      if (container?.status === 'cancelled') continue;
      const rem = Math.max(0, Number(est.estimated_amount ?? 0) - Number(est.settled_amount ?? 0));
      if (rem <= 0.01) continue;
      const isEstimated = !container?.eta;
      const dueDate = container?.eta ? String(container.eta).slice(0, 10) : addDaysUtc(asOfDate, 15);
      const dueDays = diffDaysUtc(asOfDate, dueDate);
      scheduledItems.push({
        id: `imp-${est.id}`,
        direction: 'outflow',
        category: 'import_duty',
        reference: container?.container_ref || est.label || 'Import Estimate',
        counterparty: est.label || est.cost_category || 'Import / Duty',
        dueDate,
        dueDaysFromAsOf: dueDays,
        amountIdr: Math.round(rem * 100) / 100,
        isOverdue: dueDays < 0,
        isEstimatedDate: isEstimated,
      });
    }
  }

  // 8. Tax Obligations (net of actual tax_payments)
  const paidByTaxPeriod = new Map<string, number>();
  for (const tp of taxPaymentRows) {
    const st = String(tp.status ?? '').toLowerCase();
    if (st === 'cancelled' || st === 'rejected' || st === 'draft' || !tp.tax_period_id) continue;
    paidByTaxPeriod.set(tp.tax_period_id, (paidByTaxPeriod.get(tp.tax_period_id) ?? 0) + Math.max(0, Number(tp.amount ?? 0)));
  }
  for (const r of taxPeriodRows) {
    const grossTax = Math.max(0, Number(r.net_ppn ?? 0)) + Math.max(0, Number(r.pph_total ?? 0));
    const remainingTax = Math.max(0, grossTax - (paidByTaxPeriod.get(r.id) ?? 0));
    if (remainingTax <= 0.01) continue;
    const dueDate = r.period_end ? addDaysUtc(String(r.period_end).slice(0, 10), 15) : addDaysUtc(asOfDate, 15);
    const dueDays = diffDaysUtc(asOfDate, dueDate);
    scheduledItems.push({
      id: `tax-${r.id}`,
      direction: 'outflow',
      category: 'tax_obligation',
      reference: `${r.tax_type || 'Tax'} ${r.fiscal_year || ''}-${String(r.period_month || '').padStart(2, '0')}`,
      counterparty: 'DJP Tax Authority',
      dueDate,
      dueDaysFromAsOf: dueDays,
      amountIdr: Math.round(remainingTax * 100) / 100,
      isOverdue: dueDays < 0,
      isEstimatedDate: true,
    });
  }

  // 9. Payroll & Recurring Expense Projections (from 90-day historical actuals, 3 monthly cycles: 30d, 60d, 90d)
  let payroll90d = 0;
  let recurring90d = 0;
  for (const r of recentExpRowsRaw) {
    const cur = String(r.transaction_currency ?? r.currency_code ?? 'IDR').trim().toUpperCase();
    const amtIdr = convertToIdrStrict(Math.max(0, Number(r.amount ?? 0)), cur, r.exchange_rate);
    if (amtIdr === null) continue;
    if (r.expense_category === 'salary') payroll90d += amtIdr;
    else recurring90d += amtIdr;
  }
  const monthlyPayroll = Math.round((payroll90d / 3) * 100) / 100;
  const monthlyRecurring = Math.round((recurring90d / 3) * 100) / 100;
  for (const cycleDays of [25, 55, 85]) {
    if (monthlyPayroll > 0) {
      scheduledItems.push({
        id: `payroll-${cycleDays}`,
        direction: 'outflow',
        category: 'payroll',
        reference: `Est. Monthly Payroll (+${cycleDays}d)`,
        counterparty: 'Staff Payroll (90d avg)',
        dueDate: addDaysUtc(asOfDate, cycleDays),
        dueDaysFromAsOf: cycleDays,
        amountIdr: monthlyPayroll,
        isOverdue: false,
        isEstimatedDate: true,
      });
    }
    if (monthlyRecurring > 0) {
      scheduledItems.push({
        id: `recur-${cycleDays}`,
        direction: 'outflow',
        category: 'recurring_expense',
        reference: `Est. Recurring Overhead (+${cycleDays}d)`,
        counterparty: 'Utilities / Rent / BPJS (90d avg)',
        dueDate: addDaysUtc(asOfDate, cycleDays),
        dueDaysFromAsOf: cycleDays,
        amountIdr: monthlyRecurring,
        isOverdue: false,
        isEstimatedDate: true,
      });
    }
  }

  if (deductedInvoicedPoIdr > 0) {
    warnings.push(
      `Excluded Rp ${deductedInvoicedPoIdr.toLocaleString('en-US', { minimumFractionDigits: 2 })} already invoiced on POs to prevent double-counting with Open AP.`,
    );
  }
  if (missingFxExceptions.length > 0) {
    warnings.push(
      `${missingFxExceptions.length} foreign-currency record(s) are missing a valid exchange rate and are excluded from totals (never defaulted to 1:1).`,
    );
  }

  const forecast = computeDynamicFundForecast({
    asOfDate,
    openingBankBalanceIdr,
    pettyCashBooks,
    scheduledItems,
  });

  return {
    ...forecast,
    missingFxExceptions,
    hasIncompleteTotals: missingFxExceptions.length > 0,
    warnings,
  };
}
