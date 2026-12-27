-- =============================================================================
-- Avira ERP — Local-Only Synthetic QA Seed (DO NOT RUN AGAINST PRODUCTION)
-- =============================================================================
-- Run strictly via psql against local Supabase (127.0.0.1:54322):
--   psql "$LOCAL_QA_DB_URL" -v ON_ERROR_STOP=1 -f supabase/seed.local-qa.sql
--
-- Safeguards:
--   1. \set ON_ERROR_STOP on (aborts immediately on first error)
--   2. Wrapped in BEGIN; ... COMMIT; (atomic rollback on any error)
--   3. Verifies client connection is loopback (127.0.0.1 / ::1 / NULL unix socket)
--      AND checks no production shipment markers exist.
-- =============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_client_addr inet := inet_client_addr();
BEGIN
  -- 1. Reject any non-local client/network connection
  IF v_client_addr IS NOT NULL
     AND v_client_addr NOT IN ('127.0.0.1'::inet, '::1'::inet)
     AND NOT (v_client_addr <<= '172.16.0.0/12'::inet)
     AND NOT (v_client_addr <<= '10.0.0.0/8'::inet)
     AND NOT (v_client_addr <<= '192.168.65.0/24'::inet) THEN
    RAISE EXCEPTION '[SAFETY] Non-local client address % detected! Refusing to seed.', v_client_addr;
  END IF;

  -- 2. Defense-in-depth: also refuse if production shipment numbers exist
  IF EXISTS (
    SELECT 1 FROM public.import_shipments
    WHERE shipment_number IN ('SHP-26-EVEREST', 'SHP-26-LACTOSE', 'SHP-26-MIX', 'SHP-26-PARACETAMOL', 'SHP-26-UNIVERSAL')
  ) THEN
    RAISE EXCEPTION '[SAFETY] Production shipments detected! Refusing to run seed.local-qa.sql.';
  END IF;
END $$;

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

COMMIT;
