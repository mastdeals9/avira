import { extractEmailAddresses, normalizeSubjectForMatch } from './gmailReplyAll';

export type EmailCorrespondenceClass = 'customer' | 'internal' | 'supplier';

const INTERNAL_DOMAINS = new Set([
  'avira.co.id',
  'sapharmajaya.co.id',
  'anzen.co.in',
  'shubham.co.in',
]);

export function classifyEmailCorrespondence(params: {
  from?: string | null;
  to?: string | string[] | null;
  cc?: string | string[] | null;
  linkType?: string | null;
  customerEmail?: string | null;
}): EmailCorrespondenceClass {
  const lt = String(params.linkType || '').toLowerCase();
  if (lt === 'source_reply') return 'supplier';
  if (lt === 'india_rfq') return 'internal';
  if (lt === 'customer_inquiry' || lt === 'customer_quote') return 'customer';

  const customerAddr = extractEmailAddresses(params.customerEmail)[0]?.toLowerCase() || '';
  const allParticipants = [
    ...extractEmailAddresses(params.from),
    ...extractEmailAddresses(params.to),
    ...extractEmailAddresses(params.cc),
  ].map((e) => e.toLowerCase());

  if (customerAddr && allParticipants.includes(customerAddr)) {
    return 'customer';
  }

  const hasNonInternal = allParticipants.some((addr) => {
    const domain = addr.split('@')[1] || '';
    return domain && !INTERNAL_DOMAINS.has(domain);
  });

  if (hasNonInternal) {
    // External non-customer participant -> supplier correspondence
    return 'supplier';
  }

  return 'internal';
}

export function deduplicateConversationEvents<
  T extends {
    id: string;
    gmailMessageId?: string | null;
    timestamp: string;
    sender?: string | null;
    subject?: string | null;
  }
>(events: T[]): T[] {
  const seenMsgIds = new Set<string>();
  const seenFallback = new Set<string>();
  const out: T[] = [];

  for (const ev of events) {
    const gmId = (ev.gmailMessageId || '').trim();
    if (gmId) {
      if (seenMsgIds.has(gmId)) continue;
      seenMsgIds.add(gmId);
    } else {
      const tsMinute = (ev.timestamp || '').slice(0, 16);
      const sender = (ev.sender || '').trim().toLowerCase();
      const subj = normalizeSubjectForMatch(ev.subject);
      const key = `${tsMinute}|${sender}|${subj}`;
      if (tsMinute && subj && seenFallback.has(key)) continue;
      if (tsMinute && subj) seenFallback.add(key);
    }
    out.push(ev);
  }

  return out;
}

export interface VerifiedThreadTarget {
  threadId: string;
  messageId?: string;
  correspondenceClass: 'customer' | 'supplier';
  mailbox: 'sales@avira.co.id' | 'kunal@avira.co.id';
  requiresValidation?: boolean;
}

/**
 * Builds deduplicated, mailbox-scoped Gmail thread targets from verified
 * email_inquiry_links, source inbox records, and optional AI review evidence.
 * Strictly separates customer correspondence (sales@avira.co.id) from
 * supplier sourcing correspondence (kunal@avira.co.id).
 * Legacy unverified customer links (created_by == null, not customer_quote, not sourceInbox)
 * are flagged with `requiresValidation: true` (or excluded when `excludeUnverifiedLegacyLinks` is set).
 */
export function buildVerifiedThreadTargets(params: {
  links?: Array<{
    gmail_message_id?: string | null;
    gmail_thread_id?: string | null;
    link_type?: string | null;
    created_by?: string | null;
  }>;
  supplierThreadOrMsgIds?: ReadonlySet<string>;
  sourceInbox?: { message_id?: string | null; thread_id?: string | null } | null;
  reviewEvidence?: { messageId?: string | null; threadId?: string | null } | null;
  excludeUnverifiedLegacyLinks?: boolean;
}): VerifiedThreadTarget[] {
  const byThreadKey = new Map<string, VerifiedThreadTarget>();
  const supplierIds = params.supplierThreadOrMsgIds ?? new Set<string>();

  const register = (
    threadId: string | null | undefined,
    messageId: string | null | undefined,
    correspondenceClass: 'customer' | 'supplier',
    requiresValidation = false
  ) => {
    const tId = (threadId || messageId || '').trim();
    if (!tId) return;
    const key = `${correspondenceClass}:${tId}`;
    const existing = byThreadKey.get(key);
    if (existing) {
      // Authoritative source (requiresValidation=false) upgrades an earlier unverified entry
      if (!requiresValidation && existing.requiresValidation) {
        existing.requiresValidation = false;
      }
      return;
    }
    byThreadKey.set(key, {
      threadId: tId,
      messageId: messageId || undefined,
      correspondenceClass,
      mailbox: correspondenceClass === 'supplier' ? 'kunal@avira.co.id' : 'sales@avira.co.id',
      requiresValidation,
    });
  };

  if (params.sourceInbox?.thread_id || params.sourceInbox?.message_id) {
    register(params.sourceInbox.thread_id, params.sourceInbox.message_id, 'customer', false);
  }

  for (const l of params.links || []) {
    const lt = String(l.link_type || '').toLowerCase();
    const isSupplier =
      lt === 'source_reply' ||
      lt === 'india_rfq' ||
      (l.gmail_thread_id && supplierIds.has(l.gmail_thread_id)) ||
      (l.gmail_message_id && supplierIds.has(l.gmail_message_id));
    if (isSupplier) {
      register(l.gmail_thread_id, l.gmail_message_id, 'supplier', false);
    } else if (lt === 'customer_inquiry' || lt === 'customer_quote' || lt === 'generic') {
      const isAuthoritative = lt === 'customer_quote' || Boolean(l.created_by);
      if (params.excludeUnverifiedLegacyLinks && !isAuthoritative) {
        continue;
      }
      register(l.gmail_thread_id, l.gmail_message_id, 'customer', !isAuthoritative);
    }
  }

  if (params.reviewEvidence?.threadId || params.reviewEvidence?.messageId) {
    register(params.reviewEvidence.threadId, params.reviewEvidence.messageId, 'supplier', false);
  }

  return Array.from(byThreadKey.values());
}

/**
 * Groups conversation events by Gmail thread ID (preserving newest-first or input order).
 */
export function groupConversationEventsByThread<
  T extends { gmailThreadId?: string | null; correspondenceClass?: EmailCorrespondenceClass }
>(events: T[]): Array<{ threadId: string; correspondenceClass: EmailCorrespondenceClass; events: T[] }> {
  const groups = new Map<string, { threadId: string; correspondenceClass: EmailCorrespondenceClass; events: T[] }>();
  for (const ev of events) {
    const tId = (ev.gmailThreadId || 'unthreaded').trim();
    const corr = ev.correspondenceClass || 'customer';
    const key = `${corr}:${tId}`;
    const existing = groups.get(key);
    if (existing) {
      existing.events.push(ev);
    } else {
      groups.set(key, { threadId: tId, correspondenceClass: corr, events: [ev] });
    }
  }
  return Array.from(groups.values());
}
