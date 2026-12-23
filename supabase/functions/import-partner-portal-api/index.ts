// =============================================================================
// import-partner-portal-api — Zero-Trust External Shipment Partner Portal API
// Uses pure tested security helpers from ./portalCore.ts.
// =============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';
import {
  buildOtpEmailBody,
  decodeBase64ToBytes,
  hmacSha256Hex,
  inspectUploadedBytes,
  isOtpResendAllowed,
  sha256BytesHex,
} from './portalCore.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-portal-session',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const otpHmacSecret = Deno.env.get('PORTAL_OTP_HMAC_SECRET') || serviceKey;
  const allowOutbound = Deno.env.get('IMPORT_PORTAL_ALLOW_OUTBOUND') === 'true';
  if (!supabaseUrl || !serviceKey) return json({ error: 'Missing Supabase server configuration' }, 500);

  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || '');

  const logAudit = async (invId: string | null, shipmentId: string | null, event: string, actorEmail: string | null, metadata: Record<string, unknown> = {}) => {
    const { error } = await supabase.from('import_portal_audit_log').insert({
      invitation_id: invId,
      shipment_id: shipmentId,
      action: event,
      actor_email: actorEmail,
      metadata,
    });
    if (error) console.error('[import-partner-portal-api] audit insert failed:', error.message);
  };

  const requireSession = async () => {
    const rawSession = req.headers.get('x-portal-session') || '';
    if (!rawSession) return null;
    const sessionHash = await hmacSha256Hex(rawSession, otpHmacSecret);
    const { data: sess, error: sessErr } = await supabase
      .from('import_external_sessions')
      .select('id, invitation_id, shipment_id, expires_at, revoked_at')
      .eq('session_token_hash', sessionHash)
      .maybeSingle();

    if (sessErr || !sess || sess.revoked_at || Date.parse(sess.expires_at) <= Date.now()) return null;

    const { data: inv, error: invErr } = await supabase
      .from('import_external_invitations')
      .select('id, shipment_id, participant_email, participant_name, allowed_requirement_ids, allow_upload, allow_reply, allow_logistics_update, expires_at, revoked_at')
      .eq('id', sess.invitation_id)
      .maybeSingle();

    if (invErr || !inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now()) return null;

    await supabase.from('import_external_sessions').update({ last_seen_at: new Date().toISOString() }).eq('id', sess.id);
    return { sess, inv };
  };

  // 1. Request OTP (keyed HMAC hash, resend cooldown 60s, OTP placed in isolated outbox)
  if (action === 'request_otp') {
    const rawToken = String(body.invitationToken || '');
    const email = String(body.email || '').trim().toLowerCase();
    if (!rawToken || !email) return json({ error: 'invitationToken and email are required' }, 400);

    const tokenHash = await hmacSha256Hex(rawToken, otpHmacSecret);
    const { data: inv, error: invErr } = await supabase
      .from('import_external_invitations')
      .select('id, shipment_id, participant_email, expires_at, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (invErr) return json({ error: invErr.message }, 500);
    if (!inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now() || inv.participant_email.toLowerCase() !== email) {
      await logAudit(inv?.id || null, inv?.shipment_id || null, 'otp_request_denied', email);
      return json({ error: 'Invalid or expired invitation.' }, 403);
    }

    // Resend throttle check (60s cooldown)
    const { data: lastChal, error: lastErr } = await supabase
      .from('import_external_otp_challenges')
      .select('created_at')
      .eq('invitation_id', inv.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastErr) return json({ error: lastErr.message }, 500);
    if (!isOtpResendAllowed(lastChal?.created_at)) {
      await logAudit(inv.id, inv.shipment_id, 'otp_resend_throttled', email);
      return json({ error: 'Please wait 60 seconds before requesting another code.' }, 429);
    }

    const otp = generateSixDigitOtp();
    const otpHash = await hmacSha256Hex(otp, otpHmacSecret);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

    const { error: chalErr } = await supabase.from('import_external_otp_challenges').insert({
      invitation_id: inv.id,
      otp_hash: otpHash,
      expires_at: expiresAt,
    });
    if (chalErr) return json({ error: `Failed to create OTP challenge: ${chalErr.message}` }, 500);

    // Put generated OTP in isolated outbox email body (NEVER in HTTP response or logs!)
    const { error: mailErr } = await supabase.from('import_email_outbox').insert({
      shipment_id: inv.shipment_id,
      idempotency_key: `otp-${inv.id}-${Date.now()}`,
      sender_email: Deno.env.get('IMPORT_PORTAL_SENDER_EMAIL') || 'no-reply@avira.co.id',
      to_emails: [email],
      subject: 'Your Avira Shipment Portal verification code',
      body_html: buildOtpEmailBody(otp, 10),
      status: allowOutbound ? 'queued' : 'draft',
    });
    if (mailErr) return json({ error: `Failed to queue OTP email: ${mailErr.message}` }, 500);

    await logAudit(inv.id, inv.shipment_id, 'otp_requested', email);
    return json({ ok: true, deliveryStatus: allowOutbound ? 'queued' : 'draft' });
  }

  // 2. Verify OTP atomically (prevents concurrent replay race)
  if (action === 'verify_otp') {
    const rawToken = String(body.invitationToken || '');
    const otp = String(body.otp || '').trim();
    if (!rawToken || !/^\d{6}$/.test(otp)) return json({ error: 'Valid invitationToken and 6-digit otp required' }, 400);

    const tokenHash = await hmacSha256Hex(rawToken, otpHmacSecret);
    const { data: inv, error: invErr } = await supabase
      .from('import_external_invitations')
      .select('id, shipment_id, participant_email, expires_at, revoked_at')
      .eq('token_hash', tokenHash)
      .maybeSingle();

    if (invErr) return json({ error: invErr.message }, 500);
    if (!inv || inv.revoked_at || Date.parse(inv.expires_at) <= Date.now()) {
      return json({ error: 'Invalid or expired invitation.' }, 403);
    }

    const { data: chal, error: chalErr } = await supabase
      .from('import_external_otp_challenges')
      .select('id, otp_hash, attempts, max_attempts, expires_at, consumed_at')
      .eq('invitation_id', inv.id)
      .is('consumed_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (chalErr) return json({ error: chalErr.message }, 500);
    if (!chal || Date.parse(chal.expires_at) <= Date.now()) {
      return json({ error: 'No active OTP challenge. Please request a new code.' }, 403);
    }
    if (chal.attempts >= chal.max_attempts) {
      await logAudit(inv.id, inv.shipment_id, 'otp_locked_max_attempts', inv.participant_email);
      return json({ error: 'Maximum OTP attempts exceeded. Request a new code.' }, 429);
    }

    const providedHash = await hmacSha256Hex(otp, otpHmacSecret);
    if (providedHash !== chal.otp_hash) {
      const { error: attErr } = await supabase
        .from('import_external_otp_challenges')
        .update({ attempts: chal.attempts + 1 })
        .eq('id', chal.id);
      if (attErr) return json({ error: attErr.message }, 500);
      await logAudit(inv.id, inv.shipment_id, 'otp_verify_failed', inv.participant_email);
      return json({ error: 'Incorrect verification code.' }, 403);
    }

    // Atomic single-winner consumption
    const { data: consumed, error: conErr } = await supabase
      .from('import_external_otp_challenges')
      .update({ consumed_at: new Date().toISOString() })
      .eq('id', chal.id)
      .is('consumed_at', null)
      .select('id')
      .maybeSingle();

    if (conErr) return json({ error: conErr.message }, 500);
    if (!consumed) return json({ error: 'OTP challenge already consumed.' }, 409);

    const sessionToken = generateSessionToken();
    const sessionHash = await hmacSha256Hex(sessionToken, otpHmacSecret);
    const expiresAt = new Date(Date.now() + 4 * 3600_000).toISOString();

    const { error: sessInsErr } = await supabase.from('import_external_sessions').insert({
      invitation_id: inv.id,
      shipment_id: inv.shipment_id,
      session_token_hash: sessionHash,
      expires_at: expiresAt,
    });
    if (sessInsErr) return json({ error: sessInsErr.message }, 500);

    await logAudit(inv.id, inv.shipment_id, 'session_created', inv.participant_email);
    return json({ ok: true, sessionToken, expiresAt });
  }

  const authCtx = await requireSession();
  if (!authCtx) return json({ error: 'Invalid, expired, or revoked portal session' }, 401);
  const { sess, inv } = authCtx;

  if (action === 'get_shipment') {
    const { data: shipment, error: shErr } = await supabase
      .from('import_shipments')
      .select('shipment_number, transport_mode, origin_country, port_of_loading, port_of_discharge, etd, eta, status')
      .eq('id', sess.shipment_id)
      .maybeSingle();
    if (shErr) return json({ error: shErr.message }, 500);

    const { data: reqs, error: reqErr } = inv.allowed_requirement_ids.length > 0
      ? await supabase
          .from('import_shipment_requirements')
          .select('id, document_type, effective_status, fulfillment_status, original_required')
          .eq('shipment_id', sess.shipment_id)
          .in('id', inv.allowed_requirement_ids)
      : { data: [], error: null };
    if (reqErr) return json({ error: reqErr.message }, 500);

    const { data: shares, error: shrErr } = await supabase
      .from('import_external_document_shares')
      .select('id, universal_document_id, universal_document_version_id, allow_download')
      .eq('invitation_id', inv.id)
      .is('revoked_at', null);
    if (shrErr) return json({ error: shrErr.message }, 500);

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

  if (action === 'get_document_signed_url') {
    const shareId = String(body.shareId || '');
    if (!shareId) return json({ error: 'shareId required' }, 400);

    const { data: share, error: shErr } = await supabase
      .from('import_external_document_shares')
      .select('id, universal_document_id, universal_document_version_id, allow_download, revoked_at')
      .eq('id', shareId)
      .eq('invitation_id', inv.id)
      .is('revoked_at', null)
      .maybeSingle();

    if (shErr) return json({ error: shErr.message }, 500);
    if (!share || !share.allow_download) {
      await logAudit(inv.id, sess.shipment_id, 'doc_access_denied', inv.participant_email, { shareId });
      return json({ error: 'Document not authorized for this participant.' }, 403);
    }

    const { data: ver, error: verErr } = share.universal_document_version_id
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

    if (verErr) return json({ error: verErr.message }, 500);
    if (!ver?.storage_bucket || !ver?.storage_path) return json({ error: 'Document storage object unavailable.' }, 404);

    const { data: signed, error: signErr } = await supabase.storage.from(ver.storage_bucket).createSignedUrl(ver.storage_path, 60);
    if (signErr || !signed?.signedUrl) return json({ error: 'Unable to create short-lived download URL.' }, 500);

    await logAudit(inv.id, sess.shipment_id, 'doc_signed_url_issued', inv.participant_email, { shareId });
    return json({ ok: true, signedUrl: signed.signedUrl, expiresInSeconds: 60 });
  }

  // Real file-byte upload into private quarantine storage with magic-byte inspection
  if (action === 'upload_document') {
    if (!inv.allow_upload) return json({ error: 'Uploads not permitted for this invitation.' }, 403);

    const contentBase64 = String(body.contentBase64 || '');
    if (!contentBase64) return json({ error: 'contentBase64 file bytes are required.' }, 400);

    const bytes = decodeBase64ToBytes(contentBase64);
    const inspection = inspectUploadedBytes(String(body.filename || ''), String(body.contentType || ''), bytes);
    if (!inspection.ok) {
      await logAudit(inv.id, sess.shipment_id, 'upload_rejected', inv.participant_email, { reason: inspection.reason });
      return json({ error: inspection.reason || 'File rejected by security inspection.' }, 400);
    }

    const reqId = body.requirementId ? String(body.requirementId) : null;
    if (reqId && !inv.allowed_requirement_ids.includes(reqId)) {
      return json({ error: 'Requirement not within invitation scope.' }, 403);
    }

    const fileSha256 = await sha256BytesHex(bytes);
    const storagePath = `portal-quarantine/${sess.shipment_id}/${inv.id}/${crypto.randomUUID()}-${inspection.safeFilename}`;

    const { error: uploadErr } = await supabase.storage
      .from('documents')
      .upload(storagePath, bytes, { contentType: 'application/octet-stream', upsert: false });
    if (uploadErr) return json({ error: `Storage upload failed: ${uploadErr.message}` }, 500);

    const { data: staged, error: insErr } = await supabase
      .from('import_external_uploads')
      .insert({
        invitation_id: inv.id,
        shipment_id: sess.shipment_id,
        requirement_id: reqId,
        storage_path: storagePath,
        safe_filename: inspection.safeFilename,
        original_filename: String(body.filename || inspection.safeFilename).slice(0, 200),
        content_type: String(body.contentType || 'application/octet-stream').split(';')[0].trim().toLowerCase(),
        file_size_bytes: bytes.byteLength,
        file_sha256: fileSha256,
        quarantine_status: 'pending_scan',
        review_status: 'pending_review',
        partner_comment: body.comment ? String(body.comment).slice(0, 1000) : null,
        expected_completion_date: body.expectedDate ? String(body.expectedDate) : null,
      })
      .select('id, storage_path, safe_filename, file_sha256, quarantine_status, review_status')
      .single();

    if (insErr) return json({ error: `Upload metadata save failed: ${insErr.message}` }, 500);
    await logAudit(inv.id, sess.shipment_id, 'upload_stored', inv.participant_email, { uploadId: staged.id });
    return json({ ok: true, upload: staged });
  }

  if (action === 'submit_response') {
    if (!inv.allow_reply) return json({ error: 'Replies not permitted for this invitation.' }, 403);
    const message = String(body.message || '').trim().slice(0, 4000);
    if (!message) return json({ error: 'Message text is required.' }, 400);

    const idemKey = body.idempotencyKey ? String(body.idempotencyKey) : `portal-${sess.id}-${Date.now()}`;
    const { error: commErr } = await supabase.from('import_shipment_communications').insert({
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
    if (commErr) return json({ error: `Failed to record response: ${commErr.message}` }, 500);

    // Queue isolated notification draft for authorized internal owner
    const { error: outErr } = await supabase.from('import_email_outbox').insert({
      shipment_id: sess.shipment_id,
      idempotency_key: `reply-notify-${idemKey}`,
      sender_email: Deno.env.get('IMPORT_PORTAL_SENDER_EMAIL') || 'no-reply@avira.co.id',
      to_emails: [Deno.env.get('IMPORT_OPS_NOTIFY_EMAIL') || 'ops@avira.co.id'],
      subject: `Portal response received from ${inv.participant_name}`,
      body_html: `<p>Partner <strong>${inv.participant_name}</strong> (${inv.participant_email}) submitted a response.</p>`,
      status: allowOutbound ? 'queued' : 'draft',
    });
    if (outErr) return json({ error: `Failed to queue notification: ${outErr.message}` }, 500);

    await logAudit(inv.id, sess.shipment_id, 'response_submitted', inv.participant_email);
    return json({ ok: true });
  }

  if (action === 'revoke_session') {
    const { error: revErr } = await supabase
      .from('import_external_sessions')
      .update({ revoked_at: new Date().toISOString() })
      .eq('id', sess.id);
    if (revErr) return json({ error: revErr.message }, 500);
    await logAudit(inv.id, sess.shipment_id, 'session_revoked', inv.participant_email);
    return json({ ok: true });
  }

  return json({ error: `Unknown action: ${action}` }, 400);
});
