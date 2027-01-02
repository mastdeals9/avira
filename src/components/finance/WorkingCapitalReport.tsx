import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Download,
  ExternalLink,
  FileText,
  Layers,
  Plus,
  RefreshCw,
  Split,
  Wallet,
} from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { FinanceBadge, FinanceButton } from './FinanceUI';
import {
  calculateEffectiveUsdIdrRate,
  calculateWorkingCapitalRequest,
  formatIdrCode,
  formatUsdCode,
  WORKING_CAPITAL_FUNDS,
  type WorkingCapitalFundCode,
  type WorkingCapitalLedgerRow,
} from '../../utils/workingCapitalEngine';
import {
  fetchWorkingCapitalReport,
  saveWorkingCapitalOverride,
  saveWorkingCapitalReceipt,
  type WorkingCapitalLoadedBundle,
} from '../../utils/workingCapitalService';
import {
  exportWorkingCapitalExcel,
  exportWorkingCapitalPdf,
} from '../../utils/workingCapitalExport';

interface WorkingCapitalReportProps {
  onDrillDownRecord?: (
    tab: 'expenses' | 'petty_cash' | 'payment' | 'journal' | 'bank_recon' | 'tax',
    id: string,
  ) => void;
}

type PeriodMode = 'monthly' | 'annual' | 'custom';
type ViewSection = 'statement' | 'request' | 'bridge';

function monthBounds(ym: string): { start: string; end: string; label: string } {
  const [y, m] = ym.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${y}-${String(m).padStart(2, '0')}-01`,
    end: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
    label: `${y}-${String(m).padStart(2, '0')}`,
  };
}

export function WorkingCapitalReport({ onDrillDownRecord }: WorkingCapitalReportProps) {
  const { profile } = useAuth();
  const canManage = profile?.role === 'admin' || profile?.role === 'accounts';

  const [periodMode, setPeriodMode] = useState<PeriodMode>('monthly');
  const [selectedMonth, setSelectedMonth] = useState(() => {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  });
  const [selectedYear, setSelectedYear] = useState(() => String(new Date().getUTCFullYear()));
  const [customStart, setCustomStart] = useState(() => `${new Date().getUTCFullYear()}-01-01`);
  const [customEnd, setCustomEnd] = useState(() => new Date().toISOString().slice(0, 10));

  const [selectedFund, setSelectedFund] = useState<WorkingCapitalFundCode | 'consolidated'>('office_operating');
  const [section, setSection] = useState<ViewSection>('statement');
  const [displayUsdRate, setDisplayUsdRate] = useState<number>(16200);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [bundle, setBundle] = useState<WorkingCapitalLoadedBundle | null>(null);

  // Add USD Fund Receipt Modal
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [rcDate, setRcDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [rcSender, setRcSender] = useState('Partner Remittance (USD)');
  const [rcFund, setRcFund] = useState<Exclude<WorkingCapitalFundCode, 'unallocated'>>('office_operating');
  const [rcUsd, setRcUsd] = useState('');
  const [rcIdr, setRcIdr] = useState('');
  const [rcRate, setRcRate] = useState('');
  const [rcFeeIdr, setRcFeeIdr] = useState('0');
  const [rcRef, setRcRef] = useState('');
  const [rcRemarks, setRcRemarks] = useState('');
  const [savingReceipt, setSavingReceipt] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);

  // Split / Reassign Fund Modal
  const [splitRow, setSplitRow] = useState<WorkingCapitalLedgerRow | null>(null);
  const [splits, setSplits] = useState<
    Array<{ fundCode: Exclude<WorkingCapitalFundCode, 'unallocated'>; allocatedIdr: string; reason: string }>
  >([]);
  const [savingSplit, setSavingSplit] = useState(false);
  const [splitError, setSplitError] = useState<string | null>(null);

  // Working Capital Request controls
  const [expectedRequestRate, setExpectedRequestRate] = useState<string>('16200');
  const [safetyBufferIdr, setSafetyBufferIdr] = useState<string>('0');
  const [confirmedFutureReceiptsIdr, setConfirmedFutureReceiptsIdr] = useState<string>('0');
  const [manualAdjustedIdr, setManualAdjustedIdr] = useState<string>('');

  const { startDate, endDate, periodLabel } = useMemo(() => {
    if (periodMode === 'monthly') {
      const b = monthBounds(selectedMonth);
      return { startDate: b.start, endDate: b.end, periodLabel: b.label };
    }
    if (periodMode === 'annual') {
      return {
        startDate: `${selectedYear}-01-01`,
        endDate: `${selectedYear}-12-31`,
        periodLabel: `FY ${selectedYear}`,
      };
    }
    return {
      startDate: customStart,
      endDate: customEnd,
      periodLabel: `${customStart} to ${customEnd}`,
    };
  }, [periodMode, selectedMonth, selectedYear, customStart, customEnd]);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchWorkingCapitalReport({
        startDate,
        endDate,
        displayUsdIdrRate: displayUsdRate,
      });
      setBundle(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load working capital report');
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate, displayUsdRate]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const activeSummary = useMemo(() => {
    if (!bundle) return null;
    if (selectedFund === 'consolidated') return bundle.report.consolidatedSummary;
    return (
      bundle.report.fundSummaries.find((f) => f.fundCode === selectedFund) ??
      bundle.report.consolidatedSummary
    );
  }, [bundle, selectedFund]);

  const requestCalc = useMemo(() => {
    if (!bundle || !activeSummary) return null;
    const f30 = bundle.forecast.horizons.find((h) => h.horizonDays === 30);
    // Fund-specific obligations & predicted expenses (never duplicate payroll/tax/petty cash across funds)
    let unpaidObligations = 0;
    let predictedExpenses = 0;
    if (f30) {
      if (selectedFund === 'office_operating') {
        unpaidObligations = f30.taxObligationsIdr;
        predictedExpenses = f30.payrollAndRecurringIdr + f30.pettyCashReplenishmentIdr;
      } else if (selectedFund === 'product_import_logistics') {
        unpaidObligations = f30.supplierPaymentsIdr + f30.importAndDutyIdr;
        predictedExpenses = 0;
      } else if (selectedFund === 'consolidated') {
        unpaidObligations = f30.supplierPaymentsIdr + f30.importAndDutyIdr + f30.taxObligationsIdr;
        predictedExpenses = f30.payrollAndRecurringIdr + f30.pettyCashReplenishmentIdr;
      }
    }

    return calculateWorkingCapitalRequest({
      fundCode: selectedFund === 'consolidated' ? 'office_operating' : selectedFund,
      currentBalanceIdr: activeSummary.closingBalanceIdr,
      upcomingUnpaidObligationsIdr: unpaidObligations,
      predictedFutureExpensesIdr: predictedExpenses,
      safetyBufferIdr: Number(safetyBufferIdr) || 0,
      confirmedFutureReceiptsIdr: Number(confirmedFutureReceiptsIdr) || 0,
      expectedUsdIdrRate: Number(expectedRequestRate) || displayUsdRate,
      manualOverrideIdr: manualAdjustedIdr.trim() ? Number(manualAdjustedIdr) : null,
    });
  }, [
    bundle,
    activeSummary,
    selectedFund,
    safetyBufferIdr,
    confirmedFutureReceiptsIdr,
    expectedRequestRate,
    displayUsdRate,
    manualAdjustedIdr,
  ]);

  const handleSaveReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    setReceiptError(null);
    const usd = Number(rcUsd);
    const idr = Number(rcIdr);
    const rate = Number(rcRate) || calculateEffectiveUsdIdrRate(usd, idr) || 0;
    if (!(usd > 0) || !(idr > 0) || !(rate > 0)) {
      setReceiptError('Enter positive USD amount, IDR received, and valid exchange rate.');
      return;
    }
    setSavingReceipt(true);
    try {
      await saveWorkingCapitalReceipt({
        receiptDate: rcDate,
        sender: rcSender,
        fundCode: rcFund,
        usdAmount: usd,
        exchangeRate: rate,
        idrReceived: idr,
        bankChargesIdr: Number(rcFeeIdr) || 0,
        bankReference: rcRef,
        remarks: rcRemarks,
      });
      setReceiptModalOpen(false);
      setRcUsd('');
      setRcIdr('');
      setRcRate('');
      setRcRef('');
      setRcRemarks('');
      await loadReport();
    } catch (err) {
      setReceiptError(err instanceof Error ? err.message : 'Failed to save fund receipt');
    } finally {
      setSavingReceipt(false);
    }
  };

  const openSplitModal = (row: WorkingCapitalLedgerRow) => {
    if (row.sourceType === 'receipt') return;
    setSplitRow(row);
    setSplitError(null);
    setSplits([
      {
        fundCode:
          row.fundCode === 'unallocated' ? 'office_operating' : row.fundCode,
        allocatedIdr: String(row.debitIdr || row.creditIdr),
        reason: '',
      },
    ]);
  };

  const handleSaveSplit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!splitRow || splitRow.sourceType === 'receipt') return;
    setSplitError(null);
    const totalTarget = splitRow.debitIdr || splitRow.creditIdr;
    const sumSplit = splits.reduce((s, sp) => s + (Number(sp.allocatedIdr) || 0), 0);
    if (sumSplit > totalTarget + 0.05) {
      setSplitError(`Split total (${formatIdrCode(sumSplit)}) exceeds transaction amount (${formatIdrCode(totalTarget)}).`);
      return;
    }
    setSavingSplit(true);
    try {
      await saveWorkingCapitalOverride({
        sourceType: splitRow.sourceType,
        sourceId: splitRow.sourceId,
        splits: splits
          .filter((s) => Number(s.allocatedIdr) > 0)
          .map((s) => ({
            fundCode: s.fundCode,
            allocatedIdr: Number(s.allocatedIdr),
            overrideReason: s.reason,
          })),
      });
      setSplitRow(null);
      await loadReport();
    } catch (err) {
      setSplitError(err instanceof Error ? err.message : 'Failed to save split allocation');
    } finally {
      setSavingSplit(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <Wallet className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-bold text-slate-900">
              PT. SHUBHAM ANZEN PHARMA JAYA — Working Capital &amp; Fund Utilisation
            </h2>
            {bundle?.report.isProvisional && (
              <FinanceBadge status="pending">PROVISIONAL (Missing FX)</FinanceBadge>
            )}
          </div>
          <p className="text-[11px] text-slate-500">
            Simple monthly cash fund ledger (IDR base &amp; USD secondary reporting). Excludes unpaid accruals and internal transfers.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {canManage && (
            <FinanceButton
              variant="primary"
              onClick={() => setReceiptModalOpen(true)}
              className="inline-flex items-center gap-1 text-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Fund Receipt (USD)</span>
            </FinanceButton>
          )}
          {bundle && activeSummary && (
            <>
              <FinanceButton
                onClick={() =>
                  exportWorkingCapitalExcel({
                    report: bundle.report,
                    activeSummary,
                    requestCalc,
                    periodLabel,
                  })
                }
                className="inline-flex items-center gap-1 text-xs"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Excel</span>
              </FinanceButton>
              <FinanceButton
                onClick={() =>
                  exportWorkingCapitalPdf({
                    report: bundle.report,
                    activeSummary,
                    requestCalc,
                    periodLabel,
                  })
                }
                className="inline-flex items-center gap-1 text-xs"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>PDF</span>
              </FinanceButton>
            </>
          )}
          <FinanceButton onClick={loadReport} disabled={loading} className="inline-flex items-center gap-1 text-xs">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </FinanceButton>
        </div>
      </div>

      {/* Period & Display Rate Controls */}
      <div className="bg-white border border-slate-200 rounded-lg p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded border border-slate-300 overflow-hidden">
            {(['monthly', 'annual', 'custom'] as PeriodMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setPeriodMode(m)}
                className={`px-2.5 py-1 capitalize ${periodMode === m ? 'bg-blue-600 text-white' : 'bg-white text-slate-700'}`}
              >
                {m}
              </button>
            ))}
          </div>
          {periodMode === 'monthly' && (
            <input
              type="month"
              value={selectedMonth}
              onChange={(e) => setSelectedMonth(e.target.value)}
              className="border border-slate-300 rounded px-2 py-1 text-xs"
            />
          )}
          {periodMode === 'annual' && (
            <input
              type="number"
              min="2025"
              max="2035"
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              className="w-24 border border-slate-300 rounded px-2 py-1 text-xs"
            />
          )}
          {periodMode === 'custom' && (
            <div className="flex items-center gap-1">
              <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)} className="border border-slate-300 rounded px-2 py-1 text-xs" />
              <span>to</span>
              <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} className="border border-slate-300 rounded px-2 py-1 text-xs" />
            </div>
          )}
        </div>

        <label className="flex items-center gap-1.5 text-slate-600">
          <span>Display Rate (IDR/USD):</span>
          <input
            type="number"
            min="1"
            step="10"
            value={displayUsdRate}
            onChange={(e) => setDisplayUsdRate(Math.max(1, Number(e.target.value) || 16200))}
            className="w-24 border border-slate-300 rounded px-2 py-1 text-right font-mono text-xs"
          />
        </label>
      </div>

      {/* Warnings / Schema Notice */}
      {bundle?.warnings.map((w, idx) => (
        <div key={idx} className="bg-amber-50 border border-amber-200 rounded px-3 py-1.5 text-xs text-amber-800 flex items-center gap-2">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{w}</span>
        </div>
      ))}
      {error && <div className="bg-rose-50 border border-rose-200 rounded px-3 py-2 text-xs text-rose-700">{error}</div>}

      {/* Fund Selector Tabs */}
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => setSelectedFund('consolidated')}
          className={`px-3 py-1.5 rounded text-xs font-medium border ${
            selectedFund === 'consolidated'
              ? 'bg-slate-900 text-white border-slate-900'
              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
          }`}
        >
          Consolidated
        </button>
        {WORKING_CAPITAL_FUNDS.map((f) => {
          const sum = bundle?.report.fundSummaries.find((s) => s.fundCode === f.code);
          const count = sum?.rows.length ?? 0;
          return (
            <button
              key={f.code}
              type="button"
              onClick={() => setSelectedFund(f.code)}
              className={`px-3 py-1.5 rounded text-xs font-medium border flex items-center gap-1.5 ${
                selectedFund === f.code
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <span>{f.name}</span>
              <span className={`px-1.5 py-0.2 rounded text-[10px] ${selectedFund === f.code ? 'bg-blue-500 text-white' : 'bg-slate-100 text-slate-600'}`}>
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Summary KPI Bar (IDR + USD) */}
      {activeSummary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
          <div className="bg-white border border-slate-200 rounded-lg p-2.5">
            <div className="text-[11px] text-slate-500">Opening Balance ({periodLabel})</div>
            <div className="font-bold text-slate-900 font-mono mt-0.5">{formatIdrCode(activeSummary.openingBalanceIdr)}</div>
            <div className="text-[11px] text-slate-500 font-mono">{formatUsdCode(activeSummary.openingBalanceUsd)}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-2.5">
            <div className="text-[11px] text-emerald-700">Funds Received / Credits</div>
            <div className="font-bold text-emerald-800 font-mono mt-0.5">{formatIdrCode(activeSummary.totalCreditsIdr)}</div>
            <div className="text-[11px] text-emerald-600 font-mono">{formatUsdCode(activeSummary.totalCreditsUsd)}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-2.5">
            <div className="text-[11px] text-rose-700">Cash Utilisation / Debits</div>
            <div className="font-bold text-rose-800 font-mono mt-0.5">{formatIdrCode(activeSummary.totalDebitsIdr)}</div>
            <div className="text-[11px] text-rose-600 font-mono">{formatUsdCode(activeSummary.totalDebitsUsd)}</div>
          </div>
          <div className={`border rounded-lg p-2.5 ${activeSummary.closingBalanceIdr < 0 ? 'bg-rose-50 border-rose-200' : 'bg-blue-50 border-blue-200'}`}>
            <div className="text-[11px] text-slate-600">Closing Available / (Shortage)</div>
            <div className={`font-bold font-mono mt-0.5 ${activeSummary.closingBalanceIdr < 0 ? 'text-rose-800' : 'text-blue-900'}`}>
              {formatIdrCode(activeSummary.closingBalanceIdr)}
            </div>
            <div className="text-[11px] text-slate-600 font-mono">{formatUsdCode(activeSummary.closingBalanceUsd)}</div>
          </div>
        </div>
      )}

      {/* Section Subtabs */}
      <div className="flex items-center gap-2 border-b border-slate-200 text-xs">
        <button
          type="button"
          onClick={() => setSection('statement')}
          className={`px-3 py-1.5 font-medium border-b-2 ${section === 'statement' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600'}`}
        >
          Monthly Statement (DATE | SUBJECT | CREDIT | DEBIT | BALANCE)
        </button>
        <button
          type="button"
          onClick={() => setSection('request')}
          className={`px-3 py-1.5 font-medium border-b-2 ${section === 'request' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600'}`}
        >
          Working Capital Request
        </button>
        <button
          type="button"
          onClick={() => setSection('bridge')}
          className={`px-3 py-1.5 font-medium border-b-2 ${section === 'bridge' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600'}`}
        >
          GL Bridge &amp; Consolidated Summary
        </button>
      </div>

      {/* SECTION 1: Simple Statement */}
      {section === 'statement' && activeSummary && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="text-left px-3 py-2 font-semibold">DATE</th>
                  <th className="text-left px-3 py-2 font-semibold">SUBJECT</th>
                  <th className="text-right px-3 py-2 font-semibold">CREDIT (IDR)</th>
                  <th className="text-right px-3 py-2 font-semibold">DEBIT (IDR)</th>
                  <th className="text-right px-3 py-2 font-semibold">BALANCE (IDR)</th>
                  <th className="text-right px-3 py-2 font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums">
                <tr className="bg-slate-50/70 font-medium text-slate-700">
                  <td className="px-3 py-1.5">Opening</td>
                  <td className="px-3 py-1.5">Opening Balance Carried Forward</td>
                  <td className="px-3 py-1.5 text-right">—</td>
                  <td className="px-3 py-1.5 text-right">—</td>
                  <td className="px-3 py-1.5 text-right font-mono">{formatIdrCode(activeSummary.openingBalanceIdr)}</td>
                  <td className="px-3 py-1.5" />
                </tr>
                {activeSummary.rows.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50">
                    <td className="px-3 py-1.5 whitespace-nowrap text-slate-700">{row.date}</td>
                    <td className="px-3 py-1.5">
                      <div className="text-slate-900 font-medium">{row.subject}</div>
                      <div className="text-[10px] text-slate-500 flex flex-wrap items-center gap-2">
                        <span>{row.taxClassification.replace(/_/g, ' ')}</span>
                        {row.isSplit && <FinanceBadge status="pending">Split</FinanceBadge>}
                        {row.isOverride && <FinanceBadge status="approved">Override</FinanceBadge>}
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-emerald-700 whitespace-nowrap">
                      {row.creditIdr > 0 ? formatIdrCode(row.creditIdr) : ''}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono text-rose-700 whitespace-nowrap">
                      {row.debitIdr > 0 ? formatIdrCode(row.debitIdr) : ''}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {formatIdrCode(row.balanceIdr)}
                    </td>
                    <td className="px-3 py-1.5 text-right whitespace-nowrap space-x-1">
                      {row.drillDownTab && row.drillDownId && onDrillDownRecord && (
                        <button
                          type="button"
                          onClick={() => onDrillDownRecord(row.drillDownTab!, row.drillDownId!)}
                          className="text-blue-600 hover:text-blue-800 p-1"
                          title="Open source record"
                        >
                          <ExternalLink className="w-3.5 h-3.5 inline" />
                        </button>
                      )}
                      {canManage && row.sourceType !== 'receipt' && (
                        <button
                          type="button"
                          onClick={() => openSplitModal(row)}
                          className="text-slate-600 hover:text-slate-900 p-1"
                          title="Reassign or Split Fund"
                        >
                          <Split className="w-3.5 h-3.5 inline" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {activeSummary.rows.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center text-slate-500">
                      No cash movements recorded for this fund in {periodLabel}.
                    </td>
                  </tr>
                )}
              </tbody>
              <tfoot className="bg-slate-100 border-t border-slate-300 font-bold text-slate-900 tabular-nums">
                <tr>
                  <td className="px-3 py-2">TOTAL</td>
                  <td className="px-3 py-2">Closing Balance ({formatUsdCode(activeSummary.closingBalanceUsd)})</td>
                  <td className="px-3 py-2 text-right font-mono text-emerald-800">{formatIdrCode(activeSummary.totalCreditsIdr)}</td>
                  <td className="px-3 py-2 text-right font-mono text-rose-800">{formatIdrCode(activeSummary.totalDebitsIdr)}</td>
                  <td className="px-3 py-2 text-right font-mono">{formatIdrCode(activeSummary.closingBalanceIdr)}</td>
                  <td className="px-3 py-2" />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* SECTION 2: Working Capital Request */}
      {section === 'request' && requestCalc && (
        <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-slate-900">Next Working Capital Funding Request (USD &amp; IDR)</h3>
            <span className="text-[11px] text-slate-500">Planning &amp; export only — does not post accounting journals.</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <label className="space-y-1">
              <span className="text-slate-600 block">Expected USD/IDR Rate</span>
              <input
                type="number"
                min="1"
                step="10"
                value={expectedRequestRate}
                onChange={(e) => setExpectedRequestRate(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Optional Safety Buffer (IDR)</span>
              <input
                type="number"
                min="0"
                value={safetyBufferIdr}
                onChange={(e) => setSafetyBufferIdr(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Confirmed Future Receipts (IDR)</span>
              <input
                type="number"
                min="0"
                value={confirmedFutureReceiptsIdr}
                onChange={(e) => setConfirmedFutureReceiptsIdr(e.target.value)}
                className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
              />
            </label>
          </div>
          <div className="border border-slate-200 rounded divide-y divide-slate-100 tabular-nums">
            <div className="flex justify-between px-3 py-1.5"><span>Current Available / (Shortage)</span><span className="font-mono font-medium">{formatIdrCode(requestCalc.currentBalanceIdr)}</span></div>
            <div className="flex justify-between px-3 py-1.5"><span>+ Upcoming Unpaid Obligations (30d)</span><span className="font-mono">{formatIdrCode(requestCalc.upcomingUnpaidObligationsIdr)}</span></div>
            <div className="flex justify-between px-3 py-1.5"><span>+ Predicted Future Expenses (Payroll, Recurring &amp; Petty Cash)</span><span className="font-mono">{formatIdrCode(requestCalc.predictedFutureExpensesIdr)}</span></div>
            <div className="flex justify-between px-3 py-1.5"><span>+ Safety Buffer</span><span className="font-mono">{formatIdrCode(requestCalc.safetyBufferIdr)}</span></div>
            <div className="flex justify-between px-3 py-1.5"><span>- Confirmed Future Receipts</span><span className="font-mono">{formatIdrCode(requestCalc.confirmedFutureReceiptsIdr)}</span></div>
            <div className="flex justify-between px-3 py-2 bg-slate-50 font-bold"><span>Recommended Request (IDR)</span><span className="font-mono text-blue-800">{formatIdrCode(requestCalc.recommendedIdr)}</span></div>
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-blue-50">
              <span className="font-bold text-blue-900">Confirmed Request (Adjust IDR if needed)</span>
              <div className="flex items-center gap-3">
                <input
                  type="number"
                  min="0"
                  placeholder={String(requestCalc.recommendedIdr)}
                  value={manualAdjustedIdr}
                  onChange={(e) => setManualAdjustedIdr(e.target.value)}
                  className="w-36 border border-blue-300 rounded px-2 py-1 text-right font-mono bg-white"
                />
                <span className="font-bold font-mono text-blue-900">{formatUsdCode(requestCalc.requestedUsd)}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SECTION 3: GL Bridge & Consolidated Summary */}
      {section === 'bridge' && bundle && (
        <div className="space-y-3">
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-3 py-2 border-b border-slate-200 font-semibold text-xs text-slate-800 flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-blue-600" />
              <span>Consolidated Summary Across All Funds ({periodLabel})</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs tabular-nums">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="text-left px-3 py-1.5 font-medium">Fund</th>
                    <th className="text-right px-3 py-1.5 font-medium">Opening (IDR)</th>
                    <th className="text-right px-3 py-1.5 font-medium">Credits (IDR)</th>
                    <th className="text-right px-3 py-1.5 font-medium">Debits (IDR)</th>
                    <th className="text-right px-3 py-1.5 font-medium">Closing (IDR)</th>
                    <th className="text-right px-3 py-1.5 font-medium">Closing (USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {bundle.report.fundSummaries.map((f) => (
                    <tr key={f.fundCode}>
                      <td className="px-3 py-1.5 font-medium">{f.fundName}</td>
                      <td className="px-3 py-1.5 text-right font-mono">{formatIdrCode(f.openingBalanceIdr)}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-emerald-700">{formatIdrCode(f.totalCreditsIdr)}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-rose-700">{formatIdrCode(f.totalDebitsIdr)}</td>
                      <td className="px-3 py-1.5 text-right font-mono font-semibold">{formatIdrCode(f.closingBalanceIdr)}</td>
                      <td className="px-3 py-1.5 text-right font-mono text-slate-600">{formatUsdCode(f.closingBalanceUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-3 text-xs space-y-1.5 tabular-nums">
            <h4 className="font-bold text-slate-800">Net Consolidated Bank &amp; Cash GL Reconciliation ({periodLabel})</h4>
            <div className="flex justify-between"><span>Posted Net GL Bank &amp; Petty Cash Outflows (journal_entry_lines, IDR)</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.glBankAndCashOutflowsIdr)}</span></div>
            <div className="flex justify-between text-slate-600"><span>Less: Unmatched / Direct GL Outflows</span><span className="font-mono">-{formatIdrCode(bundle.report.glBridge.unmatchedGlOutflowsIdr)}</span></div>
            <div className="flex justify-between font-semibold"><span>Working Capital External Cash Utilisation (All Funds)</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.workingCapitalExternalDebitsIdr)}</span></div>
            <div className="flex justify-between text-amber-700"><span>Unallocated / Review Bucket</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.unallocatedDebitsIdr)}</span></div>
            <div className="flex justify-between border-t border-slate-200 pt-1.5 font-semibold"><span>Unexplained GL Reconciliation Variance</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.unexplainedVarianceIdr)}</span></div>
            <div className="border-t border-slate-200 pt-2 mt-2 space-y-1 text-slate-600">
              <div className="font-semibold text-slate-700">Gross Bank Statement Reconciliation (Reference)</div>
              <div className="flex justify-between"><span>Gross Bank Statement Debits (IDR)</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.bankStatementDebitsIdr)}</span></div>
              <div className="flex justify-between"><span>Excluded Internal Transfers &amp; PC Replenishments (Net 0 in GL)</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.excludedInternalTransfersIdr)}</span></div>
              <div className="flex justify-between"><span>Unmatched Bank Statement Debits</span><span className="font-mono">{formatIdrCode(bundle.report.glBridge.unmatchedBankDebitsIdr)}</span></div>
            </div>
          </div>
        </div>
      )}

      {/* Add Fund Receipt (USD) Modal */}
      {receiptModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <form onSubmit={handleSaveReceipt} className="bg-white rounded-lg shadow-xl border border-slate-200 w-full max-w-md p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 pb-2">
              <h3 className="font-bold text-sm text-slate-900">Add Fund Receipt (USD → IDR)</h3>
              <button type="button" onClick={() => setReceiptModalOpen(false)} className="text-slate-500 hover:text-slate-800 font-bold">✕</button>
            </div>
            {receiptError && <div className="p-2 bg-rose-50 border border-rose-200 text-rose-700 rounded">{receiptError}</div>}
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-slate-600 block">Receipt Date</span>
                <input type="date" required value={rcDate} onChange={(e) => setRcDate(e.target.value)} className="w-full border border-slate-300 rounded px-2 py-1" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600 block">Target Fund</span>
                <select value={rcFund} onChange={(e) => setRcFund(e.target.value as any)} className="w-full border border-slate-300 rounded px-2 py-1 bg-white">
                  {WORKING_CAPITAL_FUNDS.filter((f) => f.code !== 'unallocated').map((f) => (
                    <option key={f.code} value={f.code}>{f.name}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="space-y-1 block">
              <span className="text-slate-600 block">Sender</span>
              <input type="text" required value={rcSender} onChange={(e) => setRcSender(e.target.value)} className="w-full border border-slate-300 rounded px-2 py-1" />
            </label>
            <div className="grid grid-cols-3 gap-2">
              <label className="space-y-1">
                <span className="text-slate-600 block">USD Sent</span>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={rcUsd}
                  onChange={(e) => {
                    const v = e.target.value;
                    setRcUsd(v);
                    const calc = calculateEffectiveUsdIdrRate(Number(v), Number(rcIdr));
                    if (calc) setRcRate(String(calc));
                  }}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600 block">Actual IDR Received</span>
                <input
                  type="number"
                  step="0.01"
                  required
                  value={rcIdr}
                  onChange={(e) => {
                    const v = e.target.value;
                    setRcIdr(v);
                    const calc = calculateEffectiveUsdIdrRate(Number(rcUsd), Number(v));
                    if (calc) setRcRate(String(calc));
                  }}
                  className="w-full border border-slate-300 rounded px-2 py-1 font-mono"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600 block">FX Rate (IDR/USD)</span>
                <input type="number" step="0.0001" required value={rcRate} onChange={(e) => setRcRate(e.target.value)} className="w-full border border-slate-300 rounded px-2 py-1 font-mono" />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-slate-600 block">Bank Charges (IDR)</span>
                <input type="number" min="0" value={rcFeeIdr} onChange={(e) => setRcFeeIdr(e.target.value)} className="w-full border border-slate-300 rounded px-2 py-1 font-mono" />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600 block">Bank Reference</span>
                <input type="text" value={rcRef} onChange={(e) => setRcRef(e.target.value)} className="w-full border border-slate-300 rounded px-2 py-1" />
              </label>
            </div>
            <label className="space-y-1 block">
              <span className="text-slate-600 block">Remarks</span>
              <input type="text" value={rcRemarks} onChange={(e) => setRcRemarks(e.target.value)} className="w-full border border-slate-300 rounded px-2 py-1" />
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <FinanceButton type="button" onClick={() => setReceiptModalOpen(false)}>Cancel</FinanceButton>
              <FinanceButton type="submit" variant="primary" disabled={savingReceipt}>
                {savingReceipt ? 'Saving...' : 'Save Fund Receipt'}
              </FinanceButton>
            </div>
          </form>
        </div>
      )}

      {/* Split / Override Fund Modal */}
      {splitRow && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-4">
          <form onSubmit={handleSaveSplit} className="bg-white rounded-lg shadow-xl border border-slate-200 w-full max-w-md p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 pb-2">
              <h3 className="font-bold text-sm text-slate-900">Split / Reassign Fund Allocation</h3>
              <button type="button" onClick={() => setSplitRow(null)} className="text-slate-500 hover:text-slate-800 font-bold">✕</button>
            </div>
            <div className="p-2 bg-slate-50 rounded border border-slate-200">
              <div className="font-medium">{splitRow.subject}</div>
              <div className="font-mono text-slate-600 mt-0.5">Total: {formatIdrCode(splitRow.debitIdr || splitRow.creditIdr)}</div>
            </div>
            {splitError && <div className="p-2 bg-rose-50 border border-rose-200 text-rose-700 rounded">{splitError}</div>}
            <div className="space-y-2">
              {splits.map((sp, i) => (
                <div key={i} className="grid grid-cols-12 gap-1.5 items-center">
                  <select
                    value={sp.fundCode}
                    onChange={(e) => setSplits((prev) => prev.map((x, idx) => (idx === i ? { ...x, fundCode: e.target.value as any } : x)))}
                    className="col-span-6 border border-slate-300 rounded px-2 py-1 bg-white"
                  >
                    {WORKING_CAPITAL_FUNDS.filter((f) => f.code !== 'unallocated').map((f) => (
                      <option key={f.code} value={f.code}>{f.name}</option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={sp.allocatedIdr}
                    onChange={(e) => setSplits((prev) => prev.map((x, idx) => (idx === i ? { ...x, allocatedIdr: e.target.value } : x)))}
                    className="col-span-5 border border-slate-300 rounded px-2 py-1 text-right font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setSplits((prev) => prev.filter((_, idx) => idx !== i))}
                    className="col-span-1 text-rose-600 font-bold"
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={() => setSplits((prev) => [...prev, { fundCode: 'warehouse_bizpark', allocatedIdr: '0', reason: '' }])}
                className="text-blue-600 hover:underline text-[11px] font-medium"
              >
                + Add Fund Split
              </button>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <FinanceButton type="button" onClick={() => setSplitRow(null)}>Cancel</FinanceButton>
              <FinanceButton type="submit" variant="primary" disabled={savingSplit}>
                {savingSplit ? 'Saving...' : 'Save Allocation'}
              </FinanceButton>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
