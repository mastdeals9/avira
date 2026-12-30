import { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertTriangle,
  CalendarCheck2,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FileSpreadsheet,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  TrendingUp,
} from 'lucide-react';
import { supabase } from '../../../lib/supabase';
import { useAuth } from '../../../contexts/AuthContext';
import {
  calculate13WeekCashForecast,
  calculateAssetDisposal,
  calculateFinancePlan,
  createDefaultCloseChecklist,
  evaluateCloseChecklist,
  formatCents,
  formatCsvRows,
  formatIdrDisplay,
  matchAccrualToInvoice,
  PLANNING_KINDS,
  type ForecastHorizon,
  type MonthEndCloseItem,
  type PlanningInputRow,
  type PlanningKind,
} from '../../../utils/financePlanningModels';
import { isCashAccountCode } from '../../../utils/cashFlowModel';
import { FinanceBadge, FinanceButton } from '../FinanceUI';

type PlanningSubTab = 'assets' | 'prepaids_accruals' | 'budget' | 'forecast' | 'close';

interface PersistedDraftState {
  period: string;
  rows: Array<PlanningInputRow & { id: string }>;
  closeItems: MonthEndCloseItem[];
  weeklyItems: Array<{ id: string; weekIndex: number; kind: 'Cash in' | 'Cash out'; label: string; amount: string }>;
  weeklyOpening: string;
  inflowMultiplier: string;
  outflowMultiplier: string;
}

const STORAGE_KEY = 'avira.finance.planning.draft.v1';

function currentMonthIso(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function createInitialState(): PersistedDraftState {
  return {
    period: currentMonthIso(),
    rows: [],
    closeItems: createDefaultCloseChecklist(),
    weeklyItems: [],
    weeklyOpening: '0',
    inflowMultiplier: '1',
    outflowMultiplier: '1',
  };
}

function loadSavedDraft(): PersistedDraftState {
  if (typeof window === 'undefined') return createInitialState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createInitialState();
    const parsed = JSON.parse(raw) as Partial<PersistedDraftState>;
    return {
      period: typeof parsed.period === 'string' && /^20\d\d-(0[1-9]|1[012])$/.test(parsed.period)
        ? parsed.period
        : currentMonthIso(),
      rows: Array.isArray(parsed.rows) ? parsed.rows : [],
      closeItems: Array.isArray(parsed.closeItems) && parsed.closeItems.length > 0
        ? parsed.closeItems
        : createDefaultCloseChecklist(),
      weeklyItems: Array.isArray(parsed.weeklyItems) ? parsed.weeklyItems : [],
      weeklyOpening: typeof parsed.weeklyOpening === 'string' ? parsed.weeklyOpening : '0',
      inflowMultiplier: typeof parsed.inflowMultiplier === 'string' ? parsed.inflowMultiplier : '1',
      outflowMultiplier: typeof parsed.outflowMultiplier === 'string' ? parsed.outflowMultiplier : '1',
    };
  } catch {
    return createInitialState();
  }
}

export function FinancePlanningSuite() {
  const { profile } = useAuth();
  const [subTab, setSubTab] = useState<PlanningSubTab>('assets');
  const [state, setState] = useState<PersistedDraftState>(loadSavedDraft);
  const [horizon, setHorizon] = useState<ForecastHorizon>('12_months');
  const [coaCodes, setCoaCodes] = useState<Array<{ code: string; name: string }>>([]);
  const [glCashLoading, setGlCashLoading] = useState(false);
  const [glCashError, setGlCashError] = useState<string | null>(null);
  const [lastGlCashNote, setLastGlCashNote] = useState<string | null>(null);

  // Add row form state
  const [formKind, setFormKind] = useState<PlanningKind>('Asset');
  const [formRef, setFormRef] = useState('');
  const [formStartMonth, setFormStartMonth] = useState(state.period);
  const [formAmount, setFormAmount] = useState('');
  const [formLife, setFormLife] = useState('12');
  const [formResidual, setFormResidual] = useState('0');
  const [formDebit, setFormDebit] = useState('');
  const [formCredit, setFormCredit] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Asset disposal calculator state
  const [disposalRef, setDisposalRef] = useState('');
  const [disposalCost, setDisposalCost] = useState('');
  const [disposalAccumDep, setDisposalAccumDep] = useState('');
  const [disposalProceeds, setDisposalProceeds] = useState('');
  const [disposalDate, setDisposalDate] = useState(() => `${currentMonthIso()}-01`);

  // Accrual match helper state
  const [matchRef, setMatchRef] = useState('');
  const [matchAccrued, setMatchAccrued] = useState('');
  const [matchActual, setMatchActual] = useState('');

  // Weekly cash item form state
  const [wkIndex, setWkIndex] = useState('1');
  const [wkKind, setWkKind] = useState<'Cash in' | 'Cash out'>('Cash in');
  const [wkLabel, setWkLabel] = useState('');
  const [wkAmount, setWkAmount] = useState('');

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage quota issues in restricted browsers
    }
  }, [state]);

  useEffect(() => {
    let active = true;
    supabase
      .from('chart_of_accounts')
      .select('code, name')
      .eq('is_active', true)
      .order('code', { ascending: true })
      .then(({ data }) => {
        if (active && Array.isArray(data)) {
          setCoaCodes(data.map((r) => ({ code: String(r.code), name: String(r.name) })));
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const syncDefaultKindForTab = (tab: PlanningSubTab) => {
    setSubTab(tab);
    setFormError(null);
    if (tab === 'assets') setFormKind('Asset');
    else if (tab === 'prepaids_accruals') setFormKind('Prepaid');
    else if (tab === 'budget') setFormKind('Budget');
    else if (tab === 'forecast') setFormKind('Cash in');
  };

  const calculation = useMemo(() => {
    try {
      const inflowMult = Number(state.inflowMultiplier || '1');
      const outflowMult = Number(state.outflowMultiplier || '1');
      const result = calculateFinancePlan(state.rows, state.period, {
        inflowMultiplier: inflowMult,
        outflowMultiplier: outflowMult,
        forecastMonths: 12,
      });
      return { result, error: null as string | null };
    } catch (err) {
      return {
        result: null,
        error: err instanceof Error ? err.message : 'Unable to compute planning schedule',
      };
    }
  }, [state.rows, state.period, state.inflowMultiplier, state.outflowMultiplier]);

  const weeklyForecast = useMemo(() => {
    try {
      const rows = calculate13WeekCashForecast(
        state.weeklyOpening || '0',
        state.weeklyItems.map((w) => ({
          weekIndex: w.weekIndex,
          kind: w.kind,
          amount: w.amount,
        })),
        {
          inflowMultiplier: Number(state.inflowMultiplier || '1'),
          outflowMultiplier: Number(state.outflowMultiplier || '1'),
        },
      );
      return { rows, error: null as string | null };
    } catch (err) {
      return {
        rows: [],
        error: err instanceof Error ? err.message : 'Unable to compute 13-week forecast',
      };
    }
  }, [state.weeklyOpening, state.weeklyItems, state.inflowMultiplier, state.outflowMultiplier]);

  const disposalPreview = useMemo(() => {
    if (!disposalRef.trim() || !disposalCost.trim()) return { data: null, error: null as string | null };
    try {
      const data = calculateAssetDisposal({
        reference: disposalRef.trim(),
        cost: disposalCost.trim(),
        accumulatedDepreciation: disposalAccumDep.trim() || '0',
        proceeds: disposalProceeds.trim() || '0',
        disposalDate,
        assetAccount: 'Fixed Asset Account',
        accumulatedDepAccount: 'Accumulated Depreciation',
        proceedsAccount: 'Cash / Bank',
        gainLossAccount: 'Gain/Loss on Disposal',
      });
      return { data, error: null as string | null };
    } catch (err) {
      return { data: null, error: err instanceof Error ? err.message : 'Invalid disposal input' };
    }
  }, [disposalRef, disposalCost, disposalAccumDep, disposalProceeds, disposalDate]);

  const accrualMatchPreview = useMemo(() => {
    if (!matchRef.trim() || !matchAccrued.trim()) return { data: null, error: null as string | null };
    try {
      const data = matchAccrualToInvoice(
        matchRef.trim(),
        state.period,
        matchAccrued.trim(),
        matchActual.trim() || null,
      );
      return { data, error: null as string | null };
    } catch (err) {
      return { data: null, error: err instanceof Error ? err.message : 'Invalid accrual match input' };
    }
  }, [matchRef, matchAccrued, matchActual, state.period]);

  const closeSummary = useMemo(() => evaluateCloseChecklist(state.closeItems), [state.closeItems]);

  const handleAddRow = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const candidate: PlanningInputRow = {
      kind: formKind,
      reference: formRef.trim(),
      startMonth: formStartMonth,
      amount: formAmount.trim(),
      lifeMonths: ['Asset', 'Prepaid'].includes(formKind) ? Number(formLife || '1') : 1,
      residualAmount: formKind === 'Asset' ? (formResidual.trim() || '0') : '0',
      debitAccount: ['Asset', 'Prepaid', 'Accrual'].includes(formKind) ? formDebit.trim() : '',
      creditAccount: ['Asset', 'Prepaid', 'Accrual'].includes(formKind) ? formCredit.trim() : '',
      description: formDesc.trim(),
    };
    try {
      // Validate candidate together with existing rows before accepting
      calculateFinancePlan([...state.rows, candidate], state.period, {
        inflowMultiplier: Number(state.inflowMultiplier || '1'),
        outflowMultiplier: Number(state.outflowMultiplier || '1'),
      });
      setState((prev) => ({
        ...prev,
        rows: [...prev.rows, { ...candidate, id: makeId('row') }],
      }));
      setFormRef('');
      setFormAmount('');
      setFormDesc('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Invalid input row');
    }
  };

  const handleDeleteRow = (id: string) => {
    setState((prev) => ({ ...prev, rows: prev.rows.filter((r) => r.id !== id) }));
  };

  const handleLoadLiveOpeningCash = useCallback(async () => {
    setGlCashLoading(true);
    setGlCashError(null);
    setLastGlCashNote(null);
    try {
      const todayIso = new Date().toISOString().slice(0, 10);
      let total = 0;
      let from = 0;
      const pageSize = 1000;
      while (true) {
        const { data, error } = await supabase
          .from('journal_entry_lines')
          .select('id, debit, credit, journal_entries!inner(entry_date, is_posted, is_reversed, is_cancelled), chart_of_accounts!inner(code)')
          .or('code.like.111%,code.like.110%', { foreignTable: 'chart_of_accounts' })
          .lte('journal_entries.entry_date', todayIso)
          .eq('journal_entries.is_posted', true)
          .eq('journal_entries.is_reversed', false)
          .eq('journal_entries.is_cancelled', false)
          .order('id', { ascending: true })
          .range(from, from + pageSize - 1);
        if (error) throw error;
        const chunk = (data ?? []) as Array<{ debit?: number; credit?: number; chart_of_accounts?: { code?: string } | Array<{ code?: string }> }>;
        for (const r of chunk) {
          const coa = Array.isArray(r.chart_of_accounts) ? r.chart_of_accounts[0] : r.chart_of_accounts;
          if (!isCashAccountCode(coa?.code)) continue;
          total += Number(r.debit ?? 0) - Number(r.credit ?? 0);
        }
        if (chunk.length < pageSize) break;
        from += pageSize;
      }
      const rounded = (Math.round(total * 100) / 100).toFixed(2);
      setState((prev) => {
        const filtered = prev.rows.filter(
          (r) => !(r.kind === 'Opening cash' && r.startMonth === prev.period),
        );
        return {
          ...prev,
          weeklyOpening: rounded,
          rows: [
            ...filtered,
            {
              id: makeId('open'),
              kind: 'Opening cash',
              reference: 'GL-CASH-SNAPSHOT',
              startMonth: prev.period,
              amount: rounded,
              lifeMonths: 1,
              residualAmount: '0',
              description: `Read-only GL cash snapshot as of ${todayIso}`,
            },
          ],
        };
      });
      setLastGlCashNote(`Loaded read-only GL cash balance (${rounded} IDR) as of ${todayIso}. Zero GL records modified.`);
    } catch (err) {
      setGlCashError(err instanceof Error ? err.message : 'Failed to load current GL cash balance');
    } finally {
      setGlCashLoading(false);
    }
  }, []);

  const handleUpdateCloseItem = (id: string, patch: Partial<MonthEndCloseItem>) => {
    setState((prev) => ({
      ...prev,
      closeItems: prev.closeItems.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }));
  };

  const handleSignOffCloseItem = (id: string) => {
    const reviewerName = profile?.full_name || profile?.email || 'Reviewer';
    setState((prev) => ({
      ...prev,
      closeItems: prev.closeItems.map((item) =>
        item.id === id
          ? {
              ...item,
              status: 'signed_off',
              reviewer: reviewerName,
              signedOffAt: new Date().toISOString(),
              signedOffSourceVersion: item.sourceVersion,
            }
          : item,
      ),
    }));
  };

  const handleExportExcel = () => {
    const res = calculation.result;
    if (!res) return;
    const wb = XLSX.utils.book_new();
    const coverRows = [
      ['Report', 'Avira ERP — Finance Planning & Close Schedules (Draft Only)'],
      ['Base Period', state.period],
      ['Generated At (UTC)', new Date().toISOString()],
      ['Posting Status', 'DRAFT / REVIEW ONLY — No Automatic GL Posting'],
      ['Persistence Note', 'Local draft workspace; DB persistence pending owner approval of 20261230_finance_planning_modules.sql'],
      ['Draft Journal Lines', res.drafts.length],
      ['Budget Lines', res.budget.length],
      ['12-Month Forecast Rows', res.cashForecast.length],
      ['Close Checklist Signed Off', `${closeSummary.signedOff} / ${closeSummary.total}`],
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(coverRows), 'Cover Sheet');

    const draftSheet = [
      ['Period', 'Reference', 'Entry Type', 'Debit Account', 'Credit Account', 'Amount (IDR)', 'Draft Only'],
      ...res.drafts.map((d) => [d.period, d.reference, d.entryType, d.debitAccount, d.creditAccount, d.amountCents / 100, 'YES']),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(draftSheet), 'Draft Entries');

    const budgetSheet = [
      ['Reference', 'Period', 'Budget (IDR)', 'Actual (IDR)', 'Variance (IDR)', 'Variance %'],
      ...res.budget.map((b) => [
        b.reference,
        b.period,
        b.budgetCents !== null ? b.budgetCents / 100 : null,
        b.actualCents !== null ? b.actualCents / 100 : null,
        b.varianceCents !== null ? b.varianceCents / 100 : null,
        b.variancePct,
      ]),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(budgetSheet), 'Budget vs Actual');

    const ytdSheet = [
      ['Reference', 'YTD Budget (IDR)', 'YTD Actual (IDR)', 'YTD Variance (IDR)', 'YTD Variance %', 'Budget Months', 'Actual Months'],
      ...res.budgetYtd.map((b) => [
        b.reference,
        b.ytdBudgetCents !== null ? b.ytdBudgetCents / 100 : null,
        b.ytdActualCents !== null ? b.ytdActualCents / 100 : null,
        b.ytdVarianceCents !== null ? b.ytdVarianceCents / 100 : null,
        b.ytdVariancePct,
        b.monthsWithBudget,
        b.monthsWithActual,
      ]),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(ytdSheet), 'Budget YTD');

    const cashSheet = [
      ['Period', 'Opening Cash (IDR)', 'Cash In (IDR)', 'Cash Out (IDR)', 'Net Movement (IDR)', 'Closing Cash (IDR)'],
      ...res.cashForecast.map((c) => [
        c.period,
        c.openingCents / 100,
        c.inflowCents / 100,
        c.outflowCents / 100,
        c.netCents / 100,
        c.closingCents / 100,
      ]),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(cashSheet), 'Cash Forecast 12M');

    const closeSheet = [
      ['Step', 'Category', 'Title', 'Status', 'Evidence Ref', 'Reviewer', 'Signed Off At', 'Source Version'],
      ...closeSummary.items.map((i) => [
        i.stepOrder,
        i.category,
        i.title,
        i.status,
        i.evidenceRef,
        i.reviewer,
        i.signedOffAt ?? '',
        i.sourceVersion,
      ]),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(closeSheet), 'Close Checklist');

    XLSX.writeFile(wb, `Avira_Finance_Planning_${state.period}.xlsx`);
  };

  const handleExportCsv = () => {
    const res = calculation.result;
    if (!res) return;
    const csv = formatCsvRows([
      ['Period', 'Reference', 'Type', 'Debit', 'Credit', 'Amount'],
      ...res.drafts.map((d) => [d.period, d.reference, d.entryType, d.debitAccount, d.creditAccount, formatCents(d.amountCents)]),
    ]);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Avira_Planning_Drafts_${state.period}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const draftsForTab = (calculation.result?.drafts ?? []).filter((d) =>
    subTab === 'assets' ? d.entryType === 'Asset' : d.entryType !== 'Asset',
  );

  const tabs: Array<{ id: PlanningSubTab; label: string; icon: typeof TrendingUp }> = [
    { id: 'assets', label: 'Fixed Assets', icon: ClipboardCheck },
    { id: 'prepaids_accruals', label: 'Prepaids & Accruals', icon: CalendarCheck2 },
    { id: 'budget', label: 'Budget vs Actual', icon: TrendingUp },
    { id: 'forecast', label: 'Cash Forecast', icon: FileSpreadsheet },
    { id: 'close', label: 'Month-End Close', icon: CheckCircle2 },
  ];

  return (
    <div className="space-y-3 min-w-0">
      {/* Header strip */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 bg-white border border-gray-200 rounded-lg px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-sm sm:text-base font-semibold text-gray-900">
              Planning & Period-Close Workspace
            </h1>
            <FinanceBadge status="draft">Draft / Review Only</FinanceBadge>
          </div>
          <p className="text-[11px] text-gray-500 mt-0.5">
            Native schedules for Fixed Assets, Prepaids, Accruals, Budget vs Actual, Rolling Cash Forecast, and Month-End Close. Zero automatic GL posting or period locking.
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          <label className="flex items-center gap-1 text-[11px] text-gray-600">
            <span>Period</span>
            <input
              type="month"
              value={state.period}
              onChange={(e) => {
                if (/^20\d\d-(0[1-9]|1[012])$/.test(e.target.value)) {
                  setState((prev) => ({ ...prev, period: e.target.value }));
                  setFormStartMonth(e.target.value);
                }
              }}
              className="border border-gray-300 rounded px-2 py-1 text-xs bg-white"
            />
          </label>
          <FinanceButton onClick={handleExportCsv} disabled={!calculation.result} className="inline-flex items-center gap-1">
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </FinanceButton>
          <FinanceButton variant="primary" onClick={handleExportExcel} disabled={!calculation.result} className="inline-flex items-center gap-1">
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel</span>
          </FinanceButton>
        </div>
      </div>

      {/* Explicit draft-only notice */}
      <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-[11px] text-amber-900">
        <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <strong>Configurable Draft Engine:</strong> All entries generated here are review-only schedules stored locally in your browser until the owner approves{' '}
          <code className="bg-amber-100 px-1 rounded">supabase/proposals/20261230_finance_planning_modules.sql</code>.
          Historical GL journals, accounting periods, and certified reports are never modified automatically.
        </div>
      </div>

      {calculation.error && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{calculation.error}</span>
        </div>
      )}

      {/* Sub-navigation tabs */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-gray-200 pb-0.5">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => syncDefaultKindForTab(t.id)}
              className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-t border-b-2 transition-colors ${
                active
                  ? 'border-blue-600 text-blue-700 bg-blue-50/70'
                  : 'border-transparent text-gray-600 hover:text-gray-900 hover:bg-gray-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Shared data entry form for tabs 1–4 */}
      {subTab !== 'close' && (
        <form onSubmit={handleAddRow} className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h2 className="text-xs font-semibold text-gray-800">Add Planning Schedule Item</h2>
            <span className="text-[11px] text-gray-500">Enter IDR without thousand separators (up to 2 decimals)</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <div>
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Type</label>
              <select
                value={formKind}
                onChange={(e) => setFormKind(e.target.value as PlanningKind)}
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
              >
                {PLANNING_KINDS.map((k) => (
                  <option key={k} value={k}>{k}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Reference</label>
              <input
                type="text"
                required
                placeholder="e.g. FA-LAPTOP-01 / RENT-2026"
                value={formRef}
                onChange={(e) => setFormRef(e.target.value)}
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
              />
            </div>
            <div>
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Start / Target Month</label>
              <input
                type="month"
                required
                value={formStartMonth}
                onChange={(e) => setFormStartMonth(e.target.value)}
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
              />
            </div>
            <div>
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Amount (IDR)</label>
              <input
                type="text"
                required
                placeholder="e.g. 24000000.00"
                value={formAmount}
                onChange={(e) => setFormAmount(e.target.value)}
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
              />
            </div>

            {['Asset', 'Prepaid'].includes(formKind) && (
              <div>
                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Useful Life / Months (1–600)</label>
                <input
                  type="number"
                  min={1}
                  max={600}
                  value={formLife}
                  onChange={(e) => setFormLife(e.target.value)}
                  className="w-full border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
                />
              </div>
            )}

            {formKind === 'Asset' && (
              <div>
                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Residual Value (IDR)</label>
                <input
                  type="text"
                  value={formResidual}
                  onChange={(e) => setFormResidual(e.target.value)}
                  className="w-full border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
                />
              </div>
            )}

            {['Asset', 'Prepaid', 'Accrual'].includes(formKind) && (
              <>
                <div>
                  <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Debit Account</label>
                  <input
                    list="planning-coa-codes"
                    required
                    placeholder="e.g. 6150"
                    value={formDebit}
                    onChange={(e) => setFormDebit(e.target.value)}
                    className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Credit Account</label>
                  <input
                    list="planning-coa-codes"
                    required
                    placeholder="e.g. 1290"
                    value={formCredit}
                    onChange={(e) => setFormCredit(e.target.value)}
                    className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
                  />
                </div>
              </>
            )}

            <div className="sm:col-span-2 lg:col-span-3">
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Notes / Policy Basis (Optional)</label>
              <input
                type="text"
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder="Straight-line policy, contract ref, or forecast assumption"
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
              />
            </div>
            <div className="flex items-end">
              <FinanceButton type="submit" variant="primary" className="w-full inline-flex items-center justify-center gap-1">
                <Plus className="w-3.5 h-3.5" />
                <span>Add Draft Item</span>
              </FinanceButton>
            </div>
          </div>
          {formError && <p className="text-xs text-red-600">{formError}</p>}
          <datalist id="planning-coa-codes">
            {coaCodes.map((c) => (
              <option key={c.code} value={c.code}>{`${c.code} — ${c.name}`}</option>
            ))}
          </datalist>
        </form>
      )}

      {/* TAB 1: Fixed Assets */}
      {subTab === 'assets' && (
        <div className="space-y-3">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
              <h3 className="text-xs font-semibold text-gray-800">Draft Monthly Depreciation Schedule</h3>
              <span className="text-[11px] text-gray-500">Loans (1310) &amp; cash/inventory prefixes blocked automatically</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                  <tr>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Period</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Reference</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Debit Account</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Credit Account</th>
                    <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Charge (IDR)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {draftsForTab.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                        No fixed asset depreciation drafts yet. Add an Asset item above to generate its monthly roll-forward.
                      </td>
                    </tr>
                  ) : (
                    draftsForTab.slice(0, 120).map((d, idx) => (
                      <tr key={`${d.period}-${d.reference}-${idx}`} className="hover:bg-gray-50">
                        <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{d.period}</td>
                        <td className="px-2.5 py-1.5 font-medium text-gray-800 whitespace-nowrap">{d.reference}</td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap">{d.debitAccount}</td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap">{d.creditAccount}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(d.amountCents)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Disposal Gain/Loss Calculator */}
          <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
            <h3 className="text-xs font-semibold text-gray-800">Asset Disposal Gain / Loss Draft Calculator</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
              <input
                type="text"
                placeholder="Asset Ref"
                value={disposalRef}
                onChange={(e) => setDisposalRef(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs"
              />
              <input
                type="text"
                placeholder="Original Cost"
                value={disposalCost}
                onChange={(e) => setDisposalCost(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
              />
              <input
                type="text"
                placeholder="Accumulated Dep."
                value={disposalAccumDep}
                onChange={(e) => setDisposalAccumDep(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
              />
              <input
                type="text"
                placeholder="Sale Proceeds"
                value={disposalProceeds}
                onChange={(e) => setDisposalProceeds(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
              />
              <input
                type="date"
                value={disposalDate}
                onChange={(e) => setDisposalDate(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs"
              />
            </div>
            {disposalPreview.error && <p className="text-xs text-red-600">{disposalPreview.error}</p>}
            {disposalPreview.data && (
              <div className="text-xs bg-gray-50 border border-gray-200 rounded p-2 flex flex-wrap gap-4 tabular-nums">
                <span>Carrying Amount: <strong>{formatIdrDisplay(disposalPreview.data.carryingAmountCents)}</strong></span>
                <span>
                  Disposal Result ({disposalPreview.data.gainLossLabel}):{' '}
                  <strong className={disposalPreview.data.gainLossCents >= 0 ? 'text-green-700' : 'text-red-700'}>
                    {formatIdrDisplay(disposalPreview.data.gainLossCents)}
                  </strong>
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: Prepaids & Accruals */}
      {subTab === 'prepaids_accruals' && (
        <div className="space-y-3">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 border-b border-gray-200">
              <h3 className="text-xs font-semibold text-gray-800">Draft Prepaid Amortization &amp; Accrual / Reversal Entries</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                  <tr>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Period</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Type</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Reference</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Debit</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Credit</th>
                    <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Amount (IDR)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {draftsForTab.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-gray-500">
                        Add a Prepaid or Accrual item above to generate monthly amortization or reversing drafts.
                      </td>
                    </tr>
                  ) : (
                    draftsForTab.slice(0, 120).map((d, idx) => (
                      <tr key={`${d.period}-${d.reference}-${d.entryType}-${idx}`} className="hover:bg-gray-50">
                        <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{d.period}</td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap">
                          <FinanceBadge status={d.entryType === 'Reversal' ? 'reversed' : 'draft'}>
                            {d.entryType}
                          </FinanceBadge>
                        </td>
                        <td className="px-2.5 py-1.5 font-medium text-gray-800 whitespace-nowrap">{d.reference}</td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap">{d.debitAccount}</td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap">{d.creditAccount}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(d.amountCents)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
            <h3 className="text-xs font-semibold text-gray-800">Accrual vs Actual Supplier Invoice Match Check</h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                placeholder="Accrual Ref"
                value={matchRef}
                onChange={(e) => setMatchRef(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs"
              />
              <input
                type="text"
                placeholder="Accrued Amount (IDR)"
                value={matchAccrued}
                onChange={(e) => setMatchAccrued(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
              />
              <input
                type="text"
                placeholder="Actual Invoice Amount (optional)"
                value={matchActual}
                onChange={(e) => setMatchActual(e.target.value)}
                className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
              />
            </div>
            {accrualMatchPreview.error && <p className="text-xs text-red-600">{accrualMatchPreview.error}</p>}
            {accrualMatchPreview.data && (
              <div className="text-xs bg-gray-50 border border-gray-200 rounded p-2 flex flex-wrap gap-4 tabular-nums">
                <span>Status: <strong>{accrualMatchPreview.data.status.replace('_', ' ')}</strong></span>
                <span>Accrued: <strong>{formatIdrDisplay(accrualMatchPreview.data.accruedCents)}</strong></span>
                <span>Actual: <strong>{formatIdrDisplay(accrualMatchPreview.data.actualInvoiceCents)}</strong></span>
                <span>Variance: <strong>{formatIdrDisplay(accrualMatchPreview.data.varianceCents)}</strong></span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: Budget vs Actual */}
      {subTab === 'budget' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 border-b border-gray-200">
              <h3 className="text-xs font-semibold text-gray-800">Monthly Budget vs Actual ({state.period})</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                  <tr>
                    <th className="text-left px-2.5 py-1.5 font-medium">Reference</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">Budget</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">Actual</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">Variance</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">%</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {(calculation.result?.budget ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                        No budget/actual items for {state.period}. Missing actuals remain &ldquo;—&rdquo; (never zero).
                      </td>
                    </tr>
                  ) : (
                    (calculation.result?.budget ?? []).map((b) => (
                      <tr key={b.reference} className="hover:bg-gray-50">
                        <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{b.reference}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.budgetCents)}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.actualCents)}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.varianceCents)}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">
                          {b.variancePct === null ? '—' : `${b.variancePct.toFixed(1)}%`}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 border-b border-gray-200">
              <h3 className="text-xs font-semibold text-gray-800">YTD Budget vs Actual ({state.period.slice(0, 4)})</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                  <tr>
                    <th className="text-left px-2.5 py-1.5 font-medium">Reference</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">YTD Budget</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">YTD Actual</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">Variance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {(calculation.result?.budgetYtd ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-3 py-6 text-center text-gray-500">
                        No YTD items recorded for {state.period.slice(0, 4)}.
                      </td>
                    </tr>
                  ) : (
                    (calculation.result?.budgetYtd ?? []).map((b) => (
                      <tr key={b.reference} className="hover:bg-gray-50">
                        <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{b.reference}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.ytdBudgetCents)}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.ytdActualCents)}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.ytdVarianceCents)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: Rolling Cash Forecast */}
      {subTab === 'forecast' && (
        <div className="space-y-3">
          <div className="bg-white border border-gray-200 rounded-lg p-3 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
                <button
                  type="button"
                  onClick={() => setHorizon('12_months')}
                  className={`px-2.5 py-1 ${horizon === '12_months' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'}`}
                >
                  12 Months
                </button>
                <button
                  type="button"
                  onClick={() => setHorizon('13_weeks')}
                  className={`px-2.5 py-1 ${horizon === '13_weeks' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'}`}
                >
                  13 Weeks
                </button>
              </div>
              <label className="flex items-center gap-1 text-[11px] text-gray-600">
                <span>Inflow ×</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  value={state.inflowMultiplier}
                  onChange={(e) => setState((prev) => ({ ...prev, inflowMultiplier: e.target.value }))}
                  className="w-16 border border-gray-300 rounded px-1.5 py-1 text-xs tabular-nums"
                />
              </label>
              <label className="flex items-center gap-1 text-[11px] text-gray-600">
                <span>Outflow ×</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  value={state.outflowMultiplier}
                  onChange={(e) => setState((prev) => ({ ...prev, outflowMultiplier: e.target.value }))}
                  className="w-16 border border-gray-300 rounded px-1.5 py-1 text-xs tabular-nums"
                />
              </label>
            </div>
            <FinanceButton
              onClick={handleLoadLiveOpeningCash}
              disabled={glCashLoading}
              className="inline-flex items-center gap-1 shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${glCashLoading ? 'animate-spin' : ''}`} />
              <span>Load GL Cash (Read-Only)</span>
            </FinanceButton>
          </div>

          {lastGlCashNote && (
            <div className="text-xs text-green-700 bg-green-50 border border-green-200 rounded px-3 py-1.5">{lastGlCashNote}</div>
          )}
          {glCashError && (
            <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-1.5">{glCashError}</div>
          )}

          {horizon === '12_months' ? (
            <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-gray-800">12-Month Rolling Cash Forecast (Planning Only)</h3>
                <span className="text-[11px] text-gray-500">Separate from actual PSAK 207 Cash Flow Statement</span>
              </div>
              {calculation.result?.missingOpeningCash ? (
                <div className="px-3 py-6 text-center text-xs text-amber-700">
                  No <strong>Opening cash</strong> entry defined for {state.period}. Add an Opening cash row or click &ldquo;Load GL Cash (Read-Only)&rdquo;.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                      <tr>
                        <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Month</th>
                        <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Opening</th>
                        <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Cash In</th>
                        <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Cash Out</th>
                        <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Net</th>
                        <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Closing</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {(calculation.result?.cashForecast ?? []).map((row) => (
                        <tr key={row.period} className="hover:bg-gray-50">
                          <td className="px-2.5 py-1.5 tabular-nums font-medium whitespace-nowrap">{row.period}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(row.openingCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-green-700 whitespace-nowrap">{formatIdrDisplay(row.inflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-red-700 whitespace-nowrap">{formatIdrDisplay(row.outflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(row.netCents)}</td>
                          <td className={`px-2.5 py-1.5 text-right tabular-nums font-semibold whitespace-nowrap ${row.closingCents < 0 ? 'text-red-700' : 'text-gray-900'}`}>
                            {formatIdrDisplay(row.closingCents)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="bg-white border border-gray-200 rounded-lg p-3 grid grid-cols-1 sm:grid-cols-5 gap-2">
                <input
                  type="text"
                  placeholder="Opening Balance (IDR)"
                  value={state.weeklyOpening}
                  onChange={(e) => setState((prev) => ({ ...prev, weeklyOpening: e.target.value }))}
                  className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
                />
                <select
                  value={wkIndex}
                  onChange={(e) => setWkIndex(e.target.value)}
                  className="border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                >
                  {Array.from({ length: 13 }, (_, i) => (
                    <option key={i + 1} value={String(i + 1)}>{`Week ${i + 1}`}</option>
                  ))}
                </select>
                <select
                  value={wkKind}
                  onChange={(e) => setWkKind(e.target.value as 'Cash in' | 'Cash out')}
                  className="border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                >
                  <option value="Cash in">Cash in</option>
                  <option value="Cash out">Cash out</option>
                </select>
                <input
                  type="text"
                  placeholder="Amount (IDR)"
                  value={wkAmount}
                  onChange={(e) => setWkAmount(e.target.value)}
                  className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums"
                />
                <FinanceButton
                  variant="primary"
                  onClick={() => {
                    if (!wkAmount.trim()) return;
                    setState((prev) => ({
                      ...prev,
                      weeklyItems: [
                        ...prev.weeklyItems,
                        {
                          id: makeId('wk'),
                          weekIndex: Number(wkIndex),
                          kind: wkKind,
                          label: wkLabel.trim() || wkKind,
                          amount: wkAmount.trim(),
                        },
                      ],
                    }));
                    setWkAmount('');
                    setWkLabel('');
                  }}
                >
                  Add Week Line
                </FinanceButton>
              </div>
              {weeklyForecast.error && <p className="text-xs text-red-600">{weeklyForecast.error}</p>}
              <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                      <tr>
                        <th className="text-left px-2.5 py-1.5 font-medium">Week</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Opening</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Inflow</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Outflow</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Closing</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {weeklyForecast.rows.map((w) => (
                        <tr key={w.period} className="hover:bg-gray-50">
                          <td className="px-2.5 py-1.5 font-medium tabular-nums">{w.period}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums">{formatIdrDisplay(w.openingCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-green-700">{formatIdrDisplay(w.inflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-red-700">{formatIdrDisplay(w.outflowCents)}</td>
                          <td className={`px-2.5 py-1.5 text-right tabular-nums font-semibold ${w.closingCents < 0 ? 'text-red-700' : 'text-gray-900'}`}>
                            {formatIdrDisplay(w.closingCents)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: Month-End Close Checklist */}
      {subTab === 'close' && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-xs font-semibold text-gray-800">Month-End Close Sign-Off Checklist ({state.period})</h3>
              <p className="text-[11px] text-gray-500">
                Sign-offs invalidate automatically if source version changes. Never auto-locks accounting periods.
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <FinanceBadge status={closeSummary.readyForOwnerReview ? 'approved' : 'pending'}>
                {closeSummary.signedOff} / {closeSummary.total} Signed Off
              </FinanceBadge>
              {closeSummary.invalidated > 0 && (
                <FinanceBadge status="rejected">{closeSummary.invalidated} Invalidated</FinanceBadge>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr>
                  <th className="text-left px-2.5 py-1.5 font-medium">#</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Step</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Status</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Evidence Ref</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Reviewer</th>
                  <th className="text-right px-2.5 py-1.5 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {closeSummary.items.map((item) => (
                  <tr key={item.id} className="hover:bg-gray-50">
                    <td className="px-2.5 py-1.5 tabular-nums">{item.stepOrder}</td>
                    <td className="px-2.5 py-1.5 min-w-[200px]">
                      <div className="font-medium text-gray-800">{item.title}</div>
                      <div className="text-[10px] text-gray-500">{item.description}</div>
                    </td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      <FinanceBadge
                        status={
                          item.status === 'signed_off'
                            ? 'approved'
                            : item.status === 'invalidated'
                              ? 'rejected'
                              : 'pending'
                        }
                      >
                        {item.status.replace('_', ' ')}
                      </FinanceBadge>
                    </td>
                    <td className="px-2.5 py-1.5">
                      <input
                        type="text"
                        placeholder="Link / Doc ID"
                        value={item.evidenceRef}
                        onChange={(e) => handleUpdateCloseItem(item.id, { evidenceRef: e.target.value })}
                        className="w-full min-w-[120px] border border-gray-300 rounded px-1.5 py-1 text-[11px]"
                      />
                    </td>
                    <td className="px-2.5 py-1.5 text-[11px] whitespace-nowrap">
                      {item.reviewer || '—'}
                    </td>
                    <td className="px-2.5 py-1.5 text-right whitespace-nowrap space-x-1">
                      <FinanceButton
                        variant="success"
                        onClick={() => handleSignOffCloseItem(item.id)}
                        className="text-[11px] px-2 py-0.5"
                      >
                        Sign Off
                      </FinanceButton>
                      <FinanceButton
                        onClick={() => handleUpdateCloseItem(item.id, { sourceVersion: item.sourceVersion + 1 })}
                        className="text-[11px] px-2 py-0.5"
                        title="Invalidate existing sign-off after source data change"
                      >
                        Flag Change
                      </FinanceButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Entered Planning Rows Register */}
      {state.rows.length > 0 && subTab !== 'close' && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-800">All Entered Draft Items ({state.rows.length})</h3>
            <FinanceButton
              onClick={() => setState((prev) => ({ ...prev, rows: [] }))}
              className="text-[11px]"
            >
              Clear Drafts
            </FinanceButton>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr>
                  <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Type</th>
                  <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Reference</th>
                  <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Month</th>
                  <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Amount</th>
                  <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Months</th>
                  <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Remove</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {state.rows.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-2.5 py-1.5 whitespace-nowrap">{r.kind}</td>
                    <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{r.reference}</td>
                    <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{r.startMonth}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{r.amount}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{r.lifeMonths ?? 1}</td>
                    <td className="px-2.5 py-1.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleDeleteRow(r.id)}
                        className="text-red-600 hover:text-red-800 p-0.5"
                        aria-label={`Delete ${r.reference}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
