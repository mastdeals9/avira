export const CRM_SALES_EMAIL = "sales@avira.co.id";
export const CRM_SALES_LEGACY_EMAIL = "sales@sapharmajaya.co.id";
export const KUNAL_PRICING_EMAIL = "kunal@avira.co.id";
export const ALLOWED_TARGET_MAILBOXES = new Set([CRM_SALES_EMAIL, KUNAL_PRICING_EMAIL]);

export interface GmailMsgMeta {
  messageId: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  cc: string;
  date: string;
  snippet: string;
  rfcMessageId?: string;
  references?: string;
  inReplyTo?: string;
}

export function normalizeTargetMailbox(raw: string | null | undefined, conversationScope: "sourcing" | "customer"): string {
  const cleaned = (raw || "").trim().toLowerCase();
  if (!cleaned) {
    return conversationScope === "sourcing" ? KUNAL_PRICING_EMAIL : CRM_SALES_EMAIL;
  }
  if (cleaned === CRM_SALES_LEGACY_EMAIL) {
    return CRM_SALES_EMAIL;
  }
  return cleaned;
}

export function isSupportedTargetMailbox(email: string): boolean {
  return ALLOWED_TARGET_MAILBOXES.has(email.trim().toLowerCase());
}

export function normalizeRfcMessageId(raw: string | null | undefined): string | undefined {
  const trimmed = (raw || "").trim();
  if (!trimmed || !trimmed.includes("@")) return undefined;
  const stripped = trimmed.replace(/^<+|>+$/g, "").trim();
  if (!stripped || !stripped.includes("@") || /\s/.test(stripped)) return undefined;
  return `<${stripped}>`;
}

export function extractRfcTokens(raw: string | null | undefined): string[] {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(/\s+/)
    .map((p) => normalizeRfcMessageId(p))
    .filter((v): v is string => Boolean(v));
}

export function buildReferencesChain(
  existingRefs: string | null | undefined,
  currentMsgRfcId: string | null | undefined,
  rootRfcId?: string | null | undefined
): string | undefined {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const addToken = (raw: string | null | undefined) => {
    const norm = normalizeRfcMessageId(raw);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(norm);
    }
  };

  addToken(rootRfcId);
  for (const part of (existingRefs || "").split(/\s+/).filter(Boolean)) {
    addToken(part);
  }
  addToken(currentMsgRfcId);

  return ordered.length > 0 ? ordered.join(" ") : undefined;
}

export function buildReplySubject(originalSubject: string | null | undefined, fallbackSubject = ""): string {
  const raw = (originalSubject || "").trim();
  if (!raw || raw.toLowerCase() === "(no subject)") {
    return fallbackSubject || "(No Subject)";
  }
  return /^re\s*:/i.test(raw) ? raw : `Re: ${raw}`;
}

export function threadHasRfcAncestry(threadMsgs: GmailMsgMeta[], rootRfcId: string): boolean {
  const normRoot = normalizeRfcMessageId(rootRfcId)?.toLowerCase();
  if (!normRoot) return false;
  return threadMsgs.some((m) => {
    const msgId = normalizeRfcMessageId(m.rfcMessageId)?.toLowerCase();
    if (msgId === normRoot) return true;
    const inReplyTo = normalizeRfcMessageId(m.inReplyTo)?.toLowerCase();
    if (inReplyTo === normRoot) return true;
    const refs = extractRfcTokens(m.references).map((r) => r.toLowerCase());
    return refs.includes(normRoot);
  });
}

export interface SourcingResolutionDeps {
  findMessageByRfcId: (rfcId: string) => Promise<GmailMsgMeta | null>;
  fetchThreadMeta: (threadId: string) => Promise<GmailMsgMeta[]>;
  fetchMessageMeta: (messageId: string) => Promise<GmailMsgMeta | null>;
}

export async function resolveSourcingConversation(params: {
  targetMailbox: string;
  fallbackSubject: string;
  rootMeta: GmailMsgMeta | null;
  origInboxSubject: string | null;
  candidateSourcingThreads: Array<{ messageId: string | null; threadId: string }>;
  deps: SourcingResolutionDeps;
}) {
  const {
    targetMailbox,
    fallbackSubject,
    rootMeta,
    origInboxSubject,
    candidateSourcingThreads,
    deps,
  } = params;

  const rootRfcMessageId = rootMeta?.rfcMessageId;
  const rootReferences = rootMeta?.references;
  const rootSubject = rootMeta?.subject || origInboxSubject || fallbackSubject;

  // Priority 1: When original inquiry has an RFC Message-ID, ALWAYS verify against it first!
  if (rootRfcMessageId) {
    const localOrigMatch = await deps.findMessageByRfcId(rootRfcMessageId);

    if (localOrigMatch?.threadId) {
      const origThreadId = localOrigMatch.threadId;
      const threadMsgs = await deps.fetchThreadMeta(origThreadId);
      const latest = threadMsgs[threadMsgs.length - 1] || localOrigMatch;

      // Audit existing sourcing links against actual ancestry; reject disconnected ones (e.g. INQ-26-0173 1a277e67174e95fa)
      const rejectedDisconnectedThreadIds: string[] = [];
      for (const cand of candidateSourcingThreads) {
        if (cand.threadId === origThreadId) continue;
        const candMsgs = await deps.fetchThreadMeta(cand.threadId);
        if (!threadHasRfcAncestry(candMsgs, rootRfcMessageId)) {
          rejectedDisconnectedThreadIds.push(cand.threadId);
        }
      }

      if (!latest.threadId || !(latest.rfcMessageId || rootRfcMessageId)) {
        return {
          success: true,
          found: false,
          reason: "missing_mailbox_thread" as const,
          error: `Verified thread metadata is incomplete in ${targetMailbox}.`,
          mailbox: targetMailbox,
          rejectedDisconnectedThreadIds,
        };
      }

      return {
        success: true,
        found: true,
        reason: "found" as const,
        mailbox: targetMailbox,
        threadId: origThreadId,
        gmailMessageId: latest.messageId || localOrigMatch.messageId,
        inReplyTo: latest.rfcMessageId || rootRfcMessageId,
        references: buildReferencesChain(latest.references || rootReferences, latest.rfcMessageId, rootRfcMessageId),
        subject: buildReplySubject(latest.subject || rootSubject, fallbackSubject),
        conversationSubject: latest.subject || rootSubject,
        messageCount: threadMsgs.length || 1,
        rejectedDisconnectedThreadIds,
      };
    }

    // Original message not directly in targetMailbox: check if any sourcing link has verified RFC ancestry
    const verifiedDescendantThreads: Array<{ latest: GmailMsgMeta; messageCount: number }> = [];
    const rejectedDisconnectedThreadIds: string[] = [];

    for (const cand of candidateSourcingThreads.slice(0, 5)) {
      const candMsgs = await deps.fetchThreadMeta(cand.threadId);
      if (candMsgs.length > 0 && threadHasRfcAncestry(candMsgs, rootRfcMessageId)) {
        verifiedDescendantThreads.push({
          latest: candMsgs[candMsgs.length - 1],
          messageCount: candMsgs.length,
        });
      } else {
        rejectedDisconnectedThreadIds.push(cand.threadId);
      }
    }

    if (verifiedDescendantThreads.length === 1) {
      const only = verifiedDescendantThreads[0];
      return {
        success: true,
        found: true,
        reason: "found" as const,
        mailbox: targetMailbox,
        threadId: only.latest.threadId,
        gmailMessageId: only.latest.messageId,
        inReplyTo: only.latest.rfcMessageId || rootRfcMessageId,
        references: buildReferencesChain(only.latest.references || rootReferences, only.latest.rfcMessageId, rootRfcMessageId),
        subject: buildReplySubject(only.latest.subject || rootSubject, fallbackSubject),
        conversationSubject: only.latest.subject || rootSubject,
        messageCount: only.messageCount,
        rejectedDisconnectedThreadIds,
      };
    }

    if (verifiedDescendantThreads.length > 1) {
      return {
        success: true,
        found: false,
        reason: "ambiguous" as const,
        mailbox: targetMailbox,
        rejectedDisconnectedThreadIds,
        candidates: verifiedDescendantThreads.map((t) => ({
          threadId: t.latest.threadId,
          messageId: t.latest.messageId,
          subject: t.latest.subject || rootSubject || "(No Subject)",
          replySubject: buildReplySubject(t.latest.subject || rootSubject, fallbackSubject),
          from: t.latest.from,
          date: t.latest.date,
          snippet: t.latest.snippet,
          to: [],
          cc: [],
          inReplyTo: t.latest.rfcMessageId || rootRfcMessageId,
          references: buildReferencesChain(t.latest.references || rootReferences, t.latest.rfcMessageId, rootRfcMessageId),
          score: 100,
          matchReasons: ["Verified descendant sourcing thread"],
          messageCount: t.messageCount,
        })),
      };
    }

    // Never return found: true without a target-mailbox threadId!
    // Never select a disconnected historical DB link when original conversation is missing from targetMailbox!
    return {
      success: true,
      found: false,
      reason: "missing_mailbox_thread" as const,
      error: `Original inquiry message was not found in ${targetMailbox}. Cannot thread reply automatically without creating a separate conversation.`,
      mailbox: targetMailbox,
      inReplyTo: rootRfcMessageId,
      references: buildReferencesChain(rootReferences, rootRfcMessageId),
      subject: buildReplySubject(rootSubject, fallbackSubject),
      conversationSubject: rootSubject,
      rejectedDisconnectedThreadIds,
      missingOriginalInMailbox: true,
    };
  }

  // Priority 2: Only when there is NO original inquiry email (manual inquiry) — check existing sourcing threads
  if (candidateSourcingThreads.length === 1) {
    const only = candidateSourcingThreads[0];
    const threadMsgs = await deps.fetchThreadMeta(only.threadId);
    const latest = threadMsgs[threadMsgs.length - 1] || (only.messageId ? await deps.fetchMessageMeta(only.messageId) : null);
    if (latest?.threadId && latest.rfcMessageId) {
      return {
        success: true,
        found: true,
        reason: "found" as const,
        mailbox: targetMailbox,
        threadId: latest.threadId,
        gmailMessageId: latest.messageId,
        inReplyTo: latest.rfcMessageId,
        references: buildReferencesChain(latest.references, latest.rfcMessageId),
        subject: buildReplySubject(latest.subject, fallbackSubject),
        conversationSubject: latest.subject || fallbackSubject,
        messageCount: threadMsgs.length || 1,
      };
    }
  } else if (candidateSourcingThreads.length > 1) {
    const candidates: any[] = [];
    for (const t of candidateSourcingThreads.slice(0, 5)) {
      const threadMsgs = await deps.fetchThreadMeta(t.threadId);
      const latest = threadMsgs[threadMsgs.length - 1] || (t.messageId ? await deps.fetchMessageMeta(t.messageId) : null);
      if (latest?.threadId) {
        candidates.push({
          threadId: latest.threadId,
          messageId: latest.messageId || t.messageId || t.threadId,
          subject: latest.subject || fallbackSubject || "(No Subject)",
          replySubject: buildReplySubject(latest.subject, fallbackSubject),
          from: latest.from,
          date: latest.date,
          snippet: latest.snippet,
          to: [],
          cc: [],
          inReplyTo: latest.rfcMessageId,
          references: buildReferencesChain(latest.references, latest.rfcMessageId),
          score: 100,
          matchReasons: ["Linked sourcing thread"],
          messageCount: threadMsgs.length || 1,
        });
      }
    }
    if (candidates.length > 1) {
      return {
        success: true,
        found: false,
        reason: "ambiguous" as const,
        mailbox: targetMailbox,
        candidates,
      };
    } else if (candidates.length === 1) {
      const only = candidates[0];
      return {
        success: true,
        found: true,
        reason: "found" as const,
        mailbox: targetMailbox,
        threadId: only.threadId,
        gmailMessageId: only.messageId,
        inReplyTo: only.inReplyTo,
        references: only.references,
        subject: only.replySubject,
        conversationSubject: only.subject,
        messageCount: only.messageCount,
      };
    }
  }

  return {
    success: true,
    found: false,
    reason: "not_found" as const,
    mailbox: targetMailbox,
  };
}
