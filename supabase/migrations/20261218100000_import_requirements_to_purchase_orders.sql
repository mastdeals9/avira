-- Stage B: Import Requirements -> Purchase Order Integration
-- 1. Track additional stock procurement on purchase_order_items without inflating Sales Order / Import Requirement demand.
ALTER TABLE public.purchase_order_items
  ADD COLUMN IF NOT EXISTS additional_stock_qty numeric(15,3) NOT NULL DEFAULT 0
  CHECK (additional_stock_qty >= 0);

-- 2. Track supplier email delivery separately from PO approval/confirmation lifecycle.
ALTER TABLE public.purchase_orders
  ADD COLUMN IF NOT EXISTS supplier_email_status text NOT NULL DEFAULT 'not_sent'
    CHECK (supplier_email_status IN ('not_sent', 'sent', 'failed')),
  ADD COLUMN IF NOT EXISTS supplier_email_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS supplier_email_sent_by uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS supplier_email_to text[],
  ADD COLUMN IF NOT EXISTS supplier_email_message_id text,
  ADD COLUMN IF NOT EXISTS supplier_email_thread_id text;

-- 3. Line-level PO-to-Import-Requirement traceability & coverage allocation table.
CREATE TABLE IF NOT EXISTS public.purchase_order_requirement_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id uuid NOT NULL REFERENCES public.purchase_orders(id) ON DELETE CASCADE,
  po_item_id uuid NOT NULL REFERENCES public.purchase_order_items(id) ON DELETE CASCADE,
  import_requirement_id uuid NOT NULL REFERENCES public.import_requirements(id) ON DELETE RESTRICT,
  sales_order_id uuid NOT NULL REFERENCES public.sales_orders(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  crm_inquiry_id uuid REFERENCES public.crm_inquiries(id) ON DELETE SET NULL,
  crm_pricing_option_id uuid REFERENCES public.crm_inquiry_pricing_options(id) ON DELETE SET NULL,
  allocated_qty numeric(15,3) NOT NULL CHECK (allocated_qty > 0),
  created_by uuid REFERENCES auth.users(id) DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_po_item_import_requirement UNIQUE (po_item_id, import_requirement_id)
);

CREATE INDEX IF NOT EXISTS idx_pora_po_id ON public.purchase_order_requirement_allocations(po_id);
CREATE INDEX IF NOT EXISTS idx_pora_req_id ON public.purchase_order_requirement_allocations(import_requirement_id);
CREATE INDEX IF NOT EXISTS idx_pora_so_id ON public.purchase_order_requirement_allocations(sales_order_id);
CREATE INDEX IF NOT EXISTS idx_pora_product_id ON public.purchase_order_requirement_allocations(product_id);

ALTER TABLE public.purchase_order_requirement_allocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Active finance and procurement roles can view po requirement allocations"
  ON public.purchase_order_requirement_allocations;
CREATE POLICY "Active finance and procurement roles can view po requirement allocations"
  ON public.purchase_order_requirement_allocations
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin', 'manager', 'warehouse', 'sales', 'accounts', 'auditor_ca'])
    )
  );

DROP POLICY IF EXISTS "Active procurement roles can manage po requirement allocations"
  ON public.purchase_order_requirement_allocations;
CREATE POLICY "Active procurement roles can manage po requirement allocations"
  ON public.purchase_order_requirement_allocations
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin', 'manager', 'warehouse', 'sales'])
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND up.is_active = true
        AND up.role = ANY (ARRAY['admin', 'manager', 'warehouse', 'sales'])
    )
  );

-- 4. Non-confidential view for Import Requirements PO Number column & status badges.
CREATE OR REPLACE VIEW public.vw_import_requirement_po_links
WITH (security_invoker = true) AS
SELECT
  a.id AS allocation_id,
  a.import_requirement_id,
  a.sales_order_id,
  a.product_id,
  a.po_id,
  a.po_item_id,
  a.allocated_qty,
  po.po_number,
  po.po_date,
  po.status AS po_status,
  po.supplier_email_status,
  po.supplier_id,
  s.company_name AS supplier_name,
  poi.quantity AS po_item_quantity,
  poi.quantity_received AS po_item_quantity_received,
  poi.additional_stock_qty,
  poi.unit AS po_item_unit
FROM public.purchase_order_requirement_allocations a
JOIN public.purchase_orders po ON po.id = a.po_id
JOIN public.purchase_order_items poi ON poi.id = a.po_item_id
LEFT JOIN public.suppliers s ON s.id = po.supplier_id
WHERE po.status::text <> 'cancelled';

-- 5. Kunal-only confidential CRM source pricing + 4% markup RPC.
-- Enforces backend authorization strictly to Kunal's authenticated profile;
-- other users (including other admins, managers, sales, warehouse) are denied.
CREATE OR REPLACE FUNCTION private.get_kunal_import_requirement_crm_pricing_impl(
  p_requirement_ids uuid[]
)
RETURNS TABLE (
  import_requirement_id uuid,
  sales_order_id uuid,
  product_id uuid,
  crm_inquiry_id uuid,
  crm_inquiry_number text,
  crm_pricing_option_id uuid,
  offered_make text,
  crm_supplier_name text,
  specification text,
  source_price numeric,
  source_currency text,
  margin_pct numeric,
  calculated_price numeric,
  price_available boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_email text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  SELECT lower(up.email) INTO v_caller_email
  FROM public.user_profiles up
  WHERE up.id = auth.uid()
    AND up.is_active = true;

  IF v_caller_email IS NULL OR v_caller_email NOT IN ('kunal@avira.co.id', 'kunal@avira.com') THEN
    RAISE EXCEPTION 'Access denied: Kunal-only confidential pricing' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    ir.id AS import_requirement_id,
    ir.sales_order_id,
    ir.product_id,
    COALESCE(soi.crm_inquiry_id, so.inquiry_id) AS crm_inquiry_id,
    ci.inquiry_number::text AS crm_inquiry_number,
    opt.id AS crm_pricing_option_id,
    opt.offered_make,
    opt.supplier AS crm_supplier_name,
    opt.specification,
    CASE WHEN opt.source_price IS NOT NULL AND opt.source_price > 0 THEN opt.source_price ELSE NULL END AS source_price,
    CASE WHEN opt.source_price IS NOT NULL AND opt.source_price > 0 THEN COALESCE(NULLIF(trim(opt.source_currency), ''), 'USD') ELSE NULL END AS source_currency,
    4::numeric AS margin_pct,
    CASE WHEN opt.source_price IS NOT NULL AND opt.source_price > 0 THEN ROUND(opt.source_price * 1.04, 4) ELSE NULL END AS calculated_price,
    (opt.source_price IS NOT NULL AND opt.source_price > 0) AS price_available
  FROM public.import_requirements ir
  JOIN public.sales_orders so ON so.id = ir.sales_order_id
  LEFT JOIN LATERAL (
    SELECT i.crm_inquiry_id
    FROM public.sales_order_items i
    WHERE i.sales_order_id = ir.sales_order_id
      AND i.product_id = ir.product_id
    ORDER BY (i.crm_inquiry_id IS NOT NULL) DESC, i.id
    LIMIT 1
  ) soi ON true
  LEFT JOIN public.crm_inquiries ci ON ci.id = COALESCE(soi.crm_inquiry_id, so.inquiry_id)
  LEFT JOIN LATERAL (
    SELECT o.*
    FROM public.crm_inquiry_pricing_options o
    WHERE o.inquiry_id = COALESCE(soi.crm_inquiry_id, so.inquiry_id)
      AND COALESCE(o.is_archived, false) = false
    ORDER BY
      COALESCE(o.is_selected, false) DESC,
      COALESCE(o.is_accepted, false) DESC,
      (o.source_price IS NOT NULL AND o.source_price > 0) DESC,
      o.updated_at DESC NULLS LAST,
      o.created_at DESC NULLS LAST
    LIMIT 1
  ) opt ON COALESCE(soi.crm_inquiry_id, so.inquiry_id) IS NOT NULL
  WHERE ir.id = ANY(COALESCE(p_requirement_ids, ARRAY[]::uuid[]));
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_kunal_import_requirement_crm_pricing(
  p_requirement_ids uuid[]
)
RETURNS TABLE (
  import_requirement_id uuid,
  sales_order_id uuid,
  product_id uuid,
  crm_inquiry_id uuid,
  crm_inquiry_number text,
  crm_pricing_option_id uuid,
  offered_make text,
  crm_supplier_name text,
  specification text,
  source_price numeric,
  source_currency text,
  margin_pct numeric,
  calculated_price numeric,
  price_available boolean
)
LANGUAGE sql
SECURITY INVOKER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT * FROM private.get_kunal_import_requirement_crm_pricing_impl($1);
$function$;

REVOKE ALL ON FUNCTION public.get_kunal_import_requirement_crm_pricing(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_kunal_import_requirement_crm_pricing(uuid[]) TO authenticated, service_role;
