// =============================================================================
// import-gmail-sync-worker — Isolated Import Control Tower Gmail Sync Worker
// Fully wired to workerCore.ts, gapClosureCore.ts, Document Bank, pending
// actions, durable continuation_page_token, mailbox auth, and outbox delivery.
// =============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import {
  collectAttachments,
  computeBackoffMinutes,
  decodeBase64UrlToBytes,
  extractBodyText,
  extractDeterministicEvents,
  fetchAllGmailThreadIds,
  normalizeRfcId,
  refreshGmailAccessToken,
  sanitizeUntrustedEmailText,
  type GmailHeader,
  type GmailMessage,
} from './workerCore.ts';
import {
  buildCanonicalDocBankPayload,
  buildPendingActionsFromEvents,
  deliverOutboxBatch,
  isMailboxAuthorized,
  type OutboxItem,
} from './gapClosureCore.ts';
import { extractAndAnalyzeDocumentBytes } from './documentContentExtractor.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const PILOT_THREAD_IDS = [
  '1a23f9200879b151',
  '1a20ba10b737e62a',
  '1a186e3452bdc5d6',
  '1a22af824aa24108',
  '1a235a32ac0d68e3',
  '1a139d0c9f17d05f',
  '1a297a60b615ba92',
  '19fd65841ed18914',
  '19fd16cf81f3d86e',
];

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function headerValue(headers: GmailHeader[], key: string): string | null {
  return headers.find((h) => h.name.toLowerCase() === key.toLowerCase())?.value || null;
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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const allowOutboxSend = Deno.env.get('IMPORT_OUTBOX_ALLOW_SEND') === 'true';
  if (!supabaseUrl || !serviceKey) return json({ error: 'Missing Supabase server configuration' }, 500);

  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  const authHeader = req.headers.get('Authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Missing Authorization header' }, 401);

  const isServiceCall = token === serviceKey;
  let callerRole = 'admin';
  if (!isServiceCall) {
    const { data: userRes, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !userRes?.user) return json({ error: 'Unauthorized' }, 401);
    const { data: prof } = await supabase.from('user_profiles').select('role, is_active').eq('id', userRes.user.id).maybeSingle();
    if (!prof?.is_active) return json({ error: 'Inactive user profile' }, 403);
    callerRole = prof.role || 'viewer';
    const { data: allowed, error: permErr } = await supabase.rpc('user_has_permission', {
      p_permission_key: 'import_control.manage_shipments',
      p_user_id: userRes.user.id,
    });
    if (permErr || !allowed) return json({ error: 'Forbidden: import_control.manage_shipments required' }, 403);
  }

  const body = await req.json().catch(() => ({}));
  const mode: 'incremental' | 'discover_pilot' | 'retry_failed' | 'deliver_outbox' = body.mode || 'incremental';
  const mailboxEmail = String(body.mailboxEmail || '').trim().toLowerCase();
  const dryRun = body.dryRun !== false;
  const maxPages = Math.min(20, Math.max(1, Number(body.maxPages || 5)));
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;

  if (!mailboxEmail) return json({ error: 'mailboxEmail is required' }, 400);

  const { data: syncState, error: syncErr } = await supabase
    .from('import_gmail_sync_state')
    .select('*')
    .eq('mailbox_email', mailboxEmail)
    .maybeSingle();
  if (syncErr) return json({ ok: false, error: syncErr.message }, 500);

  // Atomic conditional lock acquisition
  if (syncState?.id) {
    const staleCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
    const { data: lockedRow, error: lockErr } = await supabase
      .from('import_gmail_sync_state')
      .update({ locked_by: workerId, locked_at: new Date().toISOString() })
      .eq('id', syncState.id)
      .or(`locked_at.is.null,locked_at.lt.${staleCutoff}`)
      .select('id')
      .maybeSingle();

    if (lockErr) return json({ ok: false, error: lockErr.message }, 500);
    if (!lockedRow) return json({ ok: false, error: 'Sync worker already holds active lock for mailbox' }, 409);
  }

  try {
    const { data: conn, error: connErr } = await supabase
      .from('gmail_connections')
      .select('id, email_address, is_connected, sync_enabled, access_token, refresh_token, access_token_expires_at')
      .eq('email_address', mailboxEmail)
      .maybeSingle();
    if (connErr || !conn) return json({ ok: false, error: 'Authorized Gmail connection not found.' }, 400);

    // Mailbox-specific authorization (uses gapClosureCore.isMailboxAuthorized)
    const mbAuth = isMailboxAuthorized({
      mailboxEmail,
      userRole: callerRole,
      allowedRoles: Array.isArray(syncState?.allowed_roles) ? syncState.allowed_roles : ['admin', 'manager'],
      isConnected: Boolean(conn.is_connected),
      syncEnabled: Boolean(conn.sync_enabled),
    });
    if (!mbAuth.ok) return json({ ok: false, error: mbAuth.reason }, 403);

    if (mode === 'incremental' && !syncState?.enabled) {
      return json({ ok: true, skipped: true, reason: 'import_gmail_sync_state.enabled is false', mailboxEmail });
    }

    // Automatic OAuth token refresh
    let accessToken = conn.access_token as string | null;
    const isExpired = !accessToken || !conn.access_token_expires_at || Date.parse(conn.access_token_expires_at) <= Date.now() + 120_000;
    if (isExpired) {
      if (!conn.refresh_token) return json({ ok: false, error: 'Gmail token expired and no refresh_token is stored.' }, 401);
      const refreshed = await refreshGmailAccessToken({
        refreshToken: conn.refresh_token,
        clientId: Deno.env.get('GOOGLE_CLIENT_ID') || '',
        clientSecret: Deno.env.get('GOOGLE_CLIENT_SECRET') || '',
      });
      const { error: tokUpdErr } = await supabase
        .from('gmail_connections')
        .update({ access_token: refreshed.accessToken, access_token_expires_at: refreshed.expiresAtIso })
        .eq('id', conn.id);
      if (tokUpdErr) throw new Error(`Failed to persist refreshed Gmail token: ${tokUpdErr.message}`);
      accessToken = refreshed.accessToken;
    }

    // Mode: deliver_outbox (uses atomic claim RPC + deliverOutboxBatch)
    if (mode === 'deliver_outbox') {
      if (!allowOutboxSend) {
        return json({ ok: true, skipped: true, reason: 'IMPORT_OUTBOX_ALLOW_SEND is not enabled.' });
      }
      const { data: claimed, error: claimErr } = await supabase.rpc('claim_import_email_outbox_batch', {
        p_sender_email: mailboxEmail,
        p_limit: 20,
      });
      if (claimErr) throw new Error(`Outbox claim failed: ${claimErr.message}`);

      const results = await deliverOutboxBatch((claimed || []) as OutboxItem[], async (item, headers, to, cc) => {
        const mimeLines = [
          `From: ${mailboxEmail}`,
          `To: ${to.join(', ')}`,
          ...(cc.length ? [`Cc: ${cc.join(', ')}`] : []),
          `Subject: ${item.subject}`,
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          'MIME-Version: 1.0',
          'Content-Type: text/html; charset=utf-8',
          '',
          item.body_html,
        ].join('\r\n');
        const raw = btoa(unescape(encodeURIComponent(mimeLines))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const sRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ raw }),
        });
        if (!sRes.ok) return { ok: false, error: `Gmail send HTTP ${sRes.status}` };
        const sJson = (await sRes.json()) as { id?: string };
        return { ok: true, gmailMessageId: sJson.id };
      });

      for (const r of results) {
        const { error: updErr } = await supabase
          .from('import_email_outbox')
          .update({
            status: r.status,
            retry_count: r.nextRetryCount,
            last_error: r.error || null,
            gmail_message_id: r.gmailMessageId || null,
            sent_at: r.status === 'sent' ? new Date().toISOString() : null,
          })
          .eq('id', r.id);
        if (updErr) throw new Error(`Outbox status update failed for ${r.id}: ${updErr.message}`);
      }
      return json({ ok: true, mode, delivered: results.length, results });
    }

    // Shared full message processing pipeline used by BOTH normal sync AND retry_failed
    const processSingleMessage = async (
      m: GmailMessage,
      tid: string,
      matchedShipmentId: string | null,
    ): Promise<{ ok: boolean; errors: string[]; attachmentsCount: number; subject: string; participants: string[]; textForRefs: string }> => {
      const localErrors: string[] = [];
      const hdrs = m.payload?.headers || [];
      const msgSubject = headerValue(hdrs, 'Subject') || '';
      const from = headerValue(hdrs, 'From');
      const to = headerValue(hdrs, 'To');
      const cc = headerValue(hdrs, 'Cc');
      const participants = [...extractEmails(from), ...extractEmails(to), ...extractEmails(cc)];
      const bodyText = extractBodyText(m.payload) || m.snippet || '';
      const { sanitized, flagged } = sanitizeUntrustedEmailText(`${msgSubject}\n${bodyText}`);
      const atts = collectAttachments(m.payload);

      if (!dryRun) {
        const { data: msgRow, error: msgErr } = await supabase
          .from('import_gmail_messages')
          .upsert({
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
            subject: msgSubject,
            snippet: bodyText.slice(0, 500),
            has_attachments: atts.length > 0,
            prompt_injection_flagged: flagged,
            matched_shipment_id: matchedShipmentId,
            processing_status: 'processed',
            last_error: null,
          }, { onConflict: 'mailbox_email,gmail_message_id' })
          .select('id')
          .single();

        if (msgErr) {
          localErrors.push(`msg ${m.id}: ${msgErr.message}`);
          return { ok: false, errors: localErrors, attachmentsCount: atts.length, subject: msgSubject, participants, textForRefs: sanitized };
        }

        const events = extractDeterministicEvents(sanitized);
        for (const ev of events) {
          const { error: evErr } = await supabase.from('import_shipment_events').insert({
            shipment_id: matchedShipmentId,
            source_message_id: msgRow.id,
            source_mailbox: mailboxEmail,
            source_gmail_message_id: m.id,
            source_rfc_message_id: normalizeRfcId(headerValue(hdrs, 'Message-ID')),
            event_type: ev.event_type,
            event_summary: `${ev.event_type.replace(/_/g, ' ')}: ${ev.evidence_excerpt}`,
            evidence_excerpt: ev.evidence_excerpt,
            is_fact_explicit: true,
            confidence: 0.75,
            extraction_model: 'deterministic-rules-v1',
            extraction_version: 'v1',
          });
          if (evErr) localErrors.push(`event ${m.id}: ${evErr.message}`);
        }

        if (matchedShipmentId && events.length > 0) {
          for (const act of buildPendingActionsFromEvents(matchedShipmentId, events, msgRow.id)) {
            const { error: actErr } = await supabase.from('import_pending_actions').insert(act);
            if (actErr && actErr.code !== '23505') localErrors.push(`action ${m.id}: ${actErr.message}`);
          }
        }

        const geminiKey = Deno.env.get('GEMINI_API_KEY') || undefined;
        for (const att of atts) {
          const aRes = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(att.attachmentId)}`,
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          if (!aRes.ok) {
            localErrors.push(`att ${att.filename}: HTTP ${aRes.status}`);
            continue;
          }
          const aJson = (await aRes.json()) as { data?: string };
          if (!aJson.data) continue;
          const bytes = decodeBase64UrlToBytes(aJson.data);
          const digest = await sha256Hex(bytes);

          // Real PDF byte extraction + optional Gemini OCR/AI analysis (never filename-only!)
          const extracted = await extractAndAnalyzeDocumentBytes({
            filename: att.filename,
            mimeType: att.mimeType,
            bytes,
            geminiApiKey: geminiKey,
          });
          const storagePath = `import-control/${tid}/${digest.slice(0, 16)}-${att.filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

          const { error: upErr } = await supabase.storage
            .from('documents')
            .upload(storagePath, bytes, { contentType: 'application/octet-stream', upsert: true });
          if (upErr) {
            localErrors.push(`storage ${att.filename}: ${upErr.message}`);
            continue;
          }

          let universalDocId: string | null = null;
          let universalVerId: string | null = null;
          if (matchedShipmentId) {
            const docPayload = buildCanonicalDocBankPayload({
              extracted,
              filename: att.filename,
              storageBucket: 'documents',
              storagePath,
              sha256: digest,
              fileSizeBytes: bytes.byteLength,
              mimeType: att.mimeType,
              shipmentId: matchedShipmentId,
            });
            const { data: regRes, error: regErr } = await supabase.rpc('register_import_document_idempotent', {
              p_document_type: docPayload.document.document_type,
              p_title: docPayload.document.title,
              p_storage_bucket: 'documents',
              p_storage_path: storagePath,
              p_original_file_name: att.filename,
              p_mime_type: att.mimeType,
              p_file_size: bytes.byteLength,
              p_sha256: digest,
              p_shipment_id: matchedShipmentId,
              p_batch_number: docPayload.document.batch_number,
              p_notes: docPayload.link.notes,
            });
            if (regErr) {
              localErrors.push(`doc_bank ${att.filename}: ${regErr.message}`);
            } else {
              const regRow = Array.isArray(regRes) ? regRes[0] : regRes;
              universalDocId = regRow?.document_id || null;
              universalVerId = regRow?.version_id || null;
            }
          }

          const { error: extErr } = await supabase.from('import_attachment_extractions').upsert({
            universal_document_id: universalDocId,
            universal_document_version_id: universalVerId,
            file_sha256: digest,
            extraction_version: 'v2-content-pdf-ocr',
            original_filename: att.filename,
            mime_type: att.mimeType,
            file_size_bytes: bytes.byteLength,
            detected_document_type: extracted.document_type,
            extracted_fields: extracted,
            confidence: extracted.confidence,
            extraction_status: 'pending_review',
            prompt_injection_flagged: flagged,
          }, { onConflict: 'file_sha256,extraction_version' });
          if (extErr) localErrors.push(`extraction ${att.filename}: ${extErr.message}`);
        }
      }

      return { ok: localErrors.length === 0, errors: localErrors, attachmentsCount: atts.length, subject: msgSubject, participants, textForRefs: sanitized };
    };

    // Mode: retry_failed — executes the EXACT SAME complete pipeline as normal sync!
    if (mode === 'retry_failed') {
      const { data: failedRows, error: fErr } = await supabase
        .from('import_gmail_messages')
        .select('id, gmail_message_id, gmail_thread_id, matched_shipment_id, retry_count')
        .eq('mailbox_email', mailboxEmail)
        .eq('processing_status', 'failed')
        .lte('next_retry_at', new Date().toISOString())
        .limit(50);
      if (fErr) throw new Error(`Failed query error: ${fErr.message}`);

      let reprocessed = 0;
      let rescheduled = 0;
      let deadLetter = 0;
      for (const row of failedRows || []) {
        const mRes = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(row.gmail_message_id)}?format=full`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        );
        if (mRes.ok) {
          const mJson = (await mRes.json()) as GmailMessage;
          const result = await processSingleMessage(mJson, row.gmail_thread_id, row.matched_shipment_id || null);
          if (result.ok) {
            reprocessed += 1;
            continue;
          }
          const nextRetry = row.retry_count + 1;
          await supabase.from('import_gmail_messages').update({
            processing_status: nextRetry >= 5 ? 'dead_letter' : 'failed',
            retry_count: nextRetry,
            last_error: result.errors.join('; ').slice(0, 500),
            next_retry_at: new Date(Date.now() + computeBackoffMinutes(nextRetry) * 60_000).toISOString(),
          }).eq('id', row.id);
          if (nextRetry >= 5) deadLetter += 1;
          else rescheduled += 1;
        } else {
          const nextRetry = row.retry_count + 1;
          await supabase.from('import_gmail_messages').update({
            processing_status: nextRetry >= 5 ? 'dead_letter' : 'failed',
            retry_count: nextRetry,
            last_error: `Gmail HTTP ${mRes.status}`,
            next_retry_at: new Date(Date.now() + computeBackoffMinutes(nextRetry) * 60_000).toISOString(),
          }).eq('id', row.id);
          if (nextRetry >= 5) deadLetter += 1;
          else rescheduled += 1;
        }
      }
      return json({ ok: true, mode, mailboxEmail, reprocessed, rescheduled, deadLetter });
    }

    // Read durable continuation token from syncState
    const initialContinuation = body.continuationPageToken || syncState?.continuation_page_token || null;
    let threadIds: string[] = [];
    let newHistoryId: string | null = syncState?.last_history_id || null;
    let nextContinuationToken: string | null = null;

    if (mode === 'discover_pilot') {
      threadIds = Array.isArray(body.threadIds) && body.threadIds.length > 0 ? body.threadIds : PILOT_THREAD_IDS;
    } else {
      const hist = await fetchAllGmailThreadIds({
        mode: syncState?.last_history_id ? 'history' : 'list',
        startHistoryId: syncState?.last_history_id || null,
        initialPageToken: initialContinuation,
        maxPages,
        accessToken: accessToken!,
      });
      if (hist.cursorExpired) {
        const rec = await fetchAllGmailThreadIds({ mode: 'list', query: 'newer_than:7d', maxPages, accessToken: accessToken! });
        threadIds = rec.threadIds;
        nextContinuationToken = rec.continuationPageToken;
      } else {
        threadIds = hist.threadIds;
        newHistoryId = hist.newHistoryId;
        nextContinuationToken = hist.continuationPageToken;
      }
    }

    const writeErrors: string[] = [];
    const discovered: Array<Record<string, unknown>> = [];

    for (const tid of threadIds) {
      const tRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(tid)}?format=full`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!tRes.ok) {
        writeErrors.push(`thread ${tid}: Gmail HTTP ${tRes.status}`);
        discovered.push({ threadId: tid, ok: false, status: tRes.status });
        continue;
      }
      const tJson = (await tRes.json()) as { messages?: GmailMessage[] };
      const msgs = tJson.messages || [];
      let subject = '';
      const participants = new Set<string>();
      const refsTextParts: string[] = [];
      let attachmentsCount = 0;

      // Resolve existing shipment match by thread/shipment number if already linked
      const { data: existingMatch } = await supabase
        .from('import_discovery_candidates')
        .select('linked_shipment_id')
        .eq('primary_thread_id', tid)
        .maybeSingle();
      const matchedShipmentId: string | null = existingMatch?.linked_shipment_id || null;

      for (const m of msgs) {
        const res = await processSingleMessage(m, tid, matchedShipmentId);
        if (!subject && res.subject) subject = res.subject;
        for (const e of res.participants) participants.add(e);
        refsTextParts.push(res.textForRefs);
        attachmentsCount += res.attachmentsCount;
        if (!res.ok) writeErrors.push(...res.errors);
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
        const { error: candErr } = await supabase.from('import_discovery_candidates').upsert({
          candidate_ref: `DISC-${tid.slice(0, 8).toUpperCase()}`,
          primary_thread_id: tid,
          proposed_title: subject || `Discovered Thread ${tid}`,
          po_refs: refs.po_refs,
          pfi_refs: refs.pfi_refs,
          container_refs: refs.container_refs,
          participants: Array.from(participants),
          confidence: (refs.po_refs.length || refs.pfi_refs.length || refs.container_refs.length) ? 0.8 : 0.4,
          review_status: matchedShipmentId ? 'linked_existing' : 'pending_review',
        }, { onConflict: 'candidate_ref' });
        if (candErr) writeErrors.push(`candidate ${tid}: ${candErr.message}`);
      }
    }

    // Persist durable continuation_page_token & NEVER advance cursor if any write failed
    if (!dryRun && syncState?.id && writeErrors.length === 0) {
      const { error: advErr } = await supabase
        .from('import_gmail_sync_state')
        .update({
          last_history_id: nextContinuationToken ? syncState.last_history_id : newHistoryId,
          continuation_page_token: nextContinuationToken,
          last_sync_at: new Date().toISOString(),
          last_success_at: new Date().toISOString(),
          consecutive_failures: 0,
          last_error: null,
        })
        .eq('id', syncState.id);
      if (advErr) writeErrors.push(`cursor update: ${advErr.message}`);
    } else if (!dryRun && syncState?.id && writeErrors.length > 0) {
      await supabase
        .from('import_gmail_sync_state')
        .update({
          last_sync_at: new Date().toISOString(),
          consecutive_failures: (syncState.consecutive_failures || 0) + 1,
          last_error: writeErrors.join('; ').slice(0, 500),
        })
        .eq('id', syncState.id);
    }

    return json({
      ok: writeErrors.length === 0,
      mode,
      mailboxEmail,
      dryRun,
      threadCount: discovered.length,
      continuationPageToken: nextContinuationToken,
      writeErrors,
      discovered,
    }, writeErrors.length === 0 ? 200 : 207);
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
