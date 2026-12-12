export const DEFAULT_COMPANY_SELF_EMAILS: readonly string[] = [
  'sales@avira.co.id',
  'sales@sapharmajaya.co.id',
  'crm@sapharmajaya.co.id',
  'kunal@avira.co.id',
  'ops@sapharmajaya.co.id',
  'ops@avira.co.id',
  'accounts@avira.co.id',
  'pharmacist@avira.co.id',
  'office@avira.co.id',
];

/**
 * Normalizes a subject string for comparison by trimming, collapsing whitespace,
 * and stripping leading Re:/Fwd: prefixes.
 */
export function normalizeSubjectForMatch(subject: string | null | undefined): string {
  let s = (subject || '').trim().toLowerCase().replace(/\s+/g, ' ');
  while (/^(re|fw|fwd)(?:\[\d+\]|\(\d+\))?\s*:\s*/i.test(s)) {
    s = s.replace(/^(re|fw|fwd)(?:\[\d+\]|\(\d+\))?\s*:\s*/i, '').trim();
  }
  return s;
}

/**
 * Returns true if the leading prefix indicates a forwarded message (Fwd:/FW:/Fw:)
 * rather than a reply (Re:).
 */
export function isForwardedSubject(subject: string | null | undefined): boolean {
  const s = (subject || '').trim();
  return /^(fw|fwd)(?:\[\d+\]|\(\d+\))?\s*:/i.test(s);
}

export interface GmailCandidateHeaderCheck {
  messageId: string;
  threadId: string;
  from?: string | null;
  replyTo?: string | null;
  subject?: string | null;
  internalDateMs?: number | null;
}

/**
 * Filters candidate Gmail messages by strict sender email AND subject match.
 * Returns `{ status: 'found', candidate }` only when a single thread matches;
 * returns `{ status: 'ambiguous' }` if multiple distinct threads match;
 * returns `{ status: 'not_found' }` if none match.
 */
export function selectVerifiedGmailCandidate<T extends GmailCandidateHeaderCheck>(
  candidates: T[],
  expectedFromEmail: string,
  expectedSubject: string
): { status: 'found'; candidate: T } | { status: 'ambiguous'; count: number } | { status: 'not_found' } {
  const targetEmail = extractEmailAddresses(expectedFromEmail)[0]?.toLowerCase() || '';
  const targetSubject = normalizeSubjectForMatch(expectedSubject);
  if (!targetEmail || !targetSubject) {
    return { status: 'not_found' };
  }

  const verified = candidates.filter((c) => {
    const senderEmails = [
      ...extractEmailAddresses(c.from),
      ...extractEmailAddresses(c.replyTo),
    ].map((e) => e.toLowerCase());
    if (!senderEmails.includes(targetEmail)) return false;

    const candSubject = normalizeSubjectForMatch(c.subject);
    return candSubject === targetSubject;
  });

  if (verified.length === 0) {
    return { status: 'not_found' };
  }

  const distinctThreads = new Set(verified.map((c) => c.threadId || c.messageId));
  if (distinctThreads.size > 1) {
    return { status: 'ambiguous', count: distinctThreads.size };
  }

  // Single thread: pick the earliest inbound message from the customer in that thread
  const sorted = [...verified].sort(
    (a, b) => (a.internalDateMs ?? Number.MAX_SAFE_INTEGER) - (b.internalDateMs ?? Number.MAX_SAFE_INTEGER)
  );
  return { status: 'found', candidate: sorted[0] };
}

/**
 * Extracts individual email addresses from raw header strings or arrays
 * (supports "Display Name <user@domain.com>" and comma/semicolon-separated lists).
 * Never extracts or returns BCC recipients.
 */
export function extractEmailAddresses(input: string | string[] | null | undefined): string[] {
  if (!input) return [];
  const rawList = Array.isArray(input) ? input : [input];
  const results: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'string') continue;
    // Split on commas or semicolons outside angle brackets / quotes
    const parts = raw.split(/[,;]+/);
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const angleMatch = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/);
      const email = (angleMatch ? angleMatch[1] : trimmed).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      const lower = email.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        results.push(email);
      }
    }
  }
  return results;
}

export interface ReplyAllInput {
  from?: string | null;
  replyTo?: string | null;
  to?: string | string[] | null;
  cc?: string | string[] | null;
  selfEmails?: string[];
}

export interface ReplyAllResult {
  to: string[];
  cc: string[];
}

/**
 * Computes Gmail Reply-All To and CC recipient lists:
 * - Replies to Reply-To (if present) or From.
 * - Includes all other original To and CC recipients in CC.
 * - Excludes the sending mailbox and its configured aliases.
 * - Deduplicates addresses case-insensitively.
 * - Never includes BCC.
 */
export function computeGmailReplyAllRecipients(input: ReplyAllInput): ReplyAllResult {
  const selfSet = new Set(
    extractEmailAddresses(input.selfEmails || []).map((e) => e.toLowerCase())
  );

  const isNotSelf = (email: string) => !selfSet.has(email.toLowerCase());

  const replyToAddrs = extractEmailAddresses(input.replyTo).filter(isNotSelf);
  const fromAddrs = extractEmailAddresses(input.from).filter(isNotSelf);
  const origToAddrs = extractEmailAddresses(input.to).filter(isNotSelf);
  const origCcAddrs = extractEmailAddresses(input.cc).filter(isNotSelf);

  let to: string[] = [];
  if (replyToAddrs.length > 0) {
    to = replyToAddrs;
  } else if (fromAddrs.length > 0) {
    to = fromAddrs;
  } else {
    // Replying to our own outbound message: reply to original To recipients
    to = origToAddrs;
  }

  const toSet = new Set(to.map((e) => e.toLowerCase()));
  const cc: string[] = [];
  const ccSet = new Set<string>();

  for (const addr of [...origToAddrs, ...origCcAddrs]) {
    const lower = addr.toLowerCase();
    if (toSet.has(lower) || ccSet.has(lower) || selfSet.has(lower)) continue;
    ccSet.add(lower);
    cc.push(addr);
  }

  return { to, cc };
}

/**
 * Normalizes a reply subject so it has at most one leading "Re: " prefix.
 */
export function normalizeReplySubject(subject: string | null | undefined): string {
  let s = (subject || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  while (/^re(?:\[\d+\]|\(\d+\))?\s*:\s*/i.test(s)) {
    s = s.replace(/^re(?:\[\d+\]|\(\d+\))?\s*:\s*/i, '').trim();
  }
  return s ? `Re: ${s}` : '';
}

/**
 * Preserves the original email subject with a single Re: prefix when replying.
 */
export function buildReplySubject(
  originalSubject: string | null | undefined,
  fallbackSubject: string
): string {
  const normalized = normalizeReplySubject(originalSubject);
  return normalized || fallbackSubject;
}

/**
 * Builds RFC 2822 In-Reply-To and References headers for Gmail threading.
 */
export function buildReplyHeaders(
  rfcMessageId: string | null | undefined,
  existingReferences: string | null | undefined
): { inReplyTo?: string; references?: string } {
  const msgId = (rfcMessageId || '').trim();
  const prevRefs = (existingReferences || '')
    .split(/\s+/)
    .map((r) => r.trim())
    .filter(Boolean);

  if (msgId && !prevRefs.includes(msgId)) {
    prevRefs.push(msgId);
  }

  return {
    inReplyTo: msgId || undefined,
    references: prevRefs.length > 0 ? prevRefs.join(' ') : undefined,
  };
}

/**
 * Merges configured customer default CC addresses into an existing CC list,
 * skipping any address already in To, CC, or selfEmails (case-insensitive).
 */
export function mergeCustomerDefaultCc(
  existingTo: string[],
  existingCc: string[],
  defaultCc: string[],
  selfEmails: string[] = []
): string[] {
  const blocked = new Set(
    [...existingTo, ...existingCc, ...selfEmails]
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );
  const merged = [...existingCc];

  for (const raw of defaultCc) {
    const email = (raw || '').trim();
    if (!email) continue;
    const lower = email.toLowerCase();
    if (blocked.has(lower)) continue;
    blocked.add(lower);
    merged.push(email);
  }

  return merged;
}

/**
 * Case-insensitive send-time recipient deduplication across To -> CC -> BCC.
 * - Preserves classification and original ordering.
 * - Never removes configured recipients unless the exact same email already
 *   appears in an earlier list (To > CC > BCC) or earlier in the same list.
 */
export function deduplicateRecipientsAcrossLists(input: {
  to?: string[] | null;
  cc?: string[] | null;
  bcc?: string[] | null;
}): { to: string[]; cc: string[]; bcc: string[] } {
  const seen = new Set<string>();

  const dedupeList = (items?: string[] | null): string[] => {
    const out: string[] = [];
    for (const raw of items || []) {
      const trimmed = (raw || '').trim();
      if (!trimmed) continue;
      const extracted = extractEmailAddresses(trimmed)[0] || trimmed;
      const key = extracted.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  };

  const to = dedupeList(input.to);
  const cc = dedupeList(input.cc);
  const bcc = dedupeList(input.bcc);

  return { to, cc, bcc };
}
