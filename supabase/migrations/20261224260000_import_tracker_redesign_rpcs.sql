-- Import Container Tracker Redesign RPCs
-- Strictly additive: supports version-pinned approvals (standard & draft-controlled),
-- correction requests, extraction-to-requirement linking, and atomic planned container creation.
-- Does NOT alter Finance, COGS, landed cost, inventory valuation, or existing shipment rows.

-- 1. Optional workflow & version-pin columns on import_shipment_requirements
ALTER TABLE public.import_shipment_requirements
  ADD COLUMN IF NOT EXISTS approval_workflow text NOT NULL DEFAULT 'standard'
    CHECK (approval_workflow IN ('standard', 'draft_controlled')),
  ADD COLUMN IF NOT EXISTS draft_approved_version_id uuid
    REFERENCES public.universal_document_versions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_version_id uuid
    REFERENCES public.universal_document_versions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS correction_note text;

-- 2. Helper: authorize import shipment management using existing ERP permission model
CREATE OR REPLACE FUNCTION public._assert_can_manage_import_shipments()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_allowed boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT (
    COALESCE(user_has_permission('import_control.manage_shipments', v_uid), false)
    OR COALESCE(user_has_permission('import_control.manage_ski', v_uid), false)
    OR COALESCE(user_has_permission('import_control.verify_documents', v_uid), false)
    OR COALESCE(user_has_permission('import_control.approve_rules', v_uid), false)
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = v_uid AND up.is_active = true AND LOWER(up.role) IN ('admin', 'super_admin')
    )
  ) INTO v_allowed;

  IF NOT COALESCE(v_allowed, false) THEN
    RAISE EXCEPTION 'Permission denied: import shipment management permission required';
  END IF;

  RETURN v_uid;
END;
$$;

REVOKE ALL ON FUNCTION public._assert_can_manage_import_shipments() FROM PUBLIC, anon, authenticated;

-- 3. Atomic planned container creation
-- p_items JSONB array elements:
--   { product_id, product_source_id?, shipped_qty?, uom?, purchase_order_id?, purchase_order_item_id?, notes? }
-- p_requirements JSONB array elements (optional explicit initial requirements):
--   { document_type, document_scope?, approval_workflow?, original_required?, shipment_item_index? }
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
  v_idx int := 0;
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
BEGIN
  IF COALESCE(BTRIM(p_shipment_number), '') = '' THEN
    RAISE EXCEPTION 'Container / shipment name is required';
  END IF;

  INSERT INTO public.import_shipments (
    shipment_number,
    status,
    transport_mode,
    origin_country,
    dispatch_country,
    port_of_discharge,
    etd,
    eta,
    notes,
    regulatory_status,
    ski_status,
    created_by,
    updated_by
  ) VALUES (
    BTRIM(p_shipment_number),
    'pending_docs',
    'sea',
    NULLIF(BTRIM(p_origin_country), ''),
    NULLIF(BTRIM(p_origin_country), ''),
    NULLIF(BTRIM(p_port_of_discharge), ''),
    p_etd,
    p_eta,
    NULLIF(BTRIM(p_notes), ''),
    'pending',
    'not_started',
    v_uid,
    v_uid
  )
  RETURNING id INTO v_shipment_id;

  -- Insert shipment items from master products
  FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb))
  LOOP
    v_idx := v_idx + 1;
    v_product_id := NULLIF(v_item->>'product_id', '')::uuid;
    v_product_source_id := NULLIF(v_item->>'product_source_id', '')::uuid;

    IF v_product_id IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO public.import_shipment_items (
      shipment_id,
      product_id,
      product_source_id,
      purchase_order_id,
      purchase_order_item_id,
      shipped_qty,
      uom,
      notes
    ) VALUES (
      v_shipment_id,
      v_product_id,
      v_product_source_id,
      NULLIF(v_item->>'purchase_order_id', '')::uuid,
      NULLIF(v_item->>'purchase_order_item_id', '')::uuid,
      NULLIF(v_item->>'shipped_qty', '')::numeric,
      COALESCE(NULLIF(BTRIM(v_item->>'uom'), ''), 'kg'),
      NULLIF(BTRIM(v_item->>'notes'), '')
    )
    RETURNING id INTO v_item_id;

    v_item_ids := array_append(v_item_ids, v_item_id);

    -- Auto-derive requirements from approved regulatory rules matching this product/origin
    FOR v_rule IN
      SELECT r.id AS rule_id, r.document_type, r.requirement_status, r.requirement_source,
             r.inheritance_layer, r.source_reference, r.document_scope, r.original_required
      FROM public.import_regulatory_rules r
      WHERE r.verification_status = 'approved'
        AND r.requirement_status IN ('required', 'conditional', 'alternative')
        AND (
          (r.origin_country IS NOT NULL AND LOWER(r.origin_country) = LOWER(COALESCE(p_origin_country, '')))
          OR EXISTS (
            SELECT 1 FROM public.import_regulatory_profiles p
            WHERE p.id = r.profile_id
              AND p.is_active = true
              AND p.product_id = v_product_id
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
          shipment_id,
          shipment_item_id,
          rule_id,
          document_type,
          effective_status,
          requirement_source,
          inherited_from,
          source_reference,
          document_scope,
          original_required,
          fulfillment_status,
          approval_workflow
        ) VALUES (
          v_shipment_id,
          CASE WHEN v_rule.document_scope = 'shipment' THEN NULL ELSE v_item_id END,
          v_rule.rule_id,
          v_rule.document_type,
          v_rule.requirement_status,
          v_rule.requirement_source,
          v_rule.inheritance_layer,
          v_rule.source_reference,
          COALESCE(v_rule.document_scope, 'product'),
          COALESCE(v_rule.original_required, false),
          'pending',
          CASE WHEN v_rule.document_type IN ('FINAL BL', 'DRAFT BL', 'COMMERCIAL INVOICE', 'PACKING LIST', 'FORM A1', 'FORM E', 'COO')
            THEN 'draft_controlled' ELSE 'standard' END
        );
        v_req_count := v_req_count + 1;
      END IF;
    END LOOP;
  END LOOP;

  -- Insert any explicit requirements selected in the New Planned Container modal
  FOR v_req IN SELECT * FROM jsonb_array_elements(COALESCE(p_requirements, '[]'::jsonb))
  LOOP
    v_doc_type := UPPER(BTRIM(COALESCE(v_req->>'document_type', '')));
    IF v_doc_type = '' THEN
      CONTINUE;
    END IF;
    v_scope := COALESCE(NULLIF(v_req->>'document_scope', ''), 'shipment');
    v_workflow := CASE WHEN v_req->>'approval_workflow' = 'draft_controlled' THEN 'draft_controlled' ELSE 'standard' END;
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
        shipment_id,
        shipment_item_id,
        document_type,
        effective_status,
        requirement_source,
        inherited_from,
        document_scope,
        original_required,
        fulfillment_status,
        approval_workflow
      ) VALUES (
        v_shipment_id,
        v_target_item_id,
        v_doc_type,
        'required',
        'internal_sop',
        'shipment_override',
        v_scope,
        COALESCE((v_req->>'original_required')::boolean, false),
        'pending',
        v_workflow
      );
      v_req_count := v_req_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'shipment_id', v_shipment_id,
    'shipment_number', BTRIM(p_shipment_number),
    'items_created', COALESCE(array_length(v_item_ids, 1), 0),
    'requirements_created', v_req_count
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_planned_import_container(text, text, text, date, date, text, jsonb, jsonb) TO authenticated;

-- 4. Version-pinned approval RPC (never approves when requirement_id or version_id is NULL)
CREATE OR REPLACE FUNCTION public.approve_requirement_document(
  p_requirement_id uuid,
  p_document_version_id uuid,
  p_stage text DEFAULT 'final'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := public._assert_can_manage_import_shipments();
  v_req public.import_shipment_requirements%ROWTYPE;
  v_doc_id uuid;
  v_re_review_count int := 0;
  v_dependents text[];
BEGIN
  IF p_requirement_id IS NULL THEN
    RAISE EXCEPTION 'Cannot approve: requirement_id is required';
  END IF;
  IF p_document_version_id IS NULL THEN
    RAISE EXCEPTION 'Cannot approve: document_version_id is required';
  END IF;

  SELECT * INTO v_req
  FROM public.import_shipment_requirements
  WHERE id = p_requirement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requirement not found: %', p_requirement_id;
  END IF;

  SELECT document_id INTO v_doc_id
  FROM public.universal_document_versions
  WHERE id = p_document_version_id;

  IF v_doc_id IS NULL THEN
    RAISE EXCEPTION 'Document version not found: %', p_document_version_id;
  END IF;

  -- Ensure link exists idempotently
  IF NOT EXISTS (
    SELECT 1 FROM public.import_requirement_document_links
    WHERE requirement_id = p_requirement_id
      AND universal_document_version_id = p_document_version_id
  ) THEN
    INSERT INTO public.import_requirement_document_links (
      requirement_id,
      universal_document_id,
      universal_document_version_id,
      link_role,
      linked_by
    ) VALUES (
      p_requirement_id,
      v_doc_id,
      p_document_version_id,
      'primary',
      v_uid
    );
  END IF;

  IF LOWER(COALESCE(p_stage, 'final')) = 'draft' THEN
    UPDATE public.import_shipment_requirements
    SET fulfillment_status = 'received',
        draft_approved_version_id = p_document_version_id,
        correction_note = NULL,
        verified_by = v_uid,
        verified_at = now()
    WHERE id = p_requirement_id;
  ELSE
    UPDATE public.import_shipment_requirements
    SET fulfillment_status = 'verified',
        approved_version_id = p_document_version_id,
        correction_note = NULL,
        verified_by = v_uid,
        verified_at = now()
    WHERE id = p_requirement_id;

    -- Mark already-verified dependent documents for re-review when source changes
    v_dependents := CASE UPPER(v_req.document_type)
      WHEN 'FINAL BL' THEN ARRAY['FORM A1', 'FORM E', 'COO']
      WHEN 'DRAFT BL' THEN ARRAY['FORM A1', 'FORM E', 'COO']
      WHEN 'COMMERCIAL INVOICE' THEN ARRAY['FORM A1', 'FORM E', 'COO', 'PACKING LIST']
      WHEN 'PACKING LIST' THEN ARRAY['FORM A1', 'FORM E', 'COO']
      ELSE ARRAY[]::text[]
    END;

    IF array_length(v_dependents, 1) > 0 THEN
      UPDATE public.import_shipment_requirements
      SET fulfillment_status = 'received',
          correction_note = format('Re-review required: %s updated to a new verified version.', v_req.document_type)
      WHERE shipment_id = v_req.shipment_id
        AND UPPER(document_type) = ANY(v_dependents)
        AND fulfillment_status = 'verified'
        AND id <> p_requirement_id;
      GET DIAGNOSTICS v_re_review_count = ROW_COUNT;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'requirement_id', p_requirement_id,
    'document_version_id', p_document_version_id,
    'stage', LOWER(COALESCE(p_stage, 'final')),
    'dependent_re_review_count', v_re_review_count
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.approve_requirement_document(uuid, uuid, text) TO authenticated;

-- 5. Request correction RPC (requires non-empty reason)
CREATE OR REPLACE FUNCTION public.request_requirement_correction(
  p_requirement_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := public._assert_can_manage_import_shipments();
BEGIN
  IF p_requirement_id IS NULL THEN
    RAISE EXCEPTION 'requirement_id is required';
  END IF;
  IF COALESCE(BTRIM(p_reason), '') = '' THEN
    RAISE EXCEPTION 'Correction reason is required';
  END IF;

  UPDATE public.import_shipment_requirements
  SET fulfillment_status = 'rejected',
      correction_note = BTRIM(p_reason),
      verified_by = v_uid,
      verified_at = now()
  WHERE id = p_requirement_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requirement not found: %', p_requirement_id;
  END IF;

  RETURN jsonb_build_object(
    'requirement_id', p_requirement_id,
    'fulfillment_status', 'rejected',
    'correction_note', BTRIM(p_reason)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.request_requirement_correction(uuid, text) TO authenticated;

-- 6. Assign an existing email attachment extraction to a real requirement (never auto-approves!)
CREATE OR REPLACE FUNCTION public.assign_extraction_to_requirement(
  p_extraction_id uuid,
  p_requirement_id uuid,
  p_link_role text DEFAULT 'primary'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := public._assert_can_manage_import_shipments();
  v_ext public.import_attachment_extractions%ROWTYPE;
  v_req public.import_shipment_requirements%ROWTYPE;
  v_role text := CASE WHEN p_link_role IN ('primary', 'supporting', 'alternative') THEN p_link_role ELSE 'primary' END;
BEGIN
  IF p_extraction_id IS NULL OR p_requirement_id IS NULL THEN
    RAISE EXCEPTION 'extraction_id and requirement_id are required';
  END IF;

  SELECT * INTO v_ext FROM public.import_attachment_extractions WHERE id = p_extraction_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Extraction not found: %', p_extraction_id;
  END IF;
  IF v_ext.universal_document_id IS NULL THEN
    RAISE EXCEPTION 'Extraction has no Universal Document Bank record yet';
  END IF;

  SELECT * INTO v_req FROM public.import_shipment_requirements WHERE id = p_requirement_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requirement not found: %', p_requirement_id;
  END IF;

  -- Link to requirement (idempotent)
  IF NOT EXISTS (
    SELECT 1 FROM public.import_requirement_document_links
    WHERE requirement_id = p_requirement_id
      AND universal_document_id = v_ext.universal_document_id
      AND COALESCE(universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid) =
          COALESCE(v_ext.universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid)
  ) THEN
    INSERT INTO public.import_requirement_document_links (
      requirement_id,
      universal_document_id,
      universal_document_version_id,
      link_role,
      linked_by
    ) VALUES (
      p_requirement_id,
      v_ext.universal_document_id,
      v_ext.universal_document_version_id,
      v_role,
      v_uid
    );
  END IF;

  -- Ensure Universal Document Link exists for the shipment (idempotent)
  IF NOT EXISTS (
    SELECT 1 FROM public.universal_document_links
    WHERE document_id = v_ext.universal_document_id
      AND entity_type = 'import_shipment'
      AND entity_id = v_req.shipment_id
  ) THEN
    INSERT INTO public.universal_document_links (
      document_id,
      document_version_id,
      entity_type,
      entity_id,
      is_primary
    ) VALUES (
      v_ext.universal_document_id,
      v_ext.universal_document_version_id,
      'import_shipment',
      v_req.shipment_id,
      (v_role = 'primary')
    );
  END IF;

  -- Move requirement to received (awaiting human review — NEVER auto-approve!)
  IF v_req.fulfillment_status IN ('pending', 'requested', 'rejected') THEN
    UPDATE public.import_shipment_requirements
    SET fulfillment_status = 'received',
        correction_note = NULL
    WHERE id = p_requirement_id;
  END IF;

  -- Mark extraction as verified/triaged
  UPDATE public.import_attachment_extractions
  SET extraction_status = 'verified'
  WHERE id = p_extraction_id
    AND extraction_status = 'pending_review';

  RETURN jsonb_build_object(
    'extraction_id', p_extraction_id,
    'requirement_id', p_requirement_id,
    'shipment_id', v_req.shipment_id,
    'universal_document_id', v_ext.universal_document_id,
    'fulfillment_status', 'received'
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.assign_extraction_to_requirement(uuid, uuid, text) TO authenticated;
