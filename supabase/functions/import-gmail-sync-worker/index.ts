// =============================================================================
// import-gmail-sync-worker — Isolated Import Control Tower Gmail Sync Worker
// Fully wired to workerCore.ts, gapClosureCore.ts, Document Bank, pending
// actions, durable continuation_page_token, mailbox auth, and outbox delivery.
// =============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import { getGmailConnectionSecret } from '../_shared/gmailSecrets.ts';
import {
  collectAttachments,
  computeBackoffMinutes,
  decodeBase64UrlToBytes,
  extractBodyText,
  extractDeterministicEvents,
  currentMessageText,
  mailboxThreadRef,
  messageTimestamp,
  normalizeRfcId,
  refreshGmailAccessToken,
  sanitizeUntrustedEmailText,
  type GmailHeader,
  type GmailMessage,
} from './workerCore.ts';
import {
  buildCanonicalDocBankPayload,
  deliverOutboxBatch,
  isMailboxAuthorized,
  type OutboxItem,
} from './gapClosureCore.ts';
import { extractAndAnalyzeDocumentBytes } from './documentContentExtractor.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-worker-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const PILOT_THREAD_IDS = [
  '1a23f9200879b151', // Everest
  '1a23f9339462a20a', // Universal mixed shipment — thread ID, not message ID
  '1a22af824aa24108', // Lactose
  '1a235a32ac0d68e3', // related broker thread; link explicitly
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
  const workerSecretHeader = req.headers.get('x-worker-secret') || '';
  // Canonical secret is BULK_EMAIL_WORKER_SECRET (shared with the bulk-email
  // worker and the daily cron's vault secret bulk_email_worker_secret).
  const expectedWorkerSecrets = [
    Deno.env.get('BULK_EMAIL_WORKER_SECRET') || '',
  ].filter(Boolean);
  const isValidWorkerSecret = Boolean(
    workerSecretHeader && expectedWorkerSecrets.some((s) => s === workerSecretHeader)
  );
  const isServiceCall = (token && token === serviceKey) || isValidWorkerSecret;

  if (!isServiceCall && !token) {
    return json({ error: 'Missing Authorization header or valid x-worker-secret' }, 401);
  }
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
  const mode: 'incremental' | 'discover_pilot' | 'retry_failed' | 'deliver_outbox' | 'reextract' = body.mode || 'incremental';
  const mailboxEmail = String(body.mailboxEmail || '').trim().toLowerCase();
  const dryRun = body.dryRun !== false;
  const maxMessagesPerRun = Math.min(Math.max(Number(body.maxMessagesPerRun || 15), 1), 50);
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;

  if (mailboxEmail !== 'kunal@avira.co.id') return json({error:'Only kunal@avira.co.id is authorized for Import Container Tracker (sales@avira.co.id is CRM-only).'},403);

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
    const { data: connMeta, error: connErr } = await supabase
      .from('gmail_connections')
      .select('id, email_address, is_connected, sync_enabled')
      .eq('email_address', mailboxEmail)
      .maybeSingle();
    if (connErr || !connMeta) return json({ ok: false, error: 'Authorized Gmail connection not found.' }, 400);

    // Decrypt OAuth tokens at rest via existing shared helper (fixes HTTP 400 from sending encrypted tokens to Google)
    const connSecret = await getGmailConnectionSecret(supabase, { connectionId: connMeta.id });
    const conn = {
      ...connMeta,
      access_token: connSecret?.access_token ?? null,
      refresh_token: connSecret?.refresh_token ?? null,
      access_token_expires_at: connSecret?.access_token_expires_at ?? null,
    };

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

    // Mode: deliver_outbox (respects dryRun, atomic claim RPC, Gmail threading & uncertain-delivery protection)
    if (mode === 'deliver_outbox') {
      if (dryRun) {
        const { data: previewRows, error: prevErr } = await supabase
          .from('import_email_outbox')
          .select('id, shipment_id, to_emails, cc_emails, subject, in_reply_to, gmail_thread_id, status, retry_count')
          .eq('sender_email', mailboxEmail)
          .eq('status', 'queued')
          .order('created_at', { ascending: true })
          .limit(20);
        if (prevErr) throw new Error(`Outbox preview failed: ${prevErr.message}`);
        return json({
          ok: true,
          mode,
          dryRun: true,
          allowOutboxSend,
          wouldDeliver: (previewRows || []).length,
          items: previewRows || [],
        });
      }
      if (!allowOutboxSend) {
        return json({ ok: true, skipped: true, reason: 'IMPORT_OUTBOX_ALLOW_SEND is not enabled.' });
      }
      const { data: claimed, error: claimErr } = await supabase.rpc('claim_import_email_outbox_batch', {
        p_sender_email: mailboxEmail,
        p_limit: 20,
      });
      if (claimErr) throw new Error(`Outbox claim failed: ${claimErr.message}`);

      const claimedItems = (claimed || []) as OutboxItem[];
      const results = await deliverOutboxBatch(claimedItems, async (item, headers, to, cc) => {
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
        const payload: Record<string, unknown> = { raw };
        if (item.gmail_thread_id) payload.threadId = item.gmail_thread_id;

        try {
          const sRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (!sRes.ok) {
            const uncertain = sRes.status >= 500 || sRes.status === 408 || sRes.status === 429;
            return { ok: false, uncertain, error: `Gmail send HTTP ${sRes.status}` };
          }
          const sJson = (await sRes.json()) as { id?: string; threadId?: string };
          return { ok: true, gmailMessageId: sJson.id, gmailThreadId: sJson.threadId };
        } catch (err: unknown) {
          return { ok: false, uncertain: true, error: `Uncertain Gmail delivery: ${err instanceof Error ? err.message : String(err)}` };
        }
      });

      for (const r of results) {
        const dbStatus = r.status === 'dead_letter' ? 'failed' : r.status;
        const matchedItem = claimedItems.find((x) => x.id === r.id);
        const { error: updErr } = await supabase
          .from('import_email_outbox')
          .update({
            status: dbStatus,
            retry_count: r.nextRetryCount,
            last_error: r.error || null,
            delivery_uncertain: Boolean(r.uncertain),
            gmail_message_id: r.gmailMessageId || null,
            gmail_thread_id: r.gmailThreadId || matchedItem?.gmail_thread_id || null,
            sent_at: r.status === 'sent' ? new Date().toISOString() : null,
          })
          .eq('id', r.id);
        if (updErr) throw new Error(`Outbox status update failed for ${r.id}: ${updErr.message}`);

        // Persist confirmed outgoing communication in shipment timeline (idempotent)
        if (r.status === 'sent' && matchedItem?.shipment_id && r.gmailMessageId) {
          await supabase.from('import_shipment_communications').upsert({
            shipment_id: matchedItem.shipment_id,
            channel: 'gmail',
            is_internal_private: true,
            direction: 'outgoing',
            sender_email: mailboxEmail,
            sender_name: mailboxEmail,
            recipient_emails: matchedItem.to_emails,
            cc_emails: matchedItem.cc_emails || [],
            subject: matchedItem.subject,
            body_text: matchedItem.body_html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
            gmail_message_id: r.gmailMessageId,
            gmail_thread_id: r.gmailThreadId || matchedItem.gmail_thread_id || null,
            rfc_message_id: null,
            event_at: new Date().toISOString(),
            delivery_status: 'sent',
            idempotency_key: `gmail:${mailboxEmail}:${r.gmailMessageId}`,
          }, { onConflict: 'idempotency_key' });
        }
      }
      return json({ ok: true, mode, dryRun: false, delivered: results.length, results });
    }

    // Mode: reextract — reprocess a single stored attachment extraction from private storage
    if (mode === 'reextract') {
      const extractionId = String(body.extractionId || '').trim();
      if (!extractionId) return json({ ok: false, error: 'extractionId is required' }, 400);

      const { data: extRow, error: extLoadErr } = await supabase
        .from('import_attachment_extractions')
        .select('id, universal_document_id, universal_document_version_id, original_filename, mime_type, file_sha256')
        .eq('id', extractionId)
        .maybeSingle();
      if (extLoadErr || !extRow) return json({ ok: false, error: 'Extraction record not found' }, 404);

      const storagePath = `import-control/sha256/${extRow.file_sha256}`;
      const { data: fileBlob, error: dlErr } = await supabase.storage.from('documents').download(storagePath);
      if (dlErr || !fileBlob) {
        return json({ ok: false, error: `Stored file unavailable: ${dlErr?.message || storagePath}` }, 404);
      }
      const bytes = new Uint8Array(await fileBlob.arrayBuffer());
      const geminiKey = Deno.env.get('GEMINI_API_KEY') || undefined;
      const geminiModel = Deno.env.get('GEMINI_MODEL') || 'gemini-2.5-flash';
      const extracted = await extractAndAnalyzeDocumentBytes({
        filename: extRow.original_filename,
        mimeType: extRow.mime_type || 'application/pdf',
        bytes,
        geminiApiKey: geminiKey,
        geminiModel,
      });

      const failedOcr = Boolean(extracted.extraction_error) && extracted.raw_text_excerpt.trim().length < 20;
      const { error: updErr } = await supabase
        .from('import_attachment_extractions')
        .update({
          detected_document_type: extracted.document_type,
          extracted_fields: extracted,
          confidence: extracted.confidence,
          extraction_status: failedOcr ? 'failed' : 'pending_review',
        })
        .eq('id', extRow.id);
      if (updErr) return json({ ok: false, error: updErr.message }, 500);

      return json({
        ok: !failedOcr,
        mode,
        extractionId: extRow.id,
        filename: extRow.original_filename,
        document_type: extracted.document_type,
        extraction_method: extracted.extraction_method,
        ocr_model_used: extracted.ocr_model_used,
        extraction_error: extracted.extraction_error,
        retry_eligible: extracted.retry_eligible,
      }, failedOcr ? 422 : 200);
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
      const bodyText = currentMessageText(extractBodyText(m.payload) || m.snippet || '');
      const sentAt = messageTimestamp(m.internalDate);
      const { sanitized, flagged } = sanitizeUntrustedEmailText(`${msgSubject}\n${bodyText}`);
      const atts = collectAttachments(m.payload);

      // Unmatched threads are candidates only. Do not bank or analyse unrelated mailbox attachments.
      if (!dryRun && matchedShipmentId) {
        const { data: prior, error: priorErr } = await supabase.from('import_gmail_messages')
          .select('id,processing_status,matched_shipment_id').eq('mailbox_email',mailboxEmail)
          .eq('gmail_message_id',m.id).maybeSingle();
        if (priorErr) return {ok:false,errors:[priorErr.message],attachmentsCount:atts.length,subject:msgSubject,participants,textForRefs:sanitized};
        if (prior?.processing_status === 'processed' && prior.matched_shipment_id === matchedShipmentId) {
          return {ok:true,errors:[],attachmentsCount:atts.length,subject:msgSubject,participants,textForRefs:sanitized};
        }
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
            sent_at: sentAt,
            has_attachments: atts.length > 0,
            prompt_injection_flagged: flagged,
            matched_shipment_id: matchedShipmentId,
            processing_status: 'processing',
            last_error: null,
          }, { onConflict: 'mailbox_email,gmail_message_id' })
          .select('id')
          .single();

        if (msgErr) {
          localErrors.push(`msg ${m.id}: ${msgErr.message}`);
          return { ok: false, errors: localErrors, attachmentsCount: atts.length, subject: msgSubject, participants, textForRefs: sanitized };
        }

        const { error: commErr } = await supabase.from('import_shipment_communications').upsert({
          shipment_id: matchedShipmentId, channel:'gmail', is_internal_private:true,
          direction:extractEmails(from).includes(mailboxEmail) ? 'outgoing':'incoming',
          sender_email:extractEmails(from)[0] || null, sender_name:from,
          recipient_emails:extractEmails(to), cc_emails:extractEmails(cc),
          subject:msgSubject, body_text:bodyText || '(No plain text extracted)',
          gmail_message_id:m.id,gmail_thread_id:tid,rfc_message_id:normalizeRfcId(headerValue(hdrs,'Message-ID')),
          event_at:sentAt || new Date().toISOString(), delivery_status:'recorded',
          idempotency_key:'gmail:' + mailboxEmail + ':' + m.id
        }, {onConflict:'idempotency_key'});
        if (commErr) localErrors.push('communication: ' + commErr.message);

        const events = flagged ? [] : extractDeterministicEvents(sanitized);
        for (const ev of events) {
          const { data: previousEvent, error: priorEventErr } = await supabase.from('import_shipment_events').select('id')
            .eq('source_message_id',msgRow.id).eq('event_type',ev.event_type).limit(1).maybeSingle();
          if (priorEventErr) {localErrors.push(priorEventErr.message);continue;}
          if (previousEvent) continue;
          const { error: evErr } = await supabase.from('import_shipment_events').insert({
            shipment_id: matchedShipmentId,
            source_message_id: msgRow.id,
            source_mailbox: mailboxEmail,
            source_gmail_message_id: m.id,
            source_rfc_message_id: normalizeRfcId(headerValue(hdrs, 'Message-ID')),
            event_type: ev.event_type,
            event_summary: `${ev.event_type.replace(/_/g, ' ')}: ${ev.evidence_excerpt}`,
            evidence_excerpt: ev.evidence_excerpt,
            source_timestamp: sentAt,
            is_fact_explicit: false,
            confidence: 0.75,
            extraction_model: 'deterministic-rules-v1',
            extraction_version: 'v1',
          });
          if (evErr) localErrors.push(`event ${m.id}: ${evErr.message}`);
        }

        // Regex events are unverified clues. Do not create stale tasks from quoted/ambiguous evidence.
        // Reviewed actions belong in import_pending_actions; no automatic statutory approval.

        const geminiKey = Deno.env.get('GEMINI_API_KEY') || undefined;
        const geminiModel = Deno.env.get('GEMINI_MODEL') || 'gemini-2.5-flash';
        for (const att of atts) {
          const aRes = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(att.attachmentId)}`,
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          if (!aRes.ok) {
            localErrors.push(`att ${att.filename}: HTTP ${aRes.status}`);
            await supabase.from('import_gmail_message_attachments').upsert({
              mailbox_email: mailboxEmail,
              gmail_message_id: m.id,
              gmail_thread_id: tid,
              attachment_id: att.attachmentId,
              shipment_id: matchedShipmentId,
              filename: att.filename,
              mime_type: att.mimeType,
              status: 'failed',
              last_error: `Gmail HTTP ${aRes.status}`,
            }, { onConflict: 'mailbox_email,gmail_message_id,filename' });
            continue;
          }
          const aJson = (await aRes.json()) as { data?: string };
          if (!aJson.data) continue;
          const bytes = decodeBase64UrlToBytes(aJson.data);
          const digest = await sha256Hex(bytes);

          // Real PDF byte extraction + configured Gemini OCR/AI analysis (never filename-only!)
          const extracted = await extractAndAnalyzeDocumentBytes({
            filename: att.filename,
            mimeType: att.mimeType,
            bytes,
            geminiApiKey: geminiKey,
            geminiModel,
          });
          const failedOcr = Boolean(extracted.extraction_error) && extracted.raw_text_excerpt.trim().length < 20;
          const storagePath = `import-control/sha256/${digest}`;

          const { error: upErr } = await supabase.storage
            .from('documents')
            .upload(storagePath, bytes, { contentType: att.mimeType || 'application/pdf', upsert: true });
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

          const { data: extUpsert, error: extErr } = await supabase.from('import_attachment_extractions').upsert({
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
            extraction_status: failedOcr ? 'failed' : 'pending_review',
            prompt_injection_flagged: flagged,
          }, { onConflict: 'file_sha256,extraction_version' }).select('id').maybeSingle();
          if (extErr) localErrors.push(`extraction ${att.filename}: ${extErr.message}`);

          await supabase.from('import_gmail_message_attachments').upsert({
            mailbox_email: mailboxEmail,
            gmail_message_id: m.id,
            gmail_thread_id: tid,
            attachment_id: att.attachmentId,
            shipment_id: matchedShipmentId,
            filename: att.filename,
            mime_type: att.mimeType,
            size_bytes: bytes.byteLength,
            file_sha256: digest,
            universal_document_id: universalDocId,
            universal_document_version_id: universalVerId,
            extraction_id: extUpsert?.id || null,
            status: failedOcr ? 'failed' : (universalDocId ? 'saved' : 'recorded'),
            last_error: failedOcr ? extracted.extraction_error : null,
          }, { onConflict: 'mailbox_email,gmail_message_id,filename' });
        }
        const { error: finalErr } = await supabase.from('import_gmail_messages').update({
          processing_status: localErrors.length ? 'failed' : 'processed',
          last_error: localErrors.length ? localErrors.join('; ').slice(0,500) : null,
          next_retry_at: localErrors.length ? new Date(Date.now() + 300000).toISOString() : null
        }).eq('id',msgRow.id);
        if (finalErr) localErrors.push(finalErr.message);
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

    // Active shipment matching is mailbox-specific. Poll approved threads only.
    // No all-mailbox scans, historical imports, or guessed cross-mailbox thread IDs.
    const { data: linkedCandidates, error: linkedError } = await supabase.from('import_discovery_candidates')
      .select('candidate_ref,primary_thread_id,linked_shipment_id,review_status')
      .like('candidate_ref', 'DISC-' + mailboxEmail + ':%')
      .not('linked_shipment_id','is',null)
      .in('review_status',['linked_existing','confirmed_new']);
    if (linkedError) throw linkedError;
    const activeIds = (linkedCandidates || []).map(c => c.primary_thread_id);
    const threadIds: string[] = mode === 'discover_pilot'
      ? (Array.isArray(body.threadIds) && body.threadIds.length
        ? [...new Set<string>(body.threadIds.filter((id: unknown) => typeof id === 'string'))]
        : (mailboxEmail === 'kunal@avira.co.id' ? PILOT_THREAD_IDS : []))
      : [...new Set<string>(activeIds)];
    const newHistoryId = syncState?.last_history_id || null;
    const nextContinuationToken = null;

    const writeErrors: string[] = [];
    const discovered: Array<Record<string, unknown>> = [];
    let processedInRun = 0;
    let remainingInThreads = 0;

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
      const existingMatch = (linkedCandidates || []).find(c => c.candidate_ref === mailboxThreadRef(mailboxEmail,tid));
      const matchedShipmentId: string | null = existingMatch?.linked_shipment_id || null;

      // Pre-check already processed messages so we use budget only on new/failed/stale items
      const { data: doneRows } = await supabase
        .from('import_gmail_messages')
        .select('gmail_message_id')
        .eq('mailbox_email', mailboxEmail)
        .eq('gmail_thread_id', tid)
        .eq('processing_status', 'processed');
      const doneSet = new Set((doneRows || []).map((r) => r.gmail_message_id));

      for (const m of msgs) {
        if (doneSet.has(m.id)) continue;
        if (!dryRun && processedInRun >= maxMessagesPerRun) {
          remainingInThreads += 1;
          continue;
        }
        const res = await processSingleMessage(m, tid, matchedShipmentId);
        if (!dryRun) processedInRun += 1;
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
        alreadyProcessed: doneSet.size,
        subject,
        participants: Array.from(participants),
        attachmentsCount,
        refs,
      });

      if (!dryRun && !matchedShipmentId) {
        const { error: candErr } = await supabase.from('import_discovery_candidates').upsert({
          candidate_ref: mailboxThreadRef(mailboxEmail,tid),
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
      processedInRun,
      remainingInThreads,
      hasMore: remainingInThreads > 0,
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
