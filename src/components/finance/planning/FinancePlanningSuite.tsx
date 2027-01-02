import { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  AlertTriangle,
  CalendarCheck2,
  CheckCircle2,
  ClipboardCheck,
  Database,
  Download,
  FileSpreadsheet,
  History,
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
  type PlanningInputRow,
  type PlanningKind,
} from '../../../utils/financePlanningModels';
import {
  deletePlanningRow,
  fetchCloseSourceSignatures,
  fetchDynamicFundForecast,
  fetchGlActualsByAccount,
  fetchLiveCashForecastSources,
  insertPlanningRow,
  isPlanningSchemaMissingError,
  loadAllPlanningData,
  signatureForCloseStep,
  upsertCloseItemWithConcurrency,
  type CloseSourceSignatures,
  type DynamicFundForecastReport,
  type GlAccountActual,
  type LiveCashForecastSources,
  type PersistedCloseItem,
  type PersistedPlanningRow,
  type PlanningAuditLogRow,
} from '../../../utils/financePlanningService';
import { isCashAccountCode } from '../../../utils/cashFlowModel';
import { FinanceBadge, FinanceButton } from '../FinanceUI';

type PlanningSubTab = 'assets' | 'prepaids_accruals' | 'budget' | 'forecast' | 'close';

function currentMonthIso(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function defaultPersistedClose(): PersistedCloseItem[] {
  return createDefaultCloseChecklist().map((i) => ({
    ...i,
    rowVersion: 1,
    signedOffSourceSignature: null,
    liveSourceSignature: null,
  }));
}

function fmtIdrNum(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return '—';
  const sign = val < 0 ? '-' : '';
  return `${sign}Rp ${Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function FinancePlanningSuite() {
  const { profile } = useAuth();
  const canWrite = profile?.role === 'admin' || profile?.role === 'accounts';

  const [subTab, setSubTab] = useState<PlanningSubTab>('assets');
  const [period, setPeriod] = useState<string>(currentMonthIso);
  const [rows, setRows] = useState<PersistedPlanningRow[]>([]);
  const [closeItems, setCloseItems] = useState<PersistedCloseItem[]>(defaultPersistedClose);
  const [auditLogs, setAuditLogs] = useState<PlanningAuditLogRow[]>([]);
  const [showAudit, setShowAudit] = useState(false);

  const [loadingDb, setLoadingDb] = useState(true);
  const [schemaPending, setSchemaPending] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Dynamic live ERP feeds (read-only)
  const [glActuals, setGlActuals] = useState<GlAccountActual[]>([]);
  const [glActualsLoading, setGlActualsLoading] = useState(false);
  const [glActualsError, setGlActualsError] = useState<string | null>(null);
  const [liveCash, setLiveCash] = useState<LiveCashForecastSources | null>(null);
  const [fundForecast, setFundForecast] = useState<DynamicFundForecastReport | null>(null);
  const [liveCashLoading, setLiveCashLoading] = useState(false);
  const [liveCashError, setLiveCashError] = useState<string | null>(null);
  const [liveSigs, setLiveSigs] = useState<CloseSourceSignatures | null>(null);

  const [forecastViewMode, setForecastViewMode] = useState<'7_90_days' | '12_months' | '13_weeks'>('7_90_days');
  const [horizon, setHorizon] = useState<ForecastHorizon>('12_months');
  const [inflowMultiplier, setInflowMultiplier] = useState('1');
  const [outflowMultiplier, setOutflowMultiplier] = useState('1');
  const [coaCodes, setCoaCodes] = useState<Array<{ code: string; name: string }>>([]);
  const [glCashLoading, setGlCashLoading] = useState(false);
  const [glCashError, setGlCashError] = useState<string | null>(null);
  const [lastGlCashNote, setLastGlCashNote] = useState<string | null>(null);

  // Add row form state
  const [formKind, setFormKind] = useState<PlanningKind>('Asset');
  const [formRef, setFormRef] = useState('');
  const [formStartMonth, setFormStartMonth] = useState(period);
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

  // Weekly forecast input state
  const [weeklyOpening, setWeeklyOpening] = useState('0');
  const [weeklyItems, setWeeklyItems] = useState<
    Array<{ id: string; weekIndex: number; kind: 'Cash in' | 'Cash out'; label: string; amount: string }>
  >([]);
  const [wkIndex, setWkIndex] = useState('1');
  const [wkKind, setWkKind] = useState<'Cash in' | 'Cash out'>('Cash in');
  const [wkAmount, setWkAmount] = useState('');

  const refreshPlanning = useCallback(async (targetPeriod: string) => {
    setLoadingDb(true);
    setDbError(null);
    setSchemaPending(false);
    try {
      const [dbData, sigs] = await Promise.all([
        loadAllPlanningData(targetPeriod),
        fetchCloseSourceSignatures(targetPeriod).catch(() => null),
      ]);
      setRows(dbData.rows);
      setAuditLogs(dbData.auditLogs);
      setLiveSigs(sigs);

      // Merge DB close items with default 7 steps and evaluate live signature invalidation
      const base = dbData.closeItems.length > 0 ? dbData.closeItems : defaultPersistedClose();
      setCloseItems(
        base.map((item) => {
          const liveSig = sigs ? signatureForCloseStep(item.stepOrder, sigs) : null;
          const invalidated =
            item.status === 'signed_off' &&
            item.signedOffSourceSignature !== null &&
            liveSig !== null &&
            item.signedOffSourceSignature !== liveSig;
          return {
            ...item,
            liveSourceSignature: liveSig,
            status: invalidated ? 'invalidated' : item.status,
          };
        }),
      );
    } catch (err) {
      if (isPlanningSchemaMissingError(err)) {
        setSchemaPending(true);
        setRows([]);
        setCloseItems(defaultPersistedClose());
        setAuditLogs([]);
        fetchCloseSourceSignatures(targetPeriod)
          .then((sigs) => setLiveSigs(sigs))
          .catch(() => setLiveSigs(null));
      } else {
        setDbError(err instanceof Error ? err.message : 'Failed to load planning records');
      }
    } finally {
      setLoadingDb(false);
    }
  }, []);

  const refreshGlActuals = useCallback(async (targetPeriod: string) => {
    setGlActualsLoading(true);
    setGlActualsError(null);
    try {
      const data = await fetchGlActualsByAccount(targetPeriod);
      setGlActuals(data);
    } catch (err) {
      setGlActualsError(err instanceof Error ? err.message : 'Failed to load active GL actuals');
    } finally {
      setGlActualsLoading(false);
    }
  }, []);

  const refreshLiveCash = useCallback(async () => {
    setLiveCashLoading(true);
    setLiveCashError(null);
    try {
      const [data, dynamicForecast] = await Promise.all([
        fetchLiveCashForecastSources(),
        fetchDynamicFundForecast(),
      ]);
      setLiveCash(data);
      setFundForecast(dynamicForecast);
    } catch (err) {
      setLiveCashError(err instanceof Error ? err.message : 'Failed to load live cash sources');
    } finally {
      setLiveCashLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshPlanning(period);
    refreshGlActuals(period);
    refreshLiveCash();
  }, [period, refreshPlanning, refreshGlActuals, refreshLiveCash]);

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

  // Merge active GL actuals dynamically into Budget vs Actual rows (zero fabricated zeros!)
  const combinedCalculationInput = useMemo<PlanningInputRow[]>(() => {
    const out: PlanningInputRow[] = [...rows];
    const seenBudgetRefs = new Set<string>();
    for (const r of rows) {
      if (r.kind === 'Budget' && r.debitAccount?.trim()) {
        seenBudgetRefs.add(`${r.debitAccount.trim()}|${r.reference.trim()}`);
      }
    }
    const glByCode = new Map(glActuals.map((g) => [g.accountCode, g]));
    for (const r of rows) {
      if (r.kind === 'Budget' && r.startMonth === period && r.debitAccount?.trim()) {
        const gl = glByCode.get(r.debitAccount.trim());
        if (gl) {
          out.push({
            kind: 'Actual',
            reference: r.reference,
            startMonth: period,
            amount: gl.monthAmountIdr.toFixed(2),
            lifeMonths: 1,
            residualAmount: '0',
          });
        }
      }
    }
    return out;
  }, [rows, glActuals, period]);

  const calculation = useMemo(() => {
    try {
      const inflowMult = Number(inflowMultiplier || '1');
      const outflowMult = Number(outflowMultiplier || '1');
      const result = calculateFinancePlan(combinedCalculationInput, period, {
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
  }, [combinedCalculationInput, period, inflowMultiplier, outflowMultiplier]);

  const weeklyForecast = useMemo(() => {
    try {
      const data = calculate13WeekCashForecast(
        weeklyOpening || '0',
        weeklyItems.map((w) => ({ weekIndex: w.weekIndex, kind: w.kind, amount: w.amount })),
        {
          inflowMultiplier: Number(inflowMultiplier || '1'),
          outflowMultiplier: Number(outflowMultiplier || '1'),
        },
      );
      return { rows: data, error: null as string | null };
    } catch (err) {
      return { rows: [], error: err instanceof Error ? err.message : 'Unable to compute 13-week forecast' };
    }
  }, [weeklyOpening, weeklyItems, inflowMultiplier, outflowMultiplier]);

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
        period,
        matchAccrued.trim(),
        matchActual.trim() || null,
      );
      return { data, error: null as string | null };
    } catch (err) {
      return { data: null, error: err instanceof Error ? err.message : 'Invalid accrual match input' };
    }
  }, [matchRef, matchAccrued, matchActual, period]);

  const closeSummary = useMemo(() => evaluateCloseChecklist(closeItems), [closeItems]);

  const syncDefaultKindForTab = (tab: PlanningSubTab) => {
    setSubTab(tab);
    setFormError(null);
    setSaveMessage(null);
    if (tab === 'assets') setFormKind('Asset');
    else if (tab === 'prepaids_accruals') setFormKind('Prepaid');
    else if (tab === 'budget') setFormKind('Budget');
    else if (tab === 'forecast') setFormKind('Cash in');
  };

  const handleAddRow = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSaveMessage(null);
    if (!canWrite) {
      setFormError('Read-only permission: only Admin or Accounts users can save planning records.');
      return;
    }
    if (schemaPending) {
      setFormError('Cannot save yet: apply supabase/proposals/20261230_finance_planning_modules.sql after owner approval.');
      return;
    }
    const candidate: PlanningInputRow = {
      kind: formKind,
      reference: formRef.trim(),
      startMonth: formStartMonth,
      amount: formAmount.trim(),
      lifeMonths: ['Asset', 'Prepaid'].includes(formKind) ? Number(formLife || '1') : 1,
      residualAmount: formKind === 'Asset' ? (formResidual.trim() || '0') : '0',
      debitAccount: ['Asset', 'Prepaid', 'Accrual', 'Budget'].includes(formKind) ? formDebit.trim() : '',
      creditAccount: ['Asset', 'Prepaid', 'Accrual'].includes(formKind) ? formCredit.trim() : '',
      description: formDesc.trim(),
    };
    try {
      calculateFinancePlan([...rows, candidate], period, {
        inflowMultiplier: Number(inflowMultiplier || '1'),
        outflowMultiplier: Number(outflowMultiplier || '1'),
      });
      setSaving(true);
      await insertPlanningRow(candidate);
      setFormRef('');
      setFormAmount('');
      setFormDesc('');
      setSaveMessage(`Saved "${candidate.reference}" to Supabase (draft-only, audited).`);
      await refreshPlanning(period);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRow = async (row: PersistedPlanningRow) => {
    setFormError(null);
    setSaveMessage(null);
    if (!canWrite) {
      setFormError('Read-only permission: cannot delete planning records.');
      return;
    }
    setSaving(true);
    try {
      await deletePlanningRow(row);
      setSaveMessage(`Deleted "${row.reference}" (audited).`);
      await refreshPlanning(period);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setSaving(false);
    }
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
      setWeeklyOpening(rounded);
      if (canWrite && !schemaPending) {
        await insertPlanningRow({
          kind: 'Opening cash',
          reference: `GL-OPEN-${period}`,
          startMonth: period,
          amount: rounded,
          description: `Read-only GL cash snapshot as of ${todayIso}`,
        });
        await refreshPlanning(period);
      }
      setLastGlCashNote(`Loaded live GL cash balance (${rounded} IDR) as of ${todayIso}. Zero GL records modified.`);
    } catch (err) {
      setGlCashError(err instanceof Error ? err.message : 'Failed to load current GL cash balance');
    } finally {
      setGlCashLoading(false);
    }
  }, [canWrite, period, refreshPlanning, schemaPending]);

  const handleCloseAction = async (
    item: PersistedCloseItem,
    patch: { status?: PersistedCloseItem['status']; evidenceRef?: string; bumpVersion?: boolean },
  ) => {
    setDbError(null);
    setSaveMessage(null);
    if (!canWrite) {
      setDbError('Read-only permission: only Admin or Accounts users can update close sign-offs.');
      return;
    }
    if (schemaPending) {
      setDbError('Cannot persist close sign-offs until 20261230_finance_planning_modules.sql is approved and applied.');
      return;
    }
    setSaving(true);
    try {
      const reviewerName = profile?.full_name || profile?.email || 'Reviewer';
      const sig = liveSigs ? signatureForCloseStep(item.stepOrder, liveSigs) : item.liveSourceSignature ?? null;
      await upsertCloseItemWithConcurrency(period, item, {
        status: patch.status,
        evidenceRef: patch.evidenceRef,
        reviewerName: patch.status === 'signed_off' ? reviewerName : item.reviewer || null,
        signedOffAt: patch.status === 'signed_off' ? new Date().toISOString() : item.signedOffAt,
        sourceVersion: patch.bumpVersion ? item.sourceVersion + 1 : item.sourceVersion,
        signedOffSourceVersion: patch.status === 'signed_off' ? item.sourceVersion : item.signedOffSourceVersion,
        signedOffSourceSignature: patch.status === 'signed_off' ? sig : item.signedOffSourceSignature,
      });
      setSaveMessage(`Updated close step "${item.title}" (audited, concurrency-protected).`);
      await refreshPlanning(period);
    } catch (err) {
      setDbError(err instanceof Error ? err.message : 'Failed to update close step');
    } finally {
      setSaving(false);
    }
  };

  const handleExportExcel = () => {
    const res = calculation.result;
    if (!res) return;
    const wb = XLSX.utils.book_new();
    const coverRows = [
      ['Report', 'Avira ERP — Finance Planning & Close Schedules (Draft Only)'],
      ['Base Period', period],
      ['Generated At (UTC)', new Date().toISOString()],
      ['Posting Status', 'DRAFT / REVIEW ONLY — No Automatic GL Posting'],
      ['Persistence Mode', schemaPending ? 'Migration Pending Approval (Read-Only Live Feeds)' : 'Supabase PostgreSQL (OCC + Audit Log)'],
      ['Draft Journal Lines', res.drafts.length],
      ['Budget Lines', res.budget.length],
      ['Live GL Accounts Loaded', glActuals.length],
      ['Close Checklist Signed Off', `${closeSummary.signedOff} / ${closeSummary.total}`],
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(coverRows), 'Cover Sheet');
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['Period', 'Reference', 'Entry Type', 'Debit Account', 'Credit Account', 'Amount (IDR)', 'Draft Only'],
        ...res.drafts.map((d) => [d.period, d.reference, d.entryType, d.debitAccount, d.creditAccount, d.amountCents / 100, 'YES']),
      ]),
      'Draft Entries',
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['Account Code', 'Account Name', 'Type', 'Month Actual (IDR)', 'YTD Actual (IDR)'],
        ...glActuals.map((g) => [g.accountCode, g.accountName, g.accountType, g.monthAmountIdr, g.ytdAmountIdr]),
      ]),
      'Live GL Actuals',
    );
    if (liveCash) {
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.aoa_to_sheet([
          ['Category', 'Count', 'Amount (IDR)'],
          ['Outstanding AR (Inflow)', liveCash.arInvoiceCount, liveCash.arOutstandingIdr],
          ['Outstanding AP (Outflow)', liveCash.apInvoiceCount, -liveCash.apOutstandingIdr],
          ['Open Approved Expenses', liveCash.openExpenseCount, -liveCash.openExpensesIdr],
          ['Open Tax Periods', liveCash.openTaxPeriodCount, -liveCash.openTaxLiabilityIdr],
          ['Uninvoiced Committed POs', liveCash.committedPoCount, -liveCash.committedPoNetIdr],
          ['Deducted Already-Invoiced POs', '', liveCash.deductedInvoicedPoIdr],
          ['Net Projected Position', '', liveCash.netProjectedIdr],
        ]),
        'Live Cash Sources',
      );
    }
    XLSX.writeFile(wb, `Avira_Finance_Planning_${period}.xlsx`);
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
    a.download = `Avira_Planning_Drafts_${period}.csv`;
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
    { id: 'close', label: 'Month-End Review', icon: CheckCircle2 },
  ];

  return (
    <div className="space-y-3 min-w-0">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 bg-white border border-gray-200 rounded-lg px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-sm sm:text-base font-semibold text-gray-900">
              Planning &amp; Period-Close Workspace
            </h1>
            <FinanceBadge status="draft">Draft / Review Only</FinanceBadge>
            <FinanceBadge status={schemaPending ? 'pending' : 'reconciled'}>
              {schemaPending ? 'SQL Pending Approval' : 'Supabase Persisted'}
            </FinanceBadge>
          </div>
          <p className="text-[11px] text-gray-500 mt-0.5">
            Zero browser localStorage. Optimistic concurrency (`row_version`), immutable audit log, live GL actuals, and live cash forecast with PO/AP double-count prevention.
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          <label className="flex items-center gap-1 text-[11px] text-gray-600">
            <span>Period</span>
            <input
              type="month"
              value={period}
              onChange={(e) => {
                if (/^20\d\d-(0[1-9]|1[012])$/.test(e.target.value)) {
                  setPeriod(e.target.value);
                  setFormStartMonth(e.target.value);
                }
              }}
              className="border border-gray-300 rounded px-2 py-1 text-xs bg-white"
            />
          </label>
          <FinanceButton
            onClick={() => {
              refreshPlanning(period);
              refreshGlActuals(period);
              refreshLiveCash();
            }}
            disabled={loadingDb}
            className="inline-flex items-center gap-1"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingDb ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </FinanceButton>
          <FinanceButton onClick={() => setShowAudit((v) => !v)} className="inline-flex items-center gap-1">
            <History className="w-3.5 h-3.5" />
            <span>Audit</span>
          </FinanceButton>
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

      {/* Schema pending / Draft-only banners */}
      {schemaPending ? (
        <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-[11px] text-amber-900">
          <Database className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <strong>Database Proposal Pending Owner Approval:</strong> Planning tables are not yet deployed in this database. Browser localStorage fallback is intentionally disabled.
            Apply <code className="bg-amber-100 px-1 rounded">supabase/proposals/20261230_finance_planning_modules.sql</code> to enable audited multi-user saving. Live GL Actuals, Live Cash Sources, and Close Source Signatures below remain active read-only.
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 text-[11px] text-blue-900">
          <ShieldAlert className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <strong>Draft-Only Control:</strong> Records persist securely in Supabase with optimistic concurrency and append-only audit history. Zero automatic GL posting or accounting-period locking.
          </div>
        </div>
      )}

      {dbError && (
        <div className="flex items-center gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-xs text-red-700">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{dbError}</span>
        </div>
      )}
      {saveMessage && (
        <div className="flex items-center gap-2 bg-green-50 border border-green-200 rounded-lg px-3 py-2 text-xs text-green-700">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{saveMessage}</span>
        </div>
      )}

      {/* Expandable Audit History */}
      {showAudit && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-800">Planning Audit Log (Latest 50)</h3>
            <span className="text-[11px] text-gray-500">Immutable append-only trail</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr>
                  <th className="text-left px-2.5 py-1.5 font-medium">Timestamp</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Table</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Action</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Actor ID</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-3 py-4 text-center text-gray-500">
                      {schemaPending ? 'Audit log table pending migration approval.' : 'No audit events recorded yet.'}
                    </td>
                  </tr>
                ) : (
                  auditLogs.map((a) => (
                    <tr key={a.id}>
                      <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{new Date(a.changed_at).toISOString().replace('T', ' ').slice(0, 19)}</td>
                      <td className="px-2.5 py-1.5 whitespace-nowrap">{a.table_name}</td>
                      <td className="px-2.5 py-1.5 whitespace-nowrap"><FinanceBadge status={a.action === 'DELETE' ? 'rejected' : 'info'}>{a.action}</FinanceBadge></td>
                      <td className="px-2.5 py-1.5 font-mono text-[10px] truncate max-w-[160px]">{a.actor_id ?? 'system'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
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
            <span className="text-[11px] text-gray-500">
              {canWrite ? 'Saved securely to Supabase (no localStorage)' : 'Read-only role (Admin/Accounts required to write)'}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
            <div>
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Type</label>
              <select
                value={formKind}
                onChange={(e) => setFormKind(e.target.value as PlanningKind)}
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs bg-white"
              >
                {PLANNING_KINDS.filter((k) => k !== 'Actual').map((k) => (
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
                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Months (1–600)</label>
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

            {['Asset', 'Prepaid', 'Accrual', 'Budget'].includes(formKind) && (
              <div>
                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                  {formKind === 'Budget' ? 'GL Account Code (for live Actuals)' : 'Debit Account'}
                </label>
                <input
                  list="planning-coa-codes"
                  required={formKind !== 'Budget'}
                  placeholder="e.g. 6150"
                  value={formDebit}
                  onChange={(e) => setFormDebit(e.target.value)}
                  className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
                />
              </div>
            )}

            {['Asset', 'Prepaid', 'Accrual'].includes(formKind) && (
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
            )}

            <div className="sm:col-span-2 lg:col-span-3">
              <label className="block text-[10px] font-medium text-gray-600 mb-0.5">Notes / Policy Basis</label>
              <input
                type="text"
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder="Straight-line policy, contract ref, or forecast assumption"
                className="w-full border border-gray-300 rounded px-2 py-1 text-xs"
              />
            </div>
            <div className="flex items-end">
              <FinanceButton type="submit" variant="primary" disabled={saving || !canWrite || schemaPending} className="w-full inline-flex items-center justify-center gap-1">
                <Plus className="w-3.5 h-3.5" />
                <span>{saving ? 'Saving...' : 'Save Draft Item'}</span>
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
              <span className="text-[11px] text-gray-500">Loans (1310) &amp; liquid prefixes blocked</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                  <tr>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Period</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Reference</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Debit</th>
                    <th className="text-left px-2.5 py-1.5 font-medium whitespace-nowrap">Credit</th>
                    <th className="text-right px-2.5 py-1.5 font-medium whitespace-nowrap">Charge (IDR)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {draftsForTab.length === 0 ? (
                    <tr><td colSpan={5} className="px-3 py-6 text-center text-gray-500">No fixed asset depreciation drafts persisted.</td></tr>
                  ) : (
                    draftsForTab.slice(0, 120).map((d, idx) => (
                      <tr key={`${d.period}-${d.reference}-${idx}`} className="hover:bg-gray-50">
                        <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{d.period}</td>
                        <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{d.reference}</td>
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
            <h3 className="text-xs font-semibold text-gray-800">Asset Disposal Gain / Loss Draft Calculator</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
              <input type="text" placeholder="Asset Ref" value={disposalRef} onChange={(e) => setDisposalRef(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs" />
              <input type="text" placeholder="Original Cost" value={disposalCost} onChange={(e) => setDisposalCost(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
              <input type="text" placeholder="Accumulated Dep." value={disposalAccumDep} onChange={(e) => setDisposalAccumDep(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
              <input type="text" placeholder="Sale Proceeds" value={disposalProceeds} onChange={(e) => setDisposalProceeds(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
              <input type="date" value={disposalDate} onChange={(e) => setDisposalDate(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs" />
            </div>
            {disposalPreview.error && <p className="text-xs text-red-600">{disposalPreview.error}</p>}
            {disposalPreview.data && (
              <div className="text-xs bg-gray-50 border border-gray-200 rounded p-2 flex flex-wrap gap-4 tabular-nums">
                <span>Carrying Amount: <strong>{formatIdrDisplay(disposalPreview.data.carryingAmountCents)}</strong></span>
                <span>Result ({disposalPreview.data.gainLossLabel}): <strong>{formatIdrDisplay(disposalPreview.data.gainLossCents)}</strong></span>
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
                    <th className="text-left px-2.5 py-1.5 font-medium">Period</th>
                    <th className="text-left px-2.5 py-1.5 font-medium">Type</th>
                    <th className="text-left px-2.5 py-1.5 font-medium">Reference</th>
                    <th className="text-left px-2.5 py-1.5 font-medium">Debit</th>
                    <th className="text-left px-2.5 py-1.5 font-medium">Credit</th>
                    <th className="text-right px-2.5 py-1.5 font-medium">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {draftsForTab.length === 0 ? (
                    <tr><td colSpan={6} className="px-3 py-6 text-center text-gray-500">No prepaid or accrual schedules persisted.</td></tr>
                  ) : (
                    draftsForTab.slice(0, 120).map((d, idx) => (
                      <tr key={`${d.period}-${d.reference}-${d.entryType}-${idx}`}>
                        <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{d.period}</td>
                        <td className="px-2.5 py-1.5 whitespace-nowrap"><FinanceBadge status={d.entryType === 'Reversal' ? 'reversed' : 'draft'}>{d.entryType}</FinanceBadge></td>
                        <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{d.reference}</td>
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
              <input type="text" placeholder="Accrual Ref" value={matchRef} onChange={(e) => setMatchRef(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs" />
              <input type="text" placeholder="Accrued Amount (IDR)" value={matchAccrued} onChange={(e) => setMatchAccrued(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
              <input type="text" placeholder="Actual Invoice Amount" value={matchActual} onChange={(e) => setMatchActual(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
            </div>
            {accrualMatchPreview.data && (
              <div className="text-xs bg-gray-50 border border-gray-200 rounded p-2 flex flex-wrap gap-4 tabular-nums">
                <span>Status: <strong>{accrualMatchPreview.data.status.replace('_', ' ')}</strong></span>
                <span>Variance: <strong>{formatIdrDisplay(accrualMatchPreview.data.varianceCents)}</strong></span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: Budget vs Live GL Actual */}
      {subTab === 'budget' && (
        <div className="space-y-3">
          {glActualsError && (
            <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{glActualsError}</div>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
                <h3 className="text-xs font-semibold text-gray-800">Budget vs Active GL ({period})</h3>
                <span className="text-[11px] text-gray-500">Missing actuals stay &ldquo;—&rdquo;</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                    <tr>
                      <th className="text-left px-2.5 py-1.5 font-medium">Reference</th>
                      <th className="text-right px-2.5 py-1.5 font-medium">Budget</th>
                      <th className="text-right px-2.5 py-1.5 font-medium">Live Actual</th>
                      <th className="text-right px-2.5 py-1.5 font-medium">Variance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {(calculation.result?.budget ?? []).length === 0 ? (
                      <tr><td colSpan={4} className="px-3 py-6 text-center text-gray-500">No budget lines saved for {period}.</td></tr>
                    ) : (
                      (calculation.result?.budget ?? []).map((b) => (
                        <tr key={b.reference}>
                          <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{b.reference}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.budgetCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.actualCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{formatIdrDisplay(b.varianceCents)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
                <h3 className="text-xs font-semibold text-gray-800">Active Posted GL Actuals ({period.slice(0, 4)} YTD)</h3>
                <span className="text-[11px] text-gray-500">{glActualsLoading ? 'Loading...' : `${glActuals.length} accounts`}</span>
              </div>
              <div className="overflow-x-auto max-h-72">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50 text-gray-600 border-b border-gray-200 sticky top-0">
                    <tr>
                      <th className="text-left px-2.5 py-1.5 font-medium">Account</th>
                      <th className="text-right px-2.5 py-1.5 font-medium">Month</th>
                      <th className="text-right px-2.5 py-1.5 font-medium">YTD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {glActuals.length === 0 ? (
                      <tr><td colSpan={3} className="px-3 py-6 text-center text-gray-500">No active posted GL movements for {period.slice(0, 4)}.</td></tr>
                    ) : (
                      glActuals.map((g) => (
                        <tr key={g.accountCode}>
                          <td className="px-2.5 py-1.5 whitespace-nowrap"><strong>{g.accountCode}</strong> <span className="text-gray-500">{g.accountName}</span></td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{fmtIdrNum(g.monthAmountIdr)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{fmtIdrNum(g.ytdAmountIdr)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: Rolling Cash Forecast */}
      {subTab === 'forecast' && (
        <div className="space-y-3">
          {/* Live Operational Sources Strip (with explicit PO vs AP double-count deduction!) */}
          <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h3 className="text-xs font-semibold text-gray-800">Live Operational Cash Forecast Sources (Read-Only)</h3>
              <span className="text-[11px] text-gray-500">
                {liveCashLoading ? 'Loading live balances...' : liveCash ? `As of ${liveCash.asOfDate}` : ''}
              </span>
            </div>
            {liveCashError && <p className="text-xs text-red-600">{liveCashError}</p>}
            {liveCash && (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs tabular-nums">
                  <div className="bg-green-50 border border-green-100 rounded p-2">
                    <div className="text-[10px] text-green-700">AR Open ({liveCash.arInvoiceCount})</div>
                    <div className="font-semibold text-green-900">{fmtIdrNum(liveCash.arOutstandingIdr)}</div>
                  </div>
                  <div className="bg-red-50 border border-red-100 rounded p-2">
                    <div className="text-[10px] text-red-700">AP Open ({liveCash.apInvoiceCount})</div>
                    <div className="font-semibold text-red-900">{fmtIdrNum(-liveCash.apOutstandingIdr)}</div>
                  </div>
                  <div className="bg-orange-50 border border-orange-100 rounded p-2">
                    <div className="text-[10px] text-orange-700">Expenses ({liveCash.openExpenseCount})</div>
                    <div className="font-semibold text-orange-900">{fmtIdrNum(-liveCash.openExpensesIdr)}</div>
                  </div>
                  <div className="bg-amber-50 border border-amber-100 rounded p-2">
                    <div className="text-[10px] text-amber-700">Open Tax ({liveCash.openTaxPeriodCount})</div>
                    <div className="font-semibold text-amber-900">{fmtIdrNum(-liveCash.openTaxLiabilityIdr)}</div>
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded p-2">
                    <div className="text-[10px] text-slate-600">Net POs ({liveCash.committedPoCount})</div>
                    <div className="font-semibold text-slate-900">{fmtIdrNum(-liveCash.committedPoNetIdr)}</div>
                  </div>
                  <div className="bg-blue-50 border border-blue-200 rounded p-2">
                    <div className="text-[10px] text-blue-700">Net Position</div>
                    <div className="font-semibold text-blue-900">{fmtIdrNum(liveCash.netProjectedIdr)}</div>
                  </div>
                </div>
                {liveCash.hasIncompleteTotals && (
                  <div className="bg-red-50 border border-red-200 rounded p-2 text-xs text-red-800 space-y-1">
                    <strong>Incomplete Foreign-Currency Totals (FX Missing — Never Defaulted to 1:1):</strong>
                    {liveCash.missingFxExceptions.map((ex, i) => (
                      <div key={i} className="font-mono text-[11px]">
                        • {ex.source} {ex.reference}: {ex.currency} {ex.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                      </div>
                    ))}
                  </div>
                )}
                {liveCash.warnings.map((w, idx) => (
                  <p key={idx} className="text-[11px] text-gray-600">ℹ️ {w}</p>
                ))}
              </>
            )}
          </div>

          <div className="bg-white border border-gray-200 rounded-lg p-3 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs">
                <button type="button" onClick={() => setForecastViewMode('7_90_days')} className={`px-2.5 py-1 ${forecastViewMode === '7_90_days' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'}`}>7 / 15 / 30 / 60 / 90 Days</button>
                <button type="button" onClick={() => { setForecastViewMode('12_months'); setHorizon('12_months'); }} className={`px-2.5 py-1 ${forecastViewMode === '12_months' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'}`}>12 Months</button>
                <button type="button" onClick={() => { setForecastViewMode('13_weeks'); setHorizon('13_weeks'); }} className={`px-2.5 py-1 ${forecastViewMode === '13_weeks' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'}`}>13 Weeks</button>
              </div>
              <label className="flex items-center gap-1 text-[11px] text-gray-600">
                <span>Inflow ×</span>
                <input type="number" step="0.05" min="0" value={inflowMultiplier} onChange={(e) => setInflowMultiplier(e.target.value)} className="w-16 border border-gray-300 rounded px-1.5 py-1 text-xs tabular-nums" />
              </label>
              <label className="flex items-center gap-1 text-[11px] text-gray-600">
                <span>Outflow ×</span>
                <input type="number" step="0.05" min="0" value={outflowMultiplier} onChange={(e) => setOutflowMultiplier(e.target.value)} className="w-16 border border-gray-300 rounded px-1.5 py-1 text-xs tabular-nums" />
              </label>
            </div>
            <FinanceButton onClick={handleLoadLiveOpeningCash} disabled={glCashLoading} className="inline-flex items-center gap-1 shrink-0">
              <RefreshCw className={`w-3.5 h-3.5 ${glCashLoading ? 'animate-spin' : ''}`} />
              <span>Load GL Cash (Read-Only)</span>
            </FinanceButton>
          </div>
          {lastGlCashNote && <div className="text-xs text-green-700 bg-green-50 border border-green-200 rounded px-3 py-1.5">{lastGlCashNote}</div>}
          {glCashError && <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-1.5">{glCashError}</div>}

          {forecastViewMode === '7_90_days' && fundForecast && (
            <div className="space-y-3">
              {/* Projected Fund Shortage Alerts */}
              {fundForecast.shortageAlerts.length > 0 ? (
                <div className="bg-rose-50 border border-rose-200 rounded-lg p-3 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-rose-800">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>Projected Fund Shortage Alerts ({fundForecast.shortageAlerts.length})</span>
                  </div>
                  <div className="space-y-1">
                    {fundForecast.shortageAlerts.map((al) => (
                      <div key={al.horizonDays} className="text-xs text-rose-900 flex flex-wrap items-center justify-between gap-2 bg-white/70 border border-rose-200 rounded px-2.5 py-1.5">
                        <div>
                          <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold mr-2 ${al.severity === 'critical' ? 'bg-rose-600 text-white' : 'bg-amber-500 text-white'}`}>
                            {al.severity.toUpperCase()}
                          </span>
                          <span className="font-medium">{al.message}</span>
                        </div>
                        {al.topDrivers.length > 0 && (
                          <span className="text-[11px] text-rose-700 font-mono">
                            Drivers: {al.topDrivers.join(' · ')}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 flex items-center justify-between text-xs text-emerald-800">
                  <div className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    <span>Projected liquid funds remain positive across 7, 15, 30, 60, and 90-day horizons.</span>
                  </div>
                  <span className="font-mono text-[11px]">
                    Opening Liquid: {fmtIdrNum(fundForecast.openingLiquidIdr)}
                  </span>
                </div>
              )}

              {/* 7 / 15 / 30 / 60 / 90-Day Dynamic Fund Requirement Matrix */}
              <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-gray-800">
                    Dynamic Fund Requirement Forecast (7 / 15 / 30 / 60 / 90 Days)
                  </h4>
                  <span className="text-[11px] text-gray-500 font-mono">
                    Bank: {fmtIdrNum(fundForecast.openingBankBalanceIdr)} + Petty Cash: {fmtIdrNum(fundForecast.openingPettyCashBalanceIdr)}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                      <tr>
                        <th className="text-left px-2.5 py-1.5 font-medium">Horizon</th>
                        <th className="text-right px-2 py-1.5 font-medium">Collections</th>
                        <th className="text-right px-2 py-1.5 font-medium">Supplier / PO / Exp</th>
                        <th className="text-right px-2 py-1.5 font-medium">Import &amp; Duty</th>
                        <th className="text-right px-2 py-1.5 font-medium">Tax Due</th>
                        <th className="text-right px-2 py-1.5 font-medium">Payroll &amp; Recur</th>
                        <th className="text-right px-2 py-1.5 font-medium">PC Replenish</th>
                        <th className="text-right px-2 py-1.5 font-medium">Projected Closing</th>
                        <th className="text-center px-2 py-1.5 font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 tabular-nums">
                      {fundForecast.horizons.map((h) => (
                        <tr key={h.horizonDays} className="hover:bg-gray-50">
                          <td className="px-2.5 py-1.5 font-semibold text-gray-800 whitespace-nowrap">{h.label}</td>
                          <td className="px-2 py-1.5 text-right text-emerald-700">{fmtIdrNum(h.expectedCollectionsIdr)}</td>
                          <td className="px-2 py-1.5 text-right text-rose-700">{fmtIdrNum(-h.supplierPaymentsIdr)}</td>
                          <td className="px-2 py-1.5 text-right text-rose-700">{fmtIdrNum(-h.importAndDutyIdr)}</td>
                          <td className="px-2 py-1.5 text-right text-rose-700">{fmtIdrNum(-h.taxObligationsIdr)}</td>
                          <td className="px-2 py-1.5 text-right text-rose-700">{fmtIdrNum(-h.payrollAndRecurringIdr)}</td>
                          <td className="px-2 py-1.5 text-right text-amber-700">{fmtIdrNum(-h.pettyCashReplenishmentIdr)}</td>
                          <td className={`px-2 py-1.5 text-right font-bold ${h.projectedClosingIdr < 0 ? 'text-rose-700' : 'text-gray-900'}`}>
                            {fmtIdrNum(h.projectedClosingIdr)}
                          </td>
                          <td className="px-2 py-1.5 text-center">
                            <FinanceBadge status={h.alertLevel === 'healthy' ? 'approved' : h.alertLevel === 'critical' ? 'rejected' : 'pending'}>
                              {h.alertLevel === 'healthy' ? 'Funded' : h.alertLevel === 'critical' ? `Short ${fmtIdrNum(h.shortfallAgainstZeroIdr)}` : 'Low Buffer'}
                            </FinanceBadge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Petty Cash Consumption Prediction & Recommended Replenishment */}
              {fundForecast.pettyCashPredictions.length > 0 && (
                <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-gray-800">
                      Petty Cash Consumption Prediction &amp; Recommended Replenishment (90d Burn Basis)
                    </h4>
                    <span className="text-xs font-semibold text-amber-700 font-mono">
                      Total Recommended: {fmtIdrNum(fundForecast.totalRecommendedReplenishmentIdr)}
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                        <tr>
                          <th className="text-left px-2.5 py-1.5 font-medium">Petty Cash Book</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">Current Balance</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">Avg Daily Burn</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">15d Need + 7d Buffer</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">Runway</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">Recommended Replenish</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 tabular-nums">
                        {fundForecast.pettyCashPredictions.map((pc) => (
                          <tr key={pc.bookId} className="hover:bg-gray-50">
                            <td className="px-2.5 py-1.5 font-medium text-gray-800">{pc.bookName}</td>
                            <td className="px-2.5 py-1.5 text-right">{fmtIdrNum(pc.currentBalanceIdr)}</td>
                            <td className="px-2.5 py-1.5 text-right">{fmtIdrNum(pc.dailyBurnRateIdr)}/day</td>
                            <td className="px-2.5 py-1.5 text-right">{fmtIdrNum(pc.projected15dNeedIdr + pc.safetyBufferIdr)}</td>
                            <td className="px-2.5 py-1.5 text-right">
                              {pc.daysOfRunway === null ? '—' : `${pc.daysOfRunway} days`}
                            </td>
                            <td className="px-2.5 py-1.5 text-right font-bold text-amber-700">
                              {fmtIdrNum(pc.recommendedReplenishmentIdr)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Expected Collections & Upcoming Outflows Schedules */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-gray-800">
                      Expected Customer Collections ({fundForecast.collectionsSchedule.length})
                    </h4>
                  </div>
                  <div className="max-h-56 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-gray-50 text-gray-600 border-b border-gray-200 sticky top-0">
                        <tr>
                          <th className="text-left px-2.5 py-1.5 font-medium">Due</th>
                          <th className="text-left px-2.5 py-1.5 font-medium">Invoice / Customer</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 tabular-nums">
                        {fundForecast.collectionsSchedule.slice(0, 20).map((it) => (
                          <tr key={it.id} className="hover:bg-gray-50">
                            <td className="px-2.5 py-1.5 whitespace-nowrap">
                              <span className={it.isOverdue ? 'text-amber-700 font-semibold' : 'text-gray-700'}>
                                {it.dueDate}
                              </span>
                            </td>
                            <td className="px-2.5 py-1.5 truncate max-w-[200px]" title={`${it.reference} · ${it.counterparty}`}>
                              <span className="font-mono font-medium">{it.reference}</span> · {it.counterparty}
                            </td>
                            <td className="px-2.5 py-1.5 text-right text-emerald-700 font-medium">{fmtIdrNum(it.amountIdr)}</td>
                          </tr>
                        ))}
                        {fundForecast.collectionsSchedule.length === 0 && (
                          <tr><td colSpan={3} className="px-3 py-4 text-center text-gray-500">No open customer receivables.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-gray-800">
                      Upcoming Outflows: Suppliers, Import/Duty, Tax &amp; Payroll ({fundForecast.outflowsSchedule.length})
                    </h4>
                  </div>
                  <div className="max-h-56 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-gray-50 text-gray-600 border-b border-gray-200 sticky top-0">
                        <tr>
                          <th className="text-left px-2.5 py-1.5 font-medium">Due</th>
                          <th className="text-left px-2.5 py-1.5 font-medium">Ref / Payee</th>
                          <th className="text-right px-2.5 py-1.5 font-medium">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 tabular-nums">
                        {fundForecast.outflowsSchedule.slice(0, 20).map((it) => (
                          <tr key={it.id} className="hover:bg-gray-50">
                            <td className="px-2.5 py-1.5 whitespace-nowrap">
                              <span className={it.isOverdue ? 'text-rose-700 font-semibold' : 'text-gray-700'}>
                                {it.dueDate}
                              </span>
                            </td>
                            <td className="px-2.5 py-1.5 truncate max-w-[200px]" title={`${it.category} · ${it.reference} · ${it.counterparty}`}>
                              <span className="font-mono font-medium">{it.reference}</span> · {it.counterparty}
                            </td>
                            <td className="px-2.5 py-1.5 text-right text-rose-700 font-medium">{fmtIdrNum(it.amountIdr)}</td>
                          </tr>
                        ))}
                        {fundForecast.outflowsSchedule.length === 0 && (
                          <tr><td colSpan={3} className="px-3 py-4 text-center text-gray-500">No upcoming outflows.</td></tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {forecastViewMode === '12_months' ? (
            <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
              {calculation.result?.missingOpeningCash ? (
                <div className="px-3 py-6 text-center text-xs text-amber-700">
                  No <strong>Opening cash</strong> row saved for {period}.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                      <tr>
                        <th className="text-left px-2.5 py-1.5 font-medium">Month</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Opening</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Cash In</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Cash Out</th>
                        <th className="text-right px-2.5 py-1.5 font-medium">Closing</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {(calculation.result?.cashForecast ?? []).map((row) => (
                        <tr key={row.period}>
                          <td className="px-2.5 py-1.5 tabular-nums font-medium">{row.period}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums">{formatIdrDisplay(row.openingCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-green-700">{formatIdrDisplay(row.inflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-red-700">{formatIdrDisplay(row.outflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{formatIdrDisplay(row.closingCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : forecastViewMode === '13_weeks' ? (
            <div className="space-y-2">
              <div className="bg-white border border-gray-200 rounded-lg p-3 grid grid-cols-1 sm:grid-cols-5 gap-2">
                <input type="text" placeholder="Opening Balance (IDR)" value={weeklyOpening} onChange={(e) => setWeeklyOpening(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
                <select value={wkIndex} onChange={(e) => setWkIndex(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs bg-white">
                  {Array.from({ length: 13 }, (_, i) => <option key={i + 1} value={String(i + 1)}>{`Week ${i + 1}`}</option>)}
                </select>
                <select value={wkKind} onChange={(e) => setWkKind(e.target.value as 'Cash in' | 'Cash out')} className="border border-gray-300 rounded px-2 py-1 text-xs bg-white">
                  <option value="Cash in">Cash in</option>
                  <option value="Cash out">Cash out</option>
                </select>
                <input type="text" placeholder="Amount (IDR)" value={wkAmount} onChange={(e) => setWkAmount(e.target.value)} className="border border-gray-300 rounded px-2 py-1 text-xs tabular-nums" />
                <FinanceButton
                  variant="primary"
                  onClick={() => {
                    if (!wkAmount.trim()) return;
                    setWeeklyItems((prev) => [...prev, { id: `wk-${Date.now()}`, weekIndex: Number(wkIndex), kind: wkKind, label: wkKind, amount: wkAmount.trim() }]);
                    setWkAmount('');
                  }}
                >
                  Simulate Week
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
                        <tr key={w.period}>
                          <td className="px-2.5 py-1.5 font-medium tabular-nums">{w.period}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums">{formatIdrDisplay(w.openingCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-green-700">{formatIdrDisplay(w.inflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums text-red-700">{formatIdrDisplay(w.outflowCents)}</td>
                          <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{formatIdrDisplay(w.closingCents)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* TAB 5: Month-End Review Checklist (Optional, No Locking) */}
      {subTab === 'close' && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h3 className="text-xs font-semibold text-gray-800">Month-End Review Checklist ({period})</h3>
              <p className="text-[11px] text-gray-500">
                Optional financial health &amp; review dashboard bound to live DB signatures (`journal_entries`, `bank_statement_lines`, `sales_invoices`, `purchase_invoices`, `inventory_transactions`, `tax_periods`). Never auto-locks periods or blocks authorized historical corrections.
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <FinanceBadge status={closeSummary.readyForOwnerReview ? 'approved' : 'pending'}>
                {closeSummary.signedOff} / {closeSummary.total} Reviewed
              </FinanceBadge>
              {closeSummary.invalidated > 0 && (
                <FinanceBadge status="rejected">{closeSummary.invalidated} Review Required</FinanceBadge>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr>
                  <th className="text-left px-2.5 py-1.5 font-medium">#</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Step &amp; Live Signature</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Status</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Evidence Ref</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Reviewer</th>
                  <th className="text-right px-2.5 py-1.5 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {closeItems.map((item) => (
                  <tr key={item.id} className="hover:bg-gray-50">
                    <td className="px-2.5 py-1.5 tabular-nums">{item.stepOrder}</td>
                    <td className="px-2.5 py-1.5 min-w-[200px]">
                      <div className="font-medium text-gray-800">{item.title}</div>
                      <div className="text-[10px] text-gray-500">{item.description}</div>
                      {item.liveSourceSignature && (
                        <div className="text-[10px] font-mono text-gray-400 truncate max-w-[280px]" title={item.liveSourceSignature}>
                          sig: {item.liveSourceSignature}
                        </div>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      <FinanceBadge status={item.status === 'signed_off' ? 'approved' : item.status === 'invalidated' ? 'rejected' : 'pending'}>
                        {item.status === 'invalidated' ? 'review required' : item.status === 'signed_off' ? 'reviewed' : item.status.replace('_', ' ')}
                      </FinanceBadge>
                    </td>
                    <td className="px-2.5 py-1.5">
                      <input
                        type="text"
                        placeholder="Link / Doc ID"
                        value={item.evidenceRef}
                        disabled={!canWrite || schemaPending}
                        onChange={(e) => {
                          const val = e.target.value;
                          setCloseItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, evidenceRef: val } : x)));
                        }}
                        className="w-full min-w-[120px] border border-gray-300 rounded px-1.5 py-1 text-[11px] disabled:bg-gray-50"
                      />
                    </td>
                    <td className="px-2.5 py-1.5 text-[11px] whitespace-nowrap">{item.reviewer || '—'}</td>
                    <td className="px-2.5 py-1.5 text-right whitespace-nowrap space-x-1">
                      <FinanceButton
                        variant="success"
                        disabled={saving || !canWrite || schemaPending}
                        onClick={() => handleCloseAction(item, { status: 'signed_off', evidenceRef: item.evidenceRef })}
                        className="text-[11px] px-2 py-0.5"
                      >
                        Sign Off
                      </FinanceButton>
                      <FinanceButton
                        disabled={saving || !canWrite || schemaPending}
                        onClick={() => handleCloseAction(item, { status: 'invalidated', bumpVersion: true })}
                        className="text-[11px] px-2 py-0.5"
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
      {rows.length > 0 && subTab !== 'close' && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-gray-800">Persisted Supabase Planning Items ({rows.length})</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200">
                <tr>
                  <th className="text-left px-2.5 py-1.5 font-medium">Type</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Reference</th>
                  <th className="text-left px-2.5 py-1.5 font-medium">Month</th>
                  <th className="text-right px-2.5 py-1.5 font-medium">Amount</th>
                  <th className="text-right px-2.5 py-1.5 font-medium">Ver</th>
                  <th className="text-right px-2.5 py-1.5 font-medium">Delete</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-2.5 py-1.5 whitespace-nowrap">{r.kind}</td>
                    <td className="px-2.5 py-1.5 font-medium whitespace-nowrap">{r.reference}</td>
                    <td className="px-2.5 py-1.5 tabular-nums whitespace-nowrap">{r.startMonth}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">{r.amount}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums whitespace-nowrap">v{r.rowVersion}</td>
                    <td className="px-2.5 py-1.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={saving || !canWrite}
                        onClick={() => handleDeleteRow(r)}
                        className="text-red-600 hover:text-red-800 disabled:opacity-30 p-0.5"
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
