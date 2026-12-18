export interface PendingAllocAdjustment {
  invoiceId: string;
  roundOffAmount: number;
  discountAmount: number;
  adjustmentType: 'rounding' | 'discount' | 'write_off';
  adjustmentReason?: string;
}

const PENDING_ADJ_PREFIX = '[PENDING_ALLOC_ADJ:';
const PENDING_ADJ_SUFFIX = ']';

export function roundAmount(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round((Number(value) || 0) * factor) / factor;
}

/**
 * Compute the true available outstanding balance for an invoice in the Payment Voucher form.
 *
 * CRITICAL: In edit mode, only the *persisted* allocation on a *posted* voucher was already
 * subtracted from `purchase_invoices.balance_amount` in the database. Using the live form
 * `allocatedAmount` here caused outstanding to double when typing an allocation.
 */
export function computeInvoiceAvailableBalance(params: {
  invoiceBalance: number;
  isEditingPostedVoucher: boolean;
  persistedAllocationAmount?: number;
  persistedAdjustmentAmount?: number;
}): number {
  const base = Number(params.invoiceBalance) || 0;
  if (!params.isEditingPostedVoucher) {
    return roundAmount(base, 4);
  }
  const persistedAlloc = Number(params.persistedAllocationAmount || 0);
  const persistedAdj = Number(params.persistedAdjustmentAmount || 0);
  return Math.max(0, roundAmount(base + persistedAlloc + persistedAdj, 4));
}

export function computeInvoiceFinalBalance(params: {
  availableBalance: number;
  allocatedAmount: number;
  roundOffAmount?: number;
  discountAmount?: number;
}): number {
  const available = Number(params.availableBalance) || 0;
  const allocated = Number(params.allocatedAmount) || 0;
  const roundOff = Number(params.roundOffAmount || 0);
  const discount = Number(params.discountAmount || 0);
  return Math.max(0, roundAmount(available - allocated - roundOff - discount, 4));
}

export function decodePendingAllocAdjustments(notes: string | null | undefined): {
  cleanNotes: string;
  adjustments: PendingAllocAdjustment[];
} {
  const raw = String(notes || '');
  const start = raw.lastIndexOf(PENDING_ADJ_PREFIX);
  if (start === -1) {
    return { cleanNotes: raw, adjustments: [] };
  }
  const end = raw.lastIndexOf(PENDING_ADJ_SUFFIX);
  if (end <= start + PENDING_ADJ_PREFIX.length) {
    return { cleanNotes: raw, adjustments: [] };
  }
  const jsonPart = raw.slice(start + PENDING_ADJ_PREFIX.length, end);
  const cleanNotes = (raw.slice(0, start) + raw.slice(end + 1)).trim();
  try {
    const parsed = JSON.parse(jsonPart);
    if (!Array.isArray(parsed)) return { cleanNotes, adjustments: [] };
    const adjustments: PendingAllocAdjustment[] = parsed
      .filter((item) => item && typeof item.invoiceId === 'string')
      .map((item) => ({
        invoiceId: item.invoiceId,
        roundOffAmount: Number(item.roundOffAmount || 0),
        discountAmount: Number(item.discountAmount || 0),
        adjustmentType:
          item.adjustmentType === 'discount' || item.adjustmentType === 'write_off'
            ? item.adjustmentType
            : 'rounding',
        adjustmentReason: item.adjustmentReason ? String(item.adjustmentReason) : '',
      }));
    return { cleanNotes, adjustments };
  } catch {
    return { cleanNotes: raw, adjustments: [] };
  }
}

export function encodePendingAllocAdjustments(
  notes: string | null | undefined,
  adjustments: PendingAllocAdjustment[]
): string | null {
  const { cleanNotes } = decodePendingAllocAdjustments(notes);
  const active = adjustments.filter(
    (a) => Math.abs(a.roundOffAmount || 0) > 0 || Math.abs(a.discountAmount || 0) > 0
  );
  if (active.length === 0) {
    return cleanNotes || null;
  }
  const tag = `${PENDING_ADJ_PREFIX}${JSON.stringify(active)}${PENDING_ADJ_SUFFIX}`;
  return cleanNotes ? `${cleanNotes}\n${tag}` : tag;
}
