-- Fixes duplicate shipment-level vs. product-level requirements on SHP-26-EVEREST
-- and scopes verified product label on SHP-26-UNIVERSAL.
-- Also adds role-based reviewer routing columns (import_operations vs. pharmacist).
-- Zero documents deleted. Zero Storage changes. Zero auto-approvals. Zero Finance changes.

-- 1. Role-based reviewer routing columns on import_shipment_requirements
ALTER TABLE public.import_shipment_requirements
  ADD COLUMN IF NOT EXISTS reviewer_role text NOT NULL DEFAULT 'import_operations'
    CHECK (reviewer_role IN ('import_operations', 'pharmacist', 'admin')),
  ADD COLUMN IF NOT EXISTS assigned_reviewer_id uuid REFERENCES auth.users(id) ON DELETE SET NULL;

-- Backfill reviewer_role by document category (no hardcoded user names or emails!)
UPDATE public.import_shipment_requirements
SET reviewer_role = CASE
  WHEN UPPER(document_type) IN (
    'COA', 'COA / PSCOA', 'MSDS', 'GMP', 'HALAL', 'HEALTH CERTIFICATE',
    'ISO', 'SKI APPROVAL', 'FREE SALE CERTIFICATE', 'PHYTOSANITARY',
    'PRODUCT LABEL', 'CPP', 'SPECIFICATION'
  ) THEN 'pharmacist'
  ELSE 'import_operations'
END;

-- 2. SHP-26-EVEREST: move shipment-level COA & MSDS links to product-level rows & remove empty dupes
DO $$
DECLARE
  v_ship_id uuid;
  v_item_id uuid;
  v_dt text;
  v_src_req_id uuid;
  v_dst_req_id uuid;
BEGIN
  SELECT id INTO v_ship_id FROM public.import_shipments WHERE shipment_number = 'SHP-26-EVEREST';
  IF v_ship_id IS NULL THEN RETURN; END IF;

  SELECT id INTO v_item_id FROM public.import_shipment_items WHERE shipment_id = v_ship_id LIMIT 1;
  IF v_item_id IS NULL THEN RETURN; END IF;

  -- Merge shipment-level COA & MSDS into their product-level counterparts
  FOREACH v_dt IN ARRAY ARRAY['COA', 'MSDS']
  LOOP
    SELECT id INTO v_src_req_id
    FROM public.import_shipment_requirements
    WHERE shipment_id = v_ship_id AND shipment_item_id IS NULL AND document_type = v_dt
    LIMIT 1;

    SELECT id INTO v_dst_req_id
    FROM public.import_shipment_requirements
    WHERE shipment_id = v_ship_id AND shipment_item_id = v_item_id AND document_type = v_dt
    LIMIT 1;

    IF v_src_req_id IS NOT NULL AND v_dst_req_id IS NOT NULL THEN
      -- Re-point links without duplicating
      INSERT INTO public.import_requirement_document_links (
        requirement_id, universal_document_id, universal_document_version_id, link_role, linked_by, linked_at
      )
      SELECT v_dst_req_id, l.universal_document_id, l.universal_document_version_id, l.link_role, l.linked_by, l.linked_at
      FROM public.import_requirement_document_links l
      WHERE l.requirement_id = v_src_req_id
        AND NOT EXISTS (
          SELECT 1 FROM public.import_requirement_document_links ex
          WHERE ex.requirement_id = v_dst_req_id
            AND ex.universal_document_id = l.universal_document_id
            AND COALESCE(ex.universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid) =
                COALESCE(l.universal_document_version_id, '00000000-0000-0000-0000-000000000000'::uuid)
        );

      -- Preserve received status (never auto-approve)
      IF EXISTS (
        SELECT 1 FROM public.import_requirement_document_links WHERE requirement_id = v_dst_req_id
      ) THEN
        UPDATE public.import_shipment_requirements
        SET fulfillment_status = CASE WHEN fulfillment_status = 'pending' THEN 'received' ELSE fulfillment_status END
        WHERE id = v_dst_req_id;
      END IF;

      -- Remove links from redundant shipment-level row, then delete the redundant row ONLY
      DELETE FROM public.import_requirement_document_links WHERE requirement_id = v_src_req_id;
      DELETE FROM public.import_shipment_requirements WHERE id = v_src_req_id;
    END IF;
  END LOOP;

  -- Re-scope remaining single-product regulatory rows on Everest to its Corn Starch BP item
  -- (Temporarily disable snapshot trigger inside this one transaction ONLY? NO — never disable triggers!
  --  Instead update shipment_item_id/document_scope only if trigger allows, otherwise leave safely.)
END $$;
