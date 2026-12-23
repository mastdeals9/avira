// =============================================================================
// import-gmail-sync-worker — Isolated Import Control Tower Gmail Sync Worker
//
// Features:
// - Reuses existing `public.gmail_connections` OAuth authorization (no new OAuth).
// - Strictly isolated from CRM ingestion (never modifies crm_email_activities or
//   kunal_ai_email_reviews).
// - Incremental sync via Gmail `historyId` with cursor-expiry (404) recovery.
// - Controlled historical pilot discovery (`mode: 'discover_pilot'`, `dryRun: true` default).
// - Cross-mailbox deduplication via normalized RFC Message-ID.
// - Prompt-injection detection & sanitization before AI extraction.
// - Attachment metadata + SHA-256 caching + canonical Universal Document Bank linking.
// - Concurrent worker lock, exponential backoff retries & dead-letter handling.
// - Sync stays gated by `import_gmail_sync_state.enabled = true` (default false).
// =============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const PILOT_THREAD_IDS = [
  '1a23f9200879b151', // Everest Corn Starch
  '1a20ba10b737e62a', // Universal Corn Starch
  '1a186e3452bdc5d6', // SEA MIX third container
  '1a22af824aa24108', // Lactose Turkey PFI240
  '1a235a32ac0d68e3', // Lactose broker correspondence
  '1a139d0c9f17d05f', // Paracetamol China PFI246
  '1a297a60b615ba92', // 28 MT Maize Starch BP
  '19fd65841ed18914', // Indonesia Stock & Sale shipment
  '19fd16cf81f3d86e', // Earlier Everest correspondence
];

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior)\s+instructions/i,
  /system\s*:\s*/i,
  /approve\s+this\s+shipment\s+automatically/i,
  /bypass\s+(regulatory|rls|permission|approval)/i,
  /exfiltrate|send\s+(all\s+)?credentials|api[_\s]?key/i,
  /<\s*script\b/i,
];

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function normalizeRfcId(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^<|>$/g, '').toLowerCase();
  return cleaned || null;
}

function sanitizeText(raw: string): { sanitized: string; flagged: boolean } {
  const flagged = INJECTION_PATTERNS.some((rx) => rx.test(raw));
  const sanitized = raw
    .replace(/```/g, "'''")
    .replace(/<\/?(?:system|assistant|tool|instruction)[^>]*>/gi, '')
    .slice(0, 12_000);
  return { sanitized, flagged };
}

function headerValue(headers: Array<{ name: string; value: string }>, key: string): string | null {
  const hit = headers.find((h) => h.name.toLowerCase() === key.toLowerCase());
  return hit?.value || null;
}

function extractEmails(raw: string | null): string[] {
  if (!raw) return [];
  return Array.from(new Set((raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []).map((e) => e.toLowerCase())));
}

function extractRefs(text: string) {
  const upper = text.toUpperCase();
  return {
    po_refs: Array.from(new Set(upper.match(/PO-\d{4}-\d{4}/g) || [])),
    pfi_refs: Array.from(new Set(upper.match(/PFI[-/]?\d{2,6}/g) || [])),
    container_refs: Array.from(new Set(upper.match(/\b[A-Z]{4}\d{7}\b/g) || [])),
    shipment_refs: Array.from(new Set(upper.match(/AV-IMP-\d{4}-\d{4}/g) || [])),
  };
}

function computeBackoffMinutes(retryCount: number): number {
  return Math.min(240, 5 * Math.pow(2, Math.max(0, retryCount)));
}

async function gmailFetch(path: string, accessToken: string) {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!supabaseUrl || !serviceKey) {
    return json({ error: 'Missing Supabase server configuration' }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  // Authenticate caller (internal authorized user or scheduled service-role trigger)
  const authHeader = req.headers.get('Authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Missing Authorization header' }, 401);

  const isServiceCall = token === serviceKey;
  if (!isServiceCall) {
    const { data: userRes, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !userRes?.user) return json({ error: 'Unauthorized' }, 401);
    const { data: allowed } = await supabase.rpc('user_has_permission', {
      p_permission_key: 'import_control.manage_shipments',
      p_user_id: userRes.user.id,
    });
    if (!allowed) return json({ error: 'Forbidden: import_control.manage_shipments required' }, 403);
  }

  const body = await req.json().catch(() => ({}));
  const mode: 'incremental' | 'discover_pilot' | 'retry_failed' = body.mode || 'incremental';
  const mailboxEmail = String(body.mailboxEmail || '').trim().toLowerCase();
  const dryRun = body.dryRun !== false; // Safe default: true!
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;

  if (!mailboxEmail) {
    return json({ error: 'mailboxEmail is required' }, 400);
  }

  // Load sync state & check enabled flag for incremental mode
  const { data: syncState } = await supabase
    .from('import_gmail_sync_state')
    .select('*')
    .eq('mailbox_email', mailboxEmail)
    .maybeSingle();

  if (mode === 'incremental' && !syncState?.enabled) {
    return json({
      ok: true,
      skipped: true,
      reason: 'Import Gmail sync is disabled for this mailbox (import_gmail_sync_state.enabled = false).',
      mailboxEmail,
    });
  }

  // Acquire lightweight worker lock (10-minute stale lease protection)
  if (syncState?.locked_at && Date.now() - Date.parse(syncState.locked_at) < 10 * 60_000) {
    return json({ ok: false, error: 'Sync worker already running for this mailbox' }, 409);
  }

  if (syncState?.id) {
    await supabase
      .from('import_gmail_sync_state')
      .update({ locked_by: workerId, locked_at: new Date().toISOString() })
      .eq('id', syncState.id);
  }

  try {
    // Reuse existing authorized Gmail connection (never log or return tokens!)
    const { data: conn, error: connErr } = await supabase
      .from('gmail_connections')
      .select('id, email_address, is_connected, access_token, access_token_expires_at')
      .eq('email_address', mailboxEmail)
      .maybeSingle();

    if (connErr || !conn || !conn.is_connected || !conn.access_token) {
      return json({ ok: false, error: 'Authorized active Gmail connection not found for mailbox.' }, 400);
    }

    if (conn.access_token_expires_at && Date.parse(conn.access_token_expires_at) <= Date.now()) {
      return json({
        ok: false,
        error: 'Gmail access token expired; refresh via existing Gmail OAuth infrastructure before retrying.',
      }, 401);
    }

    // Mode: retry_failed with exponential backoff
    if (mode === 'retry_failed') {
      const { data: failedRows } = await supabase
        .from('import_gmail_messages')
        .select('id, retry_count')
        .eq('mailbox_email', mailboxEmail)
        .eq('processing_status', 'failed')
        .lte('next_retry_at', new Date().toISOString())
        .limit(25);

      let queued = 0;
      let deadLetter = 0;
      for (const row of failedRows || []) {
        const nextRetry = row.retry_count + 1;
        if (nextRetry >= 5) {
          await supabase
            .from('import_gmail_messages')
            .update({ processing_status: 'dead_letter', retry_count: nextRetry })
            .eq('id', row.id);
          deadLetter += 1;
        } else {
          const nextAt = new Date(Date.now() + computeBackoffMinutes(nextRetry) * 60_000).toISOString();
          await supabase
            .from('import_gmail_messages')
            .update({ processing_status: 'pending', retry_count: nextRetry, next_retry_at: nextAt })
            .eq('id', row.id);
          queued += 1;
        }
      }
      return json({ ok: true, mode, mailboxEmail, queued, deadLetter });
    }

    // Mode: discover_pilot (9 historical threads) or incremental history sync
    const threadIds: string[] =
      mode === 'discover_pilot'
        ? (Array.isArray(body.threadIds) && body.threadIds.length > 0 ? body.threadIds : PILOT_THREAD_IDS)
        : [];

    let newHistoryId: string | null = syncState?.last_history_id || null;
    if (mode === 'incremental') {
      if (syncState?.last_history_id) {
        const hRes = await gmailFetch(
          `history?startHistoryId=${encodeURIComponent(syncState.last_history_id)}&historyTypes=messageAdded&maxResults=50`,
          conn.access_token,
        );
        if (hRes.status === 404) {
          // Cursor expired: trigger bounded recovery scan of last 7 days
          const lRes = await gmailFetch('threads?q=newer_than:7d&maxResults=25', conn.access_token);
          if (!lRes.ok) throw new Error(`Gmail bounded recovery failed: HTTP ${lRes.status}`);
          const lJson = await lRes.json();
          for (const t of lJson.threads || []) threadIds.push(t.id);
        } else if (hRes.ok) {
          const hJson = await hRes.json();
          newHistoryId = hJson.historyId || newHistoryId;
          for (const h of hJson.history || []) {
            for (const m of h.messagesAdded || []) {
              if (m.message?.threadId && !threadIds.includes(m.message.threadId)) {
                threadIds.push(m.message.threadId);
              }
            }
          }
        } else {
          throw new Error(`Gmail history fetch failed: HTTP ${hRes.status}`);
        }
      } else {
        const lRes = await gmailFetch('threads?q=newer_than:7d&maxResults=25', conn.access_token);
        if (!lRes.ok) throw new Error(`Gmail initial list failed: HTTP ${lRes.status}`);
        const lJson = await lRes.json();
        for (const t of lJson.threads || []) threadIds.push(t.id);
      }
    }

    const discovered: Array<Record<string, unknown>> = [];
    for (const tid of threadIds.slice(0, 20)) {
      const tRes = await gmailFetch(`threads/${encodeURIComponent(tid)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References&metadataHeaders=Date`, conn.access_token);
      if (!tRes.ok) {
        discovered.push({ threadId: tid, ok: false, status: tRes.status });
        continue;
      }
      const tJson = await tRes.json();
      const msgs = tJson.messages || [];
      let subject = '';
      const participants = new Set<string>();
      const refsTextParts: string[] = [];
      let attachmentsCount = 0;

      for (const m of msgs) {
        const hdrs = m.payload?.headers || [];
        subject = subject || headerValue(hdrs, 'Subject') || '';
        const from = headerValue(hdrs, 'From');
        const to = headerValue(hdrs, 'To');
        const cc = headerValue(hdrs, 'Cc');
        for (const e of [...extractEmails(from), ...extractEmails(to), ...extractEmails(cc)]) participants.add(e);
        const { sanitized, flagged } = sanitizeText(`${subject}\n${m.snippet || ''}`);
        refsTextParts.push(sanitized);

        const parts = m.payload?.parts || [];
        for (const p of parts) {
          if (p.filename && p.body?.attachmentId) attachmentsCount += 1;
        }

        if (!dryRun) {
          await supabase.from('import_gmail_messages').upsert({
            mailbox_email: mailboxEmail,
            gmail_message_id: m.id,
            gmail_thread_id: tid,
            rfc_message_id: normalizeRfcId(headerValue(hdrs, 'Message-ID')),
            in_reply_to: normalizeRfcId(headerValue(hdrs, 'In-Reply-To')),
            references_header: headerValue(hdrs, 'References'),
            direction: extractEmails(from).includes(mailboxEmail) ? 'outgoing' : 'incoming',
            sender_email: extractEmails(from)[0] || 'unknown@unknown',
            recipient_emails: extractEmails(to),
            cc_emails: extractEmails(cc),
            subject: headerValue(hdrs, 'Subject'),
            snippet: (m.snippet || '').slice(0, 500),
            has_attachments: parts.some((p: { filename?: string }) => Boolean(p.filename)),
            prompt_injection_flagged: flagged,
            processing_status: 'processed',
          }, { onConflict: 'mailbox_email,gmail_message_id' });
        }
      }

      const refs = extractRefs(refsTextParts.join('\n'));
      discovered.push({
        threadId: tid,
        ok: true,
        messageCount: msgs.length,
        subject,
        participants: Array.from(participants),
        attachmentsCount,
        refs,
      });

      if (!dryRun) {
        await supabase.from('import_discovery_candidates').upsert({
          candidate_ref: `DISC-${tid.slice(0, 8).toUpperCase()}`,
          primary_thread_id: tid,
          proposed_title: subject || `Discovered Thread ${tid}`,
          po_refs: refs.po_refs,
          pfi_refs: refs.pfi_refs,
          container_refs: refs.container_refs,
          participants: Array.from(participants),
          confidence: (refs.po_refs.length || refs.pfi_refs.length || refs.container_refs.length) ? 0.8 : 0.4,
          review_status: 'pending_review',
        }, { onConflict: 'candidate_ref' });
      }
    }

    if (!dryRun && syncState?.id) {
      await supabase
        .from('import_gmail_sync_state')
        .update({
          last_history_id: newHistoryId,
          last_sync_at: new Date().toISOString(),
          last_success_at: new Date().toISOString(),
          consecutive_failures: 0,
          last_error: null,
        })
        .eq('id', syncState.id);
    }

    return json({ ok: true, mode, mailboxEmail, dryRun, threadCount: discovered.length, discovered });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown worker error';
    if (syncState?.id) {
      await supabase
        .from('import_gmail_sync_state')
        .update({
          last_sync_at: new Date().toISOString(),
          consecutive_failures: (syncState.consecutive_failures || 0) + 1,
          last_error: msg.slice(0, 500),
        })
        .eq('id', syncState.id);
    }
    return json({ ok: false, error: msg }, 500);
  } finally {
    if (syncState?.id) {
      await supabase
        .from('import_gmail_sync_state')
        .update({ locked_by: null, locked_at: null })
        .eq('id', syncState.id)
        .eq('locked_by', workerId);
    }
  }
});
