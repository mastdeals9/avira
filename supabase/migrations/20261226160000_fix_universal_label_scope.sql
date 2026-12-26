-- Move SHP-26-UNIVERSAL PRODUCT LABEL (Scan20261211142529.pdf — Ammonium Chloride USP bag label)
-- from shipment scope to product_manufacturer scope for Ammonium Chloride USP item ONLY.
-- Preserves immutable snapshot trigger (INSERT new row -> re-point link -> DELETE empty old row).
-- Zero documents deleted. Zero approvals fabricated.

DO $$
DECLARE
  v_ship_id uuid := '3f05d3d2-848a-4eb5-8c7a-8e37676ff26f';
  v_usp_item_id uuid := '28ab024e-e7eb-4518-836d-fed3a03fd9d8';
  v_old_req record;
  v_new_req_id uuid;
BEGIN
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  SELECT * INTO v_old_req
  FROM public.import_shipment_requirements
  WHERE id = '2682a208-609b-47d8-a89e-5ca8e7faf127'
    AND shipment_id = v_ship_id
    AND shipment_item_id IS NULL
    AND document_type = 'PRODUCT LABEL';

  IF v_old_req.id IS NULL THEN
    RETURN;
  END IF;

  SELECT id INTO v_new_req_id
  FROM public.import_shipment_requirements
  WHERE shipment_id = v_ship_id
    AND shipment_item_id = v_usp_item_id
    AND document_type = 'PRODUCT LABEL'
  LIMIT 1;

  IF v_new_req_id IS NULL THEN
    INSERT INTO public.import_shipment_requirements (
      shipment_id, shipment_item_id, rule_id, document_type, effective_status,
      requirement_source, inherited_from, source_reference, document_scope,
      required_by_milestone, original_required, fulfillment_status,
      approval_workflow, correction_note, reviewer_role
    ) VALUES (
      v_ship_id, v_usp_item_id, v_old_req.rule_id, v_old_req.document_type, v_old_req.effective_status,
      v_old_req.requirement_source, v_old_req.inherited_from, v_old_req.source_reference, 'product_manufacturer',
      v_old_req.required_by_milestone, v_old_req.original_required, v_old_req.fulfillment_status,
      v_old_req.approval_workflow, v_old_req.correction_note, COALESCE(v_old_req.reviewer_role, 'pharmacist')
    )
    RETURNING id INTO v_new_req_id;
  END IF;

  INSERT INTO public.import_requirement_document_links (
    requirement_id, universal_document_id, universal_document_version_id, link_role, linked_by, linked_at
  )
  SELECT v_new_req_id, l.universal_document_id, l.universal_document_version_id, l.link_role, l.linked_by, l.linked_at
  FROM public.import_requirement_document_links l
  WHERE l.requirement_id = v_old_req.id
    AND NOT EXISTS (
      SELECT 1 FROM public.import_requirement_document_links ex
      WHERE ex.requirement_id = v_new_req_id
        AND ex.universal_document_id = l.universal_document_id
        AND COALESCE(ex.universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid) =
            COALESCE(l.universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid)
    );

  DELETE FROM public.import_requirement_document_links WHERE requirement_id = v_old_req.id;
  DELETE FROM public.import_shipment_requirements WHERE id = v_old_req.id;
END $$;
