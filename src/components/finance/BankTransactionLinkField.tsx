import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Landmark, Link2, Search, Plus, Unlink, XCircle } from 'lucide-react';
import { FinanceModal as Modal } from './FinanceModal';
import {
  type BankTransactionLine,
  loadUnmatchedDebitBankTransactions,
} from './bankTransactionLinking';
import { isConfirmedExpenseBankLink } from '../../utils/expenseBankLinks';
import { formatCurrency } from '../../utils/currency';

interface BankTransactionLinkFieldProps {
  bankAccountId: string;
  selectedTransactionId?: string;
  linkedTransaction?: BankTransactionLine | null;
  linkedTransactions?: BankTransactionLine[];
  suggestedTransactions?: BankTransactionLine[];
  onConfirmSuggestion?: (transaction: BankTransactionLine) => void | Promise<void>;
  onRejectSuggestion?: (transaction: BankTransactionLine) => void | Promise<void>;
  confirmDisabled?: boolean;
  confirmDisabledMessage?: string;
  currentExpenseId?: string | null;
  currentJournalEntryId?: string | null;
  currentPettyCashId?: string | null;
  disabled?: boolean;
  disabledMessage?: string;
  canUnlink?: boolean;
  onSelect: (transaction: BankTransactionLine, allocationAmount?: number) => void | Promise<void>;
  onUnlink?: () => void | Promise<void>;
  onUnlinkTransaction?: (transaction: BankTransactionLine) => void | Promise<void>;
  direction?: 'debit' | 'credit' | 'both';
  candidateFilter?: (line: BankTransactionLine) => boolean;
  autoSelectSingle?: boolean;
  /** Used only to rank available candidates; it never excludes history. */
  documentDate?: string;
  documentOutstanding?: number;
  documentTotal?: number;
  documentLabel?: string;
}

function formatAmount(line: BankTransactionLine) {
  const currency = line.bank_accounts?.currency || 'IDR';
  const amount = Number(line.allocation_amount ?? line.debit_amount ?? line.credit_amount ?? 0);
  return formatCurrency(amount, currency);
}

function bankLabel(line: BankTransactionLine) {
  const bank = line.bank_accounts;
  return bank?.alias || bank?.bank_name || bank?.account_name || 'Bank';
}

export function BankTransactionLinkField({
  bankAccountId,
  selectedTransactionId = '',
  linkedTransaction,
  linkedTransactions,
  suggestedTransactions = [],
  onConfirmSuggestion,
  onRejectSuggestion,
  confirmDisabled = false,
  confirmDisabledMessage,
  currentExpenseId,
  currentJournalEntryId,
  currentPettyCashId,
  disabled = false,
  disabledMessage,
  canUnlink = false,
  onSelect,
  onUnlink,
  onUnlinkTransaction,
  direction = 'debit',
  candidateFilter,
  autoSelectSingle = false,
  documentDate,
  documentOutstanding,
  documentTotal,
  documentLabel = 'this document',
}: BankTransactionLinkFieldProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [transactions, setTransactions] = useState<BankTransactionLine[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(false);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [pendingTransaction, setPendingTransaction] = useState<BankTransactionLine | null>(null);

  const rankedTransactions = useMemo(() => {
    const documentDay = documentDate ? new Date(`${documentDate.slice(0, 10)}T00:00:00`).getTime() : NaN;
    const documentAmount = Math.max(0, Number(documentOutstanding || 0));
    const documentText = documentLabel.trim().toLowerCase();

    return [...transactions].sort((left, right) => {
      const dateDistance = (line: BankTransactionLine) => Number.isFinite(documentDay)
        ? Math.abs(new Date(`${line.transaction_date.slice(0, 10)}T00:00:00`).getTime() - documentDay)
        : 0;
      const amountDistance = (line: BankTransactionLine) => Math.abs(
        Number(line.remainingAmount ?? line.debit_amount ?? line.credit_amount ?? 0) - documentAmount,
      );
      const textDistance = (line: BankTransactionLine) => {
        if (!documentText) return 0;
        const lineText = [line.description, line.reference, bankLabel(line)].filter(Boolean).join(' ').toLowerCase();
        return lineText.includes(documentText) ? 0 : 1;
      };

      return dateDistance(left) - dateDistance(right)
        || amountDistance(left) - amountDistance(right)
        || textDistance(left) - textDistance(right)
        || right.transaction_date.localeCompare(left.transaction_date);
    });
  }, [transactions, documentDate, documentOutstanding, documentLabel]);

  const filteredTransactions = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    const numericQuery = query.replace(/,/g, '');
    const candidates = candidateFilter ? rankedTransactions.filter(candidateFilter) : rankedTransactions;
    if (!query) return candidates;

    return candidates.filter((line) => [
      line.transaction_date,
      line.description,
      line.reference,
      bankLabel(line),
      String(line.debit_amount ?? ''),
      String(line.credit_amount ?? ''),
      String(line.remainingAmount ?? ''),
    ].some((value) => {
      const normalized = value?.toLowerCase() || '';
      return normalized.includes(query) || (numericQuery.length > 0 && normalized.replace(/,/g, '').includes(numericQuery));
    }));
  }, [searchTerm, rankedTransactions, candidateFilter]);

  const loadTransactions = async (open = false) => {
    if (!bankAccountId || disabled) return;
    if (open) setDialogOpen(true);
    setLoading(true);
    try {
        const rows = await loadUnmatchedDebitBankTransactions({
          bankAccountId,
          direction,
        currentExpenseId,
        currentJournalEntryId,
        currentPettyCashId,
        includeLinked: false,
      });
      const candidates = candidateFilter ? rows.filter(candidateFilter) : rows;
      setTransactions(rows);
      if (autoSelectSingle && candidates.length === 1) await handleSelect(candidates[0]);
    } catch (error) {
      console.error('Error loading unmatched bank transactions:', error);
      alert('Failed to load unmatched bank transactions.');
      setDialogOpen(false);
    } finally {
      setLoading(false);
    }
  };

  const openDialog = async () => loadTransactions(true);

  const handleSelect = async (transaction: BankTransactionLine) => {
    if (documentOutstanding !== undefined) {
      setPendingTransaction(transaction);
      return;
    }
    await commitSelect(transaction);
  };

  const commitSelect = async (transaction: BankTransactionLine, allocationAmount?: number) => {
    setSubmittingId(transaction.id);
    try {
      await onSelect(transaction, allocationAmount);
      setDialogOpen(false);
      setSearchTerm('');
    } finally {
      setSubmittingId(null);
    }
  };

  const pendingBankTotal = Number(pendingTransaction?.debit_amount || pendingTransaction?.credit_amount || 0);
  const pendingAlreadyAllocated = Number(pendingTransaction?.allocatedAmount || 0);
  const pendingBankRemaining = Number(pendingTransaction?.remainingAmount ?? pendingBankTotal);
  const rawLinkedLines = linkedTransactions ?? (linkedTransaction ? [linkedTransaction] : []);
  const linkedLines = rawLinkedLines.filter((line) => isConfirmedExpenseBankLink(line));
  const suggestedLines = suggestedTransactions.filter((line) => !isConfirmedExpenseBankLink(line) && !line.manually_unlinked);
  const existingLinkedTotal = linkedLines.reduce(
    (sum, line) =>
      sum +
      Number(
        (line as { payment_kind?: string | null }).payment_kind === 'pph23'
          ? 0
          : (line.allocation_amount ?? line.debit_amount ?? line.credit_amount ?? 0)
      ),
    0
  );
  const pendingDocumentOutstanding = Math.max(0, Number(documentOutstanding || 0) - existingLinkedTotal);
  const pendingAllocation = Math.min(pendingBankRemaining, pendingDocumentOutstanding);
  const pendingBankAfter = Math.max(0, pendingBankRemaining - pendingAllocation);
  const pendingDocumentAfter = Math.max(0, pendingDocumentOutstanding - pendingAllocation);
  const hasReferenceColumn = filteredTransactions.some((line) => Boolean(line.reference?.trim()));

  const linkedView = linkedLines.length > 0 ? (() => {
    const linkedTotal = linkedLines.reduce((sum, line) => sum + Number(line.allocation_amount ?? line.debit_amount ?? line.credit_amount ?? 0), 0);
    const remainingBalance = documentTotal === undefined && documentOutstanding === undefined
      ? undefined
      : Math.max(0, Number(documentTotal ?? documentOutstanding ?? 0) - linkedTotal);
    return (
      <div>
        <label className="block text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-0.5">
          Link Bank Transaction
        </label>
        <div className="p-2 bg-green-50 border border-green-300 rounded space-y-1.5">
          <div className="flex items-center justify-between text-xs font-semibold text-green-900"><span className="flex items-center gap-1"><Landmark className="w-3 h-3" /> Linked Bank Transactions ({linkedLines.length})</span><span className="font-mono">Total linked: {formatCurrency(linkedTotal, linkedLines[0].bank_accounts?.currency || 'IDR')}</span></div>
          {linkedLines.map((line) => { const unlink = canUnlink ? (onUnlinkTransaction || onUnlink) : undefined; return <div key={line.id} className="flex items-center justify-between gap-2 rounded border border-green-200 bg-white px-2 py-1.5"><div className="min-w-0 text-[10px] text-gray-700"><div className="truncate font-medium">{new Date(line.transaction_date).toLocaleDateString('id-ID')} · {formatAmount(line)} · {line.description || 'No narration'}</div><div className="truncate text-gray-500">{line.reference ? `${line.reference} · ` : ''}{bankLabel(line)}</div></div>{unlink && <button type="button" onClick={() => void unlink(line)} disabled={disabled} className="shrink-0 inline-flex items-center gap-1 text-[10px] text-red-600 hover:text-red-800 disabled:text-gray-400"><Unlink className="w-3 h-3" /> Unlink</button>}</div>; })}
          {remainingBalance !== undefined && <div className="flex items-center justify-between text-[10px] font-semibold text-gray-700"><span>Remaining balance</span><span className={remainingBalance > 0.01 ? 'text-amber-700' : 'text-green-700'}>{formatCurrency(remainingBalance, linkedLines[0].bank_accounts?.currency || 'IDR')}</span></div>}
          <button type="button" onClick={() => void openDialog()} disabled={!bankAccountId || disabled} className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-700 hover:text-blue-900 disabled:text-gray-400"><Plus className="w-3 h-3" /> Add Bank Transaction</button>
        </div>
      </div>
    );
  })() : null;

  const suggestedView = suggestedLines.length > 0 ? (
    <div>
      <label className="block text-[10px] font-semibold text-amber-700 uppercase tracking-wide mb-0.5">
        Suggested Bank Match
      </label>
      <div className="p-2 bg-amber-50 border border-amber-300 rounded space-y-1.5">
        <div className="flex items-center justify-between text-xs font-semibold text-amber-900">
          <span className="flex items-center gap-1">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
            Suggested Bank Match — Awaiting Confirmation ({suggestedLines.length})
          </span>
          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-200/70 text-amber-900">
            Not yet paid / unreconciled
          </span>
        </div>
        {suggestedLines.map((line) => (
          <div key={line.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded border border-amber-200 bg-white px-2 py-1.5">
            <div className="min-w-0 text-[10px] text-gray-700">
              <div className="truncate font-medium">
                {new Date(line.transaction_date).toLocaleDateString('id-ID')} · {formatAmount(line)} · {line.description || 'No narration'}
              </div>
              <div className="truncate text-gray-500">
                {line.reference ? `${line.reference} · ` : ''}{bankLabel(line)} · Status: {line.matching_status || 'suggested'} / {line.reconciliation_status || 'needs_review'}
              </div>
            </div>
            {(onConfirmSuggestion || onRejectSuggestion) && (
              <div className="flex items-center gap-1.5 shrink-0">
                {onConfirmSuggestion && (
                  <button
                    type="button"
                    disabled={confirmDisabled || submittingId === line.id}
                    onClick={async () => {
                      setSubmittingId(line.id);
                      try {
                        await onConfirmSuggestion(line);
                      } finally {
                        setSubmittingId(null);
                      }
                    }}
                    title={confirmDisabled && confirmDisabledMessage ? confirmDisabledMessage : 'Confirm bank match & create canonical allocation'}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:bg-gray-200 disabled:text-gray-500"
                  >
                    <CheckCircle2 className="w-3 h-3" />
                    Confirm Match
                  </button>
                )}
                {onRejectSuggestion && (
                  <button
                    type="button"
                    disabled={submittingId === line.id}
                    onClick={async () => {
                      setSubmittingId(line.id);
                      try {
                        await onRejectSuggestion(line);
                      } finally {
                        setSubmittingId(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-semibold border border-red-200 text-red-700 hover:bg-red-50 disabled:opacity-50"
                  >
                    <XCircle className="w-3 h-3" />
                    Reject
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
        {confirmDisabled && confirmDisabledMessage && (
          <p className="text-[10px] text-amber-800">{confirmDisabledMessage}</p>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="space-y-2">
      {linkedView}
      {suggestedView}
      <label className="block text-[10px] font-semibold text-gray-500 uppercase tracking-wide mb-0.5">
        Link Bank Transaction
      </label>
      <button
        type="button"
        onClick={() => void openDialog()}
        disabled={!bankAccountId || disabled}
        className="w-full h-7 px-2 border border-gray-300 rounded text-xs text-left bg-white hover:bg-gray-50 disabled:bg-gray-50 disabled:text-gray-400 disabled:cursor-not-allowed flex items-center justify-between gap-2"
      >
        <span className="flex items-center gap-1.5 truncate">
          <Link2 className="w-3 h-3 shrink-0" />
          {selectedTransactionId ? 'Bank transaction selected' : 'Choose unmatched bank transaction'}
        </span>
        <Search className="w-3 h-3 shrink-0" />
      </button>
      {disabled && disabledMessage && (
        <p className="mt-0.5 text-[10px] text-amber-700">{disabledMessage}</p>
      )}

      <Modal
        isOpen={dialogOpen}
        onClose={() => { setDialogOpen(false); setSearchTerm(''); }}
        title="Link Bank Transaction"
        size="xl"
      >
        <div className="space-y-3">
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
            <input name="search_term" aria-label="Search date, amount, narration, reference, or bank..."
              autoFocus
              type="search"
              value={searchTerm}
              onChange={(event) => setSearchTerm(event.target.value)}
              placeholder="Search date, amount, narration, reference, or bank..."
              className="w-full h-8 pl-8 pr-3 text-xs border border-gray-300 rounded focus:outline-none focus:border-blue-400"
            />
          </div>
          <div className="border border-gray-200 rounded overflow-hidden">
            <div className="max-h-[50vh] overflow-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 sticky top-0 z-10">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold text-gray-600">Date</th>
                    <th className="px-3 py-2 text-right font-semibold text-gray-600">Amount</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-600">Currency</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-600">Direction</th>
                    <th className="px-3 py-2 text-left font-semibold text-gray-600">Narration</th>
                    {hasReferenceColumn && <th className="px-3 py-2 text-left font-semibold text-gray-600">Reference</th>}
                    <th className="px-3 py-2 text-left font-semibold text-gray-600">Bank</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {loading ? (
                    <tr><td colSpan={hasReferenceColumn ? 7 : 6} className="px-3 py-8 text-center text-gray-400">Loading transactions...</td></tr>
                  ) : filteredTransactions.length === 0 ? (
                    <tr><td colSpan={hasReferenceColumn ? 7 : 6} className="px-3 py-8 text-center text-gray-400">No matching bank transactions found</td></tr>
                  ) : filteredTransactions.map((line) => (
                    <tr
                      key={line.id}
                      onClick={() => { if (!line.isLinked) void handleSelect(line); }}
                      className={`${line.isLinked ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-blue-50'} ${selectedTransactionId === line.id ? 'bg-blue-50' : ''}`}
                    >
                      <td className="px-3 py-2 whitespace-nowrap">{new Date(line.transaction_date).toLocaleDateString('id-ID')}</td>
                      <td className="px-3 py-2 text-right font-mono font-semibold text-red-700 whitespace-nowrap">
                        <div>{formatAmount(line)}</div>
                        {Number(line.allocatedAmount || 0) > 0 && (
                          <div className="mt-0.5 text-[10px] font-medium text-amber-700">
                            Remaining: {formatCurrency(Number(line.remainingAmount || 0), line.bank_accounts?.currency || 'IDR')}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2">{line.bank_accounts?.currency || '—'}</td>
                      <td className="px-3 py-2">{line.debit_amount > 0 ? 'Money out' : 'Money in'}</td>
                      <td className="px-3 py-2 text-gray-700 min-w-[220px]">{line.description || '—'}</td>
                      {hasReferenceColumn && <td className="px-3 py-2 text-gray-600 font-mono">{line.reference?.trim() || ''}</td>}
                      <td className="px-3 py-2 text-gray-700 whitespace-nowrap">
                        {bankLabel(line)}
                        {submittingId === line.id && <span className="ml-1 text-blue-600">Linking...</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={!!pendingTransaction}
        onClose={() => setPendingTransaction(null)}
        title={pendingBankAfter > 0.01 || pendingDocumentAfter > 0.01 ? 'Confirm Partial Reconciliation' : 'Confirm Reconciliation'}
        size="sm"
        footer={<>
          <button type="button" onClick={() => setPendingTransaction(null)} className="px-3 py-2 text-xs border border-gray-300 rounded hover:bg-gray-50">Cancel</button>
          <button type="button" onClick={() => {
            if (!pendingTransaction) return;
            const selected = pendingTransaction;
            const confirmedAllocation = pendingAllocation;
            setPendingTransaction(null);
            void commitSelect(selected, confirmedAllocation);
          }} disabled={pendingAllocation <= 0.01} className="px-3 py-2 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50">
            {pendingBankAfter > 0.01 || pendingDocumentAfter > 0.01
              ? `Yes, Link ${formatCurrency(pendingAllocation, pendingTransaction?.bank_accounts?.currency || 'IDR')}`
              : 'Yes, Link'}
          </button>
        </>}
      >
        <div className="space-y-3 text-sm">
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 p-3 bg-gray-50 border rounded">
            <span className="text-gray-500">Bank transaction</span><span className="text-right font-semibold">{formatCurrency(pendingBankTotal, pendingTransaction?.bank_accounts?.currency || 'IDR')}</span>
            <span className="text-gray-500">Already allocated</span><span className="text-right">{formatCurrency(pendingAlreadyAllocated, pendingTransaction?.bank_accounts?.currency || 'IDR')}</span>
            <span className="text-gray-500">{documentLabel} outstanding</span><span className="text-right">{formatCurrency(pendingDocumentOutstanding, pendingTransaction?.bank_accounts?.currency || 'IDR')}</span>
            <span className="font-medium">Amount to link</span><span className="text-right font-bold text-blue-700">{formatCurrency(pendingAllocation, pendingTransaction?.bank_accounts?.currency || 'IDR')}</span>
            <span className="text-gray-500">Remaining bank balance</span><span className="text-right">{formatCurrency(pendingBankAfter, pendingTransaction?.bank_accounts?.currency || 'IDR')}</span>
            <span className="text-gray-500">Document remaining</span><span className="text-right">{formatCurrency(pendingDocumentAfter, pendingTransaction?.bank_accounts?.currency || 'IDR')}</span>
          </div>
          {(pendingBankAfter > 0.01 || pendingDocumentAfter > 0.01) && (
            <p className="text-amber-800 bg-amber-50 border border-amber-200 rounded p-3">
              You are linking {formatCurrency(pendingAllocation, pendingTransaction?.bank_accounts?.currency || 'IDR')} to this document.
              {pendingBankAfter > 0.01 && ` ${formatCurrency(pendingBankAfter, pendingTransaction?.bank_accounts?.currency || 'IDR')} will remain unreconciled and available for another document.`}
              {pendingDocumentAfter > 0.01 && ` ${formatCurrency(pendingDocumentAfter, pendingTransaction?.bank_accounts?.currency || 'IDR')} will remain outstanding on the document.`}
            </p>
          )}
        </div>
      </Modal>
    </div>
  );
}
