// =============================================================================
// import-partner-portal-api — Zero-Trust External Shipment Partner Portal API
//
// Security invariants:
// - Raw invitation tokens, OTP codes, and session tokens are NEVER stored or logged.
// - SHA-256 hashes only in DB (`token_hash`, `otp_hash`, `session_token_hash`).
// - OTP: 6-digit, 10-minute TTL, max 5 attempts, one-time consumption.
// - Every authenticated action verifies active, non-expired, non-revoked session
//   scoped strictly to ONE invitation + ONE shipment (IDOR impossible).
// - Explicit `import_external_document_shares` allowlist check before signing any
//   short-lived (60s) download URL.
// - Strict allowlisted DTOs: never exposes internal notes, purchase costs, margins,
//   landed costs, bank details, BCC recipients, or unrelated shipments.
// - External uploads land in quarantine (`pending_scan` / `pending_review`) and
//   never overwrite approved documents.
// =============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-portal-session',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const ALLOWED_EXTS = new Set(['pdf', 'png', 'jpg', 'jpeg', 'webp', 'xlsx', 'xls', 'docx', 'doc', 'csv', 'txt']);
const ALLOWED_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'text/csv',
  'text/plain',
]);

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function generateSixDigitOtp(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1_000_000).padStart(6, '0');
}

function generateSessionToken(): string {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeFilename(name: string): string {
  const base = (name || 'document').replace(/\0/g, '').split(/[\\/]/).pop() || 'document';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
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
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || '');

  // Helper: validate active scoped session from X-Portal-Session header
  const requireSession = async () => {
    const rawSession = req.headers.get('x-portal-session') || '';
    if (!rawSession) return null;
    const sessionHash = await sha256Hex(rawSession);
    const { data: sess } = await supabase
      .from('import_external_sessions')
      .select('id, invitation_id, shipment_id, expires_at, revoked_at')
      .eq('session_token_hash', sessionHash)
      .maybeSingle();

    if (!sess || sess.revoked_at || Date.parse(sess.expires_at) <= Date.now()) return null;

    const { data: inv } = await supabase
      .from('import_external_invitations')
      .select('id, shipment_id, participant_email, participant_name, allowed_requirement_ids, allow_upload, allow_reply, allow_logistics_update, expires_at, revoked_at')
      .eq('id', sess.invitation_id)
      .maybeSingle();

    if (!inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now()) return null;

    await supabase
      .from('import_external_sessions')
      .update({ last_seen_at: new Date().toISOString() })
      .eq('id', sess.id);

    return { sess, inv };
  };

  const logAudit = async (invId: string | null, shipmentId: string | null, event: string, actorEmail: string | null, metadata: Record<string, unknown> = {}) => {
    await supabase.from('import_portal_audit_log').insert({
      invitation_id: invId,
      shipment_id: shipmentId,
      action: event,
      actor_email: actorEmail,
      metadata,
    });
  };

  // 1. Request OTP (stores hash only; NEVER sends email without explicit approval flag)
  if (action === 'request_otp') {
    const rawToken = String(body.invitationToken || '');
    const email = String(body.email || '').trim().toLowerCase();
    if (!rawToken || !email) return json({ error: 'invitationToken and email are required' }, 400);

    const tokenHash = await sha256Hex(rawToken);
    const { data: inv } = await supabase
      .from('import_external_invitations')
      .select('id, shipment_id, participant_email, expires_at, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (!inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now() || inv.participant_email.toLowerCase() !== email) {
      await logAudit(inv?.id || null, inv?.shipment_id || null, 'otp_request_denied', email);
      return json({ error: 'Invalid or expired invitation.' }, 403);
    }

    const otp = generateSixDigitOtp();
    const otpHash = await sha256Hex(otp);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

    await supabase.from('import_external_otp_challenges').insert({
      invitation_id: inv.id,
      otp_hash: otpHash,
      expires_at: expiresAt,
    });

    // Queue draft OTP email in isolated outbox (never leaks OTP into response/logs!)
    await supabase.from('import_email_outbox').insert({
      shipment_id: inv.shipment_id,
      idempotency_key: `otp-${inv.id}-${Date.now()}`,
      sender_email: Deno.env.get('IMPORT_PORTAL_SENDER_EMAIL') || 'no-reply@avira.co.id',
      to_emails: [email],
      subject: 'Your Avira Shipment Portal verification code',
      body_html: `<p>Your one-time verification code expires in 10 minutes.</p>`,
      status: 'draft', // Explicitly kept as draft until outbound delivery is activated
    });

    await logAudit(inv.id, inv.shipment_id, 'otp_requested', email);
    return json({ ok: true, message: 'Verification code challenge created (delivery gated by production approval).' });
  }

  // 2. Verify OTP -> issue short-lived scoped session (4h)
  if (action === 'verify_otp') {
    const rawToken = String(body.invitationToken || '');
    const otp = String(body.otp || '').trim();
    if (!rawToken || !/^\d{6}$/.test(otp)) return json({ error: 'Valid invitationToken and 6-digit otp required' }, 400);

    const tokenHash = await sha256Hex(rawToken);
    const { data: inv } = await supabase
      .from('import_external_invitations')
      .select('id, shipment_id, participant_email, expires_at, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (!inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now()) {
      return json({ error: 'Invalid or expired invitation.' }, 403);
    }

    const { data: chal } = await supabase
      .from('import_external_otp_challenges')
      .select('id, otp_hash, attempts, max_attempts, expires_at, consumed_at')
      .eq('invitation_id', inv.id)
      .is('consumed_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!chal || Date.parse(chal.expires_at) <= Date.now()) {
      return json({ error: 'No active OTP challenge. Please request a new code.' }, 403);
    }
    if (chal.attempts >= chal.max_attempts) {
      await logAudit(inv.id, inv.shipment_id, 'otp_locked_max_attempts', inv.participant_email);
      return json({ error: 'Maximum OTP attempts exceeded. Request a new code.' }, 429);
    }

    const providedHash = await sha256Hex(otp);
    if (providedHash !== chal.otp_hash) {
      await supabase
        .from('import_external_otp_challenges')
        .update({ attempts: chal.attempts + 1 })
        .eq('id', chal.id);
      await logAudit(inv.id, inv.shipment_id, 'otp_verify_failed', inv.participant_email);
      return json({ error: 'Incorrect verification code.' }, 403);
    }

    await supabase
      .from('import_external_otp_challenges')
      .update({ consumed_at: new Date().toISOString() })
      .eq('id', chal.id);

    const sessionToken = generateSessionToken();
    const sessionHash = await sha256Hex(sessionToken);
    const expiresAt = new Date(Date.now() + 4 * 3600_000).toISOString();

    await supabase.from('import_external_sessions').insert({
      invitation_id: inv.id,
      shipment_id: inv.shipment_id,
      session_token_hash: sessionHash,
      expires_at: expiresAt,
    });

    await logAudit(inv.id, inv.shipment_id, 'session_created', inv.participant_email);
    return json({ ok: true, sessionToken, expiresAt });
  }

  // All remaining actions strictly require an active scoped session
  const authCtx = await requireSession();
  if (!authCtx) return json({ error: 'Invalid, expired, or revoked portal session' }, 401);
  const { sess, inv } = authCtx;

  // 3. Get strictly allowlisted shipment DTO + scoped requirements + explicitly shared docs
  if (action === 'get_shipment') {
    const { data: shipment } = await supabase
      .from('import_shipments')
      .select('shipment_number, transport_mode, origin_country, port_of_loading, port_of_discharge, etd, eta, status')
      .eq('id', sess.shipment_id)
      .maybeSingle();

    const { data: reqs } = inv.allowed_requirement_ids.length > 0
      ? await supabase
          .from('import_shipment_requirements')
          .select('id, document_type, effective_status, fulfillment_status, original_required')
          .eq('shipment_id', sess.shipment_id)
          .in('id', inv.allowed_requirement_ids)
      : { data: [] };

    const { data: shares } = await supabase
      .from('import_external_document_shares')
      .select('id, universal_document_id, universal_document_version_id, allow_download')
      .eq('invitation_id', inv.id)
      .is('revoked_at', null);

    await logAudit(inv.id, sess.shipment_id, 'shipment_viewed', inv.participant_email);
    return json({
      ok: true,
      shipment,
      permissions: {
        allow_upload: inv.allow_upload,
        allow_reply: inv.allow_reply,
        allow_logistics_update: inv.allow_logistics_update,
      },
      requirements: reqs || [],
      sharedDocuments: shares || [],
    });
  }

  // 4. Short-lived (60s) signed URL ONLY for explicitly shared documents
  if (action === 'get_document_signed_url') {
    const shareId = String(body.shareId || '');
    if (!shareId) return json({ error: 'shareId required' }, 400);

    const { data: share } = await supabase
      .from('import_external_document_shares')
      .select('id, universal_document_id, universal_document_version_id, allow_download, revoked_at')
      .eq('id', shareId)
      .eq('invitation_id', inv.id)
      .is('revoked_at', null)
      .maybeSingle();

    if (!share || !share.allow_download) {
      await logAudit(inv.id, sess.shipment_id, 'doc_access_denied', inv.participant_email, { shareId });
      return json({ error: 'Document not authorized for this participant.' }, 403);
    }

    const { data: ver } = share.universal_document_version_id
      ? await supabase
          .from('universal_document_versions')
          .select('storage_bucket, storage_path')
          .eq('id', share.universal_document_version_id)
          .eq('document_id', share.universal_document_id)
          .maybeSingle()
      : await supabase
          .from('universal_document_versions')
          .select('storage_bucket, storage_path')
          .eq('document_id', share.universal_document_id)
          .eq('is_current', true)
          .maybeSingle();

    if (!ver?.storage_bucket || !ver?.storage_path) {
      return json({ error: 'Document storage object unavailable.' }, 404);
    }

    const { data: signed, error: signErr } = await supabase.storage
      .from(ver.storage_bucket)
      .createSignedUrl(ver.storage_path, 60);

    if (signErr || !signed?.signedUrl) {
      return json({ error: 'Unable to create short-lived download URL.' }, 500);
    }

    await logAudit(inv.id, sess.shipment_id, 'doc_signed_url_issued', inv.participant_email, { shareId });
    return json({ ok: true, signedUrl: signed.signedUrl, expiresInSeconds: 60 });
  }

  // 5. Controlled upload staging metadata (never overwrites approved documents)
  if (action === 'upload_document') {
    if (!inv.allow_upload) return json({ error: 'Uploads not permitted for this invitation.' }, 403);

    const safeFilename = sanitizeFilename(String(body.filename || ''));
    const ext = safeFilename.includes('.') ? safeFilename.split('.').pop()!.toLowerCase() : '';
    const contentType = String(body.contentType || '').split(';')[0].trim().toLowerCase();
    const sizeBytes = Number(body.fileSizeBytes || 0);

    if (sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
      return json({ error: 'File size must be between 1 byte and 25 MB.' }, 400);
    }
    if (!ext || !ALLOWED_EXTS.has(ext) || (contentType && !ALLOWED_MIMES.has(contentType))) {
      return json({ error: 'Unsupported or unsafe file type.' }, 400);
    }

    const reqId = body.requirementId ? String(body.requirementId) : null;
    if (reqId && !inv.allowed_requirement_ids.includes(reqId)) {
      return json({ error: 'Requirement not within invitation scope.' }, 403);
    }

    const storagePath = `portal-quarantine/${sess.shipment_id}/${inv.id}/${crypto.randomUUID()}-${safeFilename}`;
    const { data: staged, error: insErr } = await supabase
      .from('import_external_uploads')
      .insert({
        invitation_id: inv.id,
        shipment_id: sess.shipment_id,
        requirement_id: reqId,
        storage_path: storagePath,
        safe_filename: safeFilename,
        original_filename: String(body.filename || safeFilename).slice(0, 200),
        content_type: contentType || 'application/octet-stream',
        file_size_bytes: sizeBytes,
        quarantine_status: 'pending_scan',
        review_status: 'pending_review',
        partner_comment: body.comment ? String(body.comment).slice(0, 1000) : null,
        expected_completion_date: body.expectedDate ? String(body.expectedDate) : null,
      })
      .select('id, storage_path, safe_filename, quarantine_status, review_status')
      .single();

    if (insErr) return json({ error: 'Failed to stage upload.' }, 500);
    await logAudit(inv.id, sess.shipment_id, 'upload_staged', inv.participant_email, { uploadId: staged.id });
    return json({ ok: true, upload: staged });
  }

  // 6. Portal response -> recorded in shared timeline + draft outbox
  if (action === 'submit_response') {
    if (!inv.allow_reply) return json({ error: 'Replies not permitted for this invitation.' }, 403);
    const message = String(body.message || '').trim().slice(0, 4000);
    if (!message) return json({ error: 'Message text is required.' }, 400);

    const idemKey = body.idempotencyKey ? String(body.idempotencyKey) : `portal-${sess.id}-${Date.now()}`;
    await supabase.from('import_shipment_communications').insert({
      shipment_id: sess.shipment_id,
      channel: 'portal',
      is_internal_private: false,
      direction: 'incoming',
      sender_name: inv.participant_name,
      sender_email: inv.participant_email,
      body_text: message,
      delivery_status: 'received',
      idempotency_key: idemKey,
    });

    await logAudit(inv.id, sess.shipment_id, 'response_submitted', inv.participant_email);
    return json({ ok: true });
  }

  // 7. Revoke current session immediately
  if (action === 'revoke_session') {
    await supabase
      .from('import_external_sessions')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', sess.id);
    await logAudit(inv.id, sess.shipment_id, 'session_revoked', inv.participant_email);
    return json({ ok: true });
  }

  return json({ error: `Unknown action: ${action}` }, 400);
});
