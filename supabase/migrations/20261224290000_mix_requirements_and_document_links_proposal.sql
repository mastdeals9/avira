-- PROPOSAL ONLY — NOT APPLIED TO PRODUCTION (requires explicit user approval).
-- Creates missing shipment-level and product-level requirements for all 12 products
-- on SHP-26-MIX and idempotently links the existing 45 SHP-26-MIX documents from
-- universal_document_links into import_requirement_document_links.
-- Preserves SHP-26-MIX status = 'closed'. Zero Finance/Inventory/COGS changes.

DO $$
DECLARE
  v_ship_id uuid;
  v_item record;
  v_req_id uuid;
  v_doc_type text;
  v_workflow text;
  v_doc record;
  v_target_item_id uuid;
BEGIN
  SELECT id INTO v_ship_id FROM public.import_shipments WHERE shipment_number = 'SHP-26-MIX';
  IF v_ship_id IS NULL THEN
    RAISE NOTICE 'SHP-26-MIX not found — skipping proposal';
    RETURN;
  END IF;

  -- 1. Shipment-level requirements (once per shipment)
  FOREACH v_doc_type IN ARRAY ARRAY['COMMERCIAL INVOICE', 'PACKING LIST', 'FINAL BL', 'FORM A1', 'INSURANCE']
  LOOP
    v_workflow := CASE WHEN v_doc_type IN ('FINAL BL', 'FORM A1') THEN 'draft_controlled' ELSE 'standard' END;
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
        'internal_sop', 'shipment_override', 'shipment', (v_doc_type IN ('FINAL BL', 'FORM A1')),
        'pending', v_workflow
      );
    END IF;
  END LOOP;

  -- 2. Product-level requirements for all 12 actual products on SHP-26-MIX
  FOR v_item IN
    SELECT id FROM public.import_shipment_items WHERE shipment_id = v_ship_id
  LOOP
    FOREACH v_doc_type IN ARRAY ARRAY['SKI APPROVAL', 'COA', 'MSDS']
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM public.import_shipment_requirements
        WHERE shipment_id = v_ship_id AND shipment_item_id = v_item.id AND document_type = v_doc_type
      ) THEN
        INSERT INTO public.import_shipment_requirements (
          shipment_id, shipment_item_id, document_type, effective_status,
          requirement_source, inherited_from, document_scope, original_required,
          fulfillment_status, approval_workflow
        ) VALUES (
          v_ship_id, v_item.id, v_doc_type, 'required',
          'bpom_regulation', 'product', 'product', false,
          'pending', 'standard'
        );
      END IF;
    END LOOP;
  END LOOP;

  -- 3. Link existing SHP-26-MIX documents ONLY to SHP-26-MIX requirements (never cross-shipment)
  FOR v_doc IN
    SELECT d.id AS doc_id, COALESCE(u.document_version_id, d.current_version_id) AS ver_id,
           d.document_type, UPPER(COALESCE(v.original_file_name, d.title)) AS fname
    FROM public.universal_document_links u
    JOIN public.universal_documents d ON d.id = u.document_id
    LEFT JOIN public.universal_document_versions v ON v.id = COALESCE(u.document_version_id, d.current_version_id)
    WHERE u.entity_type = 'import_shipment' AND u.entity_id = v_ship_id
  LOOP
    v_req_id := NULL;
    v_target_item_id := NULL;

    IF v_doc.document_type IN ('COMMERCIAL INVOICE', 'PACKING LIST', 'INSURANCE') THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = v_doc.document_type LIMIT 1;
    ELSIF v_doc.document_type IN ('DRAFT BL', 'SEA WAYBILL') THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = 'FINAL BL' LIMIT 1;
    ELSIF v_doc.document_type = 'FORM A1' THEN
      SELECT id INTO v_req_id FROM public.import_shipment_requirements
      WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = 'FORM A1' LIMIT 1;
    ELSIF v_doc.document_type = 'SKI APPROVAL' THEN
      SELECT i.id INTO v_target_item_id
      FROM public.import_shipment_items i
      JOIN public.products p ON p.id = i.product_id
      WHERE i.shipment_id = v_ship_id AND (
        (v_doc.fname LIKE '%DICLOFENAC-DIETHYLAMINE%' AND p.product_name ILIKE '%Diclofenac Diethylamine%') OR
        (v_doc.fname LIKE '%DICLOFENAC-SODIUM%' AND p.product_name ILIKE '%Diclofenac Sodium%') OR
        (v_doc.fname LIKE '%DOMPERIDONE%' AND p.product_name ILIKE '%Domperidone%') OR
        (v_doc.fname LIKE '%FERROUS%' AND p.product_name ILIKE '%Ferrous Fumarate%') OR
        (v_doc.fname LIKE '%LIDOCAINE%' AND p.product_name ILIKE '%Lidocaine%') OR
        (v_doc.fname LIKE '%MAIZE-STARCH%' AND p.product_name ILIKE '%Corn Starch%') OR
        (v_doc.fname LIKE '%METRONIDAZOLE%' AND p.product_name ILIKE '%Metronidazole%') OR
        (v_doc.fname LIKE '%MICROCRYSTALLINE-101%' AND p.product_name ILIKE '%101%') OR
        (v_doc.fname LIKE '%MICROCRYSTALLINE-102%' AND p.product_name ILIKE '%102%') OR
        (v_doc.fname LIKE '%PIROXICAM%' AND p.product_name ILIKE '%Piroxicam%') OR
        (v_doc.fname LIKE '%IBUPROFEN%' AND p.product_name ILIKE '%Ibuprofen BP%')
      )
      LIMIT 1;
      IF v_target_item_id IS NOT NULL THEN
        SELECT id INTO v_req_id FROM public.import_shipment_requirements
        WHERE shipment_id = v_ship_id AND shipment_item_id = v_target_item_id AND document_type = 'SKI APPROVAL' LIMIT 1;
      END IF;
    ELSIF v_doc.document_type = 'MSDS' AND v_doc.fname LIKE '%DICLOFENAC-SODIUM%' THEN
      SELECT i.id INTO v_target_item_id
      FROM public.import_shipment_items i
      JOIN public.products p ON p.id = i.product_id
      WHERE i.shipment_id = v_ship_id AND p.product_name ILIKE '%Diclofenac Sodium%'
      LIMIT 1;
      IF v_target_item_id IS NOT NULL THEN
        SELECT id INTO v_req_id FROM public.import_shipment_requirements
        WHERE shipment_id = v_ship_id AND shipment_item_id = v_target_item_id AND document_type = 'MSDS' LIMIT 1;
      END IF;
    END IF;

    IF v_req_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.import_requirement_document_links
        WHERE requirement_id = v_req_id
          AND universal_document_id = v_doc.doc_id
          AND COALESCE(universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid) =
              COALESCE(v_doc.ver_id, '00000000-0000-0000-0000-000000000000'::uuid)
      ) THEN
        INSERT INTO public.import_requirement_document_links (
          requirement_id, universal_document_id, universal_document_version_id, link_role
        ) VALUES (
          v_req_id, v_doc.doc_id, v_doc.ver_id,
          CASE WHEN v_doc.document_type IN ('DRAFT BL', 'FORM A1') THEN 'supporting' ELSE 'primary' END
        );
      END IF;

      -- Mark as 'received' (NEVER auto-approve!)
      UPDATE public.import_shipment_requirements
      SET fulfillment_status = 'received'
      WHERE id = v_req_id AND fulfillment_status = 'pending';
    END IF;
  END LOOP;
END $$;
