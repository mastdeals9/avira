-- Migration: Fix record "old" has no field "status" in inventory_v1_guard_source_delete()
-- Forward-only additive migration (do not apply to production without separate approval).
--
-- Root cause:
--   guard_dc_canonical_history_delete on delivery_challans executes inventory_v1_guard_source_delete().
--   Previously, the ELSIF branch `ELSIF TG_TABLE_NAME = 'material_returns' AND OLD.status IN (...)`
--   caused PL/pgSQL to evaluate OLD.status when a delivery_challans row without canonical stock
--   history was deleted, failing with: record "old" has no field "status" (delivery_challans has
--   approval_status, not status).
--
-- Fix:
--   Separate TG_TABLE_NAME checks into nested IF blocks so OLD.status is only evaluated on
--   tables that actually have a status column.

CREATE OR REPLACE FUNCTION public.inventory_v1_guard_source_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'delivery_challans' THEN
    IF EXISTS (
      SELECT 1 FROM public.inventory_transactions
      WHERE reference_id = OLD.id
        AND reference_type = 'delivery_challan'
        AND metadata->>'canonical_engine_version' = '1.0'
    ) THEN
      RAISE EXCEPTION 'Delivery Challan with canonical stock history cannot be deleted; cancel/reverse it';
    END IF;
  ELSIF TG_TABLE_NAME = 'material_returns' THEN
    IF OLD.status IN ('approved', 'completed') THEN
      RAISE EXCEPTION 'Approved Material Return cannot be deleted; reverse it first';
    END IF;
  ELSIF TG_TABLE_NAME = 'credit_notes' THEN
    IF OLD.status = 'approved' THEN
      RAISE EXCEPTION 'Approved Credit Note cannot be deleted; reverse it first';
    END IF;
  ELSIF TG_TABLE_NAME = 'stock_rejections' THEN
    IF OLD.status IN ('approved', 'disposed') THEN
      RAISE EXCEPTION 'Approved Stock Rejection cannot be deleted; reverse it first';
    END IF;
  END IF;

  RETURN OLD;
END;
$function$;
