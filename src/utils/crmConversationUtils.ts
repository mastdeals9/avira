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
