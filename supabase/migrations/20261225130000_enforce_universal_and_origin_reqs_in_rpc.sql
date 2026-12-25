-- Enforces permanent Universal (5) + Country-of-Origin (1) requirement generation
-- directly inside PostgreSQL public.create_planned_import_container().
-- Also idempotently backfills ONLY missing universal/origin requirement rows on
-- existing shipments without touching existing links, snapshots, closed statuses, or Finance.

CREATE OR REPLACE FUNCTION public.create_planned_import_container(
  p_shipment_number text,
  p_origin_country text DEFAULT 'India',
  p_port_of_discharge text DEFAULT 'Tanjung Priok, Jakarta',
  p_etd date DEFAULT NULL,
  p_eta date DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_items jsonb DEFAULT '[]'::jsonb,
  p_requirements jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := public._assert_can_manage_import_shipments();
  v_shipment_id uuid;
  v_item jsonb;
  v_item_ids uuid[] := ARRAY[]::uuid[];
  v_item_id uuid;
  v_req jsonb;
  v_req_count int := 0;
  v_doc_type text;
  v_scope text;
  v_workflow text;
  v_req_item_idx int;
  v_target_item_id uuid;
  v_rule record;
  v_product_id uuid;
  v_product_source_id uuid;
  v_pi_id uuid;
  v_pi_item_id uuid;
  v_norm_origin text := LOWER(BTRIM(COALESCE(p_origin_country, '')));
  v_origin_doc text;
BEGIN
  IF COALESCE(BTRIM(p_shipment_number), '') = '' THEN
    RAISE EXCEPTION 'Container / shipment name is required';
  END IF;

  v_origin_doc := CASE
    WHEN v_norm_origin IN ('india', 'in', 'ind') THEN 'FORM A1'
    WHEN v_norm_origin IN ('china', 'cn', 'chn', 'prc') THEN 'FORM E'
    ELSE 'COO'
  END;

  INSERT INTO public.import_shipments (
    shipment_number, status, transport_mode, origin_country, dispatch_country,
    port_of_discharge, etd, eta, notes, regulatory_status, ski_status, created_by, updated_by
  ) VALUES (
    BTRIM(p_shipment_number), 'pending_docs', 'sea',
    NULLIF(BTRIM(p_origin_country), ''), NULLIF(BTRIM(p_origin_country), ''),
    NULLIF(BTRIM(p_port_of_discharge), ''), p_etd, p_eta, NULLIF(BTRIM(p_notes), ''),
    'pending', 'not_started', v_uid, v_uid
  )
  RETURNING id INTO v_shipment_id;

  -- A. Mandatory universal shipment-level requirements + country-of-origin document
  FOREACH v_doc_type IN ARRAY ARRAY['COMMERCIAL INVOICE', 'PACKING LIST', 'FINAL BL', v_origin_doc]
  LOOP
    INSERT INTO public.import_shipment_requirements (
      shipment_id, shipment_item_id, document_type, effective_status,
      requirement_source, inherited_from, source_reference, document_scope,
      original_required, fulfillment_status, approval_workflow
    ) VALUES (
      v_shipment_id, NULL, v_doc_type, 'required',
      CASE WHEN v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO') THEN 'customs_regulation' ELSE 'internal_sop' END,
      CASE WHEN v_doc_type = v_origin_doc THEN 'origin' ELSE 'general' END,
      CASE WHEN v_doc_type = v_origin_doc THEN format('Origin rule for %s', COALESCE(NULLIF(BTRIM(p_origin_country), ''), 'Other')) ELSE 'Avira Universal Import Standard' END,
      'shipment',
      (v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO')),
      'pending',
      CASE WHEN v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO') THEN 'draft_controlled' ELSE 'standard' END
    );
    v_req_count := v_req_count + 1;
  END LOOP;

  -- B. Insert shipment items + mandatory per-product COA & MSDS + approved rules
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb))
  LOOP
    v_product_id := NULLIF(v_item->>'product_id', '')::uuid;
    v_product_source_id := NULLIF(v_item->>'product_source_id', '')::uuid;
    v_pi_id := NULLIF(v_item->>'purchase_invoice_id', '')::uuid;
    v_pi_item_id := NULLIF(v_item->>'purchase_invoice_item_id', '')::uuid;

    IF v_product_id IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO public.import_shipment_items (
      shipment_id, product_id, product_source_id,
      purchase_order_id, purchase_order_item_id,
      purchase_invoice_id, purchase_invoice_item_id,
      shipped_qty, uom, notes
    ) VALUES (
      v_shipment_id, v_product_id, v_product_source_id,
      NULLIF(v_item->>'purchase_order_id', '')::uuid,
      NULLIF(v_item->>'purchase_order_item_id', '')::uuid,
      v_pi_id, v_pi_item_id,
      NULLIF(v_item->>'shipped_qty', '')::numeric,
      NULLIF(BTRIM(v_item->>'uom'), ''),
      NULLIF(BTRIM(v_item->>'notes'), '')
    )
    RETURNING id INTO v_item_id;

    v_item_ids := array_append(v_item_ids, v_item_id);

    IF v_pi_id IS NOT NULL THEN
      INSERT INTO public.import_shipment_invoices (shipment_id, purchase_invoice_id)
      VALUES (v_shipment_id, v_pi_id)
      ON CONFLICT DO NOTHING;
    END IF;

    -- Mandatory per-product COA and MSDS
    FOREACH v_doc_type IN ARRAY ARRAY['COA', 'MSDS']
    LOOP
      INSERT INTO public.import_shipment_requirements (
        shipment_id, shipment_item_id, document_type, effective_status,
        requirement_source, inherited_from, source_reference, document_scope,
        original_required, fulfillment_status, approval_workflow
      ) VALUES (
        v_shipment_id, v_item_id, v_doc_type, 'required',
        'internal_sop', 'general', 'Avira Universal Import Standard', 'product_manufacturer',
        false, 'pending', 'standard'
      );
      v_req_count := v_req_count + 1;
    END LOOP;

    -- Approved product/manufacturer/origin rules from import_regulatory_rules
    FOR v_rule IN
      SELECT r.id AS rule_id, r.document_type, r.requirement_status, r.requirement_source,
             r.inheritance_layer, r.source_reference, r.document_scope, r.original_required
      FROM public.import_regulatory_rules r
      WHERE r.verification_status = 'approved'
        AND r.is_active = true
        AND r.requirement_status IN ('required', 'conditional', 'alternative')
        AND NOT (v_norm_origin IN ('china', 'cn', 'chn', 'prc') AND UPPER(r.document_type) = 'FORM A1')
        AND NOT (v_norm_origin IN ('turkey', 'türkiye', 'turkiye', 'tr', 'tur') AND UPPER(r.document_type) = 'FORM E')
        AND (
          r.product_id = v_product_id
          OR (r.origin_country IS NOT NULL AND LOWER(r.origin_country) = v_norm_origin)
          OR EXISTS (
            SELECT 1 FROM public.import_regulatory_profiles p
            WHERE p.id = r.profile_id AND p.is_active = true AND p.product_id = v_product_id
              AND (p.product_source_id IS NULL OR p.product_source_id = v_product_source_id)
          )
        )
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM public.import_shipment_requirements er
        WHERE er.shipment_id = v_shipment_id
          AND er.document_type = v_rule.document_type
          AND COALESCE(er.shipment_item_id, '00000000-0000-0000-0000-000000000000'::uuid) =
              CASE WHEN v_rule.document_scope = 'shipment'
                THEN '00000000-0000-0000-0000-000000000000'::uuid
                ELSE v_item_id
              END
      ) THEN
        INSERT INTO public.import_shipment_requirements (
          shipment_id, shipment_item_id, rule_id, document_type, effective_status,
          requirement_source, inherited_from, source_reference, document_scope,
          original_required, fulfillment_status, approval_workflow
        ) VALUES (
          v_shipment_id,
          CASE WHEN v_rule.document_scope = 'shipment' THEN NULL ELSE v_item_id END,
          v_rule.rule_id, v_rule.document_type, v_rule.requirement_status,
          v_rule.requirement_source, v_rule.inheritance_layer, v_rule.source_reference,
          COALESCE(v_rule.document_scope, 'product_manufacturer'),
          COALESCE(v_rule.original_required, false),
          'pending',
          CASE WHEN v_rule.document_type IN ('FINAL BL', 'DRAFT BL', 'FORM A1', 'FORM E', 'COO')
            THEN 'draft_controlled' ELSE 'standard' END
        );
        v_req_count := v_req_count + 1;
      END IF;
    END LOOP;
  END LOOP;

  -- C. Any explicit extra requirements (deduplicated)
  FOR v_req IN SELECT * FROM jsonb_array_elements(COALESCE(p_requirements, '[]'::jsonb))
  LOOP
    v_doc_type := UPPER(BTRIM(COALESCE(v_req->>'document_type', '')));
    IF v_doc_type = '' THEN CONTINUE; END IF;
    IF v_norm_origin IN ('china', 'cn', 'chn', 'prc') AND v_doc_type = 'FORM A1' THEN CONTINUE; END IF;
    IF v_norm_origin IN ('turkey', 'türkiye', 'turkiye', 'tr', 'tur') AND v_doc_type = 'FORM E' THEN CONTINUE; END IF;

    v_scope := COALESCE(NULLIF(v_req->>'document_scope', ''), 'shipment');
    v_workflow := CASE WHEN v_req->>'approval_workflow' = 'draft_controlled' OR v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO')
      THEN 'draft_controlled' ELSE 'standard' END;
    v_req_item_idx := NULLIF(v_req->>'shipment_item_index', '')::int;
    v_target_item_id := NULL;
    IF v_scope <> 'shipment' AND v_req_item_idx IS NOT NULL AND v_req_item_idx >= 1 AND v_req_item_idx <= COALESCE(array_length(v_item_ids, 1), 0) THEN
      v_target_item_id := v_item_ids[v_req_item_idx];
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.import_shipment_requirements er
      WHERE er.shipment_id = v_shipment_id
        AND er.document_type = v_doc_type
        AND COALESCE(er.shipment_item_id, '00000000-0000-0000-0000-000000000000'::uuid) =
            COALESCE(v_target_item_id, '00000000-0000-0000-0000-000000000000'::uuid)
    ) THEN
      INSERT INTO public.import_shipment_requirements (
        shipment_id, shipment_item_id, document_type, effective_status,
        requirement_source, inherited_from, document_scope, original_required,
        fulfillment_status, approval_workflow
      ) VALUES (
        v_shipment_id, v_target_item_id, v_doc_type, 'required',
        'internal_sop', 'shipment_override',
        CASE WHEN v_scope = 'product' THEN 'product_manufacturer' ELSE v_scope END,
        COALESCE((v_req->>'original_required')::boolean, false),
        'pending', v_workflow
      );
      v_req_count := v_req_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'shipment_id', v_shipment_id,
    'shipment_number', BTRIM(p_shipment_number),
    'origin_document', v_origin_doc,
    'items_created', COALESCE(array_length(v_item_ids, 1), 0),
    'requirements_created', v_req_count
  );
END;
$$;

-- Idempotently ensure existing 5 shipments have ONLY the missing universal + origin rows
DO $$
DECLARE
  v_ship record;
  v_item record;
  v_origin_doc text;
  v_doc_type text;
BEGIN
  FOR v_ship IN SELECT id, origin_country FROM public.import_shipments
  LOOP
    v_origin_doc := CASE
      WHEN LOWER(BTRIM(COALESCE(v_ship.origin_country, ''))) IN ('india', 'in', 'ind') THEN 'FORM A1'
      WHEN LOWER(BTRIM(COALESCE(v_ship.origin_country, ''))) IN ('china', 'cn', 'chn', 'prc') THEN 'FORM E'
      ELSE 'COO'
    END;

    FOREACH v_doc_type IN ARRAY ARRAY['COMMERCIAL INVOICE', 'PACKING LIST', 'FINAL BL', v_origin_doc]
    LOOP
      IF NOT EXISTS (
        SELECT 1 FROM public.import_shipment_requirements r
        WHERE r.shipment_id = v_ship.id AND r.shipment_item_id IS NULL AND r.document_type = v_doc_type
      ) THEN
        INSERT INTO public.import_shipment_requirements (
          shipment_id, shipment_item_id, document_type, effective_status,
          requirement_source, inherited_from, source_reference, document_scope,
          original_required, fulfillment_status, approval_workflow
        ) VALUES (
          v_ship.id, NULL, v_doc_type, 'required',
          CASE WHEN v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO') THEN 'customs_regulation' ELSE 'internal_sop' END,
          CASE WHEN v_doc_type = v_origin_doc THEN 'origin' ELSE 'general' END,
          CASE WHEN v_doc_type = v_origin_doc THEN format('Origin rule for %s', COALESCE(v_ship.origin_country, 'Other')) ELSE 'Avira Universal Import Standard' END,
          'shipment',
          (v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO')),
          'pending',
          CASE WHEN v_doc_type IN ('FINAL BL', 'FORM A1', 'FORM E', 'COO') THEN 'draft_controlled' ELSE 'standard' END
        );
      END IF;
    END LOOP;

    -- Ensure every product item has COA and MSDS requirements
    FOR v_item IN SELECT id FROM public.import_shipment_items WHERE shipment_id = v_ship.id
    LOOP
      FOREACH v_doc_type IN ARRAY ARRAY['COA', 'MSDS']
      LOOP
        IF NOT EXISTS (
          SELECT 1 FROM public.import_shipment_requirements r
          WHERE r.shipment_id = v_ship.id
            AND r.shipment_item_id = v_item.id
            AND r.document_type = v_doc_type
        ) THEN
          INSERT INTO public.import_shipment_requirements (
            shipment_id, shipment_item_id, document_type, effective_status,
            requirement_source, inherited_from, source_reference, document_scope,
            original_required, fulfillment_status, approval_workflow
          ) VALUES (
            v_ship.id, v_item.id, v_doc_type, 'required',
            'internal_sop', 'general', 'Avira Universal Import Standard', 'product_manufacturer',
            false, 'pending', 'standard'
          );
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
END $$;
