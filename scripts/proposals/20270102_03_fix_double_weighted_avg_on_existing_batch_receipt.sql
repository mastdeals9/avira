-- =============================================================================
-- PROPOSAL 20270102_03: Fix double weighted-average on existing-batch receiving
-- Root Cause:
--   receive_purchase_invoice_item inserts a row into purchase_batch_cost_layers,
--   which fires trg_sync_batch_cost_summary_from_layers -> sync_batch_cost_summary_from_layers()
--   and updates batches.cost_per_unit / landed_cost_per_unit to the exact weighted average.
--   Immediately afterward, receive_purchase_invoice_item calls apply_batch_receipt_weighted_average(),
--   which reads the already-updated batches.cost_per_unit as prior_cost and applies the
--   weighted average a second time (e.g. (100*180k + 50*360k)/150 = 240k becomes 280k).
-- Fix:
--   When purchase_batch_cost_layers rows exist for p_batch_id, delegate directly to
--   public.sync_batch_cost_summary_from_layers(p_batch_id) instead of re-weighting.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.apply_batch_receipt_weighted_average(
  p_batch_id uuid,
  p_received_quantity numeric,
  p_receipt_unit_cost numeric
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  b public.batches%ROWTYPE;
  prior_qty numeric;
  prior_cost numeric;
  new_cost numeric;
BEGIN
  IF p_batch_id IS NULL OR COALESCE(p_received_quantity, 0) <= 0 THEN
    RETURN;
  END IF;

  SELECT * INTO b FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND OR COALESCE(b.cost_locked, false) = true THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.purchase_batch_cost_layers pbcl WHERE pbcl.batch_id = p_batch_id
  ) THEN
    PERFORM public.sync_batch_cost_summary_from_layers(p_batch_id);
    RETURN;
  END IF;

  prior_qty := GREATEST(COALESCE(b.current_stock, 0) - p_received_quantity, 0);
  prior_cost := COALESCE(NULLIF(b.cost_per_unit, 0), NULLIF(b.landed_cost_per_unit, 0), NULLIF(b.import_price, 0), 0);
  new_cost := CASE
    WHEN prior_qty <= 0 THEN p_receipt_unit_cost
    ELSE ((prior_qty * prior_cost) + (p_received_quantity * p_receipt_unit_cost)) / NULLIF(prior_qty + p_received_quantity, 0)
  END;
  UPDATE public.batches
     SET cost_per_unit = ROUND(new_cost, 8),
         landed_cost_per_unit = ROUND(new_cost, 8),
         updated_at = now()
   WHERE id = p_batch_id
     AND COALESCE(cost_locked, false) = false;
END;
$$;

COMMIT;

-- =============================================================================
-- ROLLBACK SQL (Restores exact pre-proposal definition):
-- =============================================================================
/*
BEGIN;
CREATE OR REPLACE FUNCTION public.apply_batch_receipt_weighted_average(
  p_batch_id uuid,
  p_received_quantity numeric,
  p_receipt_unit_cost numeric
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  b public.batches%ROWTYPE;
  prior_qty numeric;
  prior_cost numeric;
  new_cost numeric;
BEGIN
  SELECT * INTO b FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND OR p_received_quantity <= 0 THEN RETURN; END IF;
  prior_qty := GREATEST(COALESCE(b.current_stock, 0) - p_received_quantity, 0);
  prior_cost := COALESCE(NULLIF(b.cost_per_unit, 0), NULLIF(b.landed_cost_per_unit, 0), NULLIF(b.import_price, 0), 0);
  new_cost := CASE
    WHEN prior_qty <= 0 THEN p_receipt_unit_cost
    ELSE ((prior_qty * prior_cost) + (p_received_quantity * p_receipt_unit_cost)) / NULLIF(prior_qty + p_received_quantity, 0)
  END;
  UPDATE public.batches
     SET cost_per_unit = ROUND(new_cost, 8),
         landed_cost_per_unit = ROUND(new_cost, 8),
         updated_at = now()
   WHERE id = p_batch_id
     AND COALESCE(cost_locked, false) = false;
END;
$$;
COMMIT;
*/
