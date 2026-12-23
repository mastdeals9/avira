-- =============================================================================
-- AVIRA ERP — Link Verified Corn Starch BP (PROD-0008) Shipment Items
-- Idempotent migration. Links ONLY 100% verified existing ERP product/source
-- records from import_shipments.notes; does NOT invent mappings for Rasino
-- Herbs (PROD-0007 is Ammonium Chloride USP) or Lactose Monohydrate (Maybi).
-- =============================================================================

INSERT INTO public.import_shipment_items (
  shipment_id,
  product_id,
  product_source_id,
  shipped_qty,
  uom,
  notes
)
SELECT
  s.id,
  '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9'::uuid, -- PROD-0008 Corn Starch BP
  '8ee8c4a7-49fb-4680-82ce-281ff2c9aa03'::uuid, -- EVEREST (BP)
  28300,
  'kg',
  'Batch EX/PG/26-27/M056 · Invoice E0000290/2627 · Container INLU4104105'
FROM public.import_shipments s
WHERE s.shipment_number = 'SHP-26-EVEREST'
  AND NOT EXISTS (
    SELECT 1 FROM public.import_shipment_items existing
     WHERE existing.shipment_id = s.id
       AND existing.product_id = '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9'::uuid
       AND existing.product_source_id = '8ee8c4a7-49fb-4680-82ce-281ff2c9aa03'::uuid
  );

INSERT INTO public.import_shipment_items (
  shipment_id,
  product_id,
  product_source_id,
  shipped_qty,
  uom,
  notes
)
SELECT
  s.id,
  '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9'::uuid, -- PROD-0008 Corn Starch BP
  'd3eb21c0-d92b-43b4-be2d-140fb89e3e5d'::uuid, -- UNIVERSAL STARCH-CHEM ALLIED LTD (BP)
  24000,
  'kg',
  'Planned batches J903/J904/J908 (Rasino Herbs 4,000 kg unmapped — confirm product record)'
FROM public.import_shipments s
WHERE s.shipment_number = 'SHP-26-UNIVERSAL'
  AND NOT EXISTS (
    SELECT 1 FROM public.import_shipment_items existing
     WHERE existing.shipment_id = s.id
       AND existing.product_id = '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9'::uuid
       AND existing.product_source_id = 'd3eb21c0-d92b-43b4-be2d-140fb89e3e5d'::uuid
  );
