-- =============================================================================
-- Phase 2 — Internal Import Shipment Tracker (Multiplicity-Safe Schema)
-- Branch: feat/import-regulatory-phase1 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Strictly preserves existing accounting, inventory, batches, landed-cost
-- import_containers, FIFO/COGS, and approve_purchase_invoice_for_receiving().
-- =============================================================================

-- 1. Import Shipments (master operational record)
CREATE TABLE IF NOT EXISTS public.import_shipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_number text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'draft' CHECK (
    status IN (
      'draft',
      'pending_docs',
      'ski_pending',
      'ski_approved',
      'in_transit',
      'arrived',
      'customs_clearance',
      'released',
      'received',
      'closed',
      'cancelled'
    )
  ),
  transport_mode text NOT NULL DEFAULT 'sea' CHECK (transport_mode IN ('sea', 'air', 'courier', 'land')),
  incoterm text,
  origin_country text,
  dispatch_country text,
  port_of_loading text,
  port_of_discharge text,
  importing_legal_entity text NOT NULL DEFAULT 'PT Shubham Anzen Pharma Jaya',
  vessel_name text,
  voyage_number text,
  bl_awb_number text,
  bl_type text CHECK (bl_type IS NULL OR bl_type IN ('draft_bl', 'final_bl', 'sea_waybill', 'awb')),
  etd date,
  eta date,
  ata date,
  ski_number text,
  ski_status text NOT NULL DEFAULT 'not_started' CHECK (
    ski_status IN ('not_started', 'preparing', 'submitted', 'query', 'approved', 'rejected', 'not_required')
  ),
  regulatory_status text NOT NULL DEFAULT 'pending' CHECK (
    regulatory_status IN ('pending', 'incomplete', 'conflict', 'ready', 'approved')
  ),
  freight_forwarder text,
  customs_broker text,
  notes text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_is_status ON public.import_shipments (status);
CREATE INDEX IF NOT EXISTS idx_is_eta ON public.import_shipments (eta) WHERE eta IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_is_bl ON public.import_shipments (bl_awb_number) WHERE bl_awb_number IS NOT NULL;

-- 2. Shipment Items (quantity-aware PO line splits; supports 1 PO, multi-PO, split lines)
CREATE TABLE IF NOT EXISTS public.import_shipment_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  purchase_order_id uuid REFERENCES public.purchase_orders(id) ON DELETE RESTRICT,
  purchase_order_item_id uuid,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_source_id uuid REFERENCES public.product_sources(id) ON DELETE RESTRICT,
  regulatory_profile_id uuid REFERENCES public.import_regulatory_profiles(id) ON DELETE RESTRICT,
  shipped_qty numeric(14,4) NOT NULL CHECK (shipped_qty > 0),
  received_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  shortage_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK (shortage_qty >= 0),
  excess_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK (excess_qty >= 0),
  damaged_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0),
  rejected_qty numeric(14,4) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
  uom text NOT NULL DEFAULT 'kg',
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_isi_shipment ON public.import_shipment_items (shipment_id);
CREATE INDEX IF NOT EXISTS idx_isi_po ON public.import_shipment_items (purchase_order_id) WHERE purchase_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_isi_product_source ON public.import_shipment_items (product_id, product_source_id);

-- 3. Physical Shipping Containers (strictly separate from financial import_containers landed-cost pools!)
CREATE TABLE IF NOT EXISTS public.import_shipment_physical_containers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  container_number text NOT NULL,
  container_size text,
  seal_number text,
  carrier text,
  weight_kg numeric(12,3),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, container_number)
);

-- 4. N:M Link to existing financial landed-cost import_containers (non-destructive)
CREATE TABLE IF NOT EXISTS public.import_shipment_containers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  import_container_id uuid NOT NULL REFERENCES public.import_containers(id) ON DELETE RESTRICT,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, import_container_id)
);

-- 5. N:M Link to existing Purchase Invoices (non-destructive)
CREATE TABLE IF NOT EXISTS public.import_shipment_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  purchase_invoice_id uuid NOT NULL REFERENCES public.purchase_invoices(id) ON DELETE RESTRICT,
  allocated_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, purchase_invoice_id)
);

-- 6. Planned Shipment Batches (NEVER creates actual public.batches inventory records!)
--    actual_batch_id is linked only after authorized physical receiving completes.
CREATE TABLE IF NOT EXISTS public.import_shipment_planned_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_item_id uuid NOT NULL REFERENCES public.import_shipment_items(id) ON DELETE CASCADE,
  planned_batch_number text NOT NULL,
  mfg_date date,
  expiry_date date,
  planned_qty numeric(14,4) NOT NULL CHECK (planned_qty > 0),
  reconciliation_status text NOT NULL DEFAULT 'planned' CHECK (
    reconciliation_status IN ('planned', 'received_matched', 'variance', 'cancelled')
  ),
  actual_batch_id uuid REFERENCES public.batches(id) ON DELETE RESTRICT,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_item_id, planned_batch_number)
);

-- 7. Immutable Shipment Regulatory Requirement Snapshots
CREATE TABLE IF NOT EXISTS public.import_shipment_requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  shipment_item_id uuid REFERENCES public.import_shipment_items(id) ON DELETE CASCADE,
  planned_batch_id uuid REFERENCES public.import_shipment_planned_batches(id) ON DELETE CASCADE,
  rule_id uuid REFERENCES public.import_regulatory_rules(id) ON DELETE RESTRICT,
  document_type text NOT NULL,
  effective_status text NOT NULL CHECK (
    effective_status IN ('required', 'conditional', 'alternative', 'optional', 'not_applicable')
  ),
  requirement_source text NOT NULL,
  inherited_from text NOT NULL,
  source_reference text,
  document_scope text NOT NULL,
  required_by_milestone text NOT NULL DEFAULT 'shipment_authorization',
  original_required boolean NOT NULL DEFAULT false,
  fulfillment_status text NOT NULL DEFAULT 'pending' CHECK (
    fulfillment_status IN ('pending', 'requested', 'received', 'verified', 'rejected', 'waived')
  ),
  waiver_authority text,
  waiver_evidence text,
  waiver_approved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  verified_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  verified_at timestamptz,
  snapshot_rule_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  snapshot_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_isr_shipment ON public.import_shipment_requirements (shipment_id);
CREATE INDEX IF NOT EXISTS idx_isr_item ON public.import_shipment_requirements (shipment_item_id) WHERE shipment_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_isr_batch ON public.import_shipment_requirements (planned_batch_id) WHERE planned_batch_id IS NOT NULL;

-- Protect immutable snapshot columns on import_shipment_requirements
CREATE OR REPLACE FUNCTION public.protect_shipment_requirement_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.document_type <> OLD.document_type
       OR NEW.effective_status <> OLD.effective_status
       OR NEW.requirement_source <> OLD.requirement_source
       OR NEW.inherited_from <> OLD.inherited_from
       OR COALESCE(NEW.source_reference, '') <> COALESCE(OLD.source_reference, '')
       OR NEW.document_scope <> OLD.document_scope
       OR NEW.snapshot_rule_json <> OLD.snapshot_rule_json
    THEN
      RAISE EXCEPTION 'Regulatory requirement snapshot fields are immutable. Create a new snapshot revision instead.'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.fulfillment_status = 'verified' AND OLD.fulfillment_status <> 'verified' THEN
      IF NOT public.user_has_permission('import_control.verify_documents') THEN
        RAISE EXCEPTION 'Permission import_control.verify_documents is required to verify a requirement document.'
          USING ERRCODE = '42501';
      END IF;
      NEW.verified_by := COALESCE(NEW.verified_by, auth.uid());
      NEW.verified_at := COALESCE(NEW.verified_at, now());
    END IF;
    IF NEW.fulfillment_status = 'waived' AND OLD.fulfillment_status <> 'waived' THEN
      IF NOT public.user_has_permission('import_control.approve_rules') THEN
        RAISE EXCEPTION 'Permission import_control.approve_rules is required to waive a requirement.'
          USING ERRCODE = '42501';
      END IF;
      IF coalesce(btrim(NEW.waiver_authority), '') = '' OR coalesce(btrim(NEW.waiver_evidence), '') = '' THEN
        RAISE EXCEPTION 'Explicit waiver_authority and waiver_evidence are required to waive a shipment requirement.'
          USING ERRCODE = '23514';
      END IF;
      NEW.waiver_approved_by := COALESCE(NEW.waiver_approved_by, auth.uid());
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_isr_protect_snapshot ON public.import_shipment_requirements;
CREATE TRIGGER trg_isr_protect_snapshot
  BEFORE UPDATE ON public.import_shipment_requirements
  FOR EACH ROW EXECUTE FUNCTION public.protect_shipment_requirement_snapshot();

-- 8. N:M Document Links (reuse existing Universal Document Bank without duplicate uploads)
CREATE TABLE IF NOT EXISTS public.import_requirement_document_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requirement_id uuid NOT NULL REFERENCES public.import_shipment_requirements(id) ON DELETE CASCADE,
  universal_document_id uuid NOT NULL REFERENCES public.universal_documents(id) ON DELETE RESTRICT,
  universal_document_version_id uuid REFERENCES public.universal_document_versions(id) ON DELETE RESTRICT,
  link_role text NOT NULL DEFAULT 'primary' CHECK (link_role IN ('primary', 'supporting', 'alternative', 'waiver_evidence')),
  linked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (requirement_id, universal_document_id)
);

-- 9. Configurable Shipment Parties (no hardcoded employee names or emails!)
CREATE TABLE IF NOT EXISTS public.import_shipment_parties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  party_role text NOT NULL CHECK (
    party_role IN ('internal_ops', 'pharmacist', 'accounts', 'warehouse', 'management', 'supplier', 'manufacturer', 'freight_forwarder', 'customs_broker', 'courier')
  ),
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  display_name text NOT NULL,
  email text,
  company_name text,
  is_external boolean NOT NULL DEFAULT false,
  can_view_shipment boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 10. Operational Activity History / Timeline
CREATE TABLE IF NOT EXISTS public.import_shipment_activity_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  summary text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_isal_shipment ON public.import_shipment_activity_log (shipment_id, created_at DESC);

-- 11. Deny-by-default RLS policies using granular user_has_permission()
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_shipments',
    'import_shipment_items',
    'import_shipment_physical_containers',
    'import_shipment_containers',
    'import_shipment_invoices',
    'import_shipment_planned_batches',
    'import_shipment_requirements',
    'import_requirement_document_links',
    'import_shipment_parties',
    'import_shipment_activity_log'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "import_control_view_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_control_view_%s" ON public.%I FOR SELECT TO authenticated USING (public.user_has_permission(''import_control.view'') OR public.user_has_permission(''import_control.manage_shipments'') OR public.user_has_permission(''module.import-control-tower''))',
      t, t
    );
  END LOOP;
END $$;

-- Write policies scoped to exact granular permissions
DROP POLICY IF EXISTS "import_control_manage_shipments" ON public.import_shipments;
CREATE POLICY "import_control_manage_shipments" ON public.import_shipments FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_shipments') OR public.user_has_permission('import_control.manage_ski'))
  WITH CHECK (public.user_has_permission('import_control.manage_shipments') OR public.user_has_permission('import_control.manage_ski'));

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_shipment_items',
    'import_shipment_physical_containers',
    'import_shipment_containers',
    'import_shipment_invoices',
    'import_shipment_planned_batches'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "import_control_write_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_control_write_%s" ON public.%I FOR ALL TO authenticated USING (public.user_has_permission(''import_control.manage_shipments'')) WITH CHECK (public.user_has_permission(''import_control.manage_shipments''))',
      t, t
    );
  END LOOP;
END $$;

DROP POLICY IF EXISTS "import_control_write_requirements" ON public.import_shipment_requirements;
CREATE POLICY "import_control_write_requirements" ON public.import_shipment_requirements FOR ALL TO authenticated
  USING (
    public.user_has_permission('import_control.manage_shipments')
    OR public.user_has_permission('import_control.verify_documents')
    OR public.user_has_permission('import_control.approve_rules')
  )
  WITH CHECK (
    public.user_has_permission('import_control.manage_shipments')
    OR public.user_has_permission('import_control.verify_documents')
    OR public.user_has_permission('import_control.approve_rules')
  );

DROP POLICY IF EXISTS "import_control_write_doc_links" ON public.import_requirement_document_links;
CREATE POLICY "import_control_write_doc_links" ON public.import_requirement_document_links FOR ALL TO authenticated
  USING (
    public.user_has_permission('import_control.manage_shipments')
    OR public.user_has_permission('import_control.verify_documents')
  )
  WITH CHECK (
    public.user_has_permission('import_control.manage_shipments')
    OR public.user_has_permission('import_control.verify_documents')
  );

DROP POLICY IF EXISTS "import_control_write_parties" ON public.import_shipment_parties;
CREATE POLICY "import_control_write_parties" ON public.import_shipment_parties FOR ALL TO authenticated
  USING (public.user_has_permission('import_control.manage_participants'))
  WITH CHECK (public.user_has_permission('import_control.manage_participants'));

DROP POLICY IF EXISTS "import_control_write_activity" ON public.import_shipment_activity_log;
CREATE POLICY "import_control_write_activity" ON public.import_shipment_activity_log FOR INSERT TO authenticated
  WITH CHECK (
    public.user_has_permission('import_control.manage_shipments')
    OR public.user_has_permission('import_control.verify_documents')
    OR public.user_has_permission('import_control.communicate')
    OR public.user_has_permission('import_control.manage_ski')
  );
