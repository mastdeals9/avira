import { supabase } from '../lib/supabase';
import {
  DEFAULT_COMPANY_SELF_EMAILS,
  buildReplyHeaders,
  buildReplySubject,
  computeGmailReplyAllRecipients,
  extractEmailAddresses,
  normalizeSubjectForMatch,
} from './gmailReplyAll';

export type ReplyContextLookupReason =
  | 'found'
  | 'no_link_or_search_criteria'
  | 'not_found'
  | 'ambiguous'
  | 'lookup_error';

export interface ResolvedThreadMessage {
  messageId: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  cc?: string;
  date: string;
  snippet?: string;
  body: string;
  bodyHtml?: string;
  rfcMessageId?: string;
  references?: string;
  attachments?: Array<{
    attachmentId?: string;
    filename: string;
    mimeType?: string;
    size?: number;
    storagePath?: string | null;
  }>;
}

export interface SmartReplyCandidate {
  threadId: string;
  messageId: string;
  subject: string;
  replySubject: string;
  from: string;
  date: string;
  snippet: string;
  to: string[];
  cc: string[];
  inReplyTo?: string;
  references?: string;
  score: number;
  matchReasons: string[];
  hasStrongEvidence?: boolean;
  isStronglyVerified?: boolean;
  messageCount?: number;
  mailbox?: string;
  threadMessages?: ResolvedThreadMessage[];
}

export interface ResolvedInquiryReplyContext {
  found: boolean;
  reason: ReplyContextLookupReason;
  to: string[];
  cc: string[];
  subject: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  sourceEmailId?: string;
  gmailMessageId?: string;
  sourceSenderEmail?: string | null;
  sourceSenderName?: string | null;
  matchedViaSearch?: boolean;
  matchConfidence?: 'verified' | 'suggested' | 'none' | 'error';
  mailbox?: string;
  conversationSubject?: string;
  messageCount?: number;
  threadMessages?: ResolvedThreadMessage[];
  candidates?: SmartReplyCandidate[];
}

const AUTOMATED_LOCAL_PART_RE = /^(mailer-daemon|postmaster|bounces?|noreply|no-reply|do-not-reply|donotreply|notifications?)$/i;
const BOUNCE_SUBJECT_RE = /(delivery status notification|mail delivery subsystem|undeliverable|returned mail|failure notice)/i;

export function isAutomatedSystemAddress(email: string | null | undefined): boolean {
  const addr = extractEmailAddresses(email)[0]?.toLowerCase() || (email || '').trim().toLowerCase();
  if (!addr || !addr.includes('@')) return false;
  const local = addr.split('@')[0] || '';
  return AUTOMATED_LOCAL_PART_RE.test(local) || local.startsWith('mailer-daemon') || local.startsWith('bounce+');
}

export function isBounceOrNotificationMessage(msg: {
  from?: string | null;
  replyTo?: string | null;
  subject?: string | null;
}): boolean {
  const senders = [
    ...extractEmailAddresses(msg.from),
    ...extractEmailAddresses(msg.replyTo),
  ];
  if (senders.some((e) => isAutomatedSystemAddress(e))) return true;
  if (msg.subject && BOUNCE_SUBJECT_RE.test(msg.subject)) return true;
  return false;
}

const COMPANY_STOP_WORDS = new Set([
  'pt', 'cv', 'tbk', 'ltd', 'inc', 'co', 'corp', 'llc', 'gmbh', 'sa', 'pvt',
  'pharma', 'pharmaceutical', 'pharmaceuticals', 'indonesia', 'india', 'the', 'and',
]);

function tokenizeSignificant(text: string | null | undefined): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !COMPANY_STOP_WORDS.has(w));
}

export function scoreCustomerConversationCandidate(
  candidate: {
    subject?: string | null;
    snippet?: string | null;
    from?: string | null;
    replyTo?: string | null;
    to?: string | null;
    cc?: string | null;
    date?: string | null;
  },
  criteria: {
    contactEmail?: string | null;
    productName?: string | null;
    companyName?: string | null;
    subjectHint?: string | null;
    inquiryNumber?: string | null;
    selfEmails?: readonly string[];
  }
): { score: number; reasons: string[]; hasStrongEvidence: boolean; hasVerifiedParticipant: boolean; hasExactSubjectMatch: boolean } {
  if (isBounceOrNotificationMessage(candidate)) {
    return { score: -9999, reasons: ['Excluded automated/bounce notification'], hasStrongEvidence: false, hasVerifiedParticipant: false, hasExactSubjectMatch: false };
  }
  const rawSubj = (candidate.subject || '').trim();
  if (/^(pricing request|india rfq|china rfq)\b/i.test(rawSubj)) {
    return { score: -9999, reasons: ['Excluded internal sourcing RFQ'], hasStrongEvidence: false, hasVerifiedParticipant: false, hasExactSubjectMatch: false };
  }
  let score = 0;
  const reasons: string[] = [];
  let hasStrongEvidence = false;
  let hasVerifiedParticipant = false;
  let hasExactSubjectMatch = false;

  const selfSet = new Set(
    (criteria.selfEmails && criteria.selfEmails.length > 0
      ? criteria.selfEmails
      : DEFAULT_COMPANY_SELF_EMAILS
    ).map((e) => e.trim().toLowerCase())
  );

  const haystack = `${candidate.subject || ''} ${candidate.snippet || ''}`.toLowerCase();
  const participantEmails = [
    ...extractEmailAddresses(candidate.from),
    ...extractEmailAddresses(candidate.replyTo),
    ...extractEmailAddresses(candidate.to),
    ...extractEmailAddresses(candidate.cc),
  ].map((e) => e.toLowerCase());

  // 1. Contact email / domain match (supports comma-separated contact_email lists)
  const targetEmails = extractEmailAddresses(criteria.contactEmail).map((e) => e.toLowerCase());
  const matchedEmail = targetEmails.find((te) => participantEmails.includes(te));
  if (matchedEmail) {
    score += 45;
    hasVerifiedParticipant = true;
    reasons.push(`Contact email (${matchedEmail})`);
  } else if (targetEmails.length > 0) {
    const targetDomains = Array.from(
      new Set(
        targetEmails
          .map((te) => te.split('@')[1] || '')
          .filter((d) => d && !d.endsWith('gmail.com') && !d.endsWith('yahoo.com') && !d.endsWith('hotmail.com') && !d.endsWith('outlook.com'))
      )
    );
    const matchedDomain = targetDomains.find((d) =>
      participantEmails.some((e) => e.endsWith(`@${d}`) && !selfSet.has(e))
    );
    if (matchedDomain) {
      score += 25;
      hasVerifiedParticipant = true;
      reasons.push(`Customer domain (@${matchedDomain})`);
    }
  }

  // 2. Product name similarity
  const prodNorm = (criteria.productName || '').trim().toLowerCase();
  if (prodNorm.length >= 3) {
    if (haystack.includes(prodNorm)) {
      score += 35;
      hasStrongEvidence = true;
      reasons.push(`Product match (${criteria.productName})`);
    } else {
      const prodTokens = tokenizeSignificant(prodNorm);
      if (prodTokens.length > 0) {
        const hits = prodTokens.filter((t) => haystack.includes(t));
        if (hits.length > 0) {
          const pts = Math.round((hits.length / prodTokens.length) * 30);
          score += pts;
          if (hits.length >= 2 && hits.length / prodTokens.length >= 0.6) {
            hasStrongEvidence = true;
          }
          reasons.push(`Product keywords (${hits.join(', ')})`);
        }
      }
    }
  }

  // 3. Company / customer identity
  const compTokens = tokenizeSignificant(criteria.companyName);
  if (compTokens.length > 0) {
    const compHaystack = `${haystack} ${(candidate.from || '').toLowerCase()}`;
    const hits = compTokens.filter((t) => compHaystack.includes(t));
    if (hits.length > 0) {
      const pts = Math.min(25, Math.round((hits.length / compTokens.length) * 25));
      score += pts;
      reasons.push(`Customer (${hits.join(', ')})`);
    }
  }

  // 4. Inquiry number match
  const inqNum = (criteria.inquiryNumber || '').trim().toLowerCase();
  if (inqNum && haystack.includes(inqNum)) {
    score += 30;
    hasStrongEvidence = true;
    reasons.push(`Inquiry # (${criteria.inquiryNumber})`);
  }

  // 5. Subject similarity
  const hintNorm = normalizeSubjectForMatch(criteria.subjectHint);
  const candSubjNorm = normalizeSubjectForMatch(candidate.subject);
  if (hintNorm && candSubjNorm) {
    if (candSubjNorm === hintNorm) {
      score += 30;
      hasStrongEvidence = true;
      hasExactSubjectMatch = true;
      reasons.push('Exact subject match');
    } else if ((hintNorm.length >= 10 && candSubjNorm.includes(hintNorm)) || (candSubjNorm.length >= 10 && hintNorm.includes(candSubjNorm))) {
      score += 20;
      hasStrongEvidence = true;
      reasons.push('Subject match');
    } else {
      const hintTokens = tokenizeSignificant(hintNorm);
      const hits = hintTokens.filter((t) => candSubjNorm.includes(t));
      if (hits.length > 0) {
        score += Math.min(15, hits.length * 5);
        reasons.push('Subject keywords');
      }
    }
  }

  // 6. Recent email boost (last 7 days)
  if (candidate.date) {
    const ageDays = (Date.now() - new Date(candidate.date).getTime()) / 86400000;
    if (Number.isFinite(ageDays) && ageDays >= -1 && ageDays <= 7) {
      score += 5;
    }
  }

  return { score, reasons, hasStrongEvidence, hasVerifiedParticipant, hasExactSubjectMatch };
}

/**
 * Picks the best customer-facing message from a Gmail thread, skipping internal
 * staff messages (Aanvi, Devansh, Kunal, etc.) when an external customer message exists.
 */
function pickCustomerMessageFromThread(threadMessages: any[], selfList: string[]): any {
  const selfSet = new Set(selfList.map((e) => e.toLowerCase()));
  const nonBounceMessages = threadMessages.filter((m) => !isBounceOrNotificationMessage(m));
  const pool = nonBounceMessages.length > 0 ? nonBounceMessages : threadMessages;

  const externalMessages = pool.filter((m) => {
    const fromEmails = [
      ...extractEmailAddresses(m.from),
      ...extractEmailAddresses(m.replyTo),
    ].map((e) => e.toLowerCase());
    return fromEmails.some((e) => !selfSet.has(e) && !isAutomatedSystemAddress(e));
  });
  if (externalMessages.length > 0) {
    return externalMessages[externalMessages.length - 1];
  }
  return pool[pool.length - 1];
}

const LINK_TYPE_PRIORITY: Record<string, number> = {
  customer_inquiry: 1,
  customer_quote: 2,
  generic: 3,
};

/**
 * Selects the highest-priority customer-side link, excluding any `generic` link
 * that actually belongs to an internal/India supplier thread in kunal_ai_email_reviews.
 */
export function selectPreferredCustomerLink<
  T extends { gmail_message_id?: string | null; gmail_thread_id?: string | null; link_type?: string | null }
>(links: T[], supplierThreadOrMsgIds: ReadonlySet<string>): T | null {
  const candidates = (links || []).filter((l) => {
    const lt = String(l.link_type || '').toLowerCase();
    if (!(lt in LINK_TYPE_PRIORITY)) return false;
    if (lt === 'generic') {
      if (l.gmail_thread_id && supplierThreadOrMsgIds.has(l.gmail_thread_id)) return false;
      if (l.gmail_message_id && supplierThreadOrMsgIds.has(l.gmail_message_id)) return false;
    }
    return Boolean(l.gmail_message_id || l.gmail_thread_id);
  });

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const pa = LINK_TYPE_PRIORITY[String(a.link_type || '').toLowerCase()] ?? 99;
    const pb = LINK_TYPE_PRIORITY[String(b.link_type || '').toLowerCase()] ?? 99;
    return pa - pb;
  });
  return candidates[0];
}

/**
 * Resolves Reply-All recipients and Gmail threading headers for an inquiry
 * that originated from an email. Uses linked IDs when present, and falls back
 * to a strict read-only Gmail search by sender email + subject + date when
 * source_email_id / link rows are missing.
 */
export async function resolveInquiryReplyContext(params: {
  inquiryId: string;
  sourceEmailId?: string | null;
  fallbackSubject: string;
  subjectHint?: string | null;
  contactEmail?: string | null;
  productName?: string | null;
  companyName?: string | null;
  inquiryNumber?: string | null;
  inquiryDate?: string | null;
  selfEmails?: readonly string[];
  senderEmail?: string | null;
  conversationScope?: 'customer' | 'sourcing';
}): Promise<ResolvedInquiryReplyContext> {
  const {
    inquiryId,
    sourceEmailId,
    fallbackSubject,
    subjectHint,
    contactEmail,
    productName,
    companyName,
    inquiryNumber,
    selfEmails,
    senderEmail,
    conversationScope = 'customer',
  } = params;
  const targetMailbox = (
    senderEmail || (conversationScope === 'sourcing' ? 'kunal@avira.co.id' : 'sales@avira.co.id')
  )
    .trim()
    .toLowerCase();
  const selfList =
    selfEmails && selfEmails.length > 0
      ? selfEmails.map((e) => e.trim().toLowerCase())
      : [...DEFAULT_COMPANY_SELF_EMAILS];

  let inboxRow: any = null;
  if (conversationScope === 'customer') {
    if (sourceEmailId) {
      const { data } = await supabase
        .from('crm_email_inbox')
        .select('id, message_id, thread_id, in_reply_to, from_email, from_name, to_email, subject')
        .eq('id', sourceEmailId)
        .maybeSingle();
      inboxRow = data;
    }

    if (!inboxRow) {
      const { data } = await supabase
        .from('crm_email_inbox')
        .select('id, message_id, thread_id, in_reply_to, from_email, from_name, to_email, subject')
        .eq('converted_to_inquiry', inquiryId)
        .order('received_date', { ascending: false })
        .limit(1)
        .maybeSingle();
      inboxRow = data;
    }
  }

  let gmailMessageId: string | null = inboxRow?.message_id || null;
  let gmailThreadId: string | null = inboxRow?.thread_id || null;
  let linkRequiresContentValidation = false;

  if (!gmailMessageId && !gmailThreadId) {
    if (conversationScope === 'sourcing') {
      // Resolve Kunal's sourcing thread (India/China RFQs & supplier replies) in targetMailbox,
      // never mixing customer-side threads (customer_inquiry / customer_quote).
      const [{ data: sourcingLinks }, { data: supplierReviews }, { data: sourcingActs }] = await Promise.all([
        supabase
          .from('email_inquiry_links')
          .select('gmail_message_id, gmail_thread_id, link_type, created_at')
          .eq('inquiry_id', inquiryId)
          .in('link_type', ['india_rfq', 'source_reply', 'generic'])
          .order('created_at', { ascending: false })
          .limit(20),
        supabase
          .from('kunal_ai_email_reviews')
          .select('gmail_message_id, gmail_thread_id, created_at')
          .eq('matched_inquiry_id', inquiryId)
          .order('created_at', { ascending: false })
          .limit(10),
        supabase
          .from('crm_email_activities')
          .select('gmail_message_id, gmail_thread_id, from_email, sent_date')
          .eq('inquiry_id', inquiryId)
          .ilike('from_email', targetMailbox)
          .order('sent_date', { ascending: false })
          .limit(10),
      ]);

      const distinctThreads = new Map<string, { messageId: string | null; threadId: string }>();
      for (const l of sourcingLinks || []) {
        const t = l.gmail_thread_id || l.gmail_message_id;
        if (t && !distinctThreads.has(t)) {
          distinctThreads.set(t, { messageId: l.gmail_message_id || null, threadId: t });
        }
      }
      for (const r of supplierReviews || []) {
        const t = r.gmail_thread_id || r.gmail_message_id;
        if (t && !distinctThreads.has(t)) {
          distinctThreads.set(t, { messageId: r.gmail_message_id || null, threadId: t });
        }
      }
      for (const a of sourcingActs || []) {
        const t = a.gmail_thread_id || a.gmail_message_id;
        if (t && !distinctThreads.has(t)) {
          distinctThreads.set(t, { messageId: a.gmail_message_id || null, threadId: t });
        }
      }

      if (distinctThreads.size === 1) {
        const only = Array.from(distinctThreads.values())[0];
        gmailMessageId = only.messageId;
        gmailThreadId = only.threadId;
      } else if (distinctThreads.size > 1) {
        // Multiple distinct sourcing threads exist: stop and let user select explicitly
        const cands: SmartReplyCandidate[] = [];
        for (const t of Array.from(distinctThreads.values()).slice(0, 5)) {
          try {
            const { data: fullData } = await supabase.functions.invoke('gmail-inbox-message', {
              body: {
                account: 'crm',
                emailAddress: targetMailbox,
                strictMailbox: true,
                messageId: t.messageId || undefined,
                threadId: t.threadId,
                includeThread: true,
              },
            });
            const m = fullData?.thread_messages?.[fullData.thread_messages.length - 1] || fullData?.message;
            if (m) {
              cands.push({
                threadId: m.threadId || t.threadId,
                messageId: m.messageId || t.messageId || t.threadId,
                subject: m.subject || fallbackSubject,
                replySubject: buildReplySubject(m.subject, fallbackSubject),
                from: m.from || '',
                date: m.date || '',
                snippet: m.snippet || '',
                to: extractEmailAddresses(m.to),
                cc: extractEmailAddresses(m.cc),
                ...buildReplyHeaders(m.rfcMessageId, m.references),
                score: 100,
                matchReasons: ['Linked sourcing thread'],
              });
            }
          } catch {
            // skip unreachable candidate
          }
        }
        if (cands.length > 1) {
          return {
            found: false,
            reason: 'ambiguous',
            to: [],
            cc: [],
            subject: fallbackSubject,
            candidates: cands,
          };
        } else if (cands.length === 1) {
          gmailMessageId = cands[0].messageId;
          gmailThreadId = cands[0].threadId;
        }
      } else {
        // No sourcing thread yet: check if targetMailbox (e.g. kunal@avira.co.id) received
        // the original inquiry by matching its exact RFC Message-ID (never copying Sales' threadId).
        let origMsgId: string | null = null;
        if (sourceEmailId) {
          const { data: srcRow } = await supabase
            .from('crm_email_inbox')
            .select('message_id')
            .eq('id', sourceEmailId)
            .maybeSingle();
          origMsgId = srcRow?.message_id || null;
        }
        if (!origMsgId) {
          const { data: custLinks } = await supabase
            .from('email_inquiry_links')
            .select('gmail_message_id')
            .eq('inquiry_id', inquiryId)
            .eq('link_type', 'customer_inquiry')
            .limit(1);
          origMsgId = custLinks?.[0]?.gmail_message_id || null;
        }
        if (origMsgId) {
          try {
            const { data: srcMeta } = await supabase.functions.invoke('gmail-inbox-message', {
              body: {
                account: 'crm',
                emailAddress: 'sales@avira.co.id',
                strictMailbox: false,
                messageId: origMsgId,
                includeThread: false,
              },
            });
            const rfcId = (srcMeta?.message?.rfcMessageId || '').replace(/^<|>$/g, '').trim();
            if (rfcId) {
              const { data: localMatch } = await supabase.functions.invoke('gmail-inbox-list', {
                body: {
                  account: 'crm',
                  emailAddress: targetMailbox,
                  query: `rfc822msgid:${rfcId}`,
                  maxResults: 3,
                },
              });
              const firstLocal = localMatch?.success && Array.isArray(localMatch.messages) ? localMatch.messages[0] : null;
              if (firstLocal?.threadId || firstLocal?.messageId) {
                gmailMessageId = firstLocal.messageId || null;
                gmailThreadId = firstLocal.threadId || firstLocal.messageId || null;
              }
            }
          } catch {
            // targetMailbox may not have received the original inquiry; proceed without forcing Sales threadId
          }
        }
      }
    } else {
      // Only match customer-side links when resolving customer reply context so
      // India supplier threads (india_rfq / source_reply) are never mixed into customer replies.
      const [{ data: linkRows }, { data: supplierReviews }] = await Promise.all([
        supabase
          .from('email_inquiry_links')
          .select('gmail_message_id, gmail_thread_id, link_type, created_by, created_at')
          .eq('inquiry_id', inquiryId)
          .in('link_type', ['customer_inquiry', 'customer_quote', 'generic'])
          .order('created_at', { ascending: false })
          .limit(20),
        supabase
          .from('kunal_ai_email_reviews')
          .select('gmail_message_id, gmail_thread_id')
          .eq('matched_inquiry_id', inquiryId),
      ]);
      const supplierIds = new Set<string>();
      for (const r of supplierReviews || []) {
        if (r.gmail_message_id) supplierIds.add(r.gmail_message_id);
        if (r.gmail_thread_id) supplierIds.add(r.gmail_thread_id);
      }
      const preferred = selectPreferredCustomerLink(linkRows || [], supplierIds) as {
        gmail_message_id?: string | null;
        gmail_thread_id?: string | null;
        link_type?: string | null;
        created_by?: string | null;
      } | null;
      if (preferred) {
        gmailMessageId = preferred.gmail_message_id || null;
        gmailThreadId = preferred.gmail_thread_id || null;
        const lt = String(preferred.link_type || '').toLowerCase();
        // Legacy/auto-guessed links (created_by == null, not customer_quote, not in crm_email_inbox)
        // must pass content validation before being accepted as a verified customer thread.
        if (lt !== 'customer_quote' && !preferred.created_by) {
          linkRequiresContentValidation = true;
        }
      }
    }
  }

  const searchFromEmail = extractEmailAddresses(contactEmail)[0]?.toLowerCase() || '';
  const searchSubject = (subjectHint || '').trim();
  const hasSmartSignals = Boolean(
    searchFromEmail ||
    (productName && productName.trim().length >= 3) ||
    (companyName && companyName.trim().length >= 3) ||
    searchSubject
  );
  const canSearchFallback = !gmailMessageId && !gmailThreadId && hasSmartSignals;

  if (!inboxRow && !gmailMessageId && !gmailThreadId && !canSearchFallback) {
    return {
      found: false,
      reason: 'no_link_or_search_criteria',
      to: [],
      cc: [],
      subject: fallbackSubject,
    };
  }

  // Fetch live Gmail headers (Reply-To, To, CC, Message-ID, References) & full thread messages
  let liveMsg: any = null;
  let liveThreadMessages: ResolvedThreadMessage[] = [];
  let lookupReason: ReplyContextLookupReason = 'not_found';
  let ambiguousCandidates: SmartReplyCandidate[] = [];

  const toResolvedThreadMessage = (gm: any): ResolvedThreadMessage => ({
    messageId: gm.messageId || gm.id || '',
    threadId: gm.threadId || gmailThreadId || '',
    subject: gm.subject || '(No Subject)',
    from: gm.from || '',
    to: gm.to || '',
    cc: gm.cc || undefined,
    date: gm.date || '',
    snippet: gm.snippet || '',
    body: gm.body || gm.bodyText || gm.snippet || '',
    bodyHtml: gm.bodyHtml || undefined,
    rfcMessageId: gm.rfcMessageId || undefined,
    references: gm.references || undefined,
    attachments: Array.isArray(gm.attachments)
      ? gm.attachments.map((a: any) => ({
          attachmentId: a.attachmentId,
          filename: a.filename || a.name || 'Attachment',
          mimeType: a.mimeType,
          size: a.size,
          storagePath: a.storagePath || null,
        }))
      : [],
  });

  if (gmailMessageId || gmailThreadId) {
    try {
      const { data: msgData, error: invokeError } = await supabase.functions.invoke('gmail-inbox-message', {
        body: {
          account: 'crm',
          emailAddress: targetMailbox,
          strictMailbox: true,
          messageId: gmailMessageId || undefined,
          threadId: gmailThreadId || undefined,
          includeThread: true,
        },
      });

      if (invokeError) {
        lookupReason = 'lookup_error';
      } else if (msgData?.success) {
        const rawThreadMsgs: any[] =
          Array.isArray(msgData.thread_messages) && msgData.thread_messages.length > 0
            ? msgData.thread_messages
            : msgData.message
              ? [msgData.message]
              : [];
        if (rawThreadMsgs.length > 0) {
          const picked =
            conversationScope === 'customer'
              ? pickCustomerMessageFromThread(rawThreadMsgs, selfList)
              : rawThreadMsgs[rawThreadMsgs.length - 1];
          const pickedSubject = (picked?.subject || '').trim();
          const pickedFrom = extractEmailAddresses(picked?.from)[0]?.toLowerCase() || '';
          const isInternalSourcingMsg =
            conversationScope === 'customer' &&
            (/^(pricing request|india rfq|china rfq)\b/i.test(pickedSubject) ||
              pickedFrom === 'kunal@avira.co.id');
          const failsLegacyLinkValidation =
            conversationScope === 'customer' &&
            linkRequiresContentValidation &&
            !rawThreadMsgs.some((m) => {
              const s = scoreCustomerConversationCandidate(
                {
                  subject: m.subject,
                  snippet: m.snippet || m.body,
                  from: m.from,
                  replyTo: m.replyTo,
                  to: m.to,
                  cc: m.cc,
                  date: m.date,
                },
                {
                  contactEmail,
                  productName,
                  companyName,
                  subjectHint,
                  inquiryNumber,
                  selfEmails: selfList,
                }
              );
              return s.hasStrongEvidence && s.score >= 45;
            });

          if (!isInternalSourcingMsg && !failsLegacyLinkValidation) {
            liveMsg = picked;
            liveThreadMessages = rawThreadMsgs.map(toResolvedThreadMessage);
          } else {
            gmailMessageId = null;
            gmailThreadId = null;
          }
        }
      }
    } catch (err) {
      console.warn('[resolveInquiryReplyContext] Live Gmail header fetch skipped:', err);
      lookupReason = 'lookup_error';
    }
  }

  if (!liveMsg && !inboxRow && hasSmartSignals) {
    try {
      // 1. Full-history search using the inquiry's saved mail_subject / email_subject
      //    (NOT restricted to newer_than:7d so older inquiry threads are always found).
      const queries: string[] = [];
      const contactEmails = extractEmailAddresses(contactEmail).map((e) => e.toLowerCase());
      const cleanSubjectForQuery = searchSubject
        .replace(/^(?:(?:re|fw|fwd)(?:\[\d+\]|\(\d+\))?\s*:\s*)+/i, '')
        .replace(/"/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (cleanSubjectForQuery.length >= 4) {
        if (contactEmails.length > 0) {
          const contactClause = contactEmails
            .slice(0, 4)
            .map((e) => `from:${e} OR to:${e} OR cc:${e}`)
            .join(' OR ');
          queries.push(`subject:"${cleanSubjectForQuery}" (${contactClause})`);
        }
        queries.push(`subject:"${cleanSubjectForQuery}"`);
      }

      // 2. Secondary recent multi-signal search (last 7 days) for product/company/contact
      if (searchFromEmail) {
        queries.push(`newer_than:7d (from:(${searchFromEmail}) OR to:(${searchFromEmail}))`);
      }
      const prodTokens = tokenizeSignificant(productName).slice(0, 3);
      if (prodTokens.length > 0) {
        queries.push(`newer_than:7d (${prodTokens.join(' ')})`);
      }

      const rawMap = new Map<string, any>();
      for (const q of queries.slice(0, 4)) {
        const { data: listData } = await supabase.functions.invoke('gmail-inbox-list', {
          body: {
            account: 'crm',
            emailAddress: targetMailbox,
            query: q,
            maxResults: 15,
          },
        });
        if (listData?.success && Array.isArray(listData.messages)) {
          for (const m of listData.messages) {
            const key = m.threadId || m.messageId;
            if (!key || rawMap.has(key)) continue;
            rawMap.set(key, m);
          }
        }
      }

      const scored = Array.from(rawMap.values())
        .map((m) => {
          const s = scoreCustomerConversationCandidate(
            {
              subject: m.subject,
              snippet: m.snippet,
              from: m.from,
              replyTo: m.replyTo,
              to: m.to,
              cc: m.cc,
              date: m.date,
            },
            {
              contactEmail,
              productName,
              companyName,
              subjectHint,
              inquiryNumber,
              selfEmails: selfList,
            }
          );
          return { msg: m, ...s };
        })
        .filter((x) => x.hasStrongEvidence && x.score >= 45)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      const resolvedThreads: SmartReplyCandidate[] = [];
      for (const item of scored) {
        const { data: fullData } = await supabase.functions.invoke('gmail-inbox-message', {
          body: {
            account: 'crm',
            emailAddress: targetMailbox,
            strictMailbox: true,
            messageId: item.msg.messageId,
            threadId: item.msg.threadId,
            includeThread: true,
          },
        });
        if (!fullData?.success) continue;
        const threadMsgs: any[] =
          Array.isArray(fullData.thread_messages) && fullData.thread_messages.length > 0
            ? fullData.thread_messages
            : fullData.message
              ? [fullData.message]
              : [];
        if (threadMsgs.length === 0) continue;

        const targetMsg = pickCustomerMessageFromThread(threadMsgs, selfList);
        const recips = computeGmailReplyAllRecipients({
          from: targetMsg.from || '',
          replyTo: targetMsg.replyTo || '',
          to: targetMsg.to || '',
          cc: targetMsg.cc || '',
          selfEmails: selfList,
        });
        // Skip internal-only threads that have zero external recipients
        if (recips.to.length === 0 && recips.cc.length === 0) continue;

        const hdrs = buildReplyHeaders(
          targetMsg.rfcMessageId || undefined,
          targetMsg.references || undefined
        );

        const normHint = normalizeSubjectForMatch(subjectHint);
        const threadHasExactSubject = Boolean(
          normHint && threadMsgs.some((m) => normalizeSubjectForMatch(m.subject) === normHint)
        );
        const threadHasVerifiedParticipant = threadMsgs.some((m) =>
          scoreCustomerConversationCandidate(
            {
              subject: m.subject,
              snippet: m.snippet || m.body,
              from: m.from,
              replyTo: m.replyTo,
              to: m.to,
              cc: m.cc,
              date: m.date,
            },
            {
              contactEmail,
              productName,
              companyName,
              subjectHint,
              inquiryNumber,
              selfEmails: selfList,
            }
          ).hasVerifiedParticipant
        );
        const isInternalRfq =
          /^(pricing request|india rfq|china rfq)\b/i.test((targetMsg.subject || '').trim()) ||
          extractEmailAddresses(targetMsg.from)[0]?.toLowerCase() === 'kunal@avira.co.id';
        const isStronglyVerified =
          conversationScope === 'customer' &&
          !isInternalRfq &&
          threadHasExactSubject &&
          threadHasVerifiedParticipant;

        resolvedThreads.push({
          threadId: targetMsg.threadId || item.msg.threadId || item.msg.messageId,
          messageId: targetMsg.messageId || item.msg.messageId,
          subject: targetMsg.subject || item.msg.subject || '(No Subject)',
          replySubject: buildReplySubject(targetMsg.subject || item.msg.subject, fallbackSubject),
          from: targetMsg.from || item.msg.from || '',
          date: targetMsg.date || item.msg.date || '',
          snippet: targetMsg.snippet || item.msg.snippet || '',
          to: recips.to,
          cc: recips.cc,
          inReplyTo: hdrs.inReplyTo,
          references: hdrs.references,
          score: item.score,
          matchReasons: item.reasons,
          hasStrongEvidence: item.hasStrongEvidence,
          isStronglyVerified,
          messageCount: threadMsgs.length,
          mailbox: targetMailbox,
          threadMessages: threadMsgs.map(toResolvedThreadMessage),
        });
      }

      const stronglyVerified = resolvedThreads.filter((c) => c.isStronglyVerified);
      if (stronglyVerified.length === 1) {
        const only = stronglyVerified[0];
        return {
          found: true,
          reason: 'found',
          to: only.to,
          cc: only.cc,
          subject: only.replySubject,
          threadId: only.threadId,
          inReplyTo: only.inReplyTo,
          references: only.references,
          gmailMessageId: only.messageId,
          matchConfidence: 'verified',
          mailbox: targetMailbox,
          conversationSubject: only.subject,
          messageCount: only.messageCount,
          threadMessages: only.threadMessages,
        };
      }

      if (resolvedThreads.length > 0) {
        lookupReason = 'ambiguous';
        ambiguousCandidates = resolvedThreads;
      }
    } catch (err) {
      console.warn('[resolveInquiryReplyContext] Smart Gmail search skipped:', err);
      lookupReason = 'lookup_error';
    }
  }

  if (!liveMsg && !inboxRow) {
    return {
      found: false,
      reason: lookupReason,
      to: [],
      cc: [],
      subject: fallbackSubject,
      mailbox: targetMailbox,
      matchConfidence:
        ambiguousCandidates.length > 0
          ? 'suggested'
          : lookupReason === 'lookup_error'
            ? 'error'
            : 'none',
      candidates: ambiguousCandidates.length > 0 ? ambiguousCandidates : undefined,
    };
  }

  const from = liveMsg?.from || inboxRow?.from_email || '';
  const replyTo = liveMsg?.replyTo || '';
  const to = liveMsg?.to || inboxRow?.to_email || '';
  const cc = liveMsg?.cc || '';
  const threadId = liveMsg?.threadId || gmailThreadId || undefined;
  const rfcMessageId = liveMsg?.rfcMessageId || inboxRow?.message_id || undefined;
  const existingRefs = liveMsg?.references || inboxRow?.in_reply_to || undefined;

  const recipients = computeGmailReplyAllRecipients({
    from,
    replyTo,
    to,
    cc,
    selfEmails: selfList,
  });

  const headers = buildReplyHeaders(rfcMessageId, existingRefs);
  const rawConvSubject = liveMsg?.subject || inboxRow?.subject || '';
  const subject = buildReplySubject(rawConvSubject, fallbackSubject);

  const sourceSenderEmail =
    extractEmailAddresses(inboxRow?.from_email || liveMsg?.from || '')[0]?.toLowerCase() || null;
  const sourceSenderName = (inboxRow?.from_name || '').trim() || null;

  return {
    found: true,
    reason: 'found',
    to: recipients.to,
    cc: recipients.cc,
    subject,
    threadId,
    inReplyTo: headers.inReplyTo,
    references: headers.references,
    sourceEmailId: inboxRow?.id,
    gmailMessageId: liveMsg?.messageId || gmailMessageId || undefined,
    sourceSenderEmail,
    sourceSenderName,
    matchConfidence: 'verified',
    mailbox: targetMailbox,
    conversationSubject: rawConvSubject || subject,
    messageCount: liveThreadMessages.length,
    threadMessages: liveThreadMessages,
  };
}

export interface SentEmailActivityRecord {
  id: string;
  from_email?: string | null;
  to_email?: string[] | null;
  cc_email?: string[] | null;
  bcc_email?: string[] | null;
  subject?: string | null;
  sent_date?: string | null;
  gmail_message_id?: string | null;
  gmail_thread_id?: string | null;
}

export interface CustomerQuotationFollowUpContext {
  found: boolean;
  reason: 'found' | 'not_found' | 'unsafe_recipient';
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  gmailMessageId?: string;
  errorMessage?: string;
}

/**
 * Pure selector that picks the exact original customer-facing quotation email
 * from crm_email_activities + customer_quote links, strictly excluding bounces,
 * automated notifications, and supplier/internal sourcing emails.
 */
export function selectOriginalCustomerQuotationEmail(params: {
  sentActivities: SentEmailActivityRecord[];
  customerQuoteLinks?: Array<{ gmail_message_id?: string | null; gmail_thread_id?: string | null }>;
  supplierThreadOrMsgIds?: ReadonlySet<string>;
  selfEmails?: readonly string[];
}): CustomerQuotationFollowUpContext {
  const selfSet = new Set(
    (params.selfEmails && params.selfEmails.length > 0
      ? params.selfEmails
      : DEFAULT_COMPANY_SELF_EMAILS
    ).map((e) => e.trim().toLowerCase())
  );
  const supplierIds = params.supplierThreadOrMsgIds ?? new Set<string>();
  const quoteLinkMsgIds = new Set(
    (params.customerQuoteLinks || []).map((l) => l.gmail_message_id).filter(Boolean) as string[]
  );
  const quoteLinkThreadIds = new Set(
    (params.customerQuoteLinks || []).map((l) => l.gmail_thread_id).filter(Boolean) as string[]
  );

  const sanitizeList = (list: string[] | null | undefined): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of list || []) {
      for (const addr of extractEmailAddresses(raw)) {
        const lower = addr.toLowerCase();
        if (isAutomatedSystemAddress(lower) || selfSet.has(lower) || seen.has(lower)) continue;
        seen.add(lower);
        out.push(addr);
      }
    }
    return out;
  };

  const validCandidates = (params.sentActivities || []).filter((act) => {
    if (act.gmail_message_id && supplierIds.has(act.gmail_message_id)) return false;
    if (act.gmail_thread_id && supplierIds.has(act.gmail_thread_id)) return false;
    if (act.subject && BOUNCE_SUBJECT_RE.test(act.subject)) return false;
    if (act.subject && /^(pricing request|india rfq|sourcing)/i.test(act.subject.trim())) return false;
    const toClean = sanitizeList(act.to_email);
    return toClean.length > 0;
  });

  // Prefer the exact activity linked as customer_quote
  const exactQuoteActivity =
    validCandidates.find((a) => a.gmail_message_id && quoteLinkMsgIds.has(a.gmail_message_id)) ||
    validCandidates.find((a) => a.gmail_thread_id && quoteLinkThreadIds.has(a.gmail_thread_id)) ||
    validCandidates[0];

  if (!exactQuoteActivity) {
    return {
      found: false,
      reason: 'not_found',
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      errorMessage:
        'Original customer quotation email and thread could not be verified. Please verify the customer email manually before sending.',
    };
  }

  const to = sanitizeList(exactQuoteActivity.to_email);
  const toSet = new Set(to.map((e) => e.toLowerCase()));
  const cc = sanitizeList(exactQuoteActivity.cc_email).filter((e) => !toSet.has(e.toLowerCase()));
  const bcc = sanitizeList(exactQuoteActivity.bcc_email).filter((e) => !toSet.has(e.toLowerCase()));

  if (to.length === 0 || !exactQuoteActivity.gmail_thread_id) {
    return {
      found: false,
      reason: 'unsafe_recipient',
      to: [],
      cc: [],
      bcc: [],
      subject: exactQuoteActivity.subject || '',
      errorMessage:
        'Original customer quotation thread ID or customer recipient is missing. Stopped to prevent sending to the wrong thread.',
    };
  }

  const subj = (exactQuoteActivity.subject || '').trim();
  return {
    found: true,
    reason: 'found',
    to,
    cc,
    bcc,
    subject: subj.toLowerCase().startsWith('re:') ? subj : `Re: ${subj}`,
    threadId: exactQuoteActivity.gmail_thread_id,
    gmailMessageId: exactQuoteActivity.gmail_message_id || undefined,
  };
}

/**
 * Resolves the exact original customer quotation thread & recipients for mode="followup".
 * Never falls back to bounce notifications, mailer-daemon, or supplier RFQ threads.
 */
export async function resolveCustomerQuotationFollowUpContext(params: {
  inquiryId: string;
  selfEmails?: readonly string[];
  senderEmail?: string | null;
}): Promise<CustomerQuotationFollowUpContext> {
  const { inquiryId, selfEmails } = params;

  const [{ data: activities }, { data: links }, { data: supplierLinks }] = await Promise.all([
    supabase
      .from('crm_email_activities')
      .select('id, from_email, to_email, cc_email, bcc_email, subject, sent_date, gmail_message_id, gmail_thread_id')
      .eq('inquiry_id', inquiryId)
      .eq('email_type', 'sent')
      .order('sent_date', { ascending: false })
      .limit(20),
    supabase
      .from('email_inquiry_links')
      .select('gmail_message_id, gmail_thread_id, link_type, created_at')
      .eq('inquiry_id', inquiryId)
      .eq('link_type', 'customer_quote')
      .order('created_at', { ascending: false })
      .limit(10),
    supabase
      .from('email_inquiry_links')
      .select('gmail_message_id, gmail_thread_id')
      .eq('inquiry_id', inquiryId)
      .in('link_type', ['india_rfq', 'source_reply']),
  ]);

  const supplierIds = new Set<string>();
  for (const s of supplierLinks || []) {
    if (s.gmail_message_id) supplierIds.add(s.gmail_message_id);
    if (s.gmail_thread_id) supplierIds.add(s.gmail_thread_id);
  }

  const resolved = selectOriginalCustomerQuotationEmail({
    sentActivities: (activities || []) as SentEmailActivityRecord[],
    customerQuoteLinks: links || [],
    supplierThreadOrMsgIds: supplierIds,
    selfEmails,
  });

  if (!resolved.found) return resolved;

  // Optionally fetch RFC In-Reply-To / References headers for the original sent message,
  // strictly keeping To, CC, BCC, Subject, and threadId from the original customer quotation.
  if (resolved.gmailMessageId) {
    try {
      const { data: msgData } = await supabase.functions.invoke('gmail-inbox-message', {
        body: {
          account: 'crm',
          emailAddress: (params.senderEmail || 'sales@avira.co.id').trim().toLowerCase(),
          strictMailbox: true,
          messageId: resolved.gmailMessageId,
          includeThread: false,
        },
      });
      const rfcMessageId = msgData?.message?.rfcMessageId;
      const existingRefs = msgData?.message?.references;
      if (rfcMessageId) {
        const headers = buildReplyHeaders(rfcMessageId, existingRefs);
        resolved.inReplyTo = headers.inReplyTo;
        resolved.references = headers.references;
      }
    } catch {
      // threadId is already sufficient for Gmail thread grouping
    }
  }

  return resolved;
}
