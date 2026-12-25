-- Reconciliation migration:
-- 1. Create Lactose Monohydrate Product Master & manufacturer source (MALKARA BİRLİK SÜT VE SÜT MAMULLERİ A.Ş., Türkiye)
--    from verified SHP-26-LACTOSE COA.pdf (URT-FR.18 Rev.17) and COO draft.pdf (20,000 kg, HS 1702110000).
--    Link SHP-26-LACTOSE item and move shipment-level COA/MSDS requirements to product_manufacturer scope.
-- 2. Re-point SHP-26-UNIVERSAL unscoped COA / PSCOA links to Ammonium Chloride BP and USP product_manufacturer COA requirements
--    and remove the empty redundant shipment-level COA / PSCOA requirement.
-- 3. Link SHP-26-MIX Ibuprofen BP COA & MSDS (already present in Mix shipment, batch 400/26/0274).
--    Record factual verification notes on the remaining 5 Mix COA/MSDS requirements referencing existing 2025-12-31 Product Master docs.

DO $$
DECLARE
  v_lactose_shipment_id uuid;
  v_lactose_product_id uuid;
  v_lactose_source_id uuid;
  v_lactose_item_id uuid;
  v_old_req record;
  v_new_req_id uuid;
  v_mfg_name text := 'MALKARA BİRLİK SÜT VE SÜT MAMULLERİ A.Ş.';
BEGIN
  -- Use service_role context for controlled reconciliation updates
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 1. LACTOSE MONOHYDRATE (SHP-26-LACTOSE)
  SELECT id INTO v_lactose_shipment_id
  FROM public.import_shipments
  WHERE shipment_number = 'SHP-26-LACTOSE'
  LIMIT 1;

  IF v_lactose_shipment_id IS NOT NULL THEN
    SELECT id INTO v_lactose_product_id
    FROM public.products
    WHERE lower(trim(product_name)) = 'lactose monohydrate'
    LIMIT 1;

    IF v_lactose_product_id IS NULL THEN
      INSERT INTO public.products (
        product_name, product_code, hsn_code, category, unit, default_supplier, description, is_active
      ) VALUES (
        'Lactose Monohydrate',
        'PROD-040',
        '1702110000',
        'excipient',
        'kg',
        v_mfg_name,
        'Pharmaceutical raw material. Created from verified SHP-26-LACTOSE COA.pdf (URT-FR.18 Rev.17) and COO draft.pdf (HS 1702110000).',
        true
      )
      RETURNING id INTO v_lactose_product_id;
    END IF;

    SELECT id INTO v_lactose_source_id
    FROM public.product_sources
    WHERE product_id = v_lactose_product_id
      AND lower(trim(supplier_name)) = lower(trim(v_mfg_name))
    LIMIT 1;

    IF v_lactose_source_id IS NULL THEN
      INSERT INTO public.product_sources (
        product_id, supplier_name, country, remarks
      ) VALUES (
        v_lactose_product_id,
        v_mfg_name,
        'Türkiye',
        'Verified from SHP-26-LACTOSE COA.pdf (URT-FR.18 Rev.17) and COO draft.pdf. Address: Seyhli Mah. Kaynarca Cad. No:3 Pendik 34906 Istanbul, Türkiye.'
      )
      RETURNING id INTO v_lactose_source_id;
    END IF;

    SELECT id INTO v_lactose_item_id
    FROM public.import_shipment_items
    WHERE shipment_id = v_lactose_shipment_id
      AND product_id = v_lactose_product_id
    LIMIT 1;

    IF v_lactose_item_id IS NULL THEN
      INSERT INTO public.import_shipment_items (
        shipment_id, product_id, product_source_id, shipped_qty, received_qty, uom, notes
      ) VALUES (
        v_lactose_shipment_id,
        v_lactose_product_id,
        v_lactose_source_id,
        20000,
        0,
        'kg',
        'Quantity 20,000 kg verified from COA.pdf and COO draft.pdf (HS 1702110000). Received qty remains 0 until GRN inward.'
      )
      RETURNING id INTO v_lactose_item_id;
    END IF;

    -- Move SHP-26-LACTOSE COA & MSDS requirements to product_manufacturer scope by creating new snapshot rows,
    -- re-pointing document links, and removing the now-empty shipment-level rows (preserves immutable snapshot trigger).
    FOR v_old_req IN
      SELECT * FROM public.import_shipment_requirements
      WHERE shipment_id = v_lactose_shipment_id
        AND id IN ('33450b9d-aea9-4161-b593-68ce1b382dff', '821ac242-6bf9-4703-88fd-36e9007cc828')
        AND shipment_item_id IS NULL
    LOOP
      SELECT id INTO v_new_req_id
      FROM public.import_shipment_requirements
      WHERE shipment_id = v_lactose_shipment_id
        AND shipment_item_id = v_lactose_item_id
        AND document_type = v_old_req.document_type
      LIMIT 1;

      IF v_new_req_id IS NULL THEN
        INSERT INTO public.import_shipment_requirements (
          shipment_id, shipment_item_id, rule_id, document_type, effective_status,
          requirement_source, inherited_from, source_reference, document_scope,
          required_by_milestone, original_required, fulfillment_status,
          approval_workflow, correction_note, reviewer_role
        ) VALUES (
          v_lactose_shipment_id, v_lactose_item_id, v_old_req.rule_id, v_old_req.document_type, v_old_req.effective_status,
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
    END LOOP;

    -- Enrich existing Lactose COA/MSDS document links with product_id & product_source_id
    UPDATE public.universal_document_links l
    SET product_id = COALESCE(l.product_id, v_lactose_product_id),
        product_source_id = COALESCE(l.product_source_id, v_lactose_source_id)
    FROM public.universal_documents d
    WHERE l.document_id = d.id
      AND l.entity_id = v_lactose_shipment_id
      AND d.document_type IN ('COA', 'MSDS');
  END IF;

  -- 2. UNIVERSAL (SHP-26-UNIVERSAL): move unscoped COA / PSCOA links to product_manufacturer COA requirements
  -- Ammonium Chloride BP: 11.12.26  anzen  exports.pdf
  UPDATE public.import_requirement_document_links
  SET requirement_id = '3c8dd8c1-ae55-4532-ab2b-c889ca28474f'
  WHERE id = 'a771ac1d-055e-4baf-8aed-871d058abe7a'
    AND requirement_id = 'a6ddb7a4-b5ea-4237-b62f-21990dfb3903'
    AND NOT EXISTS (
      SELECT 1 FROM public.import_requirement_document_links x
      WHERE x.requirement_id = '3c8dd8c1-ae55-4532-ab2b-c889ca28474f'
        AND x.universal_document_id = 'bedea6aa-aadd-4208-882b-0ca7435492a8'
    );

  -- Ammonium Chloride USP: Anzen exp.pdf
  UPDATE public.import_requirement_document_links
  SET requirement_id = 'd8e7b485-98ba-4d8b-90a3-3425a302f852'
  WHERE id = '475ba681-71ac-4ee5-ae58-04d5cc10799e'
    AND requirement_id = 'a6ddb7a4-b5ea-4237-b62f-21990dfb3903'
    AND NOT EXISTS (
      SELECT 1 FROM public.import_requirement_document_links x
      WHERE x.requirement_id = 'd8e7b485-98ba-4d8b-90a3-3425a302f852'
        AND x.universal_document_id = '863c2d18-e0c4-4cbc-a4f1-f9052f4daedd'
    );

  UPDATE public.import_shipment_requirements
  SET fulfillment_status = 'received'
  WHERE id IN ('3c8dd8c1-ae55-4532-ab2b-c889ca28474f', 'd8e7b485-98ba-4d8b-90a3-3425a302f852')
    AND EXISTS (
      SELECT 1 FROM public.import_requirement_document_links rl
      WHERE rl.requirement_id = import_shipment_requirements.id
    );

  -- Remove now-empty redundant unscoped COA / PSCOA shipment requirement
  DELETE FROM public.import_shipment_requirements
  WHERE id = 'a6ddb7a4-b5ea-4237-b62f-21990dfb3903'
    AND NOT EXISTS (
      SELECT 1 FROM public.import_requirement_document_links rl
      WHERE rl.requirement_id = 'a6ddb7a4-b5ea-4237-b62f-21990dfb3903'
    );

  -- 3. MIX (SHP-26-MIX): link verified Ibuprofen BP COA & MSDS (already in Mix shipment, batch 400/26/0274)
  INSERT INTO public.import_requirement_document_links (
    requirement_id, universal_document_id, universal_document_version_id, link_role
  )
  SELECT
    'e212ec6e-d013-4d91-9042-a5b5537bd63d',
    '24f2ec2a-bf05-4475-b9d5-097923adda9c',
    '53f599c5-9ef2-4f9f-ad9d-d248ff3412ef',
    'primary'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.import_requirement_document_links
    WHERE requirement_id = 'e212ec6e-d013-4d91-9042-a5b5537bd63d'
      AND universal_document_id = '24f2ec2a-bf05-4475-b9d5-097923adda9c'
  );

  INSERT INTO public.import_requirement_document_links (
    requirement_id, universal_document_id, universal_document_version_id, link_role
  )
  SELECT
    '0be04d6f-6510-47bf-b260-3e62b334a7d0',
    '02766aaa-b5bb-4b16-8296-31f5062fc13d',
    '0a3baa18-e8b9-4c92-be49-b2b72a0311c6',
    'primary'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.import_requirement_document_links
    WHERE requirement_id = '0be04d6f-6510-47bf-b260-3e62b334a7d0'
      AND universal_document_id = '02766aaa-b5bb-4b16-8296-31f5062fc13d'
  );

  UPDATE public.import_shipment_requirements
  SET fulfillment_status = 'received'
  WHERE id IN ('e212ec6e-d013-4d91-9042-a5b5537bd63d', '0be04d6f-6510-47bf-b260-3e62b334a7d0')
    AND EXISTS (
      SELECT 1 FROM public.import_requirement_document_links rl
      WHERE rl.requirement_id = import_shipment_requirements.id
    );

  -- Record factual verification notes for the remaining 5 Mix items where only 2025-12-31 Product Master docs exist
  UPDATE public.import_shipment_requirements
  SET correction_note = 'No shipment-batch file in SHP-26-MIX storage. Prior Product Master reference exists (2025-12-31): COA DOMPERIDONE (1).pdf (doc 577ecb2a-0150-43ec-8c1d-14d940806bac). Pharmacist to confirm batch match or request current batch COA.'
  WHERE id = '6025a423-0010-4653-a14c-6f2196657dde' AND correction_note IS NULL;

  UPDATE public.import_shipment_requirements
  SET correction_note = 'No shipment-batch file in SHP-26-MIX storage. Prior Product Master reference exists (2025-12-31): DOMPERIDONE  MSDS (1) (1) (1).PDF (doc 1e93618d-a56c-4973-add7-8102b7a9ef37). Pharmacist to confirm reuse.'
  WHERE id = '46a809a4-e0b5-4023-a760-d7f7e8ae4207' AND correction_note IS NULL;

  UPDATE public.import_shipment_requirements
  SET correction_note = 'No shipment-batch file in SHP-26-MIX storage. Prior Product Master reference exists (2025-12-31): COA Lidocaine.pdf (doc a3e222f2-0f11-481a-9a7c-1ea9c701c0e5). Pharmacist to confirm batch match or request current batch COA.'
  WHERE id = '33e8b36d-4345-4b9b-81c7-fc06eb8dcc97' AND correction_note IS NULL;

  UPDATE public.import_shipment_requirements
  SET correction_note = 'No shipment-batch file in SHP-26-MIX storage. Prior Product Master reference exists (2025-12-31): Lidocaine HCL MSDS (1) (1) (1).pdf (doc bea7f4c7-c825-48c0-a131-7373c6e257f1). Pharmacist to confirm reuse.'
  WHERE id = '4f9d0f93-35cd-45d8-997c-4c64e42e88fa' AND correction_note IS NULL;

  UPDATE public.import_shipment_requirements
  SET correction_note = 'No shipment-batch file in SHP-26-MIX storage. Prior Product Master reference exists (2025-12-31): 17 MSDS Sheet MCCP SANCEL.pdf (doc b2dc87aa-8fe1-4e8d-a844-c5706927a9b4). Pharmacist to confirm reuse.'
  WHERE id = 'c6d8922b-f053-40f1-8b49-75fa56d10d26' AND correction_note IS NULL;
END $$;
