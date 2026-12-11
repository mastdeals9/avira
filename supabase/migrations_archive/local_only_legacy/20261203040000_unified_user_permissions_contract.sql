-- STAGE 2 (CONTRACT): Unified 3-Level Individual User Permissions System
-- Apply ONLY AFTER 20261203030000_unified_user_permissions_expand.sql is applied
-- AND the new frontend build is confirmed live in production.
-- Do not apply to production without review; test inside BEGIN; ... ROLLBACK; first.

-- 1. Column-level SELECT lockdown on public.batches (atomic REVOKE + GRANT)
REVOKE SELECT ON public.batches FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  batch_number,
  product_id,
  import_date,
  import_quantity,
  current_stock,
  packaging_details,
  expiry_date,
  warehouse_location,
  is_active,
  created_by,
  created_at,
  updated_at,
  per_pack_weight,
  pack_type,
  calculated_packs,
  duty_charge_type,
  freight_charge_type,
  other_charge_type,
  reserved_stock,
  purchase_invoice_id,
  supplier_id,
  import_container_id,
  cost_locked,
  cost_locked_at,
  duty_percent,
  make_id,
  customs_ndpbm_rate
) ON public.batches TO authenticated;

-- 2. Permission-aware RLS enforcement on Sales Invoices
DROP POLICY IF EXISTS "Admin, accounts, sales, and warehouse can insert invoices" ON public.sales_invoices;
CREATE POLICY "Authorized roles can insert sales_invoices"
  ON public.sales_invoices
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.sales.manage', auth.uid()));

DROP POLICY IF EXISTS "Admin, accounts, sales, and warehouse can update invoices" ON public.sales_invoices;
CREATE POLICY "Authorized roles can update sales_invoices"
  ON public.sales_invoices
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.sales.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.sales.manage', auth.uid()));

-- 3. Permission-aware RLS enforcement on Purchase Invoices & Items
DROP POLICY IF EXISTS "admin_accounts_manage_purchase_invoices" ON public.purchase_invoices;
DROP POLICY IF EXISTS "warehouse_select_purchase_invoices" ON public.purchase_invoices;
DROP POLICY IF EXISTS "warehouse_insert_purchase_invoices" ON public.purchase_invoices;
DROP POLICY IF EXISTS "warehouse_update_purchase_invoices" ON public.purchase_invoices;

CREATE POLICY "Authorized roles can select purchase_invoices"
  ON public.purchase_invoices
  FOR SELECT
  TO authenticated
  USING (
    public.user_has_permission('finance.purchase', auth.uid())
    OR public.user_has_permission('action.finance.purchase.view', auth.uid())
  );

CREATE POLICY "Authorized roles can insert purchase_invoices"
  ON public.purchase_invoices
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.finance.purchase.create', auth.uid()));

CREATE POLICY "Authorized roles can update purchase_invoices"
  ON public.purchase_invoices
  FOR UPDATE
  TO authenticated
  USING (
    public.user_has_permission('action.finance.purchase.edit', auth.uid())
    OR public.user_has_permission('action.finance.purchase.approve', auth.uid())
    OR public.user_has_permission('action.finance.purchase.pay', auth.uid())
  )
  WITH CHECK (
    public.user_has_permission('action.finance.purchase.edit', auth.uid())
    OR public.user_has_permission('action.finance.purchase.approve', auth.uid())
    OR public.user_has_permission('action.finance.purchase.pay', auth.uid())
  );

CREATE POLICY "Authorized roles can delete purchase_invoices"
  ON public.purchase_invoices
  FOR DELETE
  TO authenticated
  USING (public.user_has_permission('action.finance.purchase.delete', auth.uid()));

DROP POLICY IF EXISTS "admin_accounts_manage_purchase_invoice_items" ON public.purchase_invoice_items;
DROP POLICY IF EXISTS "warehouse_select_purchase_invoice_items" ON public.purchase_invoice_items;
DROP POLICY IF EXISTS "warehouse_insert_purchase_invoice_items" ON public.purchase_invoice_items;
DROP POLICY IF EXISTS "warehouse_update_purchase_invoice_items" ON public.purchase_invoice_items;

CREATE POLICY "Authorized roles can select purchase_invoice_items"
  ON public.purchase_invoice_items
  FOR SELECT
  TO authenticated
  USING (
    public.user_has_permission('finance.purchase', auth.uid())
    OR public.user_has_permission('action.finance.purchase.view', auth.uid())
  );

CREATE POLICY "Authorized roles can insert purchase_invoice_items"
  ON public.purchase_invoice_items
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.finance.purchase.create', auth.uid()));

CREATE POLICY "Authorized roles can update purchase_invoice_items"
  ON public.purchase_invoice_items
  FOR UPDATE
  TO authenticated
  USING (
    public.user_has_permission('action.finance.purchase.edit', auth.uid())
    OR public.user_has_permission('action.finance.purchase.approve', auth.uid())
  )
  WITH CHECK (
    public.user_has_permission('action.finance.purchase.edit', auth.uid())
    OR public.user_has_permission('action.finance.purchase.approve', auth.uid())
  );

CREATE POLICY "Authorized roles can delete purchase_invoice_items"
  ON public.purchase_invoice_items
  FOR DELETE
  TO authenticated
  USING (public.user_has_permission('action.finance.purchase.delete', auth.uid()));

-- 4. Permission-aware RLS on Batches INSERT/UPDATE
DROP POLICY IF EXISTS "Admin, warehouse, and sales can insert batches" ON public.batches;
CREATE POLICY "Authorized roles can insert batches"
  ON public.batches
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.batches.create', auth.uid()));

DROP POLICY IF EXISTS "Admin, warehouse, and sales can update batches" ON public.batches;
CREATE POLICY "Authorized roles can update batches"
  ON public.batches
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.batches.edit', auth.uid()))
  WITH CHECK (public.user_has_permission('action.batches.edit', auth.uid()));

-- 5. Server-side permission enforcement inside adjust_batch_stock_atomic
CREATE OR REPLACE FUNCTION public.adjust_batch_stock_atomic(
  p_batch_id uuid,
  p_quantity_change numeric,
  p_transaction_type text,
  p_reference_id uuid DEFAULT NULL::uuid,
  p_notes text DEFAULT NULL::text,
  p_created_by uuid DEFAULT NULL::uuid,
  p_operation_id uuid DEFAULT NULL::uuid
)
RETURNS TABLE(new_stock numeric, transaction_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role'
     AND NOT public.user_has_permission('action.inventory.adjust', auth.uid()) THEN
    RAISE EXCEPTION 'Permission denied: action.inventory.adjust required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT *
  FROM private.adjust_batch_stock_atomic_impl_174710(
    p_batch_id,
    p_quantity_change,
    p_transaction_type,
    p_reference_id,
    p_notes,
    p_created_by,
    p_operation_id
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION private.adjust_batch_stock_atomic_impl_174710(uuid, numeric, text, uuid, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_batch_stock_atomic(uuid, numeric, text, uuid, text, uuid, uuid) TO authenticated;

-- 6. Permission-aware RLS for Purchase Orders, Sales Orders, and Delivery Challans (+ Item tables)
DROP POLICY IF EXISTS "Warehouse, sales, accounts, and admin can view purchase_orders" ON public.purchase_orders;
DROP POLICY IF EXISTS "Warehouse, sales, and admin can insert purchase_orders" ON public.purchase_orders;
DROP POLICY IF EXISTS "Warehouse, sales, and admin can update purchase_orders" ON public.purchase_orders;

CREATE POLICY "Authorized roles can select purchase_orders"
  ON public.purchase_orders
  FOR SELECT
  TO authenticated
  USING (public.user_has_permission('module.purchase-orders', auth.uid()));

CREATE POLICY "Authorized roles can insert purchase_orders"
  ON public.purchase_orders
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.purchase_orders.manage', auth.uid()));

CREATE POLICY "Authorized roles can update purchase_orders"
  ON public.purchase_orders
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.purchase_orders.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.purchase_orders.manage', auth.uid()));

DROP POLICY IF EXISTS "Warehouse, sales, accounts, and admin can view purchase_order_i" ON public.purchase_order_items;
DROP POLICY IF EXISTS "Warehouse, sales, and admin can insert purchase_order_items" ON public.purchase_order_items;
DROP POLICY IF EXISTS "Warehouse, sales, and admin can update purchase_order_items" ON public.purchase_order_items;
DROP POLICY IF EXISTS "Warehouse, sales, and admin can delete purchase_order_items" ON public.purchase_order_items;

CREATE POLICY "Authorized roles can select purchase_order_items"
  ON public.purchase_order_items
  FOR SELECT
  TO authenticated
  USING (public.user_has_permission('module.purchase-orders', auth.uid()));

CREATE POLICY "Authorized roles can insert purchase_order_items"
  ON public.purchase_order_items
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.purchase_orders.manage', auth.uid()));

CREATE POLICY "Authorized roles can update purchase_order_items"
  ON public.purchase_order_items
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.purchase_orders.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.purchase_orders.manage', auth.uid()));

CREATE POLICY "Authorized roles can delete purchase_order_items"
  ON public.purchase_order_items
  FOR DELETE
  TO authenticated
  USING (public.user_has_permission('action.purchase_orders.manage', auth.uid()));

DROP POLICY IF EXISTS "sales_orders_select_active_roles" ON public.sales_orders;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can insert sales_orders" ON public.sales_orders;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can update sales_orders" ON public.sales_orders;

CREATE POLICY "Authorized roles can select sales_orders"
  ON public.sales_orders
  FOR SELECT
  TO authenticated
  USING (public.user_has_permission('module.sales-orders', auth.uid()));

CREATE POLICY "Authorized roles can insert sales_orders"
  ON public.sales_orders
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.sales_orders.manage', auth.uid()));

CREATE POLICY "Authorized roles can update sales_orders"
  ON public.sales_orders
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.sales_orders.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.sales_orders.manage', auth.uid()));

DROP POLICY IF EXISTS "sales_order_items_select_active_roles" ON public.sales_order_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can insert sales_order_items" ON public.sales_order_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can update sales_order_items" ON public.sales_order_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can delete sales_order_items" ON public.sales_order_items;

CREATE POLICY "Authorized roles can select sales_order_items"
  ON public.sales_order_items
  FOR SELECT
  TO authenticated
  USING (public.user_has_permission('module.sales-orders', auth.uid()));

CREATE POLICY "Authorized roles can insert sales_order_items"
  ON public.sales_order_items
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.sales_orders.manage', auth.uid()));

CREATE POLICY "Authorized roles can update sales_order_items"
  ON public.sales_order_items
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.sales_orders.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.sales_orders.manage', auth.uid()));

CREATE POLICY "Authorized roles can delete sales_order_items"
  ON public.sales_order_items
  FOR DELETE
  TO authenticated
  USING (public.user_has_permission('action.sales_orders.manage', auth.uid()));

DROP POLICY IF EXISTS "delivery_challans_select_active_roles" ON public.delivery_challans;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can insert delivery_challans" ON public.delivery_challans;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can update delivery_challans" ON public.delivery_challans;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can delete unposted delivery_challa" ON public.delivery_challans;

CREATE POLICY "Authorized roles can select delivery_challans"
  ON public.delivery_challans
  FOR SELECT
  TO authenticated
  USING (public.user_has_permission('module.delivery-challan', auth.uid()));

CREATE POLICY "Authorized roles can insert delivery_challans"
  ON public.delivery_challans
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.delivery_challan.manage', auth.uid()));

CREATE POLICY "Authorized roles can update delivery_challans"
  ON public.delivery_challans
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.delivery_challan.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.delivery_challan.manage', auth.uid()));

CREATE POLICY "Authorized roles can delete delivery_challans"
  ON public.delivery_challans
  FOR DELETE
  TO authenticated
  USING (
    public.user_has_permission('action.delivery_challan.manage', auth.uid())
    AND approval_status <> 'approved'::dc_approval_status
  );

DROP POLICY IF EXISTS "delivery_challan_items_select_active_roles" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can insert delivery_challan_items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can update delivery_challan_items" ON public.delivery_challan_items;
DROP POLICY IF EXISTS "Admin, sales, and warehouse can delete delivery_challan_items" ON public.delivery_challan_items;

CREATE POLICY "Authorized roles can select delivery_challan_items"
  ON public.delivery_challan_items
  FOR SELECT
  TO authenticated
  USING (public.user_has_permission('module.delivery-challan', auth.uid()));

CREATE POLICY "Authorized roles can insert delivery_challan_items"
  ON public.delivery_challan_items
  FOR INSERT
  TO authenticated
  WITH CHECK (public.user_has_permission('action.delivery_challan.manage', auth.uid()));

CREATE POLICY "Authorized roles can update delivery_challan_items"
  ON public.delivery_challan_items
  FOR UPDATE
  TO authenticated
  USING (public.user_has_permission('action.delivery_challan.manage', auth.uid()))
  WITH CHECK (public.user_has_permission('action.delivery_challan.manage', auth.uid()));

CREATE POLICY "Authorized roles can delete delivery_challan_items"
  ON public.delivery_challan_items
  FOR DELETE
  TO authenticated
  USING (public.user_has_permission('action.delivery_challan.manage', auth.uid()));
