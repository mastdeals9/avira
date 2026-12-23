-- =============================================================================
-- Gap Closure Migration (after commit 1b42b1ff):
-- 1. Durable Gmail continuation token on import_gmail_sync_state.
-- 2. Mailbox-specific authorization column.
-- 3. Atomic OTP resend throttle RPC (FOR UPDATE invitation lock).
-- 4. Atomic OTP attempt counter & single-winner consumption RPC.
-- 5. Concurrent-safe outbox batch claim RPC (FOR UPDATE SKIP LOCKED).
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
-- =============================================================================

ALTER TABLE public.import_gmail_sync_state
  ADD COLUMN IF NOT EXISTS continuation_page_token text,
  ADD COLUMN IF NOT EXISTS allowed_roles text[] NOT NULL DEFAULT ARRAY['admin', 'manager']::text[];

-- Atomic OTP resend throttling: locks invitation row to prevent concurrent bypass
CREATE OR REPLACE FUNCTION public.create_portal_otp_challenge_atomic(
  p_invitation_id uuid,
  p_otp_hash text,
  p_cooldown_seconds integer DEFAULT 60,
  p_ttl_minutes integer DEFAULT 10
)
RETURNS TABLE (
  ok boolean,
  status_code integer,
  challenge_id uuid,
  message text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inv RECORD;
  v_last_created timestamptz;
  v_new_id uuid;
BEGIN
  SELECT * INTO v_inv
  FROM public.import_external_invitations
  WHERE id = p_invitation_id
  FOR UPDATE;

  IF NOT FOUND OR v_inv.revoked_at IS NOT NULL OR v_inv.expires_at <= now() THEN
    RETURN QUERY SELECT false, 403, NULL::uuid, 'Invalid or expired invitation.'::text;
    RETURN;
  END IF;

  SELECT max(created_at) INTO v_last_created
  FROM public.import_external_otp_challenges
  WHERE invitation_id = p_invitation_id;

  IF v_last_created IS NOT NULL AND (now() - v_last_created) < make_interval(secs => p_cooldown_seconds) THEN
    RETURN QUERY SELECT false, 429, NULL::uuid, 'OTP resend throttled; wait for cooldown.'::text;
    RETURN;
  END IF;

  INSERT INTO public.import_external_otp_challenges (invitation_id, otp_hash, expires_at)
  VALUES (p_invitation_id, p_otp_hash, now() + make_interval(mins => p_ttl_minutes))
  RETURNING id INTO v_new_id;

  RETURN QUERY SELECT true, 200, v_new_id, 'OTP challenge created.'::text;
END;
$$;

-- Atomic OTP attempt counting & single-winner consumption
CREATE OR REPLACE FUNCTION public.verify_and_consume_portal_otp_atomic(
  p_invitation_id uuid,
  p_provided_hash text
)
RETURNS TABLE (
  ok boolean,
  status_code integer,
  message text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_chal RECORD;
BEGIN
  SELECT * INTO v_chal
  FROM public.import_external_otp_challenges
  WHERE invitation_id = p_invitation_id
    AND consumed_at IS NULL
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND OR v_chal.expires_at <= now() THEN
    RETURN QUERY SELECT false, 403, 'No active OTP challenge.'::text;
    RETURN;
  END IF;

  IF v_chal.attempts >= v_chal.max_attempts THEN
    RETURN QUERY SELECT false, 429, 'Maximum OTP attempts exceeded.'::text;
    RETURN;
  END IF;

  IF v_chal.otp_hash <> p_provided_hash THEN
    UPDATE public.import_external_otp_challenges
    SET attempts = attempts + 1
    WHERE id = v_chal.id;
    RETURN QUERY SELECT false, 403, 'Incorrect verification code.'::text;
    RETURN;
  END IF;

  UPDATE public.import_external_otp_challenges
  SET consumed_at = now()
  WHERE id = v_chal.id;

  RETURN QUERY SELECT true, 200, 'OTP verified and consumed.'::text;
END;
$$;

-- Concurrent-safe outbox batch claim (FOR UPDATE SKIP LOCKED)
CREATE OR REPLACE FUNCTION public.claim_import_email_outbox_batch(
  p_limit integer DEFAULT 20
)
RETURNS SETOF public.import_email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH claimed AS (
    SELECT id
    FROM public.import_email_outbox
    WHERE status = 'queued'
    ORDER BY created_at ASC
    LIMIT LEAST(GREATEST(p_limit, 1), 50)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.import_email_outbox o
  SET status = 'sending'
  FROM claimed c
  WHERE o.id = c.id
  RETURNING o.*;
END;
$$;

REVOKE ALL ON FUNCTION public.create_portal_otp_challenge_atomic(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.verify_and_consume_portal_otp_atomic(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_import_email_outbox_batch(integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_portal_otp_challenge_atomic(uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.verify_and_consume_portal_otp_atomic(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_import_email_outbox_batch(integer) TO service_role;
