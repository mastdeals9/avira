-- =============================================================================
-- AVIRA ERP — Permanent Exact Purchase Receipt Cost Precision
-- Local migration — DO NOT DEPLOY without approval.
--
-- Root cause fixed:
--   private.receive_purchase_invoice_item_impl_182046 previously computed
--   round(round(unit_price * exchange_rate, 8) * received_quantity, 2),
--   ignoring the authoritative PI line_total and cumulative partial receipts.
--   This caused rounding drift on fractional quantities / partial receipts:
--     - E0000244/2627 (BDM/2609056): Rp 59.75
--     - E0000221/2526 (1699/2025):   Rp 6.00
--
-- Fix:
--   Creates public.compute_exact_receipt_cost_idr() implementing exact
--   cumulative allocation against authoritative ROUND(line_total * rate, 2),
--   and patches private.receive_purchase_invoice_item_impl_182046 in place
--   so every full and partial receipt sums to the exact PI line total in IDR.
--
-- No historical accounting journals or balancing plugs are created here.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.compute_exact_receipt_cost_idr(
  p_purchase_invoice_item_id uuid,
  p_line_quantity numeric,
  p_line_unit_price numeric,
  p_line_total numeric,
  p_exchange_rate numeric,
  p_existing_received_qty numeric,
  p_received_quantity numeric
)
RETURNS TABLE (
  functional_total_cost numeric(18,2),
  functional_unit_cost numeric(18,8)
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_rate numeric := COALESCE(p_exchange_rate, 0);
  v_line_qty numeric := COALESCE(p_line_quantity, 0);
  v_exist_qty numeric := COALESCE(p_existing_received_qty, 0);
  v_recv_qty numeric := COALESCE(p_received_quantity, 0);
  v_new_cum_qty numeric := v_exist_qty + v_recv_qty;
  v_auth_line_idr numeric(18,2);
  v_prev_received_idr numeric(18,2) := 0;
  v_target_cum_idr numeric(18,2);
  v_func_total numeric(18,2);
  v_func_unit numeric(18,8);
BEGIN
  IF v_rate <= 0 THEN
    RAISE EXCEPTION 'Purchase invoice exchange rate must be > 0';
  END IF;
  IF v_recv_qty <= 0 THEN
    RAISE EXCEPTION 'Received quantity must be > 0';
  END IF;

  -- Authoritative PI line total in functional currency (IDR)
  v_auth_line_idr := ROUND(
    COALESCE(
      NULLIF(p_line_total, 0),
      COALESCE(p_line_unit_price, 0) * v_line_qty
    ) * v_rate,
    2
  );

  -- Exact sum of previously received cost layers for this PI line
  SELECT COALESCE(SUM(pbcl.functional_total_cost), 0)
    INTO v_prev_received_idr
    FROM public.purchase_batch_cost_layers pbcl
   WHERE pbcl.purchase_invoice_item_id = p_purchase_invoice_item_id;

  -- Final/full receipt absorbs any sub-cent rounding remainder so cumulative sum
  -- equals authoritative ROUND(line_total * exchange_rate, 2) exactly.
  IF v_line_qty > 0 AND v_new_cum_qty >= v_line_qty - 0.0001 THEN
    v_func_total := ROUND(v_auth_line_idr - v_prev_received_idr, 2);
  ELSIF v_line_qty > 0 THEN
    v_target_cum_idr := ROUND(v_auth_line_idr * (v_new_cum_qty / v_line_qty), 2);
    v_func_total := ROUND(v_target_cum_idr - v_prev_received_idr, 2);
  ELSE
    v_func_total := ROUND(COALESCE(p_line_unit_price, 0) * v_recv_qty * v_rate, 2);
  END IF;

  v_func_unit := ROUND(v_func_total / v_recv_qty, 8);
  RETURN QUERY SELECT v_func_total, v_func_unit;
END;
$function$;

REVOKE ALL ON FUNCTION public.compute_exact_receipt_cost_idr(uuid, numeric, numeric, numeric, numeric, numeric, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_exact_receipt_cost_idr(uuid, numeric, numeric, numeric, numeric, numeric, numeric) TO authenticated, service_role;

-- Patch private.receive_purchase_invoice_item_impl_182046 in place without
-- altering any unrelated line of its locking, container, or approval logic.
DO $$
DECLARE
  v_def text;
  v_old_calc text := $old$   v_tx_unit := coalesce(v_item.unit_price, 0);
   v_func_unit := round(v_tx_unit * v_rate, 8);$old$;
  v_new_calc text := $new$   v_tx_unit := coalesce(v_item.unit_price, 0);
   SELECT c.functional_total_cost, c.functional_unit_cost
     INTO v_func_total, v_func_unit
     FROM public.compute_exact_receipt_cost_idr(
       v_item.id, v_item.quantity, v_item.unit_price, v_item.line_total,
       v_rate, v_existing, p_received_quantity
     ) c;$new$;
  v_old_decl text := '  v_func_unit numeric;';
  v_new_decl text := E'  v_func_unit numeric;\n  v_func_total numeric;';
BEGIN
  SELECT pg_get_functiondef('private.receive_purchase_invoice_item_impl_182046(uuid,jsonb,numeric,uuid)'::regprocedure)
    INTO v_def;

  IF position('compute_exact_receipt_cost_idr' IN v_def) > 0 THEN
    RAISE NOTICE 'receive_purchase_invoice_item_impl_182046 already patched — skipping';
    RETURN;
  END IF;

  IF position(v_old_decl IN v_def) = 0 THEN
    RAISE EXCEPTION 'Could not locate v_func_unit declaration in receive_purchase_invoice_item_impl_182046';
  END IF;

  v_def := replace(v_def, v_old_decl, v_new_decl);
  v_def := replace(v_def,
    'v_func_unit := round(v_tx_unit * v_rate, 8);',
    $rep$SELECT c.functional_total_cost, c.functional_unit_cost
    INTO v_func_total, v_func_unit
    FROM public.compute_exact_receipt_cost_idr(
      v_item.id, v_item.quantity, v_item.unit_price, v_item.line_total,
      v_rate, v_existing, p_received_quantity
    ) c;$rep$
  );
  v_def := replace(v_def, 'round(v_func_unit * p_received_quantity, 2)', 'v_func_total');

  EXECUTE v_def;
  RAISE NOTICE 'Patched receive_purchase_invoice_item_impl_182046 with exact cumulative receipt cost precision';
END;
$$;
