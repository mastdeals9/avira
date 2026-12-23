-- =============================================================================
-- Fixes for commit 957b9104:
-- 1. Transactional, idempotent Document Bank registration RPC (prevents duplicate
--    universal_documents and universal_document_versions via advisory lock).
-- 2. Sender-mailbox-scoped claim_import_email_outbox_batch(p_sender_email, p_limit).
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
-- =============================================================================

-- 1. Transactional & idempotent canonical Document Bank registration
CREATE OR REPLACE FUNCTION public.register_import_document_idempotent(
  p_document_type text,
  p_title text,
  p_storage_bucket text,
  p_storage_path text,
  p_original_file_name text,
  p_mime_type text,
  p_file_size bigint,
  p_sha256 text,
  p_shipment_id uuid DEFAULT NULL,
  p_batch_number text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS TABLE (
  document_id uuid,
  version_id uuid,
  was_duplicate boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_doc_id uuid;
  v_ver_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('import_doc:' || COALESCE(p_sha256, p_storage_path)));

  -- Deduplicate by exact SHA-256 + storage_path
  SELECT v.document_id, v.id INTO v_doc_id, v_ver_id
  FROM public.universal_document_versions v
  WHERE v.sha256 = p_sha256
    AND v.storage_path = p_storage_path
  LIMIT 1;

  IF v_doc_id IS NOT NULL THEN
    IF p_shipment_id IS NOT NULL THEN
      INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, notes)
      VALUES (v_doc_id, v_ver_id, 'import_shipment', p_shipment_id, COALESCE(p_notes, 'Linked existing canonical document'))
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN QUERY SELECT v_doc_id, v_ver_id, true;
    RETURN;
  END IF;

  INSERT INTO public.universal_documents (
    document_type, source_module, title, lifecycle_status, batch_number, notes
  ) VALUES (
    p_document_type, 'import_control', p_title, 'BANKED', p_batch_number, p_notes
  ) RETURNING id INTO v_doc_id;

  INSERT INTO public.universal_document_versions (
    document_id, version_number, is_current, storage_bucket, storage_path,
    original_file_name, mime_type, file_size, sha256
  ) VALUES (
    v_doc_id, 1, true, p_storage_bucket, p_storage_path,
    p_original_file_name, p_mime_type, p_file_size, p_sha256
  ) RETURNING id INTO v_ver_id;

  UPDATE public.universal_documents SET current_version_id = v_ver_id WHERE id = v_doc_id;

  IF p_shipment_id IS NOT NULL THEN
    INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, notes)
    VALUES (v_doc_id, v_ver_id, 'import_shipment', p_shipment_id, COALESCE(p_notes, 'Registered from import worker'))
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN QUERY SELECT v_doc_id, v_ver_id, false;
END;
$$;

-- 2. Sender-mailbox-scoped outbox batch claim (prevents cross-mailbox sending)
DROP FUNCTION IF EXISTS public.claim_import_email_outbox_batch(integer);
CREATE OR REPLACE FUNCTION public.claim_import_email_outbox_batch(
  p_sender_email text,
  p_limit integer DEFAULT 20
)
RETURNS SETOF public.import_email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF COALESCE(btrim(p_sender_email), '') = '' THEN
    RAISE EXCEPTION 'p_sender_email is required to claim outbox messages' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH claimed AS (
    SELECT id
    FROM public.import_email_outbox
    WHERE status = 'queued'
      AND lower(sender_email) = lower(btrim(p_sender_email))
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

REVOKE ALL ON FUNCTION public.register_import_document_idempotent(text, text, text, text, text, text, bigint, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_import_email_outbox_batch(text, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.register_import_document_idempotent(text, text, text, text, text, text, bigint, text, uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_import_email_outbox_batch(text, integer) TO service_role;
