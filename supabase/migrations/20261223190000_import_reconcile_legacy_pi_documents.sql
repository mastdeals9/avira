-- =============================================================================
-- Idempotent, Non-Destructive Legacy Purchase Invoice Document Reconciliation
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Reconciles the 37 legacy URLs across 33 `purchase_invoices.document_urls`
-- entries into `universal_documents` / `universal_document_versions` /
-- `universal_document_links` without:
--   - modifying or removing any legacy `purchase_invoices.document_urls`
--   - deleting or merging duplicate SHA-256 version rows
--   - duplicating links that already exist
--
-- Defaults to p_dry_run = true (report-only).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.reconcile_legacy_purchase_invoice_documents(
  p_dry_run boolean DEFAULT true
)
RETURNS TABLE (
  purchase_invoice_id uuid,
  invoice_number text,
  legacy_url text,
  action text,
  matched_document_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_inv RECORD;
  v_url text;
  v_bucket text;
  v_path text;
  v_filename text;
  v_existing_doc_id uuid;
  v_existing_ver_id uuid;
  v_existing_link_id uuid;
  v_new_doc_id uuid;
  v_new_ver_id uuid;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_has_permission('import_control.manage_shipments') THEN
    RAISE EXCEPTION 'Unauthorized: import_control.manage_shipments required'
      USING ERRCODE = '42501';
  END IF;

  FOR v_inv IN
    SELECT pi.id, pi.invoice_number, pi.document_urls
    FROM public.purchase_invoices pi
    WHERE pi.document_urls IS NOT NULL
      AND array_length(pi.document_urls, 1) > 0
    ORDER BY pi.invoice_number
  LOOP
    FOREACH v_url IN ARRAY v_inv.document_urls
    LOOP
      v_bucket := NULL;
      v_path := NULL;
      v_existing_doc_id := NULL;
      v_existing_ver_id := NULL;
      v_existing_link_id := NULL;

      IF v_url ~ '/storage/v1/object/(?:public|sign)/([^/]+)/(.+)' THEN
        v_bucket := substring(v_url from '/storage/v1/object/(?:public|sign)/([^/]+)/');
        v_path := split_part(substring(v_url from '/storage/v1/object/(?:public|sign)/[^/]+/(.+)'), '?', 1);
      ELSE
        v_bucket := 'documents';
        v_path := v_url;
      END IF;

      v_filename := regexp_replace(v_path, '^.*/', '');

      -- Check if canonical document version already exists by exact storage path
      SELECT v.document_id, v.id INTO v_existing_doc_id, v_existing_ver_id
      FROM public.universal_document_versions v
      WHERE v.storage_bucket = v_bucket
        AND v.storage_path = v_path
      ORDER BY v.is_current DESC, v.created_at DESC
      LIMIT 1;

      IF v_existing_doc_id IS NOT NULL THEN
        SELECT l.id INTO v_existing_link_id
        FROM public.universal_document_links l
        WHERE l.document_id = v_existing_doc_id
          AND l.entity_type = 'purchase_invoice'
          AND l.entity_id = v_inv.id
        LIMIT 1;

        IF v_existing_link_id IS NOT NULL THEN
          RETURN QUERY SELECT v_inv.id, v_inv.invoice_number::text, v_url, 'already_linked'::text, v_existing_doc_id;
        ELSE
          IF NOT p_dry_run THEN
            INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, notes)
            VALUES (v_existing_doc_id, v_existing_ver_id, 'purchase_invoice', v_inv.id, 'legacy_pi_attachment')
            ON CONFLICT DO NOTHING;
          END IF;
          RETURN QUERY SELECT v_inv.id, v_inv.invoice_number::text, v_url, 'link_existing_doc'::text, v_existing_doc_id;
        END IF;
      ELSE
        IF NOT p_dry_run THEN
          INSERT INTO public.universal_documents (
            document_type,
            source_module,
            title,
            lifecycle_status,
            legacy_source_table,
            legacy_source_id,
            notes
          ) VALUES (
            'COMMERCIAL INVOICE',
            'purchase',
            COALESCE(NULLIF(v_filename, ''), 'legacy-pi-document'),
            'BANKED',
            'purchase_invoices',
            v_inv.id,
            'Non-destructive reconciliation from purchase_invoices.document_urls'
          )
          RETURNING id INTO v_new_doc_id;

          INSERT INTO public.universal_document_versions (
            document_id,
            version_number,
            is_current,
            storage_bucket,
            storage_path,
            file_url,
            original_file_name
          ) VALUES (
            v_new_doc_id,
            1,
            true,
            v_bucket,
            v_path,
            v_url,
            COALESCE(NULLIF(v_filename, ''), 'legacy-pi-document')
          )
          RETURNING id INTO v_new_ver_id;

          UPDATE public.universal_documents
          SET current_version_id = v_new_ver_id
          WHERE id = v_new_doc_id;

          INSERT INTO public.universal_document_links (document_id, document_version_id, entity_type, entity_id, notes)
          VALUES (v_new_doc_id, v_new_ver_id, 'purchase_invoice', v_inv.id, 'legacy_pi_attachment')
          ON CONFLICT DO NOTHING;

          RETURN QUERY SELECT v_inv.id, v_inv.invoice_number::text, v_url, 'register_and_link'::text, v_new_doc_id;
        ELSE
          RETURN QUERY SELECT v_inv.id, v_inv.invoice_number::text, v_url, 'would_register_and_link'::text, NULL::uuid;
        END IF;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_legacy_purchase_invoice_documents(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_legacy_purchase_invoice_documents(boolean) TO authenticated, service_role;
