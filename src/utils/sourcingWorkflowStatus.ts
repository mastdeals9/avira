/**
 * Operational Status, Quote Status, Reminder, and Multi-Product Aggregation utilities
 * for CRM Inquiries and Sourcing Workflow.
 *
 * Cutover date: 20 September 2026
 * - Inquiries before 20 September 2026 are Historical Archive.
 * - Inquiries from 20 September 2026 onward follow the stage-based workflow.
 */

export const WORKFLOW_CUTOVER_DATE = '2026-09-20';
export const REMINDER_INTERVAL_DAYS = 3;

export type OperationalStatusKey =
  | 'not_sent_to_supplier'
  | 'waiting_for_supplier'
  | 'supplier_followup_due'
  | 'enter_offer_price'
  | 'coa_pending'
  | 'required_docs_pending'
  | 'ready_to_quote'
  | 'awaiting_customer_reply'
  | 'customer_followup_due'
  | 'closed_won'
  | 'closed_lost';

export type QuoteStatusKey =
  | 'not_quoted'
  | 'ready_to_quote'
  | 'quoted'
  | 'partially_quoted'
  | 'partially_won'
  | 'won'
  | 'lost';

export type StatusTone = 'warning' | 'info' | 'success' | 'neutral';

export interface QuoteStatusInfo {
  key: QuoteStatusKey;
  label: string;
  tone: StatusTone;
}

export interface InquiryDocRef {
  id?: string;
  inquiry_id?: string | null;
  document_type?: string | null;
  make?: string | null;
}

export interface OperationalStatusInfo {
  key: OperationalStatusKey;
  label: string;
  priceReceived: boolean;
  offerPriceEntered: boolean;
  coaPending: boolean;
  coaComplete: boolean;
  docsPending: boolean;
  isSubmitted: boolean;
  isClosed: boolean;
  badgeClass: string;
  tone: StatusTone;
  priceBadge?: { label: string; className: string };
  coaBadge?: { label: string; className: string };
}

export interface InquiryStatusInput {
  id: string;
  created_at?: string | null;
  inquiry_date?: string | null;
  pipeline_status?: string | null;
  status?: string | null;
  source_status?: string | null;
  document_status?: string | null;
  kunal_price_status?: string | null;
  price_ready?: boolean | null;
  purchase_price?: number | string | null;
  offered_price?: number | string | null;
  supplier_name?: string | null;
  quote_sent_at?: string | null;
  price_sent_at?: string | null;
  quote_status?: string | null;
  price_quoted?: boolean | null;
  last_sourcing_sent_at?: string | null;
  last_reminder_sent_at?: string | null;
  next_follow_up?: string | null;
  reminder_count?: number | null;
  coa_required?: boolean | null;
  coa_sent?: boolean | null;
  coa_sent_at?: string | null;
  sample_required?: boolean | null;
  sample_sent?: boolean | null;
  sample_sent_at?: string | null;
  agency_letter_required?: boolean | null;
  agency_letter_sent_at?: string | null;
  others_required?: boolean | null;
  others_sent_at?: string | null;
  is_archived?: boolean | null;
}

function toPositiveNumber(val: number | string | null | undefined): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function isClosedWon(inq: Pick<InquiryStatusInput, 'pipeline_status' | 'status' | 'quote_status'>): boolean {
  const stage = (inq.pipeline_status || '').toLowerCase();
  const status = (inq.status || '').toLowerCase();
  const qStatus = (inq.quote_status || '').toLowerCase();
  return stage === 'won' || stage === 'deal_won' || status === 'won' || status === 'deal_won' || qStatus === 'won';
}

export function isClosedLost(inq: Pick<InquiryStatusInput, 'pipeline_status' | 'status' | 'quote_status'>): boolean {
  const stage = (inq.pipeline_status || '').toLowerCase();
  const status = (inq.status || '').toLowerCase();
  const qStatus = (inq.quote_status || '').toLowerCase();
  return stage === 'lost' || stage === 'deal_lost' || status === 'lost' || status === 'deal_lost' || qStatus === 'lost';
}

export function isInquiryClosed(inq: Pick<InquiryStatusInput, 'pipeline_status' | 'status' | 'quote_status'>): boolean {
  return isClosedWon(inq) || isClosedLost(inq);
}

/**
 * Canonical CRM **Price Ready** business predicate:
 * true when pricing is ready, the inquiry is not archived/closed/linked-duplicate,
 * and no customer quotation has been sent yet.
 * Does NOT require mandatory documents (COA, sample, etc.) to be complete.
 */
export function isInquiryPriceReady(
  inq: InquiryStatusInput & { canonical_inquiry_id?: string | null }
): boolean {
  if (inq.price_ready !== true) return false;
  if (inq.is_archived === true) return false;
  if (inq.canonical_inquiry_id) return false;
  if (isInquiryClosed(inq)) return false;
  if (isQuotationSent(inq)) return false;
  return true;
}

/** Returns true when a customer quotation has been successfully sent (persisted). */
export function isQuotationSent(inq: {
  quote_sent_at?: string | null;
  price_sent_at?: string | null;
  price_quoted?: boolean | null;
  quote_status?: string | null;
  pipeline_status?: string | null;
  status?: string | null;
}): boolean {
  const quoteStatus = (inq.quote_status || '').toLowerCase();
  if (quoteStatus === 'draft') return false;
  const stage = (inq.pipeline_status || '').toLowerCase();
  const status = (inq.status || '').toLowerCase();
  return (
    Boolean(inq.quote_sent_at) ||
    Boolean(inq.price_sent_at) ||
    inq.price_quoted === true ||
    quoteStatus === 'sent' ||
    quoteStatus === 'follow_up_due' ||
    stage === 'quoted' ||
    stage === 'quote_sent' ||
    stage === 'price_submitted' ||
    status === 'price_quoted'
  );
}

export function hasPurchasePrice(inq: Pick<InquiryStatusInput, 'purchase_price'>): boolean {
  return toPositiveNumber(inq.purchase_price) !== null;
}

export function hasValidOfferPrice(inq: Pick<InquiryStatusInput, 'offered_price'>): boolean {
  return toPositiveNumber(inq.offered_price) !== null;
}

export function hasValidCoaDocument(
  inq: Pick<InquiryStatusInput, 'supplier_name' | 'coa_sent' | 'coa_sent_at'>,
  docs?: InquiryDocRef[]
): boolean {
  if (inq.coa_sent_at || inq.coa_sent) return true;
  if (!docs || docs.length === 0) return false;
  return docs.some((d) => {
    const isCoa = (d.document_type || '').toUpperCase() === 'COA';
    if (!isCoa) return false;
    if (inq.supplier_name && d.make) {
      const sup = inq.supplier_name.toLowerCase().trim();
      const mk = d.make.toLowerCase().trim();
      return sup.includes(mk) || mk.includes(sup) || sup === 'any' || sup === 'any, india';
    }
    return true;
  });
}

export function getDocumentReadiness(
  inq: InquiryStatusInput,
  docs?: InquiryDocRef[]
): {
  coaRequired: boolean;
  coaReady: boolean;
  coaPending: boolean;
  otherDocsPending: boolean;
  allMandatoryDocsReady: boolean;
} {
  const coaRequired = inq.coa_required === true;
  // Check actual COA documents when docs are supplied; fall back to coa_sent_at/coa_sent
  // (never rely solely on global document_status when docs are loaded).
  const coaReady = !coaRequired
    ? true
    : docs !== undefined
      ? hasValidCoaDocument(inq, docs)
      : Boolean(inq.coa_sent_at || inq.coa_sent || inq.document_status === 'received');

  const sampleMissing = Boolean(inq.sample_required) && !inq.sample_sent_at && !inq.sample_sent;
  const agencyMissing =
    Boolean(inq.agency_letter_required) &&
    !inq.agency_letter_sent_at &&
    !(docs || []).some((d) => (d.document_type || '').toLowerCase().includes('agency'));
  const othersMissing =
    Boolean(inq.others_required) &&
    !inq.others_sent_at &&
    !(docs || []).some((d) => {
      const dt = (d.document_type || '').toUpperCase();
      return dt !== 'COA' && dt !== '';
    });

  const coaPending = coaRequired && !coaReady;
  const otherDocsPending = sampleMissing || agencyMissing || othersMissing;

  return {
    coaRequired,
    coaReady,
    coaPending,
    otherDocsPending,
    allMandatoryDocsReady: !coaPending && !otherDocsPending,
  };
}

/**
 * Determine Quote Status for a single inquiry/item:
 * Not Quoted | Ready to Quote | Quoted | Won | Lost
 */
export function getQuoteStatus(
  inq: InquiryStatusInput,
  docs?: InquiryDocRef[]
): QuoteStatusInfo {
  if (isClosedWon(inq)) return { key: 'won', label: 'Won', tone: 'success' };
  if (isClosedLost(inq)) return { key: 'lost', label: 'Lost', tone: 'neutral' };
  if (isQuotationSent(inq)) return { key: 'quoted', label: 'Quoted', tone: 'success' };

  const docState = getDocumentReadiness(inq, docs);
  if (hasValidOfferPrice(inq) && docState.allMandatoryDocsReady) {
    return { key: 'ready_to_quote', label: 'Ready to Quote', tone: 'info' };
  }

  return { key: 'not_quoted', label: 'Not Quoted', tone: 'neutral' };
}

/**
 * Aggregate Quote Status for a multi-product parent inquiry from its child lines.
 */
export function aggregateParentQuoteStatus(
  items: InquiryStatusInput[],
  docsByInquiryId?: Map<string, InquiryDocRef[]>
): QuoteStatusInfo {
  if (items.length === 0) return { key: 'not_quoted', label: 'Not Quoted', tone: 'neutral' };
  if (items.length === 1) {
    const only = items[0];
    return getQuoteStatus(only, docsByInquiryId?.get(only.id));
  }

  const statuses = items.map((item) => getQuoteStatus(item, docsByInquiryId?.get(item.id)));
  const wonCount = statuses.filter((s) => s.key === 'won').length;
  const lostCount = statuses.filter((s) => s.key === 'lost').length;
  const quotedCount = statuses.filter((s) => s.key === 'quoted').length;
  const readyCount = statuses.filter((s) => s.key === 'ready_to_quote').length;
  const openCount = items.length - wonCount - lostCount;

  if (wonCount === items.length) return { key: 'won', label: 'Won', tone: 'success' };
  if (lostCount === items.length) return { key: 'lost', label: 'Lost', tone: 'neutral' };
  if (wonCount > 0 && openCount > 0) {
    return { key: 'partially_won', label: 'Partially Won', tone: 'info' };
  }

  const applicableCount = items.length - lostCount;
  const quotedOrWonCount = quotedCount + wonCount;

  if (quotedOrWonCount > 0 && quotedOrWonCount < applicableCount) {
    return { key: 'partially_quoted', label: 'Partially Quoted', tone: 'info' };
  }
  if (quotedCount > 0 && quotedOrWonCount === applicableCount) {
    return { key: 'quoted', label: 'Quoted', tone: 'success' };
  }
  if (readyCount > 0 && readyCount === applicableCount) {
    return { key: 'ready_to_quote', label: 'Ready to Quote', tone: 'info' };
  }
  return { key: 'not_quoted', label: 'Not Quoted', tone: 'neutral' };
}

/** Check if an inquiry was created before the 20 September 2026 cutover date */
export function isHistoricalInquiry(inq: InquiryStatusInput): boolean {
  if (inq.is_archived) return true;
  const dateStr = inq.inquiry_date || inq.created_at?.split('T')[0] || '';
  return Boolean(dateStr && dateStr < WORKFLOW_CUTOVER_DATE);
}

function daysElapsedSince(dateStr: string | null | undefined, nowMs: number = Date.now()): number {
  if (!dateStr) return 0;
  const ms = new Date(dateStr).getTime();
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.floor((nowMs - ms) / 86400000));
}

export function hasSourcingStarted(inq: Pick<InquiryStatusInput, 'last_sourcing_sent_at' | 'source_status' | 'pipeline_status' | 'status'>): boolean {
  const stage = (inq.pipeline_status || inq.status || '').toLowerCase();
  return (
    Boolean(inq.last_sourcing_sent_at) ||
    inq.source_status === 'sent' ||
    inq.source_status === 'waiting_reply' ||
    inq.source_status === 'waiting_supplier' ||
    inq.source_status === 'partial_received' ||
    stage === 'sourcing'
  );
}

/**
 * Supplier follow-up due calculation.
 * Never uses reminder_count; resets when a newer supplier reminder is sent.
 * Never triggered after customer quotation is sent or supplier purchase price is received.
 */
export function isSupplierFollowupDue(inq: InquiryStatusInput, nowMs: number = Date.now()): boolean {
  if (isInquiryClosed(inq) || isQuotationSent(inq) || hasPurchasePrice(inq)) return false;
  if (!hasSourcingStarted(inq)) return false;
  const anchor = inq.last_reminder_sent_at || inq.last_sourcing_sent_at;
  if (!anchor) return false;
  return daysElapsedSince(anchor, nowMs) >= REMINDER_INTERVAL_DAYS;
}

/**
 * Customer follow-up due calculation.
 * Only applies after a customer quotation is delivered; ignores pre-quote supplier reminders.
 * Resets when a customer reminder is sent (last_reminder_sent_at >= quote_sent_at).
 */
export function isCustomerFollowupDue(inq: InquiryStatusInput, nowMs: number = Date.now()): boolean {
  if (isInquiryClosed(inq) || !isQuotationSent(inq)) return false;

  const quoteAnchor = inq.quote_sent_at || inq.price_sent_at;
  const quoteMs = quoteAnchor ? new Date(quoteAnchor).getTime() : 0;
  const reminderMs = inq.last_reminder_sent_at ? new Date(inq.last_reminder_sent_at).getTime() : 0;

  // Use customer reminder only if it happened on/after the quote was sent
  const effectiveAnchor =
    reminderMs > 0 && (!quoteMs || reminderMs >= quoteMs)
      ? inq.last_reminder_sent_at
      : quoteAnchor;

  if (inq.next_follow_up) {
    const nextMs = new Date(inq.next_follow_up).getTime();
    if (Number.isFinite(nextMs) && nextMs <= nowMs + 86400000) {
      // If a reminder was sent AFTER next_follow_up was scheduled, timer was reset
      if (!(reminderMs > 0 && reminderMs > nextMs - 86400000)) {
        return true;
      }
    }
  }

  if (!effectiveAnchor) return false;
  return daysElapsedSince(effectiveAnchor, nowMs) >= REMINDER_INTERVAL_DAYS;
}

/** Calculate aging in days from appropriate sourcing/request timestamp without resetting on reminders */
export function calculateSourcingAging(inq: InquiryStatusInput, nowMs: number = Date.now()): {
  days: number;
  label: string;
  hasStarted: boolean;
  isOverdue: boolean;
  formattedAging: string;
} {
  const anchorDateStr = inq.last_sourcing_sent_at || inq.inquiry_date || inq.created_at;
  if (!anchorDateStr) {
    return { days: 0, label: '0d', hasStarted: false, isOverdue: false, formattedAging: '0d' };
  }

  const anchorMs = new Date(anchorDateStr).getTime();
  if (isNaN(anchorMs)) {
    return { days: 0, label: '0d', hasStarted: false, isOverdue: false, formattedAging: '0d' };
  }

  const days = Math.max(0, Math.floor((nowMs - anchorMs) / 86400000));
  const hasStarted = Boolean(inq.last_sourcing_sent_at || inq.created_at);
  const isOverdue = days >= 7;
  return {
    days,
    label: `${days}d`,
    hasStarted,
    isOverdue,
    formattedAging: `${days}d`,
  };
}

/** Determine the operational Pending / Next Action state of an inquiry */
export function getOperationalStatus(
  inq: InquiryStatusInput,
  docs?: InquiryDocRef[],
  nowMs: number = Date.now()
): OperationalStatusInfo {
  if (isClosedWon(inq)) {
    return {
      key: 'closed_won',
      label: 'Won',
      priceReceived: true,
      offerPriceEntered: true,
      coaPending: false,
      coaComplete: inq.coa_required === true,
      docsPending: false,
      isSubmitted: true,
      isClosed: true,
      tone: 'success',
      badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-300',
    };
  }

  if (isClosedLost(inq)) {
    return {
      key: 'closed_lost',
      label: 'Lost',
      priceReceived: false,
      offerPriceEntered: false,
      coaPending: false,
      coaComplete: false,
      docsPending: false,
      isSubmitted: false,
      isClosed: true,
      tone: 'neutral',
      badgeClass: 'bg-rose-100 text-rose-800 border-rose-300',
    };
  }

  const pPriceOk = hasPurchasePrice(inq);
  const oPriceOk = hasValidOfferPrice(inq);
  const docState = getDocumentReadiness(inq, docs);

  // 1. Customer quotation delivered
  if (isQuotationSent(inq)) {
    const followupDue = isCustomerFollowupDue(inq, nowMs);
    if (followupDue) {
      return {
        key: 'customer_followup_due',
        label: 'Customer Follow-up Due',
        priceReceived: pPriceOk,
        offerPriceEntered: oPriceOk,
        coaPending: docState.coaPending,
        coaComplete: docState.coaRequired && docState.coaReady,
        docsPending: !docState.allMandatoryDocsReady,
        isSubmitted: true,
        isClosed: false,
        tone: 'warning',
        badgeClass: 'bg-amber-100 text-amber-800 border-amber-300',
      };
    }

    return {
      key: 'awaiting_customer_reply',
      label: 'Awaiting Customer Reply',
      priceReceived: pPriceOk,
      offerPriceEntered: oPriceOk,
      coaPending: docState.coaPending,
      coaComplete: docState.coaRequired && docState.coaReady,
      docsPending: !docState.allMandatoryDocsReady,
      isSubmitted: true,
      isClosed: false,
      tone: 'success',
      badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-300',
    };
  }

  // 2. Supplier sourcing / P.Price missing
  if (!pPriceOk) {
    if (hasSourcingStarted(inq)) {
      if (isSupplierFollowupDue(inq, nowMs)) {
        return {
          key: 'supplier_followup_due',
          label: 'Supplier Follow-up Due',
          priceReceived: false,
          offerPriceEntered: oPriceOk,
          coaPending: docState.coaPending,
          coaComplete: false,
          docsPending: !docState.allMandatoryDocsReady,
          isSubmitted: false,
          isClosed: false,
          tone: 'warning',
          badgeClass: 'bg-orange-100 text-orange-800 border-orange-300',
        };
      }

      return {
        key: 'waiting_for_supplier',
        label: 'Waiting for Supplier',
        priceReceived: false,
        offerPriceEntered: oPriceOk,
        coaPending: docState.coaPending,
        coaComplete: false,
        docsPending: !docState.allMandatoryDocsReady,
        isSubmitted: false,
        isClosed: false,
        tone: 'info',
        badgeClass: 'bg-blue-100 text-blue-800 border-blue-300',
      };
    }

    return {
      key: 'not_sent_to_supplier',
      label: 'Not Sent to Supplier',
      priceReceived: false,
      offerPriceEntered: oPriceOk,
      coaPending: docState.coaPending,
      coaComplete: false,
      docsPending: !docState.allMandatoryDocsReady,
      isSubmitted: false,
      isClosed: false,
      tone: 'neutral',
      badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
    };
  }

  // 3. P.Price received, evaluate O.Price and mandatory customer docs
  if (!oPriceOk) {
    return {
      key: 'enter_offer_price',
      label: 'Enter Customer Offer Price',
      priceReceived: true,
      offerPriceEntered: false,
      coaPending: docState.coaPending,
      coaComplete: docState.coaRequired && docState.coaReady,
      docsPending: !docState.allMandatoryDocsReady,
      isSubmitted: false,
      isClosed: false,
      tone: 'warning',
      badgeClass: 'bg-amber-100 text-amber-800 border-amber-300',
      priceBadge: { label: 'P.Price Received', className: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
    };
  }

  if (docState.coaPending) {
    return {
      key: 'coa_pending',
      label: 'COA Pending',
      priceReceived: true,
      offerPriceEntered: true,
      coaPending: true,
      coaComplete: false,
      docsPending: true,
      isSubmitted: false,
      isClosed: false,
      tone: 'warning',
      badgeClass: 'bg-amber-100 text-amber-800 border-amber-300',
      coaBadge: { label: 'COA Pending', className: 'bg-amber-100 text-amber-800 border-amber-200' },
    };
  }

  if (docState.otherDocsPending) {
    return {
      key: 'required_docs_pending',
      label: 'Required Documents Pending',
      priceReceived: true,
      offerPriceEntered: true,
      coaPending: false,
      coaComplete: docState.coaRequired && docState.coaReady,
      docsPending: true,
      isSubmitted: false,
      isClosed: false,
      tone: 'warning',
      badgeClass: 'bg-amber-100 text-amber-800 border-amber-300',
    };
  }

  return {
    key: 'ready_to_quote',
    label: 'Ready to Send Customer Quote',
    priceReceived: true,
    offerPriceEntered: true,
    coaPending: false,
    coaComplete: docState.coaRequired && docState.coaReady,
    docsPending: false,
    isSubmitted: false,
    isClosed: false,
    tone: 'info',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-300',
    coaBadge: docState.coaRequired ? { label: 'COA Ready', className: 'bg-blue-100 text-blue-800 border-blue-200' } : undefined,
  };
}

/**
 * Aggregate Pending / Next Action for a multi-product parent inquiry.
 */
export function aggregateParentOperationalStatus(
  items: InquiryStatusInput[],
  docsByInquiryId?: Map<string, InquiryDocRef[]>,
  nowMs: number = Date.now()
): { label: string; tone: StatusTone } {
  if (items.length === 0) return { label: 'Not Sent to Supplier', tone: 'neutral' };
  if (items.length === 1) {
    const info = getOperationalStatus(items[0], docsByInquiryId?.get(items[0].id), nowMs);
    return { label: info.label, tone: info.tone };
  }

  const statuses = items.map((item) => getOperationalStatus(item, docsByInquiryId?.get(item.id), nowMs));
  const open = statuses.filter((s) => !s.isClosed);
  if (open.length === 0) {
    const allWon = statuses.every((s) => s.key === 'closed_won');
    return allWon ? { label: 'Won', tone: 'success' } : { label: 'Lost', tone: 'neutral' };
  }

  if (open.some((s) => s.key === 'ready_to_quote')) {
    return { label: 'Ready to Send Customer Quote', tone: 'info' };
  }
  if (open.some((s) => s.key === 'customer_followup_due')) {
    return { label: 'Customer Follow-up Due', tone: 'warning' };
  }
  if (open.some((s) => s.key === 'supplier_followup_due')) {
    return { label: 'Supplier Follow-up Due', tone: 'warning' };
  }
  if (open.some((s) => s.key === 'enter_offer_price')) {
    return { label: 'Enter Customer Offer Price', tone: 'warning' };
  }
  if (open.some((s) => s.key === 'coa_pending')) {
    return { label: 'COA Pending', tone: 'warning' };
  }
  if (open.some((s) => s.key === 'required_docs_pending')) {
    return { label: 'Required Documents Pending', tone: 'warning' };
  }
  if (open.some((s) => s.key === 'waiting_for_supplier')) {
    return { label: 'Waiting for Supplier', tone: 'info' };
  }
  if (open.some((s) => s.key === 'awaiting_customer_reply')) {
    return { label: 'Awaiting Customer Reply', tone: 'success' };
  }
  return { label: 'Not Sent to Supplier', tone: 'neutral' };
}

/**
 * Aggregate Pipeline Stage for a multi-product parent inquiry.
 * Only returns 'won' when ALL items are won; 'lost' when ALL items are lost;
 * otherwise 'in_progress' when any item is quoted/won/in_progress, else 'new'.
 */
export function aggregateParentPipelineStatus(items: InquiryStatusInput[]): string {
  if (items.length === 0) return 'new';
  if (items.length === 1) return items[0].pipeline_status || 'new';

  const stages = items.map((i) => (i.pipeline_status || 'new').toLowerCase());
  if (stages.every((s) => s === 'won')) return 'won';
  if (stages.every((s) => s === 'lost')) return 'lost';
  if (
    stages.some((s) => s === 'won' || s === 'in_progress' || s === 'follow_up') ||
    items.some((i) => isQuotationSent(i))
  ) {
    return 'in_progress';
  }
  return 'new';
}

/**
 * Cleanly derive route ('india' | 'china' | 'local') from inquiry fields.
 */
export function deriveSourcingRoute(inq: {
  source_type?: string | null;
  supplier_name?: string | null;
  supplier_country?: string | null;
}): 'india' | 'china' | 'local' {
  const source = (inq.source_type || '').trim().toLowerCase();
  if (source === 'china') return 'china';
  if (source === 'local') return 'local';
  if (source === 'india') return 'india';

  const country = (inq.supplier_country || '').trim().toLowerCase();
  if (country === 'china') return 'china';
  if (country === 'indonesia' || country === 'local') return 'local';

  const supplier = (inq.supplier_name || '').toLowerCase();
  if (supplier.includes('china')) return 'china';
  if (supplier.includes('local') || supplier.includes('indonesia')) return 'local';

  return 'india';
}
