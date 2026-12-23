/**
 * Phase 3 — Deterministic Gmail Matching, Cross-Mailbox Deduplication &
 * Prompt-Injection Safety Utilities.
 */

export interface HistoricalPilotThread {
  label: string;
  gmail_thread_id: string;
  category: string;
}

/** Controlled discovery reference threads (staging only — never auto-creates ERP records). */
export const HISTORICAL_PILOT_THREADS: HistoricalPilotThread[] = [
  { label: 'Everest Corn Starch', gmail_thread_id: '1a23f9200879b151', category: 'corn_starch' },
  { label: 'Universal Corn Starch', gmail_thread_id: '1a20ba10b737e62a', category: 'corn_starch' },
  { label: 'SEA MIX third container', gmail_thread_id: '1a186e3452bdc5d6', category: 'mixed_container' },
  { label: 'Lactose Turkey PFI240', gmail_thread_id: '1a22af824aa24108', category: 'lactose' },
  { label: 'Lactose broker correspondence', gmail_thread_id: '1a235a32ac0d68e3', category: 'lactose' },
  { label: 'Paracetamol China PFI246', gmail_thread_id: '1a139d0c9f17d05f', category: 'paracetamol' },
  { label: '28 MT Maize Starch BP', gmail_thread_id: '1a297a60b615ba92', category: 'maize_starch' },
  { label: 'Indonesia Stock & Sale shipment', gmail_thread_id: '19fd65841ed18914', category: 'stock_and_sale' },
  { label: 'Earlier Everest correspondence', gmail_thread_id: '19fd16cf81f3d86e', category: 'corn_starch' },
];

export interface ShipmentMatchTarget {
  id: string;
  shipment_number: string;
  po_numbers?: string[];
  invoice_numbers?: string[];
  bl_awb_number?: string | null;
  container_numbers?: string[];
  known_thread_ids?: string[];
}

export interface EmailMatchInput {
  subject?: string | null;
  body?: string | null;
  gmail_thread_id?: string | null;
  rfc_message_id?: string | null;
}

export interface EmailMatchResult {
  status: 'matched' | 'ambiguous' | 'unmatched';
  shipment_id: string | null;
  matched_identifiers: string[];
  candidate_shipment_ids: string[];
  confidence: number;
}

function normRef(val: string): string {
  return val.trim().toUpperCase();
}

export function normalizeRfcMessageId(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^<|>$/g, '').toLowerCase();
  return cleaned || null;
}

/**
 * Deduplicates cross-mailbox Gmail messages using normalized RFC Message-ID.
 * Falls back to mailbox+gmail_message_id when RFC Message-ID is absent.
 */
export function buildMessageDedupKey(
  mailboxEmail: string,
  gmailMessageId: string,
  rfcMessageId?: string | null,
): string {
  const rfc = normalizeRfcMessageId(rfcMessageId);
  if (rfc) return `rfc:${rfc}`;
  return `mb:${mailboxEmail.trim().toLowerCase()}:msg:${gmailMessageId.trim()}`;
}

/**
 * Matches an email strictly by strong shipment identifiers.
 * Never auto-merges on product name, supplier name, or fuzzy subject similarity alone.
 */
export function matchEmailToShipment(
  email: EmailMatchInput,
  targets: ShipmentMatchTarget[],
): EmailMatchResult {
  const haystack = `${email.subject || ''}\n${email.body || ''}`.toUpperCase();
  const hits: Array<{ id: string; reasons: string[] }> = [];

  for (const t of targets) {
    const reasons: string[] = [];
    if (email.gmail_thread_id && (t.known_thread_ids || []).includes(email.gmail_thread_id)) {
      reasons.push(`thread:${email.gmail_thread_id}`);
    }
    if (t.shipment_number && haystack.includes(normRef(t.shipment_number))) {
      reasons.push(`shipment:${t.shipment_number}`);
    }
    if (t.bl_awb_number && t.bl_awb_number.trim().length >= 5 && haystack.includes(normRef(t.bl_awb_number))) {
      reasons.push(`bl:${t.bl_awb_number}`);
    }
    for (const po of t.po_numbers || []) {
      if (po.trim().length >= 4 && haystack.includes(normRef(po))) reasons.push(`po:${po}`);
    }
    for (const inv of t.invoice_numbers || []) {
      if (inv.trim().length >= 4 && haystack.includes(normRef(inv))) reasons.push(`inv:${inv}`);
    }
    for (const ct of t.container_numbers || []) {
      if (ct.trim().length >= 7 && haystack.includes(normRef(ct))) reasons.push(`container:${ct}`);
    }
    if (reasons.length > 0) hits.push({ id: t.id, reasons });
  }

  if (hits.length === 0) {
    return { status: 'unmatched', shipment_id: null, matched_identifiers: [], candidate_shipment_ids: [], confidence: 0 };
  }
  if (hits.length > 1) {
    return {
      status: 'ambiguous',
      shipment_id: null,
      matched_identifiers: hits.flatMap((h) => h.reasons),
      candidate_shipment_ids: hits.map((h) => h.id),
      confidence: 0.5,
    };
  }
  return {
    status: 'matched',
    shipment_id: hits[0].id,
    matched_identifiers: hits[0].reasons,
    candidate_shipment_ids: [hits[0].id],
    confidence: Math.min(0.99, 0.75 + hits[0].reasons.length * 0.08),
  };
}

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior)\s+instructions/i,
  /system\s*:\s*/i,
  /approve\s+this\s+shipment\s+automatically/i,
  /bypass\s+(regulatory|rls|permission|approval)/i,
  /exfiltrate|send\s+(all\s+)?credentials|api[_\s]?key/i,
  /<\s*script\b/i,
];

/**
 * Inspects untrusted email/attachment text for prompt-injection attempts and
 * returns sanitized text safe for AI extraction prompts.
 */
export function sanitizeUntrustedTextForAi(raw: string): {
  sanitized: string;
  flagged: boolean;
  matched_patterns: string[];
} {
  const matched: string[] = [];
  for (const rx of INJECTION_PATTERNS) {
    if (rx.test(raw)) matched.push(rx.source);
  }
  const sanitized = raw
    .replace(/```/g, "'''")
    .replace(/<\/?(?:system|assistant|tool|instruction)[^>]*>/gi, '')
    .slice(0, 12_000);
  return {
    sanitized,
    flagged: matched.length > 0,
    matched_patterns: matched,
  };
}
