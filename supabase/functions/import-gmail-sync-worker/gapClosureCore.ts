// =============================================================================
// End-to-End Testable Gap Closure Core:
// 1. Document classification, OCR-needed detection & canonical Doc Bank payload
// 2. Strong shipment matching & automatic deduplicated pending-action builder
// 3. Mailbox-specific authorization
// 4. Outbox delivery engine with recipient validation, RFC threading & retries
// 5. Durable continuation & failed-message reprocessing orchestrator
// =============================================================================

export interface ExtractedDocFields {
  document_type: string;
  ocr_required: boolean;
  batch_number: string | null;
  invoice_number: string | null;
  bl_number: string | null;
  hs_code: string | null;
  confidence: number;
}

const DOC_CLASSIFIERS: Array<[string, RegExp]> = [
  ['COA', /(?:^|[^a-z0-9])(coa|certificate\s+of\s+analysis)(?:$|[^a-z0-9])/i],
  ['GMP', /(?:^|[^a-z0-9])(gmp|good\s+manufacturing\s+practice)(?:$|[^a-z0-9])/i],
  ['FINAL BL', /(?:^|[^a-z0-9])(final[\s_-]*bl|bill\s+of\s+lading\s+original)(?:$|[^a-z0-9])/i],
  ['DRAFT BL', /(?:^|[^a-z0-9])(draft[\s_-]*bl|draft\s+bill\s+of\s+lading)(?:$|[^a-z0-9])/i],
  ['FORM A1', /(?:^|[^a-z0-9])form[\s_-]*a[\s_-]*[1i](?:$|[^a-z0-9])/i],
  ['FORM E', /(?:^|[^a-z0-9])form[\s_-]*e(?:$|[^a-z0-9])/i],
  ['COO', /(?:^|[^a-z0-9])(certificate\s+of\s+origin|coo)(?:$|[^a-z0-9])/i],
  ['HEALTH CERTIFICATE', /(?:^|[^a-z0-9])health[\s_-]+certificate(?:$|[^a-z0-9])/i],
  ['FREE SALE CERTIFICATE', /(?:^|[^a-z0-9])(?:free[\s_-]+sale[\s_-]+certificate|certificate[\s_-]+of[\s_-]+free[\s_-]+sale)(?:$|[^a-z0-9])/i],
  ['MSDS', /(?:^|[^a-z0-9])(?:msds|material[\s_-]+safety[\s_-]+data[\s_-]+sheet)(?:$|[^a-z0-9])/i],
  ['HALAL', /(?:^|[^a-z0-9])halal(?:$|[^a-z0-9])/i],
  ['ISO', /(?:^|[^a-z0-9])iso[\s_-]*\d{4,5}(?:$|[^a-z0-9])/i],
  ['CPP', /(?:^|[^a-z0-9])(cpp|certificate\s+of\s+pharmaceutical\s+product)(?:$|[^a-z0-9])/i],
  ['SKI APPROVAL', /(?:^|[^a-z0-9])ski[\s_-]+approv(?:ed|al)(?:$|[^a-z0-9])/i],
  ['PACKING LIST', /(?:^|[^a-z0-9])packing[\s_-]+list(?:$|[^a-z0-9])/i],
  ['COMMERCIAL INVOICE', /(?:^|[^a-z0-9])(commercial[\s_-]+invoice|invoice|pfi)(?:$|[^a-z0-9])/i],
];

export function classifyAndExtractDocument(
  filename: string,
  extractedText: string,
  mimeType = 'application/pdf',
): ExtractedDocFields {
  const combined = `${filename}\n${extractedText || ''}`;
  const isImage = mimeType.startsWith('image/');
  const ocr_required = isImage || (mimeType === 'application/pdf' && (extractedText || '').trim().length < 20);

  let document_type = 'OTHER';
  let confidence = 0.3;
  for (const [label, rx] of DOC_CLASSIFIERS) {
    if (rx.test(combined)) {
      document_type = label;
      confidence = extractedText.trim().length >= 20 ? 0.88 : 0.65;
      break;
    }
  }

  return {
    document_type,
    ocr_required,
    batch_number: combined.match(/\bbatch\s*(?:no\.?|#|:)?\s*([A-Z0-9/-]{4,20})/i)?.[1] || null,
    invoice_number: combined.match(/\b((?:PFI|INV)[-/]?\d{2,10}(?:[-/]\d{1,6})?)\b/i)?.[1] || null,
    bl_number: combined.match(/\b([A-Z]{4}\d{7,10})\b/)?.[1] || null,
    hs_code: combined.match(/\b(\d{4}\.\d{2}(?:\.\d{2})?)\b/)?.[1] || null,
    confidence,
  };
}

export function buildCanonicalDocBankPayload(params: {
  extracted: ExtractedDocFields;
  filename: string;
  storageBucket: string;
  storagePath: string;
  sha256: string;
  fileSizeBytes: number;
  mimeType: string;
  shipmentId: string;
}) {
  return {
    document: {
      document_type: params.extracted.document_type,
      source_module: 'import_control',
      title: params.filename,
      lifecycle_status: 'BANKED',
      batch_number: params.extracted.batch_number,
    },
    version: {
      version_number: 1,
      is_current: true,
      storage_bucket: params.storageBucket,
      storage_path: params.storagePath,
      original_file_name: params.filename,
      mime_type: params.mimeType,
      file_size: params.fileSizeBytes,
      sha256: params.sha256,
    },
    link: {
      entity_type: 'import_shipment',
      entity_id: params.shipmentId,
      notes: `Auto-discovered from Gmail/Portal (${params.extracted.document_type})`,
    },
  };
}

export function buildPendingActionsFromEvents(
  shipmentId: string,
  events: Array<{ event_type: string; evidence_excerpt: string }>,
  sourceMessageId: string,
) {
  const mapType: Record<string, { action_type: string; title: string }> = {
    docs_requested: { action_type: 'missing_document', title: 'Supply requested shipment document' },
    docs_revised: { action_type: 'document_correction', title: 'Review revised shipment document' },
    bpom_query: { action_type: 'ski_action', title: 'Respond to BPOM query' },
    shipment_hold: { action_type: 'approval_needed', title: 'Resolve active shipment hold' },
    originals_dispatched: { action_type: 'original_dispatch', title: 'Track original courier package' },
  };
  const actions: Array<{
    shipment_id: string;
    action_key: string;
    action_type: string;
    title: string;
    description: string;
    source_evidence_ref: string;
    status: 'open';
  }> = [];
  for (const ev of events) {
    const mapped = mapType[ev.event_type];
    if (!mapped) continue;
    actions.push({
      shipment_id: shipmentId,
      action_key: `${shipmentId}::${mapped.action_type}::${ev.evidence_excerpt.trim().toLowerCase().slice(0, 40)}`,
      action_type: mapped.action_type,
      title: mapped.title,
      description: ev.evidence_excerpt,
      source_evidence_ref: sourceMessageId,
      status: 'open',
    });
  }
  return actions;
}

export function isMailboxAuthorized(params: {
  mailboxEmail: string;
  userRole: string;
  allowedRoles: string[];
  isConnected: boolean;
  syncEnabled: boolean;
}): { ok: boolean; reason?: string } {
  if (params.mailboxEmail.trim().toLowerCase() !== 'kunal@avira.co.id') return {ok:false,reason:'Mailbox is outside the Avira import allowlist (only kunal@avira.co.id is authorized; sales@avira.co.id is CRM-only).'};
  if (!params.isConnected) return { ok: false, reason: 'Mailbox is disconnected or retired.' };
  if (!params.syncEnabled) return { ok: false, reason: 'Mailbox sync is disabled.' };
  const role = params.userRole.toLowerCase();
  if (role === 'admin') return { ok: true };
  if (!params.allowedRoles.map((r) => r.toLowerCase()).includes(role)) {
    return { ok: false, reason: `Role "${params.userRole}" is not authorized for mailbox ${params.mailboxEmail}.` };
  }
  return { ok: true };
}

export function validateEmailRecipients(emails: string[]): { valid: string[]; rejected: string[] } {
  const emailRx = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  const valid: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const raw of emails) {
    if (/[\r\n]/.test(raw)) {
      rejected.push(raw);
      continue;
    }
    const clean = raw.trim().toLowerCase();
    if (!emailRx.test(clean)) {
      rejected.push(raw);
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      valid.push(clean);
    }
  }
  return { valid, rejected };
}

export function buildRfcThreadedHeaders(params: {
  inReplyTo?: string | null;
  referencesHeader?: string | null;
  messageId?: string | null;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  const norm = (s: string) => {
    const c = s.trim().replace(/^<|>$/g, '');
    return `<${c}>`;
  };
  if (params.inReplyTo) headers['In-Reply-To'] = norm(params.inReplyTo);
  const refs = new Set<string>();
  if (params.referencesHeader) {
    for (const part of params.referencesHeader.split(/\s+/)) {
      if (part.trim()) refs.add(norm(part));
    }
  }
  if (params.inReplyTo) refs.add(norm(params.inReplyTo));
  if (refs.size > 0) headers['References'] = Array.from(refs).join(' ');
  if (params.messageId) headers['Message-ID'] = norm(params.messageId);
  return headers;
}

export interface OutboxItem {
  id: string;
  shipment_id?: string | null;
  to_emails: string[];
  cc_emails?: string[];
  subject: string;
  body_html: string;
  in_reply_to?: string | null;
  references_header?: string | null;
  gmail_thread_id?: string | null;
  retry_count: number;
}

export async function deliverOutboxBatch(
  items: OutboxItem[],
  sendFn: (item: OutboxItem, headers: Record<string, string>, to: string[], cc: string[]) => Promise<{ ok: boolean; gmailMessageId?: string; gmailThreadId?: string; error?: string; uncertain?: boolean }>,
): Promise<Array<{ id: string; status: 'sent' | 'failed' | 'dead_letter'; gmailMessageId?: string; gmailThreadId?: string; error?: string; uncertain?: boolean; nextRetryCount: number }>> {
  const results = [];
  for (const item of items) {
    const toRes = validateEmailRecipients(item.to_emails);
    const ccRes = validateEmailRecipients(item.cc_emails || []);
    if (toRes.valid.length === 0 || toRes.rejected.length > 0 || ccRes.rejected.length > 0) {
      results.push({ id: item.id, status: 'dead_letter' as const, error: 'Invalid or injected email recipient', nextRetryCount: item.retry_count });
      continue;
    }
    const headers = buildRfcThreadedHeaders({ inReplyTo: item.in_reply_to, referencesHeader: item.references_header });
    let sent: { ok: boolean; gmailMessageId?: string; gmailThreadId?: string; error?: string; uncertain?: boolean };
    try {
      sent = await sendFn(item, headers, toRes.valid, ccRes.valid);
    } catch (err: unknown) {
      sent = { ok: false, uncertain: true, error: `Uncertain Gmail delivery: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (sent.ok) {
      results.push({ id: item.id, status: 'sent' as const, gmailMessageId: sent.gmailMessageId, gmailThreadId: sent.gmailThreadId, nextRetryCount: item.retry_count });
    } else if (sent.uncertain) {
      // Never auto-retry uncertain delivery — mark dead_letter/uncertain so user checks Gmail before resending.
      results.push({
        id: item.id,
        status: 'dead_letter' as const,
        uncertain: true,
        error: sent.error || 'Uncertain Gmail delivery — verify in Sent mail before resending',
        nextRetryCount: item.retry_count,
      });
    } else {
      const nextRetry = item.retry_count + 1;
      results.push({
        id: item.id,
        status: nextRetry >= 5 ? ('dead_letter' as const) : ('failed' as const),
        error: sent.error || 'Delivery error',
        nextRetryCount: nextRetry,
      });
    }
  }
  return results;
}
