-- =============================================================================
-- Phase 5 — Secure External Shipment Partner Portal
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Zero-trust isolation: ALL tables deny anon/public direct access.
-- External requests must pass through a server-side Edge Function using
-- hashed invitation tokens, one-time OTP verification, and allowlisted DTOs.
-- =============================================================================

-- 1. Cryptographically hashed invitations (raw tokens are NEVER stored)
CREATE TABLE IF NOT EXISTS public.import_external_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  party_id uuid REFERENCES public.import_shipment_parties(id) ON DELETE SET NULL,
  participant_email text NOT NULL,
  participant_name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  allowed_requirement_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  allow_upload boolean NOT NULL DEFAULT true,
  allow_reply boolean NOT NULL DEFAULT true,
  allow_logistics_update boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_iei_shipment ON public.import_external_invitations (shipment_id);
CREATE INDEX IF NOT EXISTS idx_iei_email ON public.import_external_invitations (lower(participant_email));

-- 2. One-time email OTP challenges (hashed OTP, attempt limits, expiry)
CREATE TABLE IF NOT EXISTS public.import_external_otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES public.import_external_invitations(id) ON DELETE CASCADE,
  otp_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Short-lived external sessions (scoped strictly to one invitation & shipment)
CREATE TABLE IF NOT EXISTS public.import_external_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES public.import_external_invitations(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  session_token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Explicit per-document & per-participant sharing allowlist (default: unshared!)
CREATE TABLE IF NOT EXISTS public.import_external_document_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES public.import_external_invitations(id) ON DELETE CASCADE,
  universal_document_id uuid NOT NULL REFERENCES public.universal_documents(id) ON DELETE RESTRICT,
  universal_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE RESTRICT,
  allow_download boolean NOT NULL DEFAULT true,
  authorized_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  authorized_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (invitation_id, universal_document_id)
);

-- 5. Controlled external upload quarantine / review staging (never overwrites approved docs)
CREATE TABLE IF NOT EXISTS public.import_external_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid NOT NULL REFERENCES public.import_external_invitations(id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  requirement_id uuid REFERENCES public.import_shipment_requirements(id) ON DELETE SET NULL,
  storage_path text NOT NULL,
  safe_filename text NOT NULL,
  original_filename text NOT NULL,
  content_type text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 26214400),
  file_sha256 text,
  quarantine_status text NOT NULL DEFAULT 'pending_scan' CHECK (
    quarantine_status IN ('pending_scan', 'clean', 'quarantined', 'rejected')
  ),
  review_status text NOT NULL DEFAULT 'pending_review' CHECK (
    review_status IN ('pending_review', 'accepted', 'rejected')
  ),
  partner_comment text,
  expected_completion_date date,
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 6. Isolated outbound import email queue (never triggers CRM inquiry/quote status changes!)
CREATE TABLE IF NOT EXISTS public.import_email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE SET NULL,
  idempotency_key text NOT NULL UNIQUE,
  sender_email text NOT NULL,
  to_emails text[] NOT NULL,
  cc_emails text[] NOT NULL DEFAULT '{}'::text[],
  subject text NOT NULL,
  body_html text NOT NULL,
  in_reply_to text,
  references_header text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'queued', 'sending', 'sent', 'failed', 'cancelled')),
  retry_count integer NOT NULL DEFAULT 0,
  last_error text,
  sent_at timestamptz,
  gmail_message_id text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 7. External portal audit log (no raw tokens, OTPs, or secrets ever logged)
CREATE TABLE IF NOT EXISTS public.import_portal_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invitation_id uuid REFERENCES public.import_external_invitations(id) ON DELETE SET NULL,
  shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE SET NULL,
  action text NOT NULL,
  actor_email text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 8. Deny-by-default RLS (internal authorized staff only; external traffic via Edge Functions)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_external_invitations',
    'import_external_otp_challenges',
    'import_external_sessions',
    'import_external_document_shares',
    'import_external_uploads',
    'import_email_outbox',
    'import_portal_audit_log'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "import_p5_view_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_p5_view_%s" ON public.%I FOR SELECT TO authenticated USING (public.user_has_permission(''import_control.manage_participants'') OR public.user_has_permission(''import_control.communicate'') OR public.user_has_permission(''import_control.manage_shipments''))',
      t, t
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS "import_p5_manage_invites" ON public.import_external_invitations;
CREATE POLICY "import_p5_manage_invites" ON public.import_external_invitations FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_participants'))
  WITH CHECK (public.user_has_permission('import_control.manage_participants'));

DROP POLICY IF EXISTS "import_p5_manage_shares" ON public.import_external_document_shares;
CREATE POLICY "import_p5_manage_shares" ON public.import_external_document_shares FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_participants'))
  WITH CHECK (public.user_has_permission('import_control.manage_participants'));

DROP POLICY IF EXISTS "import_p5_manage_outbox" ON public.import_email_outbox;
CREATE POLICY "import_p5_manage_outbox" ON public.import_email_outbox FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.communicate'))
  WITH CHECK (public.user_has_permission('import_control.communicate'));
