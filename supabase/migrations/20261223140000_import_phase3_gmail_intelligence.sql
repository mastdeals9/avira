-- =============================================================================
-- Phase 3 — Gmail Intelligence, Incremental Import Sync & Shipment Discovery
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Completely isolated from CRM ingestion (kunal_ai_email_reviews / crm_email_activities).
-- Sync jobs default to enabled = false until explicitly activated in production.
-- =============================================================================

-- 1. Mailbox-aware incremental sync state & health metrics
CREATE TABLE IF NOT EXISTS public.import_gmail_sync_state (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gmail_connection_id uuid REFERENCES public.gmail_connections(id) ON DELETE SET NULL,
  mailbox_email text NOT NULL UNIQUE,
  enabled boolean NOT NULL DEFAULT false,
  sync_interval_minutes integer NOT NULL DEFAULT 10 CHECK (sync_interval_minutes BETWEEN 5 AND 60),
  last_history_id text,
  last_sync_at timestamptz,
  last_success_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0,
  last_error text,
  pending_queue_count integer NOT NULL DEFAULT 0,
  dead_letter_count integer NOT NULL DEFAULT 0,
  locked_by text,
  locked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Module-specific import email processing log (never blocks CRM processing)
CREATE TABLE IF NOT EXISTS public.import_gmail_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_email text NOT NULL,
  gmail_message_id text NOT NULL,
  gmail_thread_id text NOT NULL,
  rfc_message_id text,
  in_reply_to text,
  references_header text,
  direction text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
  sender_email text NOT NULL,
  recipient_emails text[] NOT NULL DEFAULT '{}'::text[],
  cc_emails text[] NOT NULL DEFAULT '{}'::text[],
  subject text,
  sent_at timestamptz,
  snippet text,
  has_attachments boolean NOT NULL DEFAULT false,
  processing_status text NOT NULL DEFAULT 'pending' CHECK (
    processing_status IN ('pending', 'processing', 'processed', 'failed', 'dead_letter', 'ignored')
  ),
  retry_count integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz,
  last_error text,
  prompt_injection_flagged boolean NOT NULL DEFAULT false,
  matched_shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE SET NULL,
  match_confidence numeric(4,3),
  match_method text,
  extraction_model text,
  extraction_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mailbox_email, gmail_message_id)
);

CREATE INDEX IF NOT EXISTS idx_igm_rfc_id ON public.import_gmail_messages (rfc_message_id) WHERE rfc_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_igm_thread ON public.import_gmail_messages (mailbox_email, gmail_thread_id);
CREATE INDEX IF NOT EXISTS idx_igm_status_retry ON public.import_gmail_messages (processing_status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_igm_shipment ON public.import_gmail_messages (matched_shipment_id) WHERE matched_shipment_id IS NOT NULL;

-- 3. Historical & live shipment discovery candidates (review/staging only — never auto-creates ERP records)
CREATE TABLE IF NOT EXISTS public.import_discovery_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_ref text NOT NULL UNIQUE,
  primary_thread_id text NOT NULL,
  related_thread_ids text[] NOT NULL DEFAULT '{}'::text[],
  proposed_title text NOT NULL,
  proposed_products jsonb NOT NULL DEFAULT '[]'::jsonb,
  manufacturer_name text,
  supplier_name text,
  importing_legal_entity text,
  pfi_refs text[] NOT NULL DEFAULT '{}'::text[],
  invoice_refs text[] NOT NULL DEFAULT '{}'::text[],
  po_refs text[] NOT NULL DEFAULT '{}'::text[],
  bl_awb_refs text[] NOT NULL DEFAULT '{}'::text[],
  container_refs text[] NOT NULL DEFAULT '{}'::text[],
  batch_refs text[] NOT NULL DEFAULT '{}'::text[],
  shipment_dates jsonb NOT NULL DEFAULT '{}'::jsonb,
  participants jsonb NOT NULL DEFAULT '[]'::jsonb,
  documents_found jsonb NOT NULL DEFAULT '[]'::jsonb,
  existing_erp_matches jsonb NOT NULL DEFAULT '{}'::jsonb,
  pending_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  conflicts jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_summary text,
  confidence numeric(4,3) NOT NULL DEFAULT 0.000,
  review_status text NOT NULL DEFAULT 'pending_review' CHECK (
    review_status IN ('pending_review', 'linked_existing', 'confirmed_new', 'rejected', 'merged', 'split')
  ),
  linked_shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE SET NULL,
  merged_into_candidate_id uuid REFERENCES public.import_discovery_candidates(id) ON DELETE SET NULL,
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_idc_status ON public.import_discovery_candidates (review_status);

-- 4. Structured shipment events extracted from emails
CREATE TABLE IF NOT EXISTS public.import_shipment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  candidate_id uuid REFERENCES public.import_discovery_candidates(id) ON DELETE CASCADE,
  source_message_id uuid REFERENCES public.import_gmail_messages(id) ON DELETE SET NULL,
  source_mailbox text,
  source_gmail_message_id text,
  source_rfc_message_id text,
  event_type text NOT NULL CHECK (
    event_type IN (
      'docs_requested', 'docs_supplied', 'docs_revised',
      'approval_requested', 'approval_communicated', 'correction_requested',
      'shipment_hold', 'shipment_authorization', 'etd_eta_update',
      'ski_submitted', 'bpom_query', 'ski_approved',
      'originals_dispatched', 'courier_tracking', 'customs_update',
      'warehouse_delivery', 'damage_reported', 'expected_response_date'
    )
  ),
  event_summary text NOT NULL,
  evidence_excerpt text,
  extracted_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_fact_explicit boolean NOT NULL DEFAULT false,
  confidence numeric(4,3),
  extraction_model text,
  extraction_version text,
  review_status text NOT NULL DEFAULT 'extracted' CHECK (
    review_status IN ('extracted', 'verified', 'corrected', 'rejected')
  ),
  corrected_values jsonb,
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  source_timestamp timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ise_shipment ON public.import_shipment_events (shipment_id, source_timestamp DESC);

-- 5. Consolidated chronological shipment communications timeline
CREATE TABLE IF NOT EXISTS public.import_shipment_communications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('gmail', 'portal', 'erp_shared', 'internal_note', 'system')),
  is_internal_private boolean NOT NULL DEFAULT true,
  direction text NOT NULL DEFAULT 'internal' CHECK (direction IN ('incoming', 'outgoing', 'internal')),
  sender_name text,
  sender_email text,
  recipient_emails text[] NOT NULL DEFAULT '{}'::text[],
  cc_emails text[] NOT NULL DEFAULT '{}'::text[],
  subject text,
  body_text text NOT NULL,
  gmail_message_id text,
  gmail_thread_id text,
  rfc_message_id text,
  delivery_status text NOT NULL DEFAULT 'recorded' CHECK (
    delivery_status IN ('draft', 'queued', 'sent', 'failed', 'received', 'recorded')
  ),
  idempotency_key text UNIQUE,
  event_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_isc_shipment_time ON public.import_shipment_communications (shipment_id, event_at DESC);

-- 6. Cached attachment extractions (deduplicated by SHA-256 + extraction_version)
CREATE TABLE IF NOT EXISTS public.import_attachment_extractions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  universal_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  universal_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE SET NULL,
  file_sha256 text NOT NULL,
  extraction_version text NOT NULL DEFAULT 'v1',
  original_filename text NOT NULL,
  mime_type text,
  file_size_bytes bigint,
  detected_document_type text,
  is_combined_pdf boolean NOT NULL DEFAULT false,
  page_references jsonb NOT NULL DEFAULT '[]'::jsonb,
  extracted_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  confidence numeric(4,3),
  extraction_status text NOT NULL DEFAULT 'pending_review' CHECK (
    extraction_status IN ('pending_review', 'verified', 'corrected', 'failed', 'quarantined')
  ),
  prompt_injection_flagged boolean NOT NULL DEFAULT false,
  extraction_cost_usd numeric(10,6) DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (file_sha256, extraction_version)
);

-- 7. Deny-by-default RLS policies
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_gmail_sync_state',
    'import_gmail_messages',
    'import_discovery_candidates',
    'import_shipment_events',
    'import_shipment_communications',
    'import_attachment_extractions'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "import_p3_view_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_p3_view_%s" ON public.%I FOR SELECT TO authenticated USING (public.user_has_permission(''import_control.view'') OR public.user_has_permission(''import_control.manage_shipments'') OR public.user_has_permission(''module.import-control-tower''))',
      t, t
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS "import_p3_write_sync" ON public.import_gmail_sync_state;
CREATE POLICY "import_p3_write_sync" ON public.import_gmail_sync_state FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_shipments'))
  WITH CHECK (public.user_has_permission('import_control.manage_shipments'));

DROP POLICY IF EXISTS "import_p3_write_candidates" ON public.import_discovery_candidates;
CREATE POLICY "import_p3_write_candidates" ON public.import_discovery_candidates FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_shipments') OR public.user_has_permission('import_control.verify_documents'))
  WITH CHECK (public.user_has_permission('import_control.manage_shipments') OR public.user_has_permission('import_control.verify_documents'));

DROP POLICY IF EXISTS "import_p3_write_comms" ON public.import_shipment_communications;
CREATE POLICY "import_p3_write_comms" ON public.import_shipment_communications FOR INSERT TO authenticated
  WITH CHECK (public.user_has_permission('import_control.communicate') OR public.user_has_permission('import_control.manage_shipments'));
