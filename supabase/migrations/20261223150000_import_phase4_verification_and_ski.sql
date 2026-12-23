-- =============================================================================
-- Phase 4 — Cross-Document Verification, Independent Approval Gates,
-- Version Dependencies, Physical Originals & SKI Workspace
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
-- =============================================================================

-- 1. Independent Approval Gates (never conflates COA/SKI/Originals/Authorization)
CREATE TABLE IF NOT EXISTS public.import_approval_gates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  shipment_item_id uuid REFERENCES public.import_shipment_items(id) ON DELETE CASCADE,
  planned_batch_id uuid REFERENCES public.import_shipment_planned_batches(id) ON DELETE CASCADE,
  gate_type text NOT NULL CHECK (
    gate_type IN (
      'manufacturer_qualification', 'product_qualification', 'coa', 'label',
      'hs_classification', 'commercial_invoice', 'packing_list', 'draft_bl',
      'final_bl', 'form_a1', 'form_e_coo', 'ski', 'shipment_authorization',
      'customs_readiness', 'other'
    )
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'under_review', 'correction_required', 'approved', 'rejected', 'on_hold', 'reopened', 'not_applicable')
  ),
  pinned_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE RESTRICT,
  reason text,
  evidence_note text,
  decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_iag_shipment ON public.import_approval_gates (shipment_id, gate_type);

-- Server-side trigger: derive decided_by/decided_at strictly from auth.uid() (anti-forgery)
CREATE OR REPLACE FUNCTION public.enforce_import_approval_gate_actor()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status IN ('approved', 'rejected', 'on_hold', 'not_applicable') THEN
    IF NOT (
      public.user_has_permission('import_control.approve_rules')
      OR public.user_has_permission('import_control.verify_documents')
      OR public.user_has_permission('import_control.manage_ski')
    ) THEN
      RAISE EXCEPTION 'Unauthorized to decide import approval gate %.', NEW.gate_type
        USING ERRCODE = '42501';
    END IF;
    -- Always derive identity server-side from authenticated user; never trust caller-supplied decided_by.
    NEW.decided_by := auth.uid();
    NEW.decided_at := now();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_iag_actor ON public.import_approval_gates;
CREATE TRIGGER trg_iag_actor
  BEFORE INSERT OR UPDATE ON public.import_approval_gates
  FOR EACH ROW EXECUTE FUNCTION public.enforce_import_approval_gate_actor();

-- 2. Cross-Document Verification Results (side-by-side evidence pinned to exact versions)
CREATE TABLE IF NOT EXISTS public.import_document_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  source_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE RESTRICT,
  target_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE RESTRICT,
  field_name text NOT NULL,
  source_doc_type text NOT NULL,
  target_doc_type text NOT NULL,
  source_value text,
  target_value text,
  comparison_rule text NOT NULL DEFAULT 'exact_normalized',
  result text NOT NULL CHECK (result IN ('match', 'permitted_difference', 'discrepancy', 'missing_value')),
  discrepancy_note text,
  source_page_ref text,
  target_page_ref text,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'accepted', 'correction_required', 'resolved')),
  reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3. Version-Aware Approval Dependencies (reopening only affected downstream approvals)
CREATE TABLE IF NOT EXISTS public.import_version_dependencies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_gate_id uuid NOT NULL REFERENCES public.import_approval_gates(id) ON DELETE CASCADE,
  depends_on_document_id uuid NOT NULL REFERENCES public.universal_documents(id) ON DELETE RESTRICT,
  pinned_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE RESTRICT,
  dependency_reason text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (approval_gate_id, depends_on_document_id)
);

-- 4. Independent Physical Original Document Tracking (scans != originals)
CREATE TABLE IF NOT EXISTS public.import_original_document_status (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requirement_id uuid NOT NULL UNIQUE REFERENCES public.import_shipment_requirements(id) ON DELETE CASCADE,
  original_status text NOT NULL DEFAULT 'not_required' CHECK (
    original_status IN (
      'original_required', 'awaiting_dispatch', 'dispatched',
      'in_transit', 'received', 'original_verified', 'original_discrepancy', 'not_required'
    )
  ),
  expected_date date,
  received_date date,
  verified_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  notes text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 5. Dedicated SKI Workspace (multiple applications per shipment, manual BPOM tracking)
CREATE TABLE IF NOT EXISTS public.import_ski_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  application_reference text UNIQUE,
  importing_legal_entity text NOT NULL DEFAULT 'PT Shubham Anzen Pharma Jaya',
  manufacturer_name text,
  invoice_reference text,
  status text NOT NULL DEFAULT 'preparing' CHECK (
    status IN ('preparing', 'ready_to_submit', 'submitted', 'bpom_query', 'resubmitted', 'approved', 'rejected', 'cancelled')
  ),
  submitted_date date,
  approved_date date,
  valid_until date,
  approved_scope text,
  approval_evidence_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  notes text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.import_ski_application_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ski_application_id uuid NOT NULL REFERENCES public.import_ski_applications(id) ON DELETE CASCADE,
  shipment_item_id uuid NOT NULL REFERENCES public.import_shipment_items(id) ON DELETE RESTRICT,
  planned_batch_id uuid REFERENCES public.import_shipment_planned_batches(id) ON DELETE SET NULL,
  quantity numeric(14,4) NOT NULL CHECK (quantity > 0),
  uom text NOT NULL DEFAULT 'kg',
  UNIQUE (ski_application_id, shipment_item_id)
);

CREATE TABLE IF NOT EXISTS public.import_ski_queries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ski_application_id uuid NOT NULL REFERENCES public.import_ski_applications(id) ON DELETE CASCADE,
  query_date date NOT NULL DEFAULT CURRENT_DATE,
  query_text text NOT NULL,
  response_text text,
  responded_date date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resubmitted', 'closed')),
  evidence_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 6. Deny-by-default RLS
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_approval_gates',
    'import_document_verifications',
    'import_version_dependencies',
    'import_original_document_status',
    'import_ski_applications',
    'import_ski_application_items',
    'import_ski_queries'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "import_p4_view_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_p4_view_%s" ON public.%I FOR SELECT TO authenticated USING (public.user_has_permission(''import_control.view'') OR public.user_has_permission(''import_control.manage_ski'') OR public.user_has_permission(''import_control.verify_documents'') OR public.user_has_permission(''module.import-control-tower''))',
      t, t
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS "import_p4_write_gates" ON public.import_approval_gates;
CREATE POLICY "import_p4_write_gates" ON public.import_approval_gates FOR ALL TO authenticated
  USING (
    public.user_has_permission('import_control.verify_documents')
    OR public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('import_control.manage_ski')
  )
  WITH CHECK (
    public.user_has_permission('import_control.verify_documents')
    OR public.user_has_permission('import_control.approve_rules')
    OR public.user_has_permission('import_control.manage_ski')
  );

DROP POLICY IF EXISTS "import_p4_write_ski" ON public.import_ski_applications;
CREATE POLICY "import_p4_write_ski" ON public.import_ski_applications FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_ski') OR public.user_has_permission('import_control.approve_rules'))
  WITH CHECK (public.user_has_permission('import_control.manage_ski') OR public.user_has_permission('import_control.approve_rules'));

DROP POLICY IF EXISTS "import_p4_write_ski_items" ON public.import_ski_application_items;
CREATE POLICY "import_p4_write_ski_items" ON public.import_ski_application_items FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_ski'))
  WITH CHECK (public.user_has_permission('import_control.manage_ski'));

DROP POLICY IF EXISTS "import_p4_write_ski_queries" ON public.import_ski_queries;
CREATE POLICY "import_p4_write_ski_queries" ON public.import_ski_queries FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_ski'))
  WITH CHECK (public.user_has_permission('import_control.manage_ski'));
