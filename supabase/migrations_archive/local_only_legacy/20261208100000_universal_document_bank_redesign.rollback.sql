-- Exact Rollback SQL for 20261208100000_universal_document_bank_redesign.sql
-- Restores all original master records, versions, links, crm_product_documents, trigger function, and view.
--
-- NOTE ON POST-MIGRATION ASSOCIATIONS:
--   - Links created on untouched masters after migration are preserved.
--   - Links on the 3 consolidated PEG masters (HALAL/GMP/MSDS) are restored to their pre-migration snapshot
--     (and original 6 duplicate masters are re-created); any post-migration links added directly onto those
--     3 kept masters should be re-checked after rollback if users edited them post-migration.
--   - Snapshot tables remain in the non-API-exposed `private` schema (never `public`).

BEGIN;

SET LOCAL request.jwt.claims = '{"role":"service_role"}';

-- 1. Restore original universal_documents (with current_version_id temporarily NULL to satisfy FK)
INSERT INTO public.universal_documents (
  id, title, document_type, specification, document_date, valid_until, lifecycle_status,
  source_module, notes, is_confidential, primary_product_id, primary_product_source_id,
  primary_batch_id, batch_number, current_version_id, legacy_source_table, legacy_source_id,
  created_by, created_at, updated_at, reviewed_by, reviewed_at
)
SELECT
  id, title, document_type, specification, document_date, valid_until, lifecycle_status,
  source_module, notes, is_confidential, primary_product_id, primary_product_source_id,
  primary_batch_id, batch_number, NULL, legacy_source_table, legacy_source_id,
  created_by, created_at, updated_at, reviewed_by, reviewed_at
FROM private.universal_documents_backup_20261208
ON CONFLICT (id) DO UPDATE SET
  title = EXCLUDED.title,
  document_type = EXCLUDED.document_type,
  lifecycle_status = EXCLUDED.lifecycle_status,
  legacy_source_id = EXCLUDED.legacy_source_id,
  updated_at = EXCLUDED.updated_at;

-- 2. Restore original universal_document_versions
INSERT INTO public.universal_document_versions
SELECT * FROM private.universal_document_versions_backup_20261208
ON CONFLICT (id) DO NOTHING;

-- 3. Restore current_version_id pointers
UPDATE public.universal_documents d
SET current_version_id = b.current_version_id
FROM private.universal_documents_backup_20261208 b
WHERE d.id = b.id;

-- 4. Restore deleted/modified crm_product_documents AFTER universal_documents so trigger sees existing legacy_source_id
INSERT INTO public.crm_product_documents
SELECT * FROM private.crm_product_documents_backup_20261208
ON CONFLICT (id) DO NOTHING;

-- 5. Restore original links for consolidated/snapshotted masters without deleting unrelated post-migration links
DELETE FROM public.universal_document_links
WHERE document_id IN (SELECT id FROM private.universal_documents_backup_20261208);

INSERT INTO public.universal_document_links
SELECT * FROM private.universal_document_links_backup_20261208
ON CONFLICT (id) DO NOTHING;

-- 6. Drop many-source mapping table added by forward migration
DROP TABLE IF EXISTS public.universal_document_source_map;

-- 7. Restore original vw_universal_document_bank view (preserving security_invoker = true & SELECT-only grants)
DROP VIEW IF EXISTS public.vw_universal_document_bank;
CREATE VIEW public.vw_universal_document_bank
WITH (security_invoker = true) AS
SELECT d.id,
    d.title,
    d.document_type,
    d.specification,
    d.document_date,
    d.valid_until,
    d.lifecycle_status,
    d.source_module,
    d.notes,
    d.is_confidential,
    d.primary_product_id,
    d.primary_product_source_id,
    d.primary_batch_id,
    d.batch_number,
    d.current_version_id,
    d.legacy_source_table,
    d.legacy_source_id,
    d.created_by,
    d.created_at,
    d.updated_at,
    d.reviewed_by,
    d.reviewed_at,
    p.product_name,
    p.category AS product_category,
    p.hsn_code,
    ps.supplier_name AS make_name,
    ps.grade AS make_grade,
    ps.country AS make_country,
    b.batch_number AS linked_batch_number,
    v.version_number,
    v.storage_bucket,
    v.storage_path,
    v.file_url,
    v.original_file_name,
    v.file_size,
    v.mime_type,
    v.sha256,
    v.change_summary,
    ( SELECT count(*)::integer AS count
           FROM universal_document_versions uv
          WHERE uv.document_id = d.id) AS version_count,
    ( SELECT count(*)::integer AS count
           FROM universal_document_links ul
          WHERE ul.document_id = d.id) AS link_count,
        CASE
            WHEN d.valid_until IS NOT NULL AND d.valid_until < CURRENT_DATE THEN true
            ELSE false
        END AS is_expired
   FROM universal_documents d
     LEFT JOIN universal_document_versions v ON d.current_version_id = v.id
     LEFT JOIN products p ON d.primary_product_id = p.id
     LEFT JOIN product_sources ps ON d.primary_product_source_id = ps.id
     LEFT JOIN public.batches b ON d.primary_batch_id = b.id;

REVOKE ALL ON public.vw_universal_document_bank FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.vw_universal_document_bank TO authenticated, service_role;

-- 7. Drop added columns on universal_documents
ALTER TABLE public.universal_documents
  DROP COLUMN IF EXISTS product_name,
  DROP COLUMN IF EXISTS manufacturer_name,
  DROP COLUMN IF EXISTS supplier_name,
  DROP COLUMN IF EXISTS source_gmail_message_id,
  DROP COLUMN IF EXISTS source_email_subject;

-- 8. Restore original fn_sync_crm_doc_to_universal() trigger function
CREATE OR REPLACE FUNCTION public.fn_sync_crm_doc_to_universal()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_doc_id UUID;
  v_ver_id UUID;
  v_doc_type TEXT;
  v_bucket TEXT;
  v_path TEXT;
  v_status TEXT;
  v_link_count INT;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    SELECT id, lifecycle_status INTO v_doc_id, v_status FROM universal_documents 
    WHERE legacy_source_table = 'crm_product_documents' AND legacy_source_id = OLD.id;

    IF v_doc_id IS NOT NULL THEN
      IF OLD.inquiry_id IS NOT NULL THEN
        DELETE FROM universal_document_links 
        WHERE document_id = v_doc_id AND entity_type = 'crm_inquiry' AND entity_id = OLD.inquiry_id;
      END IF;
      IF OLD.pricing_option_id IS NOT NULL THEN
        DELETE FROM universal_document_links 
        WHERE document_id = v_doc_id AND entity_type = 'crm_quote' AND entity_id = OLD.pricing_option_id;
      END IF;

      IF v_status = 'BANKED' THEN
        UPDATE universal_documents SET legacy_source_id = NULL WHERE id = v_doc_id;
      ELSIF v_status = 'ARCHIVED' THEN
        UPDATE universal_documents SET legacy_source_id = NULL WHERE id = v_doc_id;
      ELSIF v_status = 'TEMP' THEN
        SELECT count(*) INTO v_link_count FROM universal_document_links WHERE document_id = v_doc_id;
        IF v_link_count = 0 THEN
          DELETE FROM universal_document_versions WHERE document_id = v_doc_id;
          DELETE FROM universal_documents WHERE id = v_doc_id;
        ELSE
          UPDATE universal_documents SET legacy_source_id = NULL WHERE id = v_doc_id;
        END IF;
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT id INTO v_doc_id FROM universal_documents 
    WHERE legacy_source_table = 'crm_product_documents' AND legacy_source_id = NEW.id;

    IF v_doc_id IS NOT NULL THEN
      v_status := COALESCE(NEW.lifecycle_status, CASE WHEN NEW.is_permanent THEN 'BANKED' ELSE 'TEMP' END);
      UPDATE universal_documents 
      SET 
        lifecycle_status = v_status,
        specification = COALESCE(NEW.specification, universal_documents.specification),
        primary_product_id = COALESCE(NEW.product_id, universal_documents.primary_product_id),
        primary_product_source_id = COALESCE(NEW.product_source_id, universal_documents.primary_product_source_id),
        primary_batch_id = COALESCE(NEW.batch_id, universal_documents.primary_batch_id),
        batch_number = COALESCE(NEW.batch_number, universal_documents.batch_number),
        valid_until = COALESCE(NEW.valid_until, universal_documents.valid_until),
        reviewed_by = COALESCE(NEW.reviewed_by, universal_documents.reviewed_by),
        reviewed_at = COALESCE(NEW.reviewed_at, universal_documents.reviewed_at),
        updated_at = now()
      WHERE id = v_doc_id;
    END IF;
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM universal_documents WHERE legacy_source_table = 'crm_product_documents' AND legacy_source_id = NEW.id) THEN
    RETURN NEW;
  END IF;

  v_doc_type := COALESCE(NEW.document_type, 'OTHER TECHNICAL');
  IF v_doc_type = 'SPEC' THEN
    v_doc_type := 'SPECIFICATION';
  END IF;
  v_status := COALESCE(NEW.lifecycle_status, CASE WHEN NEW.is_permanent THEN 'BANKED' ELSE 'TEMP' END);
  v_bucket := COALESCE(NEW.storage_bucket, 'crm-documents');
  v_path := COALESCE(NEW.storage_path, '');

  INSERT INTO universal_documents (
    title, document_type, specification, lifecycle_status, source_module,
    primary_product_id, primary_product_source_id, primary_batch_id, batch_number,
    valid_until, reviewed_by, reviewed_at,
    legacy_source_table, legacy_source_id, created_by, created_at, updated_at
  ) VALUES (
    COALESCE(NEW.display_file_name, NEW.original_file_name, 'CRM Document'),
    v_doc_type, NEW.specification, v_status, 'crm',
    NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number,
    NEW.valid_until, NEW.reviewed_by, NEW.reviewed_at,
    'crm_product_documents', NEW.id, NEW.uploaded_by, COALESCE(NEW.created_at, now()), now()
  ) RETURNING id INTO v_doc_id;

  INSERT INTO universal_document_versions (
    document_id, version_number, storage_bucket, storage_path, file_url,
    original_file_name, file_size, mime_type, sha256, change_summary, is_current, uploaded_by, created_at
  ) VALUES (
    v_doc_id, 1, v_bucket, v_path, NULL,
    COALESCE(NEW.original_file_name, 'CRM Document'),
    COALESCE(NEW.file_size, 0), NEW.mime_type, NEW.sha256,
    'Synced from crm_product_documents', true, NEW.uploaded_by, COALESCE(NEW.created_at, now())
  ) RETURNING id INTO v_ver_id;

  UPDATE universal_documents SET current_version_id = v_ver_id WHERE id = v_doc_id;

  IF NEW.inquiry_id IS NOT NULL THEN
    INSERT INTO universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, batch_id, batch_number, is_primary, created_by, created_at
    ) VALUES (
      v_doc_id, v_ver_id, 'crm_inquiry', NEW.inquiry_id,
      NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number, false, NEW.uploaded_by, COALESCE(NEW.created_at, now())
    );
  END IF;

  IF NEW.pricing_option_id IS NOT NULL THEN
    INSERT INTO universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, batch_id, batch_number, is_primary, created_by, created_at
    ) VALUES (
      v_doc_id, v_ver_id, 'crm_quote', NEW.pricing_option_id,
      NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number, false, NEW.uploaded_by, COALESCE(NEW.created_at, now())
    );
  END IF;

  IF NEW.product_id IS NOT NULL THEN
    INSERT INTO universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, batch_id, batch_number, is_primary, created_by, created_at
    ) VALUES (
      v_doc_id, v_ver_id, 'product', NEW.product_id,
      NEW.product_id, NEW.product_source_id, NEW.batch_id, NEW.batch_number, true, NEW.uploaded_by, COALESCE(NEW.created_at, now())
    );
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
