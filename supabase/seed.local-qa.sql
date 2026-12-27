-- =============================================================================
-- Avira ERP — Local-Only Synthetic QA Seed (DO NOT RUN AGAINST PRODUCTION)
-- =============================================================================
-- Intended strictly for local Supabase CLI instances (127.0.0.1:54322).
-- Always verify with `node scripts/assert-local-qa-db.mjs` before executing.
-- Creates synthetic QA user profiles and representative import/procurement rows
-- with zero production data and outbound email disabled.
-- =============================================================================

DO $$
BEGIN
  -- Hard safety check: refuse to seed if production shipments exist
  IF EXISTS (
    SELECT 1 FROM public.import_shipments
    WHERE shipment_number IN ('SHP-26-EVEREST', 'SHP-26-LACTOSE', 'SHP-26-MIX', 'SHP-26-PARACETAMOL', 'SHP-26-UNIVERSAL')
  ) THEN
    RAISE EXCEPTION '[SAFETY] Production shipments detected! Refusing to run seed.local-qa.sql against this database.';
  END IF;
END $$;

-- Local synthetic QA users (create matching auth.users via Supabase Admin API or Studio locally)
-- Recommended roles & emails (LOCAL ONLY — never real passwords in repo):
--   qa.admin@local.test       (admin)
--   qa.finance@local.test     (accounts)
--   qa.sales@local.test       (sales)
--   qa.warehouse@local.test   (warehouse)
--   qa.pharmacist@local.test  (manager + import_control.approve_rules override)
--   qa.importops@local.test   (manager + import_control.manage_shipments override)

-- Representative synthetic supplier (idempotent)
INSERT INTO public.suppliers (company_name, country, email)
SELECT 'QA Synthetic Pharma Ltd', 'India', 'qa-supplier@local.test'
WHERE NOT EXISTS (
  SELECT 1 FROM public.suppliers WHERE company_name = 'QA Synthetic Pharma Ltd'
);

-- Representative synthetic products (idempotent)
INSERT INTO public.products (product_name, product_code, hsn_code, category, unit, default_supplier, is_active)
SELECT 'QA Corn Starch BP', 'QA-PROD-001', '11081200', 'excipient', 'kg', 'QA Synthetic Pharma Ltd', true
WHERE NOT EXISTS (
  SELECT 1 FROM public.products WHERE product_code = 'QA-PROD-001'
);

INSERT INTO public.products (product_name, product_code, hsn_code, category, unit, default_supplier, is_active)
SELECT 'QA Lactose Monohydrate', 'QA-PROD-002', '1702110000', 'excipient', 'kg', 'QA Synthetic Pharma Ltd', true
WHERE NOT EXISTS (
  SELECT 1 FROM public.products WHERE product_code = 'QA-PROD-002'
);

-- Representative synthetic import shipments (India FORM A1, China FORM E, Türkiye COO)
INSERT INTO public.import_shipments (shipment_number, status, transport_mode, origin_country, port_of_discharge, notes)
SELECT 'QA-SHP-INDIA', 'pending_docs', 'sea', 'India', 'Jakarta', 'Synthetic QA shipment for Form A1 testing'
WHERE NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE shipment_number = 'QA-SHP-INDIA');

INSERT INTO public.import_shipments (shipment_number, status, transport_mode, origin_country, port_of_discharge, notes)
SELECT 'QA-SHP-CHINA', 'pending_docs', 'sea', 'China', 'Jakarta', 'Synthetic QA shipment for Form E testing'
WHERE NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE shipment_number = 'QA-SHP-CHINA');

INSERT INTO public.import_shipments (shipment_number, status, transport_mode, origin_country, port_of_discharge, notes)
SELECT 'QA-SHP-TURKIYE', 'ski_approved', 'sea', 'Türkiye', 'Jakarta', 'Synthetic QA shipment for COO testing'
WHERE NOT EXISTS (SELECT 1 FROM public.import_shipments WHERE shipment_number = 'QA-SHP-TURKIYE');
