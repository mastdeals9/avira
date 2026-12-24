-- SHP-26-PARACETAMOL Production Integration
-- 1. Sets current_version_id on the 29 existing Paracetamol universal_documents through
--    the service_role JWT context respected by guard_universal_document_review_fields().
-- 2. Generates shipment-level and Paracetamol USP product-level requirements.
-- 3. Links ALL 29 existing documents via import_requirement_document_links (preserving
--    separate draft BL, final BL, and telex-release BL versions with explicit roles).
-- 4. Never auto-approves uploaded documents (fulfillment_status = 'received').
-- 5. Preserves SHP-26-PARACETAMOL status = 'closed'. Zero duplicate/cross-shipment links.

DO $$
DECLARE
  v_ship_id uuid;
  v_item_id uuid;
  v_doc record;
  v_req_id uuid;
  v_doc_type text;
  v_workflow text;
  v_role text;
BEGIN
  -- Satisfy guard_universal_document_review_fields() via standard service_role claim
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  SELECT id INTO v_ship_id FROM public.import_shipments WHERE shipment_number = 'SHP-26-PARACETAMOL';
  IF v_ship_id IS NULL THEN
    RAISE EXCEPTION 'SHP-26-PARACETAMOL shipment not found';
  END IF;

  SELECT id INTO v_item_id
  FROM public.import_shipment_items
  WHERE shipment_id = v_ship_id
  LIMIT 1;

  IF v_item_id IS NULL THEN
    RAISE EXCEPTION 'Paracetamol USP shipment item not found on SHP-26-PARACETAMOL';
  END IF;

  -- 1. Populate current_version_id on existing Paracetamol documents where NULL
  UPDATE public.universal_documents d
  SET current_version_id = sub.ver_id
  FROM (
    SELECT DISTINCT ON (v.document_id) v.document_id, v.id AS ver_id
    FROM public.universal_document_versions v
    JOIN public.universal_document_links u
      ON u.document_id = v.document_id
     AND u.entity_type = 'import_shipment'
     AND u.entity_id = v_ship_id
    ORDER BY v.document_id, v.version_number DESC, v.created_at DESC
  ) sub
  WHERE d.id = sub.document_id
    AND d.current_version_id IS NULL;

  -- 2. Shipment-level requirements
  FOREACH v_doc_type IN ARRAY ARRAY['COMMERCIAL INVOICE', 'PACKING LIST', 'FINAL BL', 'INSURANCE', 'OTHER']
  LOOP
    v_workflow := CASE WHEN v_doc_type = 'FINAL BL' THEN 'draft_controlled' ELSE 'standard' END;
    IF NOT EXISTS (
      SELECT 1 FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = v_doc_type
    ) THEN
      INSERT INTO public.import_shipment_requirements (
        shipment_id, shipment_item_id, document_type, effective_status,
        requirement_source, inherited_from, document_scope, original_required,
        fulfillment_status, approval_workflow
      ) VALUES (
        v_ship_id, NULL, v_doc_type, 'required',
        'internal_sop', 'shipment_override', 'shipment', (v_doc_type = 'FINAL BL'),
        'pending', v_workflow
      );
    END IF;
  END LOOP;

  -- 3. Product-level requirements for Paracetamol USP
  FOREACH v_doc_type IN ARRAY ARRAY['COA', 'MSDS', 'GMP', 'HALAL', 'ISO', 'CPP', 'SKI APPROVAL', 'PRODUCT LABEL']
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id = v_item_id AND document_type = v_doc_type
    ) THEN
      INSERT INTO public.import_shipment_requirements (
        shipment_id, shipment_item_id, document_type, effective_status,
        requirement_source, inherited_from, document_scope, original_required,
        fulfillment_status, approval_workflow
      ) VALUES (
        v_ship_id, v_item_id, v_doc_type, 'required',
        'bpom_regulation', 'product', 'product', false,
        'pending', 'standard'
      );
    END IF;
  END LOOP;

  -- 4. Link ALL 29 existing Paracetamol documents cleanly (idempotent, never cross-shipment)
  FOR v_doc IN
    SELECT DISTINCT ON (d.id, v.id)
      d.id AS doc_id,
      v.id AS ver_id,
      d.document_type,
      UPPER(COALESCE(v.original_file_name, d.title)) AS fname
    FROM public.universal_document_links u
    JOIN public.universal_documents d ON d.id = u.document_id
    JOIN public.universal_document_versions v ON v.id = COALESCE(u.document_version_id, d.current_version_id)
    WHERE u.entity_type = 'import_shipment' AND u.entity_id = v_ship_id
  LOOP
    v_req_id := NULL;
    v_role := 'primary';

    IF v_doc.document_type IN ('COMMERCIAL INVOICE', 'PACKING LIST', 'INSURANCE') THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = v_doc.document_type LIMIT 1;
      v_role := CASE WHEN v_doc.fname LIKE '%COPY%' THEN 'supporting' ELSE 'primary' END;

    ELSIF v_doc.document_type = 'DRAFT BL' THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = 'FINAL BL' LIMIT 1;
      v_role := 'supporting'; -- Keep draft BL separate from final BL

    ELSIF v_doc.document_type = 'FINAL BL' THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = 'FINAL BL' LIMIT 1;
      v_role := CASE
        WHEN v_doc.fname LIKE '%TELEX%' THEN 'supporting'
        WHEN v_doc.fname LIKE '%FINAL%' THEN 'primary'
        ELSE 'supporting'
      END;

    ELSIF v_doc.document_type IN ('COA', 'MSDS', 'GMP', 'HALAL', 'ISO', 'CPP', 'SKI APPROVAL') THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id = v_item_id AND document_type = v_doc.document_type LIMIT 1;
      v_role := 'primary';

    ELSIF v_doc.document_type = 'OTHER' AND v_doc.fname LIKE '%PRODUCT_LABEL%' THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id = v_item_id AND document_type = 'PRODUCT LABEL' LIMIT 1;
      v_role := 'primary';

    ELSE
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = 'OTHER' LIMIT 1;
      v_role := 'supporting';
    END IF;

    IF v_req_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.import_requirement_document_links
        WHERE requirement_id = v_req_id
          AND universal_document_id = v_doc.doc_id
          AND universal_document_version_id = v_doc.ver_id
      ) THEN
        INSERT INTO public.import_requirement_document_links (
          requirement_id, universal_document_id, universal_document_version_id, link_role
        ) VALUES (
          v_req_id, v_doc.doc_id, v_doc.ver_id, v_role
        );
      END IF;

      -- Never auto-approve uploaded documents
      UPDATE public.import_shipment_requirements
      SET fulfillment_status = 'received'
      WHERE id = v_req_id AND fulfillment_status = 'pending';
    END IF;
  END LOOP;
END $$;
