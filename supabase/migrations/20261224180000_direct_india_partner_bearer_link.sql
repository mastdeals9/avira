-- =============================================================================
-- AVIRA ERP — Direct India Partner Bearer Link (No OTP / No Email Login)
-- Local migration — DO NOT DEPLOY without approval.
--
-- Reuses existing public.import_external_invitations table (no duplicate table).
-- Stores ONLY the SHA-256 hash of a 32-byte cryptographically random token.
-- Raw token is returned ONCE to the authorized Avira user and never stored/logged.
-- =============================================================================

ALTER TABLE public.import_external_invitations
  ADD COLUMN IF NOT EXISTS access_mode text NOT NULL DEFAULT 'direct_link',
  ADD COLUMN IF NOT EXISTS last_accessed_at timestamptz;

ALTER TABLE public.import_external_invitations
  DROP CONSTRAINT IF EXISTS import_external_invitations_access_mode_check;
ALTER TABLE public.import_external_invitations
  ADD CONSTRAINT import_external_invitations_access_mode_check
  CHECK (access_mode IN ('direct_link', 'otp'));

-- Optional manual shipping fields for India/Avira tracking (if not yet present)
ALTER TABLE public.import_shipments
  ADD COLUMN IF NOT EXISTS shipping_line text,
  ADD COLUMN IF NOT EXISTS seal_number text,
  ADD COLUMN IF NOT EXISTS container_number text,
  ADD COLUMN IF NOT EXISTS actual_departure date,
  ADD COLUMN IF NOT EXISTS actual_arrival date;

-- Authorized Avira user creates or regenerates a scoped direct India link
CREATE OR REPLACE FUNCTION public.generate_direct_india_link_token(
  p_shipment_id uuid,
  p_expires_days integer DEFAULT 90,
  p_regenerate boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_active boolean := false;
  v_can_manage boolean := false;
  v_raw_token text;
  v_token_hash text;
  v_expires_at timestamptz;
  v_inv_id uuid;
  v_req_ids uuid[];
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(is_active, false) INTO v_active
    FROM public.user_profiles WHERE id = v_uid;

  v_can_manage := v_active AND (
    public.user_has_permission('import_control.manage_shipments', v_uid)
    OR public.user_has_permission('import_control.manage_participants', v_uid)
  );
  IF NOT v_can_manage THEN
    RAISE EXCEPTION 'Not authorized to manage India partner links.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE id = p_shipment_id) THEN
    RAISE EXCEPTION 'Shipment % not found.', p_shipment_id USING ERRCODE = 'P0002';
  END IF;

  -- Revoke previous active direct-link tokens for this shipment on regenerate
  IF p_regenerate THEN
    UPDATE public.import_external_invitations
       SET revoked_at = now()
     WHERE shipment_id = p_shipment_id
       AND access_mode = 'direct_link'
       AND revoked_at IS NULL;
  END IF;

  SELECT COALESCE(ARRAY_AGG(id), '{}'::uuid[])
    INTO v_req_ids
    FROM public.import_shipment_requirements
   WHERE shipment_id = p_shipment_id;

  -- 32-byte CSPRNG bearer token; store ONLY SHA-256 hex hash
  v_raw_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_token_hash := encode(extensions.digest(v_raw_token, 'sha256'), 'hex');
  v_expires_at := now() + make_interval(days => GREATEST(1, LEAST(COALESCE(p_expires_days, 90), 365)));

  INSERT INTO public.import_external_invitations (
    shipment_id,
    participant_email,
    participant_name,
    token_hash,
    access_mode,
    allowed_requirement_ids,
    allow_upload,
    allow_reply,
    allow_logistics_update,
    expires_at,
    created_by
  ) VALUES (
    p_shipment_id,
    'india-partner@direct-link.local',
    'India Partner Team',
    v_token_hash,
    'direct_link',
    v_req_ids,
    true,
    true,
    true,
    v_expires_at,
    v_uid
  ) RETURNING id INTO v_inv_id;

  INSERT INTO public.import_portal_audit_log (invitation_id, shipment_id, action, actor_email, metadata)
  VALUES (
    v_inv_id,
    p_shipment_id,
    CASE WHEN p_regenerate THEN 'direct_link_regenerated' ELSE 'direct_link_created' END,
    (SELECT email FROM auth.users WHERE id = v_uid),
    jsonb_build_object('expires_at', v_expires_at)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'invitation_id', v_inv_id,
    'token', v_raw_token,
    'expires_at', v_expires_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.generate_direct_india_link_token(uuid, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.generate_direct_india_link_token(uuid, integer, boolean) TO authenticated;
