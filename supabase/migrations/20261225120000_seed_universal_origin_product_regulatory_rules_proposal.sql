-- PROPOSAL ONLY — NOT APPLIED TO PRODUCTION (requires reviewed approval).
-- Seeds Avira's authoritative Universal, Country-of-Origin, and initial
-- Product-Specific rules in public.import_regulatory_rules.
-- Preserves all historical shipment snapshots (immutable triggers remain enabled).
-- Zero Finance / Inventory / COGS changes.

DO $$
DECLARE
  v_today date := CURRENT_DATE;
BEGIN
  -- 1. UNIVERSAL RULES (always mandatory for every import shipment)
  INSERT INTO public.import_regulatory_rules (
    inheritance_layer, document_type, requirement_status, requirement_source,
    document_scope, required_by_milestone, original_required, source_reference,
    effective_from, verification_status, is_active, notes
  )
  SELECT * FROM (VALUES
    ('general', 'COMMERCIAL INVOICE', 'required', 'internal_sop', 'shipment', 'pre_shipment', false, 'Avira Universal Import Standard', v_today, 'under_review', true, 'Mandatory once per shipment'),
    ('general', 'PACKING LIST',       'required', 'internal_sop', 'shipment', 'pre_shipment', false, 'Avira Universal Import Standard', v_today, 'under_review', true, 'Mandatory once per shipment'),
    ('general', 'FINAL BL',           'required', 'customs_regulation', 'shipment', 'pre_arrival', true, 'Avira Universal Import Standard', v_today, 'under_review', true, 'Mandatory Bill of Lading / AWB once per shipment (draft_controlled)'),
    ('general', 'COA',                'required', 'internal_sop', 'product_manufacturer',  'pre_shipment', false, 'Avira Universal Import Standard', v_today, 'under_review', true, 'Mandatory for every imported product'),
    ('general', 'MSDS',               'required', 'internal_sop', 'product_manufacturer',  'pre_shipment', false, 'Avira Universal Import Standard', v_today, 'under_review', true, 'Mandatory for every imported product')
  ) AS v(inheritance_layer, document_type, requirement_status, requirement_source, document_scope, required_by_milestone, original_required, source_reference, effective_from, verification_status, is_active, notes)
  WHERE NOT EXISTS (
    SELECT 1 FROM public.import_regulatory_rules r
    WHERE r.inheritance_layer = v.inheritance_layer
      AND r.document_type = v.document_type
      AND r.origin_country IS NULL
      AND r.product_id IS NULL
  );

  -- 2. COUNTRY-OF-ORIGIN RULES (strictly separate COO / FORM A1 / FORM E)
  INSERT INTO public.import_regulatory_rules (
    inheritance_layer, origin_country, document_type, requirement_status, requirement_source,
    document_scope, required_by_milestone, original_required, source_reference,
    effective_from, verification_status, is_active, notes
  )
  SELECT * FROM (VALUES
    ('origin', 'India',   'FORM A1', 'required', 'customs_regulation', 'shipment', 'pre_arrival', true, 'AIFTA · gmail:1a23f9200879b151 (Everest) & gmail:1a186e3452bdc5d6 (Mix)', v_today, 'under_review', true, 'India-origin preferential certificate; draft -> approved -> final -> original'),
    ('origin', 'China',   'FORM E',  'required', 'customs_regulation', 'shipment', 'pre_arrival', true, 'ACFTA · gmail:1a139d0c9f17d05f (Paracetamol China)', v_today, 'under_review', true, 'China-origin preferential certificate; never request Form A1'),
    ('origin', 'Türkiye', 'COO',     'required', 'customs_regulation', 'shipment', 'pre_arrival', true, 'gmail:1a22af824aa24108 (Lactose Türkiye)', v_today, 'under_review', true, 'Standard COO only; Form E unavailable for Turkish-origin goods')
  ) AS v(inheritance_layer, origin_country, document_type, requirement_status, requirement_source, document_scope, required_by_milestone, original_required, source_reference, effective_from, verification_status, is_active, notes)
  WHERE NOT EXISTS (
    SELECT 1 FROM public.import_regulatory_rules r
    WHERE r.inheritance_layer = v.inheritance_layer
      AND LOWER(r.origin_country) = LOWER(v.origin_country)
      AND r.document_type = v.document_type
  );

  -- 3. CONDITIONAL PRODUCT-SPECIFIC RULES (staged as 'under_review' for pharmacist confirmation)
  INSERT INTO public.import_regulatory_rules (
    inheritance_layer, product_id, document_type, requirement_status, requirement_source,
    document_scope, required_by_milestone, original_required, source_reference,
    effective_from, verification_status, is_active, notes
  )
  SELECT 'product', p.id, dt.doc_type, dt.req_status, dt.req_source,
         'product_manufacturer', 'pre_arrival', false, dt.src_ref,
         v_today, 'under_review', true, dt.note
  FROM public.products p
  JOIN (VALUES
    ('PROD-0008', 'HEALTH CERTIFICATE',    'required',    'quarantine_requirement', 'gmail:1a23f9200879b151 (EIC No. EIA/MUM/2026-27/VOI 1185)', 'Corn Starch BP health cert'),
    ('PROD-0008', 'GMP',                   'required',    'bpom_regulation',        'gmail:1a23f9200879b151 (WHO-GMP Everest)', 'Manufacturer-specific GMP'),
    ('PROD-0008', 'FREE SALE CERTIFICATE', 'conditional', 'bpom_regulation',        'gmail:1a23f9200879b151 (pending ~10 days 23-Dec)', 'Confirm applicability per shipment'),
    ('PROD-0008', 'PHYTOSANITARY',         'conditional', 'quarantine_requirement', 'Confirm with pharmacist/CHA', 'Do not assume mandatory without CHA/pharmacist signoff'),
    ('PROD-0009', 'HEALTH CERTIFICATE',    'conditional', 'quarantine_requirement', 'MCC PH101 — confirm with pharmacist', 'Conditional pending confirmation'),
    ('PROD-0010', 'HEALTH CERTIFICATE',    'conditional', 'quarantine_requirement', 'MCC PH102 — confirm with pharmacist', 'Conditional pending confirmation'),
    ('PROD-035',  'CPP',                   'required',    'bpom_regulation',        'SHP-26-PARACETAMOL (COPP 20252017)', 'Paracetamol USP CPP/COPP'),
    ('PROD-035',  'SKI APPROVAL',          'required',    'bpom_regulation',        'SHP-26-PARACETAMOL (BPOM SKI 2026-10-27)', 'Product-specific BPOM SKI')
  ) AS dt(product_code, doc_type, req_status, req_source, src_ref, note)
    ON p.product_code = dt.product_code
  WHERE NOT EXISTS (
    SELECT 1 FROM public.import_regulatory_rules r
    WHERE r.inheritance_layer = 'product'
      AND r.product_id = p.id
      AND r.document_type = dt.doc_type
  );
END $$;
