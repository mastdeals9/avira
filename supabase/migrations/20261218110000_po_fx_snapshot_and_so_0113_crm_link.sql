-- =============================================================================
-- Purchase Order FX Snapshot (Kunal-Only, Immutable) & SO-2026-0113 CRM Link Fix
-- =============================================================================

-- 1. Fix missing CRM relationship for verified case:
--    SO-2026-0113 (Choline Bitartrate) <-> INQ-26-0142 (Option 471c0b25-60f8-49b3-b916-50899c8bc1a5)
--    Targeted strictly to SO-2026-0113 without touching unrelated historical Sales Orders.
UPDATE public.sales_orders
SET inquiry_id = '008d77b7-794d-4939-a1a7-21dd87f8da8e'
WHERE id = 'd406b07c-5037-4456-a204-275972a3a1bd'
  AND so_number = 'SO-2026-0113'
  AND inquiry_id IS NULL;

UPDATE public.sales_order_items
SET crm_inquiry_id = '008d77b7-794d-4939-a1a7-21dd87f8da8e'
WHERE id = 'b18319f0-f631-446e-bf76-97ad54a9ed16'
  AND sales_order_id = 'd406b07c-5037-4456-a204-275972a3a1bd'
  AND crm_inquiry_id IS NULL;

-- 2. Kunal-only immutable FX & pricing snapshot table per PO line
CREATE TABLE IF NOT EXISTS public.purchase_order_kunal_pricing_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id uuid NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  po_item_id uuid NOT NULL REFERENCES public.purchase_order_items(id) ON DELETE CASCADE,
  import_requirement_id uuid REFERENCES public.import_requirements(id) ON DELETE SET NULL,
  crm_inquiry_id uuid REFERENCES public.crm_inquiries(id) ON DELETE SET NULL,
  crm_pricing_option_id uuid REFERENCES public.crm_inquiry_pricing_options(id) ON DELETE SET NULL,
  source_price numeric(18,4),
  source_currency text,
  fx_mode text,
  fx_source text,
  fx_effective_rate numeric(18,6),
  fx_cached_rate numeric(18,6),
  fx_buffer numeric(18,6),
  fx_cached_at timestamptz,
  fx_is_stale boolean NOT NULL DEFAULT false,
  fx_stale_confirmed boolean NOT NULL DEFAULT false,
  converted_source_usd numeric(18,4),
  india_margin_pct numeric(8,4) NOT NULL DEFAULT 4,
  india_margin_amount_usd numeric(18,4),
  reference_price_usd numeric(18,4),
  applied_unit_price numeric(18,4),
  internal_narration text,
  calculated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_po_kunal_pricing_snapshot_item UNIQUE (po_item_id)
);

CREATE INDEX IF NOT EXISTS idx_po_kunal_snapshots_po
  ON public.purchase_order_kunal_pricing_snapshots (po_id);

CREATE OR REPLACE FUNCTION private.is_kunal_user()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;
  END IF;

  SELECT lower(coalesce(up.email, au.email))
  INTO v_email
  FROM auth.users au
  LEFT JOIN public.user_profiles up ON up.id = au.id
  WHERE au.id = v_uid
    AND coalesce(up.is_active, true) = true;

  RETURN v_email IN ('kunal@avira.co.id', 'kunal@avira.com');
END;
$$;

REVOKE ALL ON FUNCTION private.is_kunal_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_kunal_user() TO authenticated, service_role;

ALTER TABLE public.purchase_order_kunal_pricing_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Kunal only can view PO pricing snapshots" ON public.purchase_order_kunal_pricing_snapshots;
CREATE POLICY "Kunal only can view PO pricing snapshots"
  ON public.purchase_order_kunal_pricing_snapshots
  FOR SELECT
  TO authenticated
  USING (private.is_kunal_user());

DROP POLICY IF EXISTS "Kunal only can insert PO pricing snapshots" ON public.purchase_order_kunal_pricing_snapshots;
CREATE POLICY "Kunal only can insert PO pricing snapshots"
  ON public.purchase_order_kunal_pricing_snapshots
  FOR INSERT
  TO authenticated
  WITH CHECK (private.is_kunal_user());

REVOKE ALL ON public.purchase_order_kunal_pricing_snapshots FROM anon;
GRANT SELECT, INSERT ON public.purchase_order_kunal_pricing_snapshots TO authenticated;

-- Immutability guard: once a PO line FX snapshot is saved, it cannot be silently recalculated/updated
CREATE OR REPLACE FUNCTION private.prevent_po_kunal_snapshot_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'PO Kunal FX pricing snapshot is immutable and cannot be modified after creation'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_po_kunal_snapshot_update ON public.purchase_order_kunal_pricing_snapshots;
CREATE TRIGGER trg_prevent_po_kunal_snapshot_update
  BEFORE UPDATE ON public.purchase_order_kunal_pricing_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_po_kunal_snapshot_update();
