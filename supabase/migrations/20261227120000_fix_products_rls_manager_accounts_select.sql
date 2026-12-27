-- Fix products SELECT RLS policy so active manager and accounts roles
-- (e.g., Import Operations, Pharmacist, Finance) can view linked product names
-- across Import Container Tracker, Document Bank, and Finance screens.
--
-- Matches existing public.product_sources SELECT role scope plus auditor_ca.
-- Does NOT grant INSERT / UPDATE / DELETE privileges to manager or accounts.

BEGIN;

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
          ARRAY['admin'::text, 'manager'::text, 'accounts'::text, 'sales'::text, 'warehouse'::text, 'auditor_ca'::text]
        )
    )
  );

COMMIT;
