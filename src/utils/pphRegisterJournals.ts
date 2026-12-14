export interface ActiveJournalRow {
  id: string;
  reference_id?: string | null;
  entry_number: string;
  source_module?: string | null;
  entry_date?: string | null;
  posted_at?: string | null;
  is_posted?: boolean | null;
  is_reversed?: boolean | null;
  is_cancelled?: boolean | null;
}

export interface PaymentJournalRef {
  id: string;
  entry_number: string;
  posted_at: string | null;
  entry_date: string | null;
}

export interface ResolvedExpenseJournals {
  journal_reference: string | null;
  journal_id: string | null;
  posting_date: string | null;
  journal_date: string | null;
  journal_status: 'Posted' | 'Not posted';
  payment_journals: PaymentJournalRef[];
}

export function extractPostingDate(postedAt?: string | null, entryDate?: string | null): string | null {
  if (postedAt && postedAt.trim()) {
    const trimmed = postedAt.trim();
    return trimmed.length >= 10 ? trimmed.slice(0, 10) : trimmed;
  }
  if (entryDate && entryDate.trim()) {
    const trimmed = entryDate.trim();
    return trimmed.length >= 10 ? trimmed.slice(0, 10) : trimmed;
  }
  return null;
}

export function isActivePostedJournal(j: ActiveJournalRow): boolean {
  return j.is_posted === true && j.is_reversed !== true && j.is_cancelled !== true;
}

export function isPrimaryExpenseJournal(j: ActiveJournalRow): boolean {
  if (!isActivePostedJournal(j)) return false;
  const mod = (j.source_module || '').toLowerCase().trim();
  if (mod === 'expense' || mod === 'expenses') return true;
  if (mod === 'expense_payment' || mod === 'payment_voucher') return false;
  if ((j.entry_number || '').toUpperCase().startsWith('EXP-PAY')) return false;
  return mod === '';
}

export function isPaymentJournal(j: ActiveJournalRow): boolean {
  if (!isActivePostedJournal(j)) return false;
  const mod = (j.source_module || '').toLowerCase().trim();
  if (mod === 'expense_payment' || mod === 'payment_voucher') return true;
  return (j.entry_number || '').toUpperCase().startsWith('EXP-PAY');
}

/**
 * Resolves primary expense journal (from reference_id + source_module in ('expense','expenses'))
 * and all associated payment journals (from expense_payment / EXP-PAY / bank & voucher allocations)
 * for a set of expense IDs. Never uses entry_date as posting_date when posted_at exists.
 */
export function buildExpenseJournalLookupMap(
  expenseIds: string[],
  journalRows: ActiveJournalRow[],
  linkedPaymentJournalIdsByExpense?: Map<string, string[]>
): Map<string, ResolvedExpenseJournals> {
  const result = new Map<string, ResolvedExpenseJournals>();
  const journalById = new Map<string, ActiveJournalRow>();
  const byReferenceId = new Map<string, ActiveJournalRow[]>();

  for (const j of journalRows) {
    if (!j?.id || !isActivePostedJournal(j)) continue;
    journalById.set(j.id, j);
    if (j.reference_id) {
      const list = byReferenceId.get(j.reference_id) || [];
      list.push(j);
      byReferenceId.set(j.reference_id, list);
    }
  }

  for (const expId of expenseIds) {
    const candidates = byReferenceId.get(expId) || [];
    const primaryCandidates = candidates
      .filter(isPrimaryExpenseJournal)
      .sort((a, b) => {
        const aExact = ['expense', 'expenses'].includes((a.source_module || '').toLowerCase()) ? 0 : 1;
        const bExact = ['expense', 'expenses'].includes((b.source_module || '').toLowerCase()) ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return String(a.posted_at || a.entry_date || '').localeCompare(String(b.posted_at || b.entry_date || ''));
      });
    const primary = primaryCandidates[0] || null;

    const paymentMap = new Map<string, PaymentJournalRef>();
    for (const j of candidates.filter(isPaymentJournal)) {
      paymentMap.set(j.id, {
        id: j.id,
        entry_number: j.entry_number,
        posted_at: extractPostingDate(j.posted_at, null),
        entry_date: extractPostingDate(null, j.entry_date),
      });
    }
    for (const linkedJeId of linkedPaymentJournalIdsByExpense?.get(expId) || []) {
      const linked = journalById.get(linkedJeId);
      if (linked && linked.id !== primary?.id && !paymentMap.has(linked.id)) {
        paymentMap.set(linked.id, {
          id: linked.id,
          entry_number: linked.entry_number,
          posted_at: extractPostingDate(linked.posted_at, null),
          entry_date: extractPostingDate(null, linked.entry_date),
        });
      }
    }

    const paymentJournals = Array.from(paymentMap.values()).sort((a, b) =>
      String(a.posted_at || a.entry_date || '').localeCompare(String(b.posted_at || b.entry_date || ''))
    );

    result.set(expId, {
      journal_reference: primary?.entry_number ?? null,
      journal_id: primary?.id ?? null,
      posting_date: primary ? extractPostingDate(primary.posted_at, primary.entry_date) : null,
      journal_date: primary ? extractPostingDate(null, primary.entry_date) : null,
      journal_status: primary ? 'Posted' : 'Not posted',
      payment_journals: paymentJournals,
    });
  }

  return result;
}

export async function resolveAllExpenseJournals(
  supabaseClient: any,
  allExpenseIds: string[],
  allocations: Array<{ expense_id?: string; payment_source?: string; payment_event_id?: string | null }>
): Promise<Map<string, ResolvedExpenseJournals>> {
  const bankAllocIds = allocations
    .filter((a) => a.payment_source === 'bank_statement_allocation' && a.payment_event_id)
    .map((a) => a.payment_event_id as string);
  const voucherAllocIds = allocations
    .filter((a) => a.payment_source === 'voucher_allocation' && a.payment_event_id)
    .map((a) => a.payment_event_id as string);

  const [refJournalRes, bsaRes, vaRes] = await Promise.all([
    allExpenseIds.length
      ? supabaseClient
          .from('journal_entries')
          .select('id, reference_id, entry_number, source_module, entry_date, posted_at, is_posted, is_reversed, is_cancelled')
          .eq('is_posted', true)
          .eq('is_reversed', false)
          .eq('is_cancelled', false)
          .in('reference_id', allExpenseIds)
      : Promise.resolve({ data: [] as any[] }),
    bankAllocIds.length
      ? supabaseClient
          .from('bank_statement_allocations')
          .select('id, document_id, journal_entry_id')
          .in('id', bankAllocIds)
      : Promise.resolve({ data: [] as any[] }),
    voucherAllocIds.length
      ? supabaseClient
          .from('voucher_allocations')
          .select('id, finance_expense_id, payment_voucher:payment_voucher_id(journal_entry_id)')
          .in('id', voucherAllocIds)
      : Promise.resolve({ data: [] as any[] }),
  ]);

  const linkedPaymentJournalIdsByExpense = new Map<string, string[]>();
  const extraPaymentJeIds = new Set<string>();
  const refJeIdSet = new Set(((refJournalRes.data ?? []) as any[]).map((j) => j.id));

  for (const bsa of (bsaRes.data ?? []) as any[]) {
    if (bsa.document_id && bsa.journal_entry_id) {
      const arr = linkedPaymentJournalIdsByExpense.get(bsa.document_id) || [];
      arr.push(bsa.journal_entry_id);
      linkedPaymentJournalIdsByExpense.set(bsa.document_id, arr);
      if (!refJeIdSet.has(bsa.journal_entry_id)) extraPaymentJeIds.add(bsa.journal_entry_id);
    }
  }
  for (const va of (vaRes.data ?? []) as any[]) {
    const jeId = va.payment_voucher?.journal_entry_id;
    if (va.finance_expense_id && jeId) {
      const arr = linkedPaymentJournalIdsByExpense.get(va.finance_expense_id) || [];
      arr.push(jeId);
      linkedPaymentJournalIdsByExpense.set(va.finance_expense_id, arr);
      if (!refJeIdSet.has(jeId)) extraPaymentJeIds.add(jeId);
    }
  }

  const extraJeRes = extraPaymentJeIds.size > 0
    ? await supabaseClient
        .from('journal_entries')
        .select('id, reference_id, entry_number, source_module, entry_date, posted_at, is_posted, is_reversed, is_cancelled')
        .eq('is_posted', true)
        .eq('is_reversed', false)
        .eq('is_cancelled', false)
        .in('id', Array.from(extraPaymentJeIds))
    : { data: [] as any[] };

  const allActiveJournals: ActiveJournalRow[] = [
    ...((refJournalRes.data ?? []) as ActiveJournalRow[]),
    ...((extraJeRes.data ?? []) as ActiveJournalRow[]),
  ];

  return buildExpenseJournalLookupMap(
    allExpenseIds,
    allActiveJournals,
    linkedPaymentJournalIdsByExpense
  );
}
