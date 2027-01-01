import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Download, Printer, RefreshCw } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useFinance } from '../../contexts/FinanceContext';
import { useErpSyncListener } from '../../utils/erpSyncBus';
import { fmtAccounting } from '../../utils/financialReportModel';
import {
  buildCashFlowModel,
  isCashAccountCode,
  type CashFlowSectionSummary,
  type CashJournalLineInput,
} from '../../utils/cashFlowModel';
import {
  computeVariance,
  formatVariancePct,
  resolveComparativeRange,
  type ComparativeMode,
} from '../../utils/comparativeFinancialPeriods';

interface CashFlowStatementProps {
  onDrillDown?: (code: string, name: string) => void;
}

const PAGE_SIZE = 1000;

async function fetchCashJournalLines(startDate: string, endDate: string): Promise<CashJournalLineInput[]> {
  // Step 1: Identify active posted journal IDs touching any cash/bank account in period
  const cashJeIds = new Set<string>();
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('journal_entry_lines')
      .select('journal_entry_id, journal_entries!inner(entry_date, is_posted, is_reversed, is_cancelled), chart_of_accounts!inner(code)')
      .or('code.like.111%,code.like.110%', { foreignTable: 'chart_of_accounts' })
      .gte('journal_entries.entry_date', startDate)
      .lte('journal_entries.entry_date', endDate)
      .eq('journal_entries.is_posted', true)
      .eq('journal_entries.is_reversed', false)
      .eq('journal_entries.is_cancelled', false)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ journal_entry_id: string }>;
    for (const r of rows) cashJeIds.add(r.journal_entry_id);
    if (rows.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  const ids = Array.from(cashJeIds);
  if (ids.length === 0) return [];

  // Step 2: Fetch full line sets for those journals in chunks of 150
  const result: CashJournalLineInput[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    const chunk = ids.slice(i, i + 150);
    const { data, error } = await supabase
      .from('journal_entry_lines')
      .select('id, journal_entry_id, debit, credit, journal_entries!inner(entry_date, source_module), chart_of_accounts!inner(code, name)')
      .in('journal_entry_id', chunk)
      .order('id', { ascending: true });
    if (error) throw error;
    for (const row of (data ?? []) as any[]) {
      const je = Array.isArray(row.journal_entries) ? row.journal_entries[0] : row.journal_entries;
      const coa = Array.isArray(row.chart_of_accounts) ? row.chart_of_accounts[0] : row.chart_of_accounts;
      if (!je || !coa) continue;
      result.push({
        journal_entry_id: row.journal_entry_id,
        entry_date: je.entry_date,
        source_module: je.source_module ?? null,
        account_code: String(coa.code ?? ''),
        account_name: String(coa.name ?? ''),
        debit: Number(row.debit ?? 0),
        credit: Number(row.credit ?? 0),
      });
    }
  }
  return result;
}

async function fetchCashBalanceAsOf(asOfDate: string): Promise<number> {
  let balance = 0;
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from('journal_entry_lines')
      .select('id, debit, credit, journal_entries!inner(entry_date, is_posted, is_reversed, is_cancelled), chart_of_accounts!inner(code)')
      .or('code.like.111%,code.like.110%', { foreignTable: 'chart_of_accounts' })
      .lte('journal_entries.entry_date', asOfDate)
      .eq('journal_entries.is_posted', true)
      .eq('journal_entries.is_reversed', false)
      .eq('journal_entries.is_cancelled', false)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ debit?: number; credit?: number; chart_of_accounts?: { code?: string } | Array<{ code?: string }> }>;
    for (const r of rows) {
      const coa = Array.isArray(r.chart_of_accounts) ? r.chart_of_accounts[0] : r.chart_of_accounts;
      if (!isCashAccountCode(coa?.code)) continue;
      balance += Number(r.debit ?? 0) - Number(r.credit ?? 0);
    }
    if (rows.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return Math.round(balance * 100) / 100;
}

function prevDayIso(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().split('T')[0];
}

export function CashFlowStatement({ onDrillDown }: CashFlowStatementProps) {
  const { dateRange } = useFinance();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<ComparativeMode>('none');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [model, setModel] = useState(() => buildCashFlowModel({ openingCash: 0, closingCash: 0, periodJournalLines: [] }));
  const [compModel, setCompModel] = useState<ReturnType<typeof buildCashFlowModel> | null>(null);
  const loadSeqRef = useRef(0);

  const compRange = useMemo(
    () => resolveComparativeRange(dateRange.startDate, dateRange.endDate, compareMode),
    [dateRange.startDate, dateRange.endDate, compareMode],
  );

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const openDate = prevDayIso(dateRange.startDate);
      const fetchSnapshot = async () => {
        const [openingCash, closingCash, lines] = await Promise.all([
          fetchCashBalanceAsOf(openDate),
          fetchCashBalanceAsOf(dateRange.endDate),
          fetchCashJournalLines(dateRange.startDate, dateRange.endDate),
        ]);
        return buildCashFlowModel({ openingCash, closingCash, periodJournalLines: lines });
      };

      // Non-atomic REST queries can capture a concurrent posting mid-read (e.g., -9,500,000 variance).
      // Retry once automatically when reconciliationDiff exceeds tolerance to obtain a coherent snapshot.
      let built = await fetchSnapshot();
      if (!built.isReconciled && Math.abs(built.reconciliationDiff) > 0.05) {
        built = await fetchSnapshot();
      }

      let builtComp: ReturnType<typeof buildCashFlowModel> | null = null;
      if (compRange) {
        const cOpen = prevDayIso(compRange.startDate);
        const fetchCompSnapshot = async () => {
          const [co, cc, cl] = await Promise.all([
            fetchCashBalanceAsOf(cOpen),
            fetchCashBalanceAsOf(compRange.endDate),
            fetchCashJournalLines(compRange.startDate, compRange.endDate),
          ]);
          return buildCashFlowModel({ openingCash: co, closingCash: cc, periodJournalLines: cl });
        };
        builtComp = await fetchCompSnapshot();
        if (!builtComp.isReconciled && Math.abs(builtComp.reconciliationDiff) > 0.05) {
          builtComp = await fetchCompSnapshot();
        }
      }

      if (seq !== loadSeqRef.current) return;
      setModel(built);
      setCompModel(builtComp);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : 'Failed to load Cash Flow Statement.');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [dateRange.startDate, dateRange.endDate, compRange]);

  useEffect(() => { void loadData(); }, [loadData]);

  // Auto-refresh whenever journals, vouchers, receipts, expenses, invoices, or bank transactions change
  useErpSyncListener(['expenses', 'petty_cash', 'bank_transactions', 'vouchers', 'sales_invoices', 'purchases', 'credit_notes'], () => {
    void loadData();
  });

  const toggle = (id: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExportExcel = async () => {
    if (loading || loadError || !model.isReconciled) return;
    const ExcelJS = (await import('exceljs')).default;
    const { data: settingsRow } = await supabase.from('app_settings').select('company_name').limit(1).maybeSingle();
    const companyName = String((settingsRow as { company_name?: string | null } | null)?.company_name || '').trim() || 'Company Profile';
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Cash Flow (PSAK 207)');
    ws.addRow([companyName]);
    ws.addRow(['Statement of Cash Flows (PSAK 207 / IAS 7 — Direct Method)']);
    ws.addRow([`Period: ${dateRange.startDate} to ${dateRange.endDate}`]);
    ws.addRow([]);
    ws.addRow(['Code', 'Description', 'Inflow (Rp)', 'Outflow (Rp)', 'Net Cash Flow (Rp)']);
    ws.addRow(['', 'Opening Cash & Bank', '', '', model.openingCash]);
    for (const sec of Object.values(model.sections)) {
      if (sec.items.length === 0 && sec.id === 'unclassified') continue;
      ws.addRow(['', sec.label, sec.totalInflow, sec.totalOutflow, sec.netCashFlow]);
      for (const it of sec.items) {
        ws.addRow([it.code, it.name, it.inflow, it.outflow, it.net]);
      }
    }
    ws.addRow(['', 'Net Increase / (Decrease) in Cash', '', '', model.netCashMovement]);
    ws.addRow(['', 'Closing Cash & Bank (GL)', '', '', model.closingCash]);
    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `CashFlow_${dateRange.startDate}_${dateRange.endDate}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderSection = (sec: CashFlowSectionSummary) => {
    if (sec.id === 'unclassified' && sec.items.length === 0) return null;
    const isCollapsed = collapsed.has(sec.id);
    const compSec = compModel ? compModel.sections[sec.id] : null;
    const v = compSec ? computeVariance(sec.netCashFlow, compSec.netCashFlow) : null;
    return (
      <Fragment key={sec.id}>
        <tr
          className="bg-slate-100 border-t border-slate-300 cursor-pointer select-none"
          onClick={() => toggle(sec.id)}
        >
          <td colSpan={2} className="px-2.5 py-1.5 font-bold text-slate-900 text-xs uppercase tracking-wider">
            <span className="inline-flex items-center gap-1">
              <span className="print:hidden">{isCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}</span>
              {sec.label}
            </span>
          </td>
          <td className="px-2.5 py-1.5 text-right tabular-nums text-xs font-semibold text-emerald-700">{fmtAccounting(sec.totalInflow)}</td>
          <td className="px-2.5 py-1.5 text-right tabular-nums text-xs font-semibold text-rose-700">{fmtAccounting(sec.totalOutflow)}</td>
          <td className={`px-2.5 py-1.5 text-right tabular-nums text-xs font-bold ${sec.netCashFlow < 0 ? 'text-rose-700' : 'text-slate-900'}`}>
            {fmtAccounting(sec.netCashFlow)}
          </td>
          {compModel && (
            <>
              <td className="px-2.5 py-1.5 text-right tabular-nums text-xs text-slate-600">{compSec ? fmtAccounting(compSec.netCashFlow) : '—'}</td>
              <td className={`px-2.5 py-1.5 text-right tabular-nums text-xs ${v && v.abs < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>{v ? fmtAccounting(v.abs) : '—'}</td>
              <td className="px-2.5 py-1.5 text-right tabular-nums text-xs text-slate-500">{v ? formatVariancePct(v.pct) : '—'}</td>
            </>
          )}
        </tr>
        {!isCollapsed && sec.items.map(item => (
          <tr key={`${sec.id}-${item.code}`} className="border-t border-slate-100 hover:bg-slate-50">
            <td className="px-2.5 py-1 font-mono text-[11px] text-slate-500 w-20">{item.code}</td>
            <td className="px-2.5 py-1 text-xs text-slate-800">
              {onDrillDown ? (
                <button type="button" onClick={() => onDrillDown(item.code, item.name)} className="hover:text-blue-700 hover:underline text-left">
                  {item.name}
                </button>
              ) : item.name}
            </td>
            <td className="px-2.5 py-1 text-right tabular-nums text-xs text-slate-700">{item.inflow > 0 ? fmtAccounting(item.inflow) : '—'}</td>
            <td className="px-2.5 py-1 text-right tabular-nums text-xs text-slate-700">{item.outflow > 0 ? fmtAccounting(item.outflow) : '—'}</td>
            <td className={`px-2.5 py-1 text-right tabular-nums text-xs font-medium ${item.net < 0 ? 'text-rose-700' : 'text-slate-900'}`}>
              {fmtAccounting(item.net)}
            </td>
            {compModel && <td colSpan={3} />}
          </tr>
        ))}
      </Fragment>
    );
  };

  return (
    <div className="bg-white rounded border border-gray-200 overflow-hidden print:border-0">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border-b border-gray-200 print:hidden">
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <strong className="text-slate-900">Cash Flow Statement</strong>
          <span className="text-slate-400">PSAK 207 / IAS 7 Direct Method</span>
          <label className="flex items-center gap-1.5">
            <span>Compare:</span>
            <select
              value={compareMode}
              onChange={e => setCompareMode(e.target.value as ComparativeMode)}
              className="px-1.5 py-0.5 rounded text-xs bg-white border border-gray-300 text-slate-900"
            >
              <option value="none">None</option>
              <option value="prev_period">Prev Period</option>
              <option value="prev_year">Prev Year</option>
            </select>
          </label>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void loadData()} disabled={loading} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-gray-300 rounded bg-white hover:bg-gray-50">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button type="button" onClick={() => window.print()} disabled={loading || !!loadError || !model.isReconciled} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs bg-slate-800 text-white rounded hover:bg-slate-700 disabled:opacity-50">
            <Printer className="w-3.5 h-3.5" /> Print
          </button>
          <button type="button" onClick={() => void handleExportExcel()} disabled={loading || !!loadError || !model.isReconciled} className="inline-flex items-center gap-1 px-2.5 py-1 text-xs bg-emerald-700 text-white rounded hover:bg-emerald-600 disabled:opacity-50">
            <Download className="w-3.5 h-3.5" /> Excel
          </button>
        </div>
      </div>

      {loadError && (
        <div className="m-3 rounded border border-rose-200 bg-rose-50 px-3 py-2 flex items-center justify-between gap-2 text-xs text-rose-800">
          <span><strong>Unable to load Cash Flow:</strong> {loadError}</span>
          <button type="button" onClick={() => void loadData()} className="px-2.5 py-1 rounded bg-rose-600 text-white font-medium">Retry</button>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 p-3 bg-slate-50 border-b border-gray-200 print:hidden">
        <div className="bg-white border border-gray-200 rounded p-2">
          <div className="text-[11px] uppercase text-slate-500 font-semibold">Opening Cash</div>
          <div className="text-sm font-bold tabular-nums text-slate-900">{fmtAccounting(model.openingCash, { currency: true })}</div>
        </div>
        <div className="bg-white border border-gray-200 rounded p-2">
          <div className="text-[11px] uppercase text-slate-500 font-semibold">Operating Net</div>
          <div className={`text-sm font-bold tabular-nums ${model.sections.operating.netCashFlow < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
            {fmtAccounting(model.sections.operating.netCashFlow, { currency: true })}
          </div>
        </div>
        <div className="bg-white border border-gray-200 rounded p-2">
          <div className="text-[11px] uppercase text-slate-500 font-semibold">Investing + Financing</div>
          <div className="text-sm font-bold tabular-nums text-slate-900">
            {fmtAccounting(model.sections.investing.netCashFlow + model.sections.financing.netCashFlow, { currency: true })}
          </div>
        </div>
        <div className="bg-white border border-gray-200 rounded p-2">
          <div className="text-[11px] uppercase text-slate-500 font-semibold">Closing Cash (GL)</div>
          <div className="text-sm font-bold tabular-nums text-slate-900">{fmtAccounting(model.closingCash, { currency: true })}</div>
        </div>
      </div>

      {loading ? (
        <div className="p-8 text-center text-xs text-slate-500">Loading cash flow movements…</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead className="bg-slate-800 text-white">
              <tr>
                <th className="px-2.5 py-1.5 text-left w-20">Code</th>
                <th className="px-2.5 py-1.5 text-left">Description</th>
                <th className="px-2.5 py-1.5 text-right">Inflow (Rp)</th>
                <th className="px-2.5 py-1.5 text-right">Outflow (Rp)</th>
                <th className="px-2.5 py-1.5 text-right">Net Cash Flow</th>
                {compModel && (
                  <>
                    <th className="px-2.5 py-1.5 text-right">{compRange?.label ?? 'Comparative'}</th>
                    <th className="px-2.5 py-1.5 text-right">Var (Rp)</th>
                    <th className="px-2.5 py-1.5 text-right">Var %</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              <tr className="bg-slate-50 font-semibold border-b border-slate-200">
                <td colSpan={4} className="px-2.5 py-1.5">Opening Cash &amp; Bank Balance</td>
                <td className="px-2.5 py-1.5 text-right tabular-nums">{fmtAccounting(model.openingCash)}</td>
                {compModel && <td colSpan={3} className="px-2.5 py-1.5 text-right tabular-nums text-slate-600">{fmtAccounting(compModel.openingCash)}</td>}
              </tr>
              {renderSection(model.sections.operating)}
              {renderSection(model.sections.investing)}
              {renderSection(model.sections.financing)}
              {renderSection(model.sections.fx_effect)}
              {renderSection(model.sections.unclassified)}
            </tbody>
            <tfoot>
              <tr className="bg-slate-100 font-bold border-t-2 border-slate-700">
                <td colSpan={4} className="px-2.5 py-1.5">Net Increase / (Decrease) in Cash</td>
                <td className={`px-2.5 py-1.5 text-right tabular-nums ${model.netCashMovement < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>{fmtAccounting(model.netCashMovement)}</td>
                {compModel && <td colSpan={3} className="px-2.5 py-1.5 text-right tabular-nums">{fmtAccounting(compModel.netCashMovement)}</td>}
              </tr>
              <tr className="bg-slate-800 text-white font-bold">
                <td colSpan={4} className="px-2.5 py-2 uppercase">Closing Cash &amp; Bank Balance (GL)</td>
                <td className="px-2.5 py-2 text-right tabular-nums">{fmtAccounting(model.closingCash, { currency: true })}</td>
                {compModel && <td colSpan={3} className="px-2.5 py-2 text-right tabular-nums">{fmtAccounting(compModel.closingCash, { currency: true })}</td>}
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <div className="px-3 py-2 text-xs border-t border-gray-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50">
        <span className={model.isReconciled ? 'text-emerald-800 font-medium' : 'text-rose-700 font-semibold'}>
          {model.isReconciled
            ? `Reconciled to GL Cash & Bank (diff Rp ${model.reconciliationDiff.toFixed(2)})`
            : `Reconciliation Variance: Rp ${model.reconciliationDiff.toFixed(2)} (check unclassified / journal completeness)`}
        </span>
        <span className="text-slate-500">
          Excluded internal cash transfers: {model.excludedTransferCount} ({fmtAccounting(model.excludedTransferGrossVolume, { currency: true })} gross)
        </span>
      </div>
    </div>
  );
}
