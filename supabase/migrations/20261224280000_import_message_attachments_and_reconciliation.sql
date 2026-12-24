-- Additive migration: persistent email-message-to-attachment mapping table,
-- stale processing recovery index, and clear stale sync lock.
-- Does NOT modify Finance, Inventory, COGS, landed costing, or closed shipments.

CREATE TABLE IF NOT EXISTS public.import_gmail_message_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_email text NOT NULL,
  gmail_message_id text NOT NULL,
  gmail_thread_id text NOT NULL,
  attachment_id text,
  shipment_id uuid REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  filename text NOT NULL,
  mime_type text,
  size_bytes integer,
  file_sha256 text,
  universal_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  universal_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE SET NULL,
  extraction_id uuid REFERENCES public.import_attachment_extractions(id) ON DELETE SET NULL,
  is_inline boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'saved', 'failed', 'assigned')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mailbox_email, gmail_message_id, filename)
);

CREATE INDEX IF NOT EXISTS idx_import_msg_att_shipment
  ON public.import_gmail_message_attachments (shipment_id, gmail_thread_id);

CREATE INDEX IF NOT EXISTS idx_import_msg_att_msg
  ON public.import_gmail_message_attachments (gmail_message_id);

ALTER TABLE public.import_gmail_message_attachments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "import_msg_att_select_authenticated" ON public.import_gmail_message_attachments;
CREATE POLICY "import_msg_att_select_authenticated"
  ON public.import_gmail_message_attachments
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.is_active = true
    )
  );

-- Allow service role / import managers to update human-corrected extraction fields safely
ALTER TABLE public.import_attachment_extractions
  ADD COLUMN IF NOT EXISTS reviewed_fields jsonb,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

-- Reset stale `processing` messages older than 10 minutes so explicit sync resumes them cleanly
UPDATE public.import_gmail_messages
SET processing_status = 'failed',
    last_error = COALESCE(last_error, 'Recovered from stale processing state'),
    next_retry_at = now()
WHERE processing_status = 'processing'
  AND created_at < now() - interval '10 minutes';

-- Clear any stale mailbox lock older than 10 minutes
UPDATE public.import_gmail_sync_state
SET locked_by = NULL,
    locked_at = NULL
WHERE locked_at IS NOT NULL
  AND locked_at < now() - interval '10 minutes';
