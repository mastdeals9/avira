-- =============================================================================
-- AVIRA ERP — External Portal Quarantine Upload Review & Document Bank Promotion
-- Local migration (verify in ROLLBACK before deployment — NOT applied to prod!)
--
-- Implements:
--   INDIA PORTAL UPLOAD -> AVIRA REVIEW -> UNIVERSAL DOCUMENT BANK -> CHECKLIST
--
-- Guarantees:
--   1. Only active authorized Avira staff (import_control.verify_documents or
--      import_control.manage_shipments) can accept or reject external uploads.
--   2. External / anon / unauthorized users are strictly denied.
--   3. Never automatically approves an externally uploaded document
--      (lifecycle_status = 'received', fulfillment_status = 'received').
--   4. Prevents duplicate Document Bank registration (by accepted upload state
--      and by file sha256).
--   5. Preserves original upload record, storage path, and audit trail on both
--      acceptance and rejection; allows India to upload replacements after reject.
-- =============================================================================

-- 1. Add review linkage & rejection reason columns (idempotent)
ALTER TABLE public.import_external_uploads
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS accepted_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS accepted_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE SET NULL;

-- 2. Restrict UPDATE on import_external_uploads to authorized internal reviewers
DROP POLICY IF EXISTS "import_p5_review_uploads" ON public.import_external_uploads;
CREATE POLICY "import_p5_review_uploads" ON public.import_external_uploads
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
    )
    AND (
      public.user_has_permission('import_control.verify_documents', auth.uid())
      OR public.user_has_permission('import_control.manage_shipments', auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true
    )
    AND (
      public.user_has_permission('import_control.verify_documents', auth.uid())
      OR public.user_has_permission('import_control.manage_shipments', auth.uid())
    )
  );

-- 3. Atomic acceptance: validate -> register in Universal Document Bank -> link
--    to shipment (+ product/manufacturer) -> mark requirement 'received' (NEVER approved)
CREATE OR REPLACE FUNCTION public.accept_external_shipment_upload(
  p_upload_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_is_active boolean := false;
  v_can_review boolean := false;
  v_u public.import_external_uploads%ROWTYPE;
  v_inv public.import_external_invitations%ROWTYPE;
  v_sh public.import_shipments%ROWTYPE;
  v_req public.import_shipment_requirements%ROWTYPE;
  v_has_req boolean := false;
  v_item public.import_shipment_items%ROWTYPE;
  v_has_item boolean := false;
  v_product_name text;
  v_manufacturer_name text;
  v_doc_type text := 'OTHER';
  v_ext text;
  v_mime text;
  v_existing_doc_id uuid;
  v_existing_ver_id uuid;
  v_doc_id uuid;
  v_ver_id uuid;
  v_next_ver integer := 1;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to review external uploads.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(is_active, false) INTO v_is_active FROM public.user_profiles WHERE id = v_uid;
  IF NOT v_is_active THEN
    RAISE EXCEPTION 'Active user account required to review external uploads.' USING ERRCODE = '42501';
  END IF;

  v_can_review :=
    public.user_has_permission('import_control.verify_documents', v_uid)
    OR public.user_has_permission('import_control.manage_shipments', v_uid);
  IF NOT v_can_review THEN
    RAISE EXCEPTION 'Not authorized to accept external shipment uploads.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_u FROM public.import_external_uploads WHERE id = p_upload_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'External upload % not found.', p_upload_id USING ERRCODE = 'P0002';
  END IF;

  IF v_u.review_status = 'accepted' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'upload_id', v_u.id,
      'document_id', v_u.accepted_document_id,
      'version_id', v_u.accepted_version_id,
      'message', 'Upload was already accepted into the Universal Document Bank.'
    );
  END IF;

  IF v_u.review_status = 'rejected' OR v_u.quarantine_status = 'rejected' THEN
    RAISE EXCEPTION 'Rejected uploads cannot be accepted. Request a replacement upload.' USING ERRCODE = 'P0001';
  END IF;

  -- File validation (mirrors portalCore / importExternalPortal allowlist)
  IF v_u.file_size_bytes <= 0 OR v_u.file_size_bytes > 26214400 THEN
    RAISE EXCEPTION 'Invalid file size (% bytes). Must be between 1 byte and 25 MB.', v_u.file_size_bytes USING ERRCODE = '22023';
  END IF;

  v_ext := lower(COALESCE(substring(v_u.safe_filename FROM '\.([A-Za-z0-9]+)$'), ''));
  IF v_ext NOT IN ('pdf','png','jpg','jpeg','webp','xlsx','xls','docx','doc','csv','txt') THEN
    RAISE EXCEPTION 'Unsupported file extension ".%" for Document Bank acceptance.', v_ext USING ERRCODE = '22023';
  END IF;

  v_mime := lower(btrim(split_part(COALESCE(v_u.content_type, ''), ';', 1)));
  IF v_mime <> '' AND v_mime NOT IN (
    'application/pdf','image/png','image/jpeg','image/webp',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword','text/csv','text/plain','application/octet-stream'
  ) THEN
    RAISE EXCEPTION 'Unsupported MIME type "%" for Document Bank acceptance.', v_mime USING ERRCODE = '22023';
  END IF;

  -- Prevent duplicate registration by identical sha256 already registered in Document Bank
  IF v_u.file_sha256 IS NOT NULL AND btrim(v_u.file_sha256) <> '' THEN
    SELECT v.id, v.document_id INTO v_existing_ver_id, v_existing_doc_id
      FROM public.universal_document_versions v
      JOIN public.universal_document_links l ON l.document_id = v.document_id
     WHERE v.sha256 = v_u.file_sha256
       AND l.entity_type = 'import_shipment'
       AND l.entity_id = v_u.shipment_id
     LIMIT 1;
    IF v_existing_ver_id IS NOT NULL THEN
      RAISE EXCEPTION 'Duplicate file detected (SHA-256 already registered on this shipment as document %).', v_existing_doc_id USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT * INTO v_inv FROM public.import_external_invitations WHERE id = v_u.invitation_id;
  SELECT * INTO v_sh FROM public.import_shipments WHERE id = v_u.shipment_id;

  IF v_u.requirement_id IS NOT NULL THEN
    SELECT * INTO v_req FROM public.import_shipment_requirements WHERE id = v_u.requirement_id;
    v_has_req := FOUND;
    IF v_has_req THEN
      v_doc_type := CASE
        WHEN upper(btrim(v_req.document_type)) IN (
          'COA','MSDS','GMP','GMP ANNEX','HALAL','ISO','CPP','WRITTEN CONFIRMATION','SPECIFICATION',
          'TDS','DMF','MANUFACTURING LICENCE','PRODUCT CATALOGUE','HEALTH CERTIFICATE','FREE SALE CERTIFICATE',
          'PHYTOSANITARY','COMMERCIAL INVOICE','PACKING LIST','DRAFT BL','FINAL BL','SEA WAYBILL','FORM A1',
          'FORM E','COO','INSURANCE','SKI APPLICATION','SKI APPROVAL','BPOM QUERY','PIB','DELIVERY ORDER',
          'COURIER RECEIPT','DAMAGE REPORT','PURCHASE ORDER','SALES INVOICE','EXPENSE RECEIPT','OTHER TECHNICAL','OTHER'
        ) THEN upper(btrim(v_req.document_type))
        ELSE 'OTHER'
      END;
      IF v_req.shipment_item_id IS NOT NULL THEN
        SELECT * INTO v_item FROM public.import_shipment_items WHERE id = v_req.shipment_item_id;
        v_has_item := FOUND;
        IF v_has_item THEN
          SELECT p.product_name INTO v_product_name FROM public.products p WHERE p.id = v_item.product_id;
          SELECT ps.supplier_name INTO v_manufacturer_name FROM public.product_sources ps WHERE ps.id = v_item.product_source_id;
        END IF;
      END IF;
    END IF;
  END IF;

  -- Check if a Document Bank entry already exists for this shipment + doc type (+ product)
  SELECT d.id INTO v_doc_id
    FROM public.universal_documents d
    JOIN public.universal_document_links l ON l.document_id = d.id
   WHERE l.entity_type = 'import_shipment'
     AND l.entity_id = v_u.shipment_id
     AND upper(d.document_type) = upper(v_doc_type)
     AND COALESCE(d.primary_product_id::text, '') = COALESCE(CASE WHEN v_has_item THEN v_item.product_id::text ELSE NULL END, '')
   ORDER BY d.created_at DESC
   LIMIT 1;

  IF v_doc_id IS NULL THEN
    INSERT INTO public.universal_documents (
      title, document_type, lifecycle_status, source_module, notes,
      primary_product_id, primary_product_source_id, product_name, manufacturer_name,
      supplier_name, legacy_source_table, legacy_source_id, created_by
    ) VALUES (
      COALESCE(v_sh.shipment_number, 'SHIPMENT') || ' — ' || v_doc_type,
      v_doc_type,
      'TEMP', -- NEVER auto-approved! ('TEMP' = received, awaiting Avira approval)
      'import_control',
      NULLIF(btrim(COALESCE(v_u.partner_comment, '')), ''),
      CASE WHEN v_has_item THEN v_item.product_id ELSE NULL END,
      CASE WHEN v_has_item THEN v_item.product_source_id ELSE NULL END,
      v_product_name,
      v_manufacturer_name,
      v_inv.participant_name,
      'import_external_uploads',
      v_u.id,
      v_uid
    ) RETURNING id INTO v_doc_id;
    v_next_ver := 1;
  ELSE
    SELECT COALESCE(MAX(version_number), 0) + 1 INTO v_next_ver
      FROM public.universal_document_versions
     WHERE document_id = v_doc_id;
    UPDATE public.universal_document_versions
       SET is_current = false
     WHERE document_id = v_doc_id AND is_current = true;
  END IF;

  INSERT INTO public.universal_document_versions (
    document_id, version_number, storage_bucket, storage_path,
    original_file_name, file_size, mime_type, sha256,
    change_summary, is_current, uploaded_by
  ) VALUES (
    v_doc_id, v_next_ver, 'documents', v_u.storage_path,
    v_u.original_filename, v_u.file_size_bytes, COALESCE(NULLIF(v_mime, ''), 'application/octet-stream'), v_u.file_sha256,
    'Accepted from partner portal upload by ' || COALESCE(v_inv.participant_email, 'external partner'),
    true, v_uid
  ) RETURNING id INTO v_ver_id;

  UPDATE public.universal_documents
     SET current_version_id = v_ver_id,
         lifecycle_status = 'TEMP', -- reset to TEMP / awaiting approval
         updated_at = now()
   WHERE id = v_doc_id;

  IF NOT EXISTS (
    SELECT 1 FROM public.universal_document_links
     WHERE document_id = v_doc_id
       AND entity_type = 'import_shipment'
       AND entity_id = v_u.shipment_id
  ) THEN
    INSERT INTO public.universal_document_links (
      document_id, document_version_id, entity_type, entity_id,
      product_id, product_source_id, is_primary, notes, created_by
    ) VALUES (
      v_doc_id, v_ver_id, 'import_shipment', v_u.shipment_id,
      CASE WHEN v_has_item THEN v_item.product_id ELSE NULL END,
      CASE WHEN v_has_item THEN v_item.product_source_id ELSE NULL END,
      true,
      'Promoted from external portal upload ' || v_u.id::text,
      v_uid
    );
  ELSE
    UPDATE public.universal_document_links
       SET document_version_id = v_ver_id
     WHERE document_id = v_doc_id
       AND entity_type = 'import_shipment'
       AND entity_id = v_u.shipment_id;
  END IF;

  -- Update matching requirement to received / awaiting approval (never auto-approved)
  IF v_has_req AND v_req.fulfillment_status <> 'verified' THEN
    UPDATE public.import_shipment_requirements
       SET fulfillment_status = 'received'
     WHERE id = v_req.id;
  END IF;

  UPDATE public.import_external_uploads
     SET quarantine_status = 'clean',
         review_status = 'accepted',
         reviewed_by = v_uid,
         reviewed_at = now(),
         accepted_document_id = v_doc_id,
         accepted_version_id = v_ver_id
   WHERE id = v_u.id;

  INSERT INTO public.import_portal_audit_log (invitation_id, shipment_id, action, actor_email, metadata)
  VALUES (
    v_u.invitation_id, v_u.shipment_id, 'upload_accepted',
    (SELECT email FROM auth.users WHERE id = v_uid),
    jsonb_build_object(
      'upload_id', v_u.id,
      'document_id', v_doc_id,
      'version_id', v_ver_id,
      'version_number', v_next_ver,
      'uploaded_by_email', v_inv.participant_email,
      'requirement_id', v_u.requirement_id,
      'product_id', CASE WHEN v_has_item THEN v_item.product_id ELSE NULL END
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'upload_id', v_u.id,
    'document_id', v_doc_id,
    'version_id', v_ver_id,
    'version_number', v_next_ver,
    'lifecycle_status', 'TEMP',
    'requirement_status', 'received'
  );
END;
$function$;

-- 4. Atomic rejection with mandatory reason (preserves upload & allows replacement)
CREATE OR REPLACE FUNCTION public.reject_external_shipment_upload(
  p_upload_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_is_active boolean := false;
  v_can_review boolean := false;
  v_u public.import_external_uploads%ROWTYPE;
  v_inv public.import_external_invitations%ROWTYPE;
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required to reject external uploads.' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(is_active, false) INTO v_is_active FROM public.user_profiles WHERE id = v_uid;
  IF NOT v_is_active THEN
    RAISE EXCEPTION 'Active user account required to reject external uploads.' USING ERRCODE = '42501';
  END IF;

  v_can_review :=
    public.user_has_permission('import_control.verify_documents', v_uid)
    OR public.user_has_permission('import_control.manage_shipments', v_uid);
  IF NOT v_can_review THEN
    RAISE EXCEPTION 'Not authorized to reject external shipment uploads.' USING ERRCODE = '42501';
  END IF;

  IF v_reason = '' THEN
    RAISE EXCEPTION 'A rejection reason is required.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_u FROM public.import_external_uploads WHERE id = p_upload_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'External upload % not found.', p_upload_id USING ERRCODE = 'P0002';
  END IF;

  IF v_u.review_status = 'accepted' THEN
    RAISE EXCEPTION 'Already accepted uploads cannot be rejected here; use Document Bank review instead.' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_inv FROM public.import_external_invitations WHERE id = v_u.invitation_id;

  UPDATE public.import_external_uploads
     SET quarantine_status = 'rejected',
         review_status = 'rejected',
         rejection_reason = v_reason,
         reviewed_by = v_uid,
         reviewed_at = now()
   WHERE id = v_u.id;

  INSERT INTO public.import_portal_audit_log (invitation_id, shipment_id, action, actor_email, metadata)
  VALUES (
    v_u.invitation_id, v_u.shipment_id, 'upload_rejected_by_avira',
    (SELECT email FROM auth.users WHERE id = v_uid),
    jsonb_build_object(
      'upload_id', v_u.id,
      'uploaded_by_email', v_inv.participant_email,
      'original_filename', v_u.original_filename,
      'reason', v_reason
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'upload_id', v_u.id,
    'review_status', 'rejected',
    'quarantine_status', 'rejected',
    'rejection_reason', v_reason
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.accept_external_shipment_upload(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reject_external_shipment_upload(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.accept_external_shipment_upload(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reject_external_shipment_upload(uuid, text) TO authenticated;
