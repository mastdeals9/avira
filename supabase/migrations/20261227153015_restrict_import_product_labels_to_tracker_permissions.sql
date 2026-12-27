-- Synchronized verbatim from production Supabase migration 20261227153015.
-- Do NOT reapply to production; already recorded in production schema_migrations.

CREATE OR REPLACE FUNCTION public.get_import_shipment_product_labels(p_shipment_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(product_id uuid, product_name text, product_code text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT DISTINCT p.id,p.product_name::text,p.product_code::text
 FROM public.import_shipment_items si JOIN public.products p ON p.id=si.product_id
 WHERE (p_shipment_id IS NULL OR si.shipment_id=p_shipment_id)
 AND EXISTS (SELECT 1 FROM public.user_profiles u WHERE u.id=auth.uid() AND u.is_active IS TRUE)
 AND (public.user_has_permission('import_control.view'::text)
 OR public.user_has_permission('import_control.manage_shipments'::text)
 OR public.user_has_permission('module.import-control-tower'::text))
$function$;
