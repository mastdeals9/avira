import { supabase } from '../lib/supabase';
import type { MonthEndCloseItem, PlanningInputRow } from './financePlanningModels';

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

export interface LiveCashForecastSources {
  asOfDate: string;
  arOutstandingIdr: number;
  arInvoiceCount: number;
  apOutstandingIdr: number;
  apInvoiceCount: number;
  openExpensesIdr: number;
  openExpenseCount: number;
  openTaxLiabilityIdr: number;
  openTaxPeriodCount: number;
  committedPoNetIdr: number;
  committedPoCount: number;
  deductedInvoicedPoIdr: number;
  netProjectedIdr: number;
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
 * Loads all persisted rows from the 6 proposed planning tables.
 * Throws cleanly if the schema is missing or RLS denies access — never falls back to localStorage.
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
  let from = 0;
  const pageSize = 1000;

  while (true) {
    const { data, error } = await supabase
      .from('journal_entry_lines')
      .select('id, debit, credit, journal_entries!inner(entry_date, is_posted, is_reversed, is_cancelled), chart_of_accounts!inner(code, name, account_type)')
      .gte('journal_entries.entry_date', yearStart)
      .lte('journal_entries.entry_date', monthEnd)
      .eq('journal_entries.is_posted', true)
      .eq('journal_entries.is_reversed', false)
      .eq('journal_entries.is_cancelled', false)
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;

    const rows = (data ?? []) as any[];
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

    if (rows.length < pageSize) break;
    from += pageSize;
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
 * Pulls live operational cash forecast sources from AR, AP, open expenses, open taxes,
 * and committed POs while explicitly deducting already-invoiced PO amounts to prevent double counting.
 */
export async function fetchLiveCashForecastSources(): Promise<LiveCashForecastSources> {
  const warnings: string[] = [];
  const [arRes, apRes, expRes, taxRes, poRes] = await Promise.all([
    supabase
      .from('sales_invoices')
      .select('id, balance_amount, payment_status, document_status')
      .gt('balance_amount', 0),
    supabase
      .from('purchase_invoices')
      .select('id, purchase_order_id, balance_amount, total_amount, exchange_rate, status')
      .neq('status', 'cancelled')
      .neq('status', 'draft'),
    supabase
      .from('finance_expenses')
      .select('id, amount, paid_amount, approval_status')
      .in('approval_status', ['approved', 'posted']),
    supabase
      .from('tax_periods')
      .select('id, status, net_ppn, pph_total')
      .neq('status', 'paid'),
    supabase
      .from('purchase_orders')
      .select('id, total_amount, exchange_rate, status')
      .in('status', ['approved', 'sent', 'partially_received']),
  ]);

  if (arRes.error) throw arRes.error;
  if (apRes.error) throw apRes.error;
  if (expRes.error) throw expRes.error;
  if (taxRes.error) throw taxRes.error;
  if (poRes.error) throw poRes.error;

  const arRows = ((arRes.data ?? []) as any[]).filter(
    (r) => r.payment_status !== 'cancelled' && r.document_status !== 'cancelled' && r.document_status !== 'draft',
  );
  const arOutstandingIdr = Math.round(
    arRows.reduce((s, r) => s + Math.max(0, Number(r.balance_amount ?? 0)), 0) * 100,
  ) / 100;

  // Map already-invoiced totals per PO to prevent double-counting committed POs vs open AP
  const invoicedByPoId = new Map<string, number>();
  let apOutstandingIdr = 0;
  let apInvoiceCount = 0;
  for (const r of (apRes.data ?? []) as any[]) {
    const fx = Number(r.exchange_rate ?? 1);
    const rate = Number.isFinite(fx) && fx > 0 ? fx : 1;
    const bal = Math.max(0, Number(r.balance_amount ?? 0)) * rate;
    if (bal > 0) {
      apOutstandingIdr += bal;
      apInvoiceCount += 1;
    }
    if (r.purchase_order_id) {
      const totalIdr = Math.max(0, Number(r.total_amount ?? 0)) * rate;
      invoicedByPoId.set(r.purchase_order_id, (invoicedByPoId.get(r.purchase_order_id) ?? 0) + totalIdr);
    }
  }
  apOutstandingIdr = Math.round(apOutstandingIdr * 100) / 100;

  let openExpensesIdr = 0;
  let openExpenseCount = 0;
  for (const r of (expRes.data ?? []) as any[]) {
    const rem = Math.max(0, Number(r.amount ?? 0) - Number(r.paid_amount ?? 0));
    if (rem > 0) {
      openExpensesIdr += rem;
      openExpenseCount += 1;
    }
  }
  openExpensesIdr = Math.round(openExpensesIdr * 100) / 100;

  let openTaxLiabilityIdr = 0;
  let openTaxPeriodCount = 0;
  for (const r of (taxRes.data ?? []) as any[]) {
    const net = Math.max(0, Number(r.net_ppn ?? 0)) + Math.max(0, Number(r.pph_total ?? 0));
    if (net > 0) {
      openTaxLiabilityIdr += net;
      openTaxPeriodCount += 1;
    }
  }
  openTaxLiabilityIdr = Math.round(openTaxLiabilityIdr * 100) / 100;

  let committedPoNetIdr = 0;
  let deductedInvoicedPoIdr = 0;
  let committedPoCount = 0;
  for (const r of (poRes.data ?? []) as any[]) {
    const fx = Number(r.exchange_rate ?? 1);
    const rate = Number.isFinite(fx) && fx > 0 ? fx : 1;
    const poTotal = Math.max(0, Number(r.total_amount ?? 0)) * rate;
    const alreadyInvoiced = invoicedByPoId.get(r.id) ?? 0;
    const remaining = Math.max(0, poTotal - alreadyInvoiced);
    deductedInvoicedPoIdr += Math.min(poTotal, alreadyInvoiced);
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

  return {
    asOfDate: new Date().toISOString().slice(0, 10),
    arOutstandingIdr,
    arInvoiceCount: arRows.length,
    apOutstandingIdr,
    apInvoiceCount,
    openExpensesIdr,
    openExpenseCount,
    openTaxLiabilityIdr,
    openTaxPeriodCount,
    committedPoNetIdr,
    committedPoCount,
    deductedInvoicedPoIdr,
    netProjectedIdr:
      Math.round((arOutstandingIdr - apOutstandingIdr - openExpensesIdr - openTaxLiabilityIdr - committedPoNetIdr) * 100) / 100,
    warnings,
  };
}

/**
 * Computes live deterministic source signatures per Month-End Close category so sign-offs
 * automatically invalidate whenever underlying accounting records change.
 */
export async function fetchCloseSourceSignatures(periodMonth: string): Promise<CloseSourceSignatures> {
  const { monthStart, monthEnd } = monthBounds(periodMonth);
  const [jeRes, bankRes, siRes, piRes, invRes, taxRes, fpRes] = await Promise.all([
    supabase
      .from('journal_entries')
      .select('id, total_debit, updated_at', { count: 'exact' })
      .gte('entry_date', monthStart)
      .lte('entry_date', monthEnd)
      .eq('is_posted', true)
      .eq('is_cancelled', false)
      .eq('is_reversed', false),
    supabase
      .from('bank_statement_lines')
      .select('id, status', { count: 'exact' })
      .gte('transaction_date', monthStart)
      .lte('transaction_date', monthEnd),
    supabase
      .from('sales_invoices')
      .select('id, total_amount, balance_amount', { count: 'exact' })
      .gte('invoice_date', monthStart)
      .lte('invoice_date', monthEnd),
    supabase
      .from('purchase_invoices')
      .select('id, total_amount, balance_amount', { count: 'exact' })
      .gte('invoice_date', monthStart)
      .lte('invoice_date', monthEnd),
    supabase
      .from('inventory_transactions')
      .select('id, quantity', { count: 'exact' })
      .gte('transaction_date', monthStart)
      .lte('transaction_date', monthEnd),
    supabase
      .from('tax_periods')
      .select('id, status, updated_at', { count: 'exact' })
      .lte('period_start', monthEnd)
      .gte('period_end', monthStart),
    supabase
      .from('faktur_pajak')
      .select('id, tax_period_id', { count: 'exact' })
      .gte('issue_date', monthStart)
      .lte('issue_date', monthEnd),
  ]);

  const jeSum = ((jeRes.data ?? []) as any[]).reduce((s, r) => s + Number(r.total_debit ?? 0), 0).toFixed(2);
  const jeMax = ((jeRes.data ?? []) as any[]).reduce((m, r) => (String(r.updated_at ?? '') > m ? String(r.updated_at) : m), '');
  const bankUnmatched = ((bankRes.data ?? []) as any[]).filter((r) => r.status === 'unmatched').length;
  const siSum = ((siRes.data ?? []) as any[]).reduce((s, r) => s + Number(r.balance_amount ?? 0), 0).toFixed(2);
  const piSum = ((piRes.data ?? []) as any[]).reduce((s, r) => s + Number(r.balance_amount ?? 0), 0).toFixed(2);
  const invSum = ((invRes.data ?? []) as any[]).reduce((s, r) => s + Number(r.quantity ?? 0), 0).toFixed(3);
  const taxSig = ((taxRes.data ?? []) as any[]).map((r) => `${r.id}:${r.status}:${r.updated_at}`).sort().join('|');
  const fpUnlinked = ((fpRes.data ?? []) as any[]).filter((r) => !r.tax_period_id).length;

  return {
    bankRecon: `bank:${bankRes.count ?? 0}:unmatched:${bankUnmatched}`,
    arAp: `ar:${siRes.count ?? 0}:${siSum}|ap:${piRes.count ?? 0}:${piSum}`,
    invCutoff: `inv:${invRes.count ?? 0}:${invSum}`,
    prepaidDep: `je:${jeRes.count ?? 0}:${jeSum}`,
    accruals: `je:${jeRes.count ?? 0}:${jeSum}:${jeMax}`,
    taxFaktur: `tax:${taxRes.count ?? 0}:${taxSig}|fp:${fpRes.count ?? 0}:${fpUnlinked}`,
    tbFs: `tb:${jeRes.count ?? 0}:${jeSum}:${jeMax}`,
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
