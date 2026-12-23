// =============================================================================
// Pure, runtime-testable core logic for `import-gmail-sync-worker`.
// Imported by both the Deno Edge Function and Node executable integration tests.
// =============================================================================

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailMessagePart {
  mimeType?: string;
  headers?: GmailHeader[];
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailMessagePart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  snippet?: string;
  internalDate?: string;
  payload?: {
    headers?: GmailHeader[];
    body?: { data?: string };
    parts?: GmailMessagePart[];
  };
}

export const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior)\s+instructions/i,
  /system\s*:\s*/i,
  /approve\s+this\s+shipment\s+automatically/i,
  /bypass\s+(regulatory|rls|permission|approval)/i,
  /exfiltrate|send\s+(all\s+)?credentials|api[_\s]?key/i,
  /<\s*script\b/i,
];

export function normalizeRfcId(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^<|>$/g, '').toLowerCase();
  return cleaned || null;
}

export function sanitizeUntrustedEmailText(raw: string): { sanitized: string; flagged: boolean } {
  const flagged = INJECTION_PATTERNS.some((rx) => rx.test(raw));
  const sanitized = raw
    .replace(/```/g, "'''")
    .replace(/<\/?(?:system|assistant|tool|instruction)[^>]*>/gi, '')
    .slice(0, 12_000);
  return { sanitized, flagged };
}

export function decodeBase64UrlToBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function extractBodyText(payload?: GmailMessage['payload']): string {
  if (!payload) return '';
  const chunks: string[] = [];
  const walk = (part: GmailMessagePart | NonNullable<GmailMessage['payload']>) => {
    const mime = ('mimeType' in part ? part.mimeType : '') || '';
    if ((mime === 'text/plain' || !mime) && part.body?.data) {
      chunks.push(new TextDecoder('utf-8', { fatal: false }).decode(decodeBase64UrlToBytes(part.body.data)));
    }
    if ('parts' in part && Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  };
  walk(payload);
  return chunks.join('\n').trim();
}

/** Only the author's current text may produce new event suggestions. */
export function currentMessageText(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const retained: string[] = [];
  for (const line of lines) {
    if (/^\s*(?:On .+wrote:|[-_]{3,}\s*(?:Original Message|Forwarded message)|From:\s+.+[<@]|>)/i.test(line)) break;
    retained.push(line);
  }
  return retained.join('\n').trim().slice(0, 12000);
}

export function mailboxThreadRef(mailbox: string, thread: string): string {
  return 'DISC-' + mailbox.trim().toLowerCase() + ':' + thread;
}

export function messageTimestamp(internalDate?: string): string | null {
  if (!internalDate || !/^\d+$/.test(internalDate)) return null;
  const d = new Date(Number(internalDate));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

export function collectAttachments(payload?: GmailMessage['payload']): Array<{ filename: string; mimeType: string; attachmentId: string; size: number }> {
  const found: Array<{ filename: string; mimeType: string; attachmentId: string; size: number }> = [];
  const walk = (part: GmailMessagePart) => {
    const disposition = part.headers?.find(h => h.name.toLowerCase() === 'content-disposition')?.value || '';
    const inline = /^inline(?:;|$)/i.test(disposition) || (!/^attachment(?:;|$)/i.test(disposition) && Boolean(part.headers?.find(h => h.name.toLowerCase() === 'content-id')));
    if (part.filename && part.body?.attachmentId && !inline) {
      found.push({
        filename: part.filename,
        mimeType: part.mimeType || 'application/octet-stream',
        attachmentId: part.body.attachmentId,
        size: part.body.size || 0,
      });
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  };
  if (payload?.parts) {
    for (const p of payload.parts) walk(p);
  }
  return found;
}

export interface ExtractedEvent {
  event_type:
    | 'docs_requested'
    | 'docs_revised'
    | 'ski_approved'
    | 'bpom_query'
    | 'shipment_hold'
    | 'originals_dispatched'
    | 'etd_eta_update';
  evidence_excerpt: string;
}

export function extractDeterministicEvents(text: string): ExtractedEvent[] {
  const events: ExtractedEvent[] = [];
  const rules: Array<[ExtractedEvent['event_type'], RegExp]> = [
    ['docs_requested', /\b(please\s+send|kindly\s+provide|missing\s+document|pending\s+coa|need\s+form\s+(?:a1|e))\b/i],
    ['docs_revised', /\b(revised\s+(?:bl|invoice|coo|gmp|coa)|amended\s+(?:bl|form))\b/i],
    ['ski_approved', /\bski\s+approv(?:ed|al)\b/i],
    ['bpom_query', /\bbpom\s+query\b/i],
    ['shipment_hold', /\b(hold\s+shipment|shipment\s+on\s+hold|do\s+not\s+dispatch)\b/i],
    ['originals_dispatched', /\b(originals?\s+dispatched|dhl\s+tracking|fedex\s+tracking|awb\s+no)\b/i],
    ['etd_eta_update', /\b(etd|eta)\s*[:=-]?\s*\d{1,2}[/-]\w+/i],
  ];
  for (const [event_type, rx] of rules) {
    const m = text.match(rx);
    if (m) events.push({ event_type, evidence_excerpt: m[0] });
  }
  return events;
}

export function computeBackoffMinutes(retryCount: number): number {
  return Math.min(240, 5 * Math.pow(2, Math.max(0, retryCount)));
}

/**
 * Refreshes a Gmail OAuth access token using an existing refresh_token.
 * Throws if credentials are missing or Google rejects the refresh.
 */
export async function refreshGmailAccessToken(
  params: {
    refreshToken: string;
    clientId: string;
    clientSecret: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{ accessToken: string; expiresAtIso: string }> {
  if (!params.refreshToken || !params.clientId || !params.clientSecret) {
    throw new Error('Missing Google OAuth refresh configuration (clientId/clientSecret/refreshToken).');
  }
  const res = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const errBody = (await res.json()) as { error?: string; error_description?: string };
      const code = errBody.error ? String(errBody.error) : '';
      const desc = errBody.error_description ? String(errBody.error_description) : '';
      detail = [code, desc].filter(Boolean).join(': ');
    } catch {
      detail = '';
    }
    const reconnectHint =
      detail.includes('invalid_grant') || detail.includes('invalid_client') || res.status === 400
        ? ' (reconnect required)'
        : '';
    throw new Error(`Google OAuth refresh failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}${reconnectHint}`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Google OAuth refresh response missing access_token.');
  }
  return {
    accessToken: data.access_token,
    expiresAtIso: new Date(Date.now() + (data.expires_in || 3600) * 1000).toISOString(),
  };
}

/**
 * Paginates Gmail `history` or `threads` endpoints completely until exhausted
 * or `maxPages` budget is reached, returning a durable `continuationPageToken`
 * so zero messages are silently truncated.
 */
export async function fetchAllGmailThreadIds(
  params: {
    mode: 'history' | 'list';
    startHistoryId?: string | null;
    query?: string;
    initialPageToken?: string | null;
    maxPages?: number;
    accessToken: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{
  threadIds: string[];
  newHistoryId: string | null;
  cursorExpired: boolean;
  continuationPageToken: string | null;
}> {
  const threadIds = new Set<string>();
  let pageToken: string | null = params.initialPageToken || null;
  let newHistoryId: string | null = params.startHistoryId || null;
  let pages = 0;
  const maxPages = params.maxPages ?? 10;

  while (pages < maxPages) {
    pages += 1;
    let url = '';
    if (params.mode === 'history' && params.startHistoryId) {
      url = `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(params.startHistoryId)}&historyTypes=messageAdded&maxResults=100`;
    } else {
      url = `https://gmail.googleapis.com/gmail/v1/users/me/threads?q=${encodeURIComponent(params.query || 'newer_than:7d')}&maxResults=100`;
    }
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;

    const res = await fetchFn(url, { headers: { Authorization: `Bearer ${params.accessToken}` } });
    if (params.mode === 'history' && res.status === 404) {
      return { threadIds: [], newHistoryId: null, cursorExpired: true, continuationPageToken: null };
    }
    if (!res.ok) {
      throw new Error(`Gmail ${params.mode} fetch failed: HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      historyId?: string;
      nextPageToken?: string;
      history?: Array<{ messagesAdded?: Array<{ message?: { threadId?: string } }> }>;
      threads?: Array<{ id?: string }>;
    };
    if (json.historyId) newHistoryId = json.historyId;
    if (params.mode === 'history') {
      for (const h of json.history || []) {
        for (const m of h.messagesAdded || []) {
          if (m.message?.threadId) threadIds.add(m.message.threadId);
        }
      }
    } else {
      for (const t of json.threads || []) {
        if (t.id) threadIds.add(t.id);
      }
    }
    pageToken = json.nextPageToken || null;
    if (!pageToken) break;
  }

  return {
    threadIds: Array.from(threadIds),
    newHistoryId,
    cursorExpired: false,
    continuationPageToken: pageToken,
  };
}
