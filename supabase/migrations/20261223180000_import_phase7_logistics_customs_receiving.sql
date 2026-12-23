-- =============================================================================
-- Phase 7 — Logistics, Multi-Origin Courier Packages, Customs Milestones,
-- Free-Time Terms, Date History & Damage/Insurance Exceptions
-- Branch: feat/import-control-tower-p3-p8 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Strictly non-destructive: NEVER modifies finance_expenses, journal_entries,
-- import_containers landed-cost pools, public.batches, or receiving approval RPC.
-- =============================================================================

-- 1. Multiple Courier Packages per Shipment (e.g., separate India & China originals)
CREATE TABLE IF NOT EXISTS public.import_courier_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  sending_organization text,
  origin_country text NOT NULL,
  courier_name text,
  tracking_number text,
  tracking_source text NOT NULL DEFAULT 'manual' CHECK (tracking_source IN ('manual', 'email_extracted', 'verified')),
  dispatch_date date,
  expected_delivery_date date,
  actual_delivery_date date,
  recipient_name text,
  status text NOT NULL DEFAULT 'pending_dispatch' CHECK (
    status IN ('pending_dispatch', 'dispatched', 'in_transit', 'delivered', 'discrepancy', 'lost')
  ),
  delivery_evidence_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.import_courier_package_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  courier_package_id uuid NOT NULL REFERENCES public.import_courier_packages(id) ON DELETE CASCADE,
  requirement_id uuid REFERENCES public.import_shipment_requirements(id) ON DELETE SET NULL,
  universal_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  document_label text NOT NULL,
  is_original boolean NOT NULL DEFAULT true,
  received_ok boolean,
  discrepancy_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Configurable Customs Clearance Milestones (optional read-only finance link)
CREATE TABLE IF NOT EXISTS public.import_customs_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  milestone text NOT NULL CHECK (
    milestone IN (
      'pre_arrival', 'ski_ready', 'customs_docs_ready', 'pib_preparation',
      'pib_submitted', 'customs_query', 'inspection', 'duty_paid_evidence',
      'release_auth', 'delivery_order', 'port_release', 'warehouse_delivery'
    )
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'blocked', 'not_applicable')),
  milestone_date date,
  reference_number text,
  evidence_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  finance_expense_id uuid REFERENCES public.finance_expenses(id) ON DELETE SET NULL,
  notes text,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, milestone)
);

-- 3. Logistics Date-Change History (preserves conflicting ETD/ETA/ATA evidence)
CREATE TABLE IF NOT EXISTS public.import_logistics_date_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  date_field text NOT NULL CHECK (date_field IN ('etd', 'atd', 'eta', 'ata')),
  date_value date NOT NULL,
  date_certainty text NOT NULL DEFAULT 'estimated' CHECK (date_certainty IN ('planned', 'estimated', 'actual', 'unverified')),
  source_ref text,
  is_conflicting boolean NOT NULL DEFAULT false,
  recorded_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Confirmed Free-Time Terms (demurrage, detention, storage — never invents rates)
CREATE TABLE IF NOT EXISTS public.import_free_time_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  physical_container_id uuid REFERENCES public.import_shipment_physical_containers(id) ON DELETE SET NULL,
  term_type text NOT NULL CHECK (term_type IN ('demurrage', 'detention', 'storage', 'combined')),
  free_days integer NOT NULL CHECK (free_days >= 0),
  start_date date,
  calculated_deadline date,
  terms_source text NOT NULL,
  confirmed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 5. Damage, Shortage & Insurance Exceptions (never auto-posts adjustments/rejections)
CREATE TABLE IF NOT EXISTS public.import_shipment_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipment_id uuid NOT NULL REFERENCES public.import_shipments(id) ON DELETE CASCADE,
  physical_container_id uuid REFERENCES public.import_shipment_physical_containers(id) ON DELETE SET NULL,
  planned_batch_id uuid REFERENCES public.import_shipment_planned_batches(id) ON DELETE SET NULL,
  exception_type text NOT NULL CHECK (
    exception_type IN ('damage', 'shortage', 'excess', 'quality_hold', 'insurance_claim', 'document_discrepancy', 'other')
  ),
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  summary text NOT NULL,
  affected_qty numeric(14,4),
  uom text,
  claim_reference text,
  responsible_party text,
  corrective_action text,
  evidence_document_id uuid REFERENCES public.universal_documents(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'claim_filed', 'resolved', 'closed')),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 6. Deny-by-default RLS
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'import_courier_packages',
    'import_courier_package_documents',
    'import_customs_milestones',
    'import_logistics_date_history',
    'import_free_time_terms',
    'import_shipment_exceptions'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS "import_p7_view_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_p7_view_%s" ON public.%I FOR SELECT TO authenticated USING (public.user_has_permission(''import_control.view'') OR public.user_has_permission(''import_control.manage_shipments'') OR public.user_has_permission(''module.import-control-tower''))',
      t, t
    );
    EXECUTE format('DROP POLICY IF EXISTS "import_p7_write_%s" ON public.%I', t, t);
    EXECUTE format(
      'CREATE POLICY "import_p7_write_%s" ON public.%I FOR ALL TO authenticated USING (public.user_has_permission(''import_control.manage_shipments'')) WITH CHECK (public.user_has_permission(''import_control.manage_shipments''))',
      t, t
    );
  END LOOP;
END $$;
