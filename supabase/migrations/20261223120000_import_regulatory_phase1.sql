-- =============================================================================
-- Phase 1 — Import & Regulatory Control Tower: Regulatory Foundation
-- Branch: feat/import-regulatory-phase1 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
-- =============================================================================

-- 1. Extend existing Universal Document Bank CHECK constraints (no duplicate repo)
ALTER TABLE public.universal_documents
  DROP CONSTRAINT IF EXISTS universal_documents_document_type_check;

ALTER TABLE public.universal_documents
  ADD CONSTRAINT universal_documents_document_type_check
  CHECK (
    document_type = ANY (
      ARRAY[
        'COA'::text,
        'MSDS'::text,
        'GMP'::text,
        'GMP ANNEX'::text,
        'HALAL'::text,
        'ISO'::text,
        'CPP'::text,
        'WRITTEN CONFIRMATION'::text,
        'SPECIFICATION'::text,
        'TDS'::text,
        'DMF'::text,
        'MANUFACTURING LICENCE'::text,
        'PRODUCT CATALOGUE'::text,
        'HEALTH CERTIFICATE'::text,
        'FREE SALE CERTIFICATE'::text,
        'PHYTOSANITARY'::text,
        'COMMERCIAL INVOICE'::text,
        'PACKING LIST'::text,
        'DRAFT BL'::text,
        'FINAL BL'::text,
        'SEA WAYBILL'::text,
        'FORM A1'::text,
        'FORM E'::text,
        'COO'::text,
        'INSURANCE'::text,
        'SKI APPLICATION'::text,
        'SKI APPROVAL'::text,
        'BPOM QUERY'::text,
        'PIB'::text,
        'DELIVERY ORDER'::text,
        'COURIER RECEIPT'::text,
        'DAMAGE REPORT'::text,
        'PURCHASE ORDER'::text,
        'SALES INVOICE'::text,
        'EXPENSE RECEIPT'::text,
        'OTHER TECHNICAL'::text,
        'OTHER'::text
      ]
    )
  );

ALTER TABLE public.universal_documents
  DROP CONSTRAINT IF EXISTS universal_documents_source_module_check;

ALTER TABLE public.universal_documents
  ADD CONSTRAINT universal_documents_source_module_check
  CHECK (
    source_module = ANY (
      ARRAY[
        'products'::text,
        'crm'::text,
        'pricing'::text,
        'sourcing'::text,
        'batches'::text,
        'purchase'::text,
        'sales'::text,
        'finance'::text,
        'import_control'::text,
        'system'::text
      ]
    )
  );

ALTER TABLE public.universal_document_links
  DROP CONSTRAINT IF EXISTS universal_document_links_entity_type_check;

ALTER TABLE public.universal_document_links
  ADD CONSTRAINT universal_document_links_entity_type_check
  CHECK (
    entity_type = ANY (
      ARRAY[
        'product'::text,
        'product_source'::text,
        'batch'::text,
        'crm_inquiry'::text,
        'crm_quote'::text,
        'purchase_order'::text,
        'purchase_invoice'::text,
        'sales_order'::text,
        'sales_invoice'::text,
        'expense'::text,
        'import_shipment'::text,
        'ski_application'::text,
        'import_container'::text,
        'courier_package'::text,
        'other'::text
      ]
    )
  );

-- 2. Product & Manufacturer-Specific Regulatory Profiles
--    Keeps Everest Corn Starch and Universal Corn Starch strictly separate.
CREATE TABLE IF NOT EXISTS public.import_regulatory_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_source_id uuid REFERENCES public.product_sources(id) ON DELETE RESTRICT,
  profile_code text UNIQUE,
  product_category text,
  pharmaceutical_grade text,
  intended_use text NOT NULL DEFAULT 'stock_and_sale',
  manufacturer_name text,
  manufacturing_site text,
  origin_country text NOT NULL,
  dispatch_country text,
  exporter_name text,
  importing_legal_entity text NOT NULL DEFAULT 'PT Shubham Anzen Pharma Jaya',
  hs_code text,
  regulatory_authority text NOT NULL DEFAULT 'BPOM',
  trade_agreement text,
  default_reviewer_role text,
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  review_due_date date,
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_irp_product_source
  ON public.import_regulatory_profiles (product_id, product_source_id);
CREATE INDEX IF NOT EXISTS idx_irp_origin_active
  ON public.import_regulatory_profiles (origin_country, is_active);

-- 3. Layered Configurable Regulatory Requirement Rules
CREATE TABLE IF NOT EXISTS public.import_regulatory_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  inheritance_layer text NOT NULL CHECK (
    inheritance_layer IN (
      'general',
      'category',
      'product',
      'manufacturer_site',
      'origin',
      'shipment_override'
    )
  ),
  profile_id uuid REFERENCES public.import_regulatory_profiles(id) ON DELETE CASCADE,
  product_id uuid REFERENCES public.products(id) ON DELETE CASCADE,
  product_source_id uuid REFERENCES public.product_sources(id) ON DELETE CASCADE,
  product_category text,
  origin_country text,
  trade_agreement text,
  hs_code_prefix text,
  importing_legal_entity text,
  document_type text NOT NULL,
  requirement_status text NOT NULL CHECK (
    requirement_status IN ('required', 'conditional', 'alternative', 'optional', 'not_applicable')
  ),
  requirement_source text NOT NULL CHECK (
    requirement_source IN (
      'bpom_regulation',
      'customs_regulation',
      'quarantine_requirement',
      'other_authority',
      'bpom_query',
      'broker_request',
      'internal_sop',
      'customer_qualification'
    )
  ),
  document_scope text NOT NULL CHECK (
    document_scope IN ('manufacturer', 'product_manufacturer', 'batch', 'shipment', 'ski_application', 'customs')
  ),
  required_by_milestone text NOT NULL DEFAULT 'shipment_authorization',
  responsible_provider_role text,
  responsible_reviewer_role text,
  original_required boolean NOT NULL DEFAULT false,
  min_validity_days integer,
  applicability_conditions jsonb NOT NULL DEFAULT '{}'::jsonb,
  accepted_alternatives text[] NOT NULL DEFAULT '{}'::text[],
  dependency_document_types text[] NOT NULL DEFAULT '{}'::text[],
  source_reference text,
  supporting_evidence_url text,
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  verification_status text NOT NULL DEFAULT 'draft' CHECK (
    verification_status IN ('draft', 'ai_suggested', 'under_review', 'approved', 'retired')
  ),
  approved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  notes text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Statutory rules must carry a source reference before approval
  CONSTRAINT chk_statutory_rule_source_ref CHECK (
    verification_status <> 'approved'
    OR requirement_source NOT IN ('bpom_regulation', 'customs_regulation', 'quarantine_requirement', 'other_authority')
    OR coalesce(btrim(source_reference), '') <> ''
  )
);

CREATE INDEX IF NOT EXISTS idx_irr_layer_active
  ON public.import_regulatory_rules (inheritance_layer, is_active, verification_status);
CREATE INDEX IF NOT EXISTS idx_irr_profile
  ON public.import_regulatory_rules (profile_id) WHERE profile_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_irr_product_source
  ON public.import_regulatory_rules (product_id, product_source_id);

-- 4. Regulatory Knowledge Bank (historical BPOM queries, exceptions, BL/HS issues)
--    AI suggestions stay staged until approved by authorized regulatory personnel.
CREATE TABLE IF NOT EXISTS public.import_regulatory_knowledge (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid REFERENCES public.import_regulatory_profiles(id) ON DELETE SET NULL,
  product_id uuid REFERENCES public.products(id) ON DELETE SET NULL,
  product_source_id uuid REFERENCES public.product_sources(id) ON DELETE SET NULL,
  origin_country text,
  knowledge_type text NOT NULL CHECK (
    knowledge_type IN (
      'bpom_query',
      'accepted_alternative',
      'historical_exception',
      'bl_correction',
      'form_a1_e_issue',
      'hs_classification_note',
      'broker_instruction',
      'approval_evidence'
    )
  ),
  title text NOT NULL,
  summary text NOT NULL,
  document_type text,
  source_gmail_message_id text,
  source_email_subject text,
  evidence_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  is_exception_only boolean NOT NULL DEFAULT true,
  review_status text NOT NULL DEFAULT 'staged' CHECK (
    review_status IN ('staged', 'approved_knowledge', 'promoted_to_rule', 'rejected')
  ),
  promoted_rule_id uuid REFERENCES public.import_regulatory_rules(id) ON DELETE SET NULL,
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_irk_profile ON public.import_regulatory_knowledge (profile_id);
CREATE INDEX IF NOT EXISTS idx_irk_status ON public.import_regulatory_knowledge (review_status);

-- 5. Deny-by-default RLS policies (explicit active-role authorization)
ALTER TABLE public.import_regulatory_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_regulatory_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_regulatory_knowledge ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.import_regulatory_profiles FROM PUBLIC, anon;
REVOKE ALL ON public.import_regulatory_rules FROM PUBLIC, anon;
REVOKE ALL ON public.import_regulatory_knowledge FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.import_regulatory_profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.import_regulatory_rules TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.import_regulatory_knowledge TO authenticated;

-- Internal active staff read policies
DROP POLICY IF EXISTS "Active internal users can view regulatory profiles" ON public.import_regulatory_profiles;
CREATE POLICY "Active internal users can view regulatory profiles"
  ON public.import_regulatory_profiles FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager', 'sales', 'accounts', 'warehouse')
  ));

DROP POLICY IF EXISTS "Active internal users can view regulatory rules" ON public.import_regulatory_rules;
CREATE POLICY "Active internal users can view regulatory rules"
  ON public.import_regulatory_rules FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager', 'sales', 'accounts', 'warehouse')
  ));

DROP POLICY IF EXISTS "Active internal users can view regulatory knowledge" ON public.import_regulatory_knowledge;
CREATE POLICY "Active internal users can view regulatory knowledge"
  ON public.import_regulatory_knowledge FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager', 'sales', 'accounts', 'warehouse')
  ));

-- Authorized management write policies (admin/manager)
DROP POLICY IF EXISTS "Admin or manager can manage regulatory profiles" ON public.import_regulatory_profiles;
CREATE POLICY "Admin or manager can manage regulatory profiles"
  ON public.import_regulatory_profiles FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager')
  ));

DROP POLICY IF EXISTS "Admin or manager can manage regulatory rules" ON public.import_regulatory_rules;
CREATE POLICY "Admin or manager can manage regulatory rules"
  ON public.import_regulatory_rules FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager')
  ));

DROP POLICY IF EXISTS "Admin or manager can manage regulatory knowledge" ON public.import_regulatory_knowledge;
CREATE POLICY "Admin or manager can manage regulatory knowledge"
  ON public.import_regulatory_knowledge FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager')
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_profiles up
    WHERE up.id = auth.uid() AND up.is_active = true
      AND up.role IN ('admin', 'manager')
  ));
