-- Least-privilege solution for Import Container Tracker product labels.
--
-- Replaces any broad SELECT expansion on public.products.
-- Does NOT expose unrelated products, supplier info, stock balances,
-- purchase prices, or other product columns to manager / accounts users.
--
-- Grants active manager, accounts, admin, sales, warehouse, and auditor_ca
-- users (or users holding import_control.view) access ONLY to
-- (product_id, product_name, product_code) for products linked to
-- import_shipment_items.

BEGIN;

-- 1. Preserve narrow SELECT policy on public.products (original role scope).
DROP POLICY IF EXISTS "Allow users to view products" ON public.products;

CREATE POLICY "Allow users to view products"
  ON public.products
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.user_profiles
      WHERE user_profiles.id = (SELECT auth.uid())
        AND COALESCE(user_profiles.is_active, true) = true
        AND user_profiles.role = ANY (
          ARRAY['admin'::text, 'sales'::text, 'warehouse'::text, 'auditor_ca'::text]
        )
    )
  );

-- 2. Narrow SECURITY DEFINER RPC returning ONLY (product_id, product_name, product_code)
--    for products actually linked to import_shipment_items.
CREATE OR REPLACE FUNCTION public.get_import_shipment_product_labels(
  p_shipment_id uuid DEFAULT NULL
)
RETURNS TABLE (
  product_id uuid,
  product_name text,
  product_code text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_authorized boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles up
    WHERE up.id = v_uid
      AND COALESCE(up.is_active, true) = true
      AND (
        up.role = ANY (ARRAY['admin'::text, 'manager'::text, 'accounts'::text, 'sales'::text, 'warehouse'::text, 'auditor_ca'::text])
        OR EXISTS (
          SELECT 1
          FROM public.user_permission_overrides ov
          WHERE ov.user_id = up.id
            AND ov.permission_key = 'import_control.view'
            AND ov.effect = 'allow'
        )
      )
  ) INTO v_authorized;

  IF NOT v_authorized THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT DISTINCT
    p.id AS product_id,
    p.product_name::text AS product_name,
    p.product_code::text AS product_code
  FROM public.import_shipment_items isi
  JOIN public.products p ON p.id = isi.product_id
  WHERE (p_shipment_id IS NULL OR isi.shipment_id = p_shipment_id);
END;
$$;

REVOKE ALL ON FUNCTION public.get_import_shipment_product_labels(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_import_shipment_product_labels(uuid) TO authenticated, service_role;

COMMIT;
