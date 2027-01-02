export const BANK_ALLOCATION_EPSILON = 0.01;

export type BankReconFilter = 'all' | 'unreconciled' | 'reconciled';

export interface JournalLineEvidence {
  account_id: string;
  debit?: number | null;
  credit?: number | null;
}

export interface JournalEvidence {
  id: string;
  entry_number?: string | null;
  entry_date?: string | null;
  source_module?: string | null;
  is_posted?: boolean | null;
  is_reversed?: boolean | null;
  is_cancelled?: boolean | null;
  lines?: JournalLineEvidence[] | null;
}

export interface AllocationEvidence {
  id: string;
  document_type: string;
  document_id: string;
  journal_entry_id?: string | null;
  allocation_amount: number;
  label?: string;
}

export interface EvaluateBankLineInput {
  debitAmount: number;
  creditAmount: number;
  allocations: AllocationEvidence[];
  entryMap: Map<string, JournalEvidence>;
  bankCoaId?: string | null;
  journalAllocatedTotals?: Map<string, number>;
  matchedEntryId?: string | null;
  manuallyUnlinked?: boolean | null;
  reconciliationStatus?: string | null;
  matchingStatus?: string | null;
  hasLegacyLink?: boolean;
  hasLegacyFundAllocation?: boolean;
  legacyFundAllocationAmount?: number;
}

export interface EvaluatedBankLine {
  bankAmount: number;
  linkedAmount: number;
  pendingDifference: number;
  isReconciled: boolean;
  reconBucket: 'reconciled' | 'unreconciled';
  isValidDirectJournal: boolean;
  hasInvalidJournalLink: boolean;
  isOverallocated: boolean;
  isAmountMismatch: boolean;
  isPartiallyAllocated: boolean;
  isSuggestedReview: boolean;
  exceptionReason: string | null;
  validAllocations: AllocationEvidence[];
  invalidAllocations: AllocationEvidence[];
}

export function isActivePostedJournal(journal: JournalEvidence | null | undefined): boolean {
  if (!journal) return false;
  return Boolean(journal.is_posted) && !journal.is_reversed && !journal.is_cancelled;
}

export function getJournalBankCoaImpact(
  journal: JournalEvidence | null | undefined,
  bankCoaId: string | null | undefined,
  direction: 'debit' | 'credit',
): number | null {
  if (!bankCoaId || !journal || !Array.isArray(journal.lines)) return null;
  let impact = 0;
  for (const line of journal.lines) {
    if (line.account_id !== bankCoaId) continue;
    const dr = Number(line.debit || 0);
    const cr = Number(line.credit || 0);
    // Bank statement debit (cash out) corresponds to GL Credit on the bank asset account;
    // Bank statement credit (cash in) corresponds to GL Debit on the bank asset account.
    impact += direction === 'debit' ? cr - dr : dr - cr;
  }
  return Math.round(impact * 100) / 100;
}

export function isValidBankJournalEvidence(
  journal: JournalEvidence | null | undefined,
  bankCoaId: string | null | undefined,
  direction: 'debit' | 'credit',
  expectedAmount: number,
  options?: { exactDirectMatch?: boolean; totalClaimedOnJournal?: number },
): boolean {
  if (!bankCoaId) return false;
  if (!isActivePostedJournal(journal)) return false;
  if (!Array.isArray(journal?.lines) || journal.lines.length === 0) return false;
  const impact = getJournalBankCoaImpact(journal, bankCoaId, direction);
  if (impact === null || impact < expectedAmount - BANK_ALLOCATION_EPSILON) {
    return false;
  }
  if (options?.exactDirectMatch && Math.abs(impact - expectedAmount) > BANK_ALLOCATION_EPSILON) {
    return false;
  }
  if (
    options?.totalClaimedOnJournal !== undefined &&
    options.totalClaimedOnJournal > impact + BANK_ALLOCATION_EPSILON
  ) {
    return false;
  }
  return true;
}

export function evaluateBankLineReconciliation(input: EvaluateBankLineInput): EvaluatedBankLine {
  const debit = Number(input.debitAmount || 0);
  const credit = Number(input.creditAmount || 0);
  const bankAmount = debit > 0 ? debit : credit;
  const direction: 'debit' | 'credit' = debit > 0 ? 'debit' : 'credit';

  const lineJournalTotals = new Map<string, number>();
  for (const alloc of input.allocations || []) {
    if (!alloc.journal_entry_id) continue;
    lineJournalTotals.set(
      alloc.journal_entry_id,
      (lineJournalTotals.get(alloc.journal_entry_id) || 0) + Number(alloc.allocation_amount || 0),
    );
  }

  const validAllocations: AllocationEvidence[] = [];
  const invalidAllocations: AllocationEvidence[] = [];

  for (const alloc of input.allocations || []) {
    const je = alloc.journal_entry_id ? input.entryMap.get(alloc.journal_entry_id) : undefined;
    const allocAmt = Number(alloc.allocation_amount || 0);
    const totalClaimed = alloc.journal_entry_id
      ? Math.max(
          lineJournalTotals.get(alloc.journal_entry_id) || 0,
          input.journalAllocatedTotals?.get(alloc.journal_entry_id) || 0,
        )
      : undefined;
    if (
      isValidBankJournalEvidence(je, input.bankCoaId, direction, allocAmt, {
        totalClaimedOnJournal: totalClaimed,
      })
    ) {
      validAllocations.push(alloc);
    } else {
      invalidAllocations.push(alloc);
    }
  }

  const directJe =
    !input.manuallyUnlinked && input.matchedEntryId
      ? input.entryMap.get(input.matchedEntryId)
      : undefined;

  const isConfirmedDirectStatus =
    input.matchingStatus === 'confirmed' ||
    input.reconciliationStatus === 'matched' ||
    input.reconciliationStatus === 'recorded';

  const hasDirectCandidate =
    !input.manuallyUnlinked &&
    Boolean(input.matchedEntryId) &&
    (input.allocations?.length || 0) === 0 &&
    !input.hasLegacyFundAllocation &&
    isConfirmedDirectStatus;

  const isValidDirectJournal =
    hasDirectCandidate &&
    isValidBankJournalEvidence(directJe, input.bankCoaId, direction, bankAmount, {
      exactDirectMatch: true,
    });

  const hasInvalidDirectJournal = hasDirectCandidate && !isValidDirectJournal;

  const validAllocSum = validAllocations.reduce(
    (sum, a) => sum + Number(a.allocation_amount || 0),
    0
  );
  const legacyFundAmt = input.hasLegacyFundAllocation
    ? Number(input.legacyFundAllocationAmount || 0)
    : 0;

  const linkedAmount = isValidDirectJournal
    ? bankAmount
    : validAllocSum + legacyFundAmt;

  const pendingDifference = Math.round((bankAmount - linkedAmount) * 100) / 100;
  const hasInvalidJournalLink = invalidAllocations.length > 0 || hasInvalidDirectJournal;
  const isOverallocated = linkedAmount > bankAmount + BANK_ALLOCATION_EPSILON;
  const isPartiallyAllocated =
    linkedAmount > BANK_ALLOCATION_EPSILON &&
    pendingDifference > BANK_ALLOCATION_EPSILON;
  const isAmountMismatch =
    linkedAmount > BANK_ALLOCATION_EPSILON &&
    Math.abs(pendingDifference) > BANK_ALLOCATION_EPSILON;

  const isSuggestedReview =
    (input.matchingStatus === 'suggested' ||
      input.reconciliationStatus === 'needs_review' ||
      input.reconciliationStatus === 'suggested' ||
      Boolean(input.hasLegacyLink)) &&
    linkedAmount <= BANK_ALLOCATION_EPSILON &&
    !hasInvalidDirectJournal;

  const hasValidEvidence =
    validAllocations.length > 0 ||
    Boolean(input.hasLegacyFundAllocation) ||
    isValidDirectJournal;

  const isReconciled =
    hasValidEvidence &&
    !hasInvalidJournalLink &&
    !isOverallocated &&
    Math.abs(pendingDifference) <= BANK_ALLOCATION_EPSILON;

  const reconBucket: 'reconciled' | 'unreconciled' = isReconciled
    ? 'reconciled'
    : 'unreconciled';

  let exceptionReason: string | null = null;
  if (!isReconciled) {
    if (!input.bankCoaId && (hasDirectCandidate || (input.allocations?.length || 0) > 0)) {
      exceptionReason = 'Bank account GL COA mapping is missing; cannot verify journal settlement';
    } else if (hasInvalidDirectJournal) {
      if (!isActivePostedJournal(directJe)) {
        exceptionReason = 'Direct journal link is missing, unposted, reversed, or cancelled';
      } else {
        const directImpact = getJournalBankCoaImpact(directJe, input.bankCoaId, direction);
        if (directImpact !== null && directImpact > bankAmount + BANK_ALLOCATION_EPSILON) {
          exceptionReason = `Direct journal bank impact (${directImpact.toLocaleString('id-ID')}) exceeds bank transaction amount (${bankAmount.toLocaleString('id-ID')})`;
        } else {
          exceptionReason = 'Linked journal does not post to this bank GL account with matching direction/amount (accrual-only or wrong account)';
        }
      }
    } else if (invalidAllocations.length > 0) {
      exceptionReason = `${invalidAllocations.length} allocation(s) lack an active posted bank-GL journal entry or exceed the journal's available bank amount`;
    } else if (isOverallocated) {
      exceptionReason = `Overallocated by ${Math.abs(pendingDifference).toLocaleString('id-ID')}`;
    } else if (isPartiallyAllocated) {
      exceptionReason = `Partially allocated — pending difference ${pendingDifference.toLocaleString('id-ID')}`;
    } else if (isSuggestedReview) {
      exceptionReason = 'Suggested match requires review & confirmation';
    } else {
      exceptionReason = 'Unmatched bank transaction';
    }
  }

  return {
    bankAmount,
    linkedAmount,
    pendingDifference,
    isReconciled,
    reconBucket,
    isValidDirectJournal,
    hasInvalidJournalLink,
    isOverallocated,
    isAmountMismatch,
    isPartiallyAllocated,
    isSuggestedReview,
    exceptionReason,
    validAllocations,
    invalidAllocations,
  };
}

export interface BankReconciliationBridgeInput {
  statementBalance: number;
  bookBalance: number;
  openingBalance: number;
  lines: Array<{
    date: string;
    debit: number;
    credit: number;
    linkedAmount: number;
    isReconciled: boolean;
    hasInvalidJournalLink?: boolean;
    isOverallocated?: boolean;
  }>;
  cutoffStartDate?: string;
  cutoffEndDate?: string;
}

export interface BankReconciliationBridgeResult {
  statementBalance: number;
  bookBalance: number;
  openingBalance: number;
  totalDifference: number;
  unmatchedReceipts: number;
  unmatchedDebits: number;
  partialAndMismatchNet: number;
  accrualOrInvalidJournalNet: number;
  totalExplainedDifference: number;
  unexplainedResidual: number;
  unreconciledCount: number;
  reconciledCount: number;
  cutoffStartDate?: string;
  cutoffEndDate?: string;
}

export function computeBankReconciliationBridge(
  input: BankReconciliationBridgeInput
): BankReconciliationBridgeResult {
  const scoped = input.lines.filter((l) => {
    const d = (l.date || '').split('T')[0];
    if (input.cutoffStartDate && d < input.cutoffStartDate) return false;
    if (input.cutoffEndDate && d > input.cutoffEndDate) return false;
    return true;
  });

  let unmatchedReceipts = 0;
  let unmatchedDebits = 0;
  let partialAndMismatchNet = 0;
  let accrualOrInvalidJournalNet = 0;
  let unreconciledCount = 0;
  let reconciledCount = 0;

  for (const l of scoped) {
    const debit = Number(l.debit || 0);
    const credit = Number(l.credit || 0);
    const linked = Number(l.linkedAmount || 0);

    if (l.isReconciled) {
      reconciledCount += 1;
      continue;
    }

    unreconciledCount += 1;
    if (l.hasInvalidJournalLink && linked <= BANK_ALLOCATION_EPSILON) {
      accrualOrInvalidJournalNet += credit - debit;
    } else if (linked <= BANK_ALLOCATION_EPSILON) {
      if (credit > 0) unmatchedReceipts += credit;
      if (debit > 0) unmatchedDebits += debit;
    } else {
      const bankAmt = debit > 0 ? debit : credit;
      const pending = bankAmt - linked;
      partialAndMismatchNet += credit > 0 ? pending : -pending;
    }
  }

  const totalDifference = Math.round((input.statementBalance - input.bookBalance) * 100) / 100;
  const roundedUnmatchedReceipts = Math.round(unmatchedReceipts * 100) / 100;
  const roundedUnmatchedDebits = Math.round(unmatchedDebits * 100) / 100;
  const roundedPartialNet = Math.round(partialAndMismatchNet * 100) / 100;
  const roundedInvalidNet = Math.round(accrualOrInvalidJournalNet * 100) / 100;

  const totalExplainedDifference =
    Math.round(
      (roundedUnmatchedReceipts -
        roundedUnmatchedDebits +
        roundedPartialNet +
        roundedInvalidNet) *
        100
    ) / 100;

  // Never plug unexplainedResidual to zero: expose genuine unlinked GL / timing / rounding differences.
  const unexplainedResidual =
    Math.round((totalDifference - totalExplainedDifference) * 100) / 100;

  return {
    statementBalance: input.statementBalance,
    bookBalance: input.bookBalance,
    openingBalance: input.openingBalance,
    totalDifference,
    unmatchedReceipts: roundedUnmatchedReceipts,
    unmatchedDebits: roundedUnmatchedDebits,
    partialAndMismatchNet: roundedPartialNet,
    accrualOrInvalidJournalNet: roundedInvalidNet,
    totalExplainedDifference,
    unexplainedResidual,
    unreconciledCount,
    reconciledCount,
    cutoffStartDate: input.cutoffStartDate,
    cutoffEndDate: input.cutoffEndDate,
  };
}
