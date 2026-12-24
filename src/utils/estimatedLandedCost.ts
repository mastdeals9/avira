/**
 * SAPJ ERP — Estimated Landed-Cost Entries, Targeted Settlement &
 * Actual Accounting Classification Helpers.
 *
 * Preserves existing accrual accounting, manual control, partial invoice
 * settlement, PIB customs duty separation, and dynamic FIFO/COGS engine.
 */

export type EstimatedCostEntryType =
  | 'estimated_broker'
  | 'estimated_other'
  | 'actual_other';

export interface EstimatedLandedCostEntry {
  id: string;
  container_id: string;
  entry_type: EstimatedCostEntryType;
  label: string;
  amount: number;
  settled_amount: number;
  settled_expense_id?: string | null;
  settled_voucher_number?: string | null;
  notes?: string | null;
  created_at?: string | null;
  settled_at?: string | null;
}

export const ESTIMATED_COST_TYPE_LABELS: Record<EstimatedCostEntryType, string> = {
  estimated_broker: 'Estimated broker / clearing / forwarding cost',
  estimated_other: 'Other estimated import costs',
  actual_other: 'Other actual import costs',
};

/**
 * Eligible target categories for controlled individual reclassification of an
 * operational petty cash cost directly attributable to an import container.
 * Staff Welfare is intentionally NEVER globally enabled here.
 */
export const ELIGIBLE_RECLASSIFY_CATEGORIES: Array<{ value: string; label: string }> = [
  { value: 'loading_import', label: 'Loading / Unloading (Capitalizable)' },
  { value: 'container_handling', label: 'Container Handling (Capitalizable)' },
  { value: 'clearing_forwarding', label: 'Clearing & Forwarding (Capitalizable)' },
  { value: 'port_charges', label: 'Port Charges (Capitalizable)' },
  { value: 'transport_import', label: 'Transportation (Import — Capitalizable)' },
  { value: 'other_import', label: 'Other Import Cost (Capitalizable)' },
];

export const ELIGIBLE_RECLASSIFY_CATEGORY_SET = new Set(
  ELIGIBLE_RECLASSIFY_CATEGORIES.map((c) => c.value)
);

/**
 * Returns the ACTUAL accounting classification badge and explanation for a
 * linked expense/petty-cash category instead of mislabeling all excluded items
 * as "Operational (P&L 5410 Excluded)".
 */
export function getActualAccountingClassification(
  category: string | null | undefined,
  isChecked: boolean,
  getCategoryLabel: (cat: string) => string
): { badge: string; title: string; toneClass: string } {
  const norm = (category || '').toLowerCase().trim().replace(/ /g, '_');

  if (norm === 'pib_import') {
    return {
      badge: 'PIB Duty (Bea Masuk) — Tracked Separately',
      title: 'Only Import Duty (Bea Masuk) is capitalized to Inventory 1130. Import PPN (1150) and PPh 22 (1155) are excluded.',
      toneClass: 'bg-amber-100 text-amber-900 border-amber-200',
    };
  }
  if (norm === 'ppn_import') {
    return {
      badge: 'Input VAT (Account 1150 — Excluded)',
      title: 'Recoverable Input VAT asset (Account 1150). Excluded from inventory landed cost.',
      toneClass: 'bg-slate-100 text-slate-700 border-slate-200',
    };
  }
  if (norm === 'pph_import') {
    return {
      badge: 'Prepaid Tax (Account 1155 — Excluded)',
      title: 'Prepaid Income Tax PPh 22 (Account 1155). Excluded from inventory landed cost.',
      toneClass: 'bg-slate-100 text-slate-700 border-slate-200',
    };
  }
  if (norm === 'bpom_ski_fees' || norm === 'bpom_ski' || norm === 'bpom') {
    return isChecked
      ? {
          badge: 'Capitalizable Regulatory Cost (1130)',
          title: 'Capitalized into container landed cost and absorbed into inventory asset (Account 1130).',
          toneClass: 'bg-green-100 text-green-800 border-green-200',
        }
      : {
          badge: 'Regulatory Fee (P&L 5410 — Excluded)',
          title: 'BPOM / SKI regulatory fee posted to P&L Account 5410. Excluded from inventory landed cost.',
          toneClass: 'bg-purple-100 text-purple-800 border-purple-200',
        };
  }
  if (norm === 'staff_welfare') {
    return {
      badge: 'Staff Welfare (Non-Capitalizable)',
      title: 'Staff Welfare is excluded globally from inventory capitalization. Use "Review Cost Classification" only if directly attributable to import handling.',
      toneClass: 'bg-amber-50 text-amber-800 border-amber-200',
    };
  }
  return {
    badge: `Non-Capitalizable (${getCategoryLabel(norm || 'other')})`,
    title: `${getCategoryLabel(norm || 'other')} is not capitalized to Inventory 1130. Review cost classification if directly attributable to this import container.`,
    toneClass: 'bg-slate-100 text-slate-700 border-slate-200',
  };
}

/**
 * Maps an approved actual expense category to the specific estimate bucket it
 * should settle. Returns null when the category does not match any estimate
 * bucket (e.g., PIB customs duty is handled separately and never clears estimates).
 */
export function matchEstimateTypeForExpenseCategory(
  category: string | null | undefined
): EstimatedCostEntryType | null {
  const norm = (category || '').toLowerCase().trim().replace(/ /g, '_');
  if (norm === 'import_broker' || norm === 'clearing_forwarding') {
    return 'estimated_broker';
  }
  if (
    norm === 'other_import' ||
    norm === 'container_handling' ||
    norm === 'loading_import' ||
    norm === 'transport_import' ||
    norm === 'freight_import' ||
    norm === 'freight' ||
    norm === 'port_charges'
  ) {
    return 'estimated_other';
  }
  return null;
}

export interface EstimatedCostSummary {
  estimatedBrokerGross: number;
  estimatedBrokerOutstanding: number;
  estimatedOtherGross: number;
  estimatedOtherOutstanding: number;
  actualOtherTotal: number;
  settledEstimateTotal: number;
  outstandingEstimateTotal: number;
  totalActiveEntryPool: number;
}

export function computeEstimatedCostTotals(
  entries: EstimatedLandedCostEntry[]
): EstimatedCostSummary {
  let estimatedBrokerGross = 0;
  let estimatedBrokerOutstanding = 0;
  let estimatedOtherGross = 0;
  let estimatedOtherOutstanding = 0;
  let actualOtherTotal = 0;
  let settledEstimateTotal = 0;

  for (const e of entries) {
    const gross = Math.max(0, Number(e.amount || 0));
    const settled = Math.max(0, Math.min(gross, Number(e.settled_amount || 0)));
    const outstanding = Math.max(0, gross - settled);

    if (e.entry_type === 'estimated_broker') {
      estimatedBrokerGross += gross;
      estimatedBrokerOutstanding += outstanding;
      settledEstimateTotal += settled;
    } else if (e.entry_type === 'estimated_other') {
      estimatedOtherGross += gross;
      estimatedOtherOutstanding += outstanding;
      settledEstimateTotal += settled;
    } else if (e.entry_type === 'actual_other') {
      actualOtherTotal += gross;
    }
  }

  const outstandingEstimateTotal = estimatedBrokerOutstanding + estimatedOtherOutstanding;
  return {
    estimatedBrokerGross,
    estimatedBrokerOutstanding,
    estimatedOtherGross,
    estimatedOtherOutstanding,
    actualOtherTotal,
    settledEstimateTotal,
    outstandingEstimateTotal,
    totalActiveEntryPool: outstandingEstimateTotal + actualOtherTotal,
  };
}

/**
 * Targeted settlement: when an actual expense is approved, settle ONLY its
 * matching estimate bucket (FIFO order within that bucket), supporting partial
 * invoice settlement. NEVER clears unrelated estimates or `other_import_costs`.
 */
export function settleMatchingEstimate(
  entries: EstimatedLandedCostEntry[],
  approvedExpense: {
    id: string;
    voucher_number?: string | null;
    expense_category: string;
    amount: number;
    approval_status?: string | null;
  }
): {
  updatedEntries: EstimatedLandedCostEntry[];
  matchedType: EstimatedCostEntryType | null;
  amountSettled: number;
  unsettledInvoiceRemainder: number;
} {
  if (approvedExpense.approval_status && approvedExpense.approval_status !== 'approved') {
    return {
      updatedEntries: entries,
      matchedType: null,
      amountSettled: 0,
      unsettledInvoiceRemainder: 0,
    };
  }

  const matchedType = matchEstimateTypeForExpenseCategory(approvedExpense.expense_category);
  const incoming = Math.max(0, Number(approvedExpense.amount || 0));
  if (!matchedType || incoming <= 0) {
    return {
      updatedEntries: entries,
      matchedType: null,
      amountSettled: 0,
      unsettledInvoiceRemainder: incoming,
    };
  }

  let remainingToApply = incoming;
  let totalApplied = 0;

  const updatedEntries = entries.map((entry) => {
    if (entry.entry_type !== matchedType || remainingToApply <= 0) return entry;
    const gross = Math.max(0, Number(entry.amount || 0));
    const alreadySettled = Math.max(0, Number(entry.settled_amount || 0));
    const outstanding = Math.max(0, gross - alreadySettled);
    if (outstanding <= 0) return entry;

    const apply = Math.min(outstanding, remainingToApply);
    remainingToApply -= apply;
    totalApplied += apply;

    return {
      ...entry,
      settled_amount: alreadySettled + apply,
      settled_expense_id: approvedExpense.id,
      settled_voucher_number: approvedExpense.voucher_number || entry.settled_voucher_number || null,
      settled_at: new Date().toISOString(),
    };
  });

  return {
    updatedEntries,
    matchedType,
    amountSettled: totalApplied,
    unsettledInvoiceRemainder: remainingToApply,
  };
}
