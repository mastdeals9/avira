-- =============================================================================
-- AVIRA ERP — Secure Internal-Only Exact Receipt Cost Precision Function
--
-- Hardens compute_exact_receipt_cost_idr (from 20261224240000):
--   1. Moves function to private schema (internal-only; removes public &
--      authenticated EXECUTE grants completely).
--   2. Preserves legitimate zero-value invoice lines (0 unit price & 0 total
--      returns 0.00 / 0.00000000).
--   3. Rejects negative unit prices or negative line totals and prevents
--      negative receipt valuations via GREATEST(0, ...).
--   4. Repatches private.receive_purchase_invoice_item_impl_182046 to call
--      private.compute_exact_receipt_cost_idr.
-- =============================================================================

CREATE OR REPLACE FUNCTION private.compute_exact_receipt_cost_idr(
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
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_rate numeric := COALESCE(p_exchange_rate, 0);
  v_line_qty numeric := COALESCE(p_line_quantity, 0);
  v_unit_price numeric := COALESCE(p_line_unit_price, 0);
  v_line_total numeric := p_line_total;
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
    RAISE EXCEPTION 'Purchase invoice exchange rate must be > 0' USING ERRCODE = '22023';
  END IF;
  IF v_recv_qty <= 0 THEN
    RAISE EXCEPTION 'Received quantity must be > 0' USING ERRCODE = '22023';
  END IF;
  IF v_unit_price < 0 OR COALESCE(v_line_total, 0) < 0 THEN
    RAISE EXCEPTION 'Purchase invoice unit price and line total cannot be negative' USING ERRCODE = '22023';
  END IF;
  IF v_exist_qty < 0 THEN
    RAISE EXCEPTION 'Existing received quantity cannot be negative' USING ERRCODE = '22023';
  END IF;

  -- Preserve legitimate zero-value invoice lines (e.g. free samples / bonus qty)
  IF COALESCE(v_line_total, v_unit_price * v_line_qty) = 0 THEN
    RETURN QUERY SELECT 0.00::numeric(18,2), 0.00000000::numeric(18,8);
    RETURN;
  END IF;

  -- Authoritative PI line total in functional currency (IDR)
  v_auth_line_idr := GREATEST(
    0.00::numeric(18,2),
    ROUND(COALESCE(v_line_total, v_unit_price * v_line_qty) * v_rate, 2)
  );

  SELECT COALESCE(SUM(pbcl.functional_total_cost), 0)
    INTO v_prev_received_idr
    FROM public.purchase_batch_cost_layers pbcl
   WHERE pbcl.purchase_invoice_item_id = p_purchase_invoice_item_id;

  IF v_line_qty > 0 AND v_new_cum_qty >= v_line_qty - 0.0001 THEN
    v_func_total := GREATEST(0.00::numeric(18,2), ROUND(v_auth_line_idr - v_prev_received_idr, 2));
  ELSIF v_line_qty > 0 THEN
    v_target_cum_idr := ROUND(v_auth_line_idr * (v_new_cum_qty / v_line_qty), 2);
    v_func_total := GREATEST(0.00::numeric(18,2), ROUND(v_target_cum_idr - v_prev_received_idr, 2));
  ELSE
    v_func_total := GREATEST(0.00::numeric(18,2), ROUND(v_unit_price * v_recv_qty * v_rate, 2));
  END IF;

  v_func_unit := GREATEST(0.00000000::numeric(18,8), ROUND(v_func_total / v_recv_qty, 8));
  RETURN QUERY SELECT v_func_total, v_func_unit;
END;
$function$;

REVOKE ALL ON FUNCTION private.compute_exact_receipt_cost_idr(uuid, numeric, numeric, numeric, numeric, numeric, numeric)
  FROM PUBLIC, anon, authenticated;

-- Remove public wrapper/function completely so authenticated callers cannot invoke it
DROP FUNCTION IF EXISTS public.compute_exact_receipt_cost_idr(uuid, numeric, numeric, numeric, numeric, numeric, numeric);

-- Patch private.receive_purchase_invoice_item_impl_182046 to call private schema
DO $$
DECLARE
  v_def text;
  v_old_decl text := '  v_func_unit numeric;';
  v_new_decl text := E'  v_func_unit numeric;\n  v_func_total numeric;';
BEGIN
  SELECT pg_get_functiondef('private.receive_purchase_invoice_item_impl_182046(uuid,jsonb,numeric,uuid)'::regprocedure)
    INTO v_def;

  IF position('private.compute_exact_receipt_cost_idr' IN v_def) > 0 THEN
    RAISE NOTICE 'receive_purchase_invoice_item_impl_182046 already calls private.compute_exact_receipt_cost_idr';
    RETURN;
  END IF;

  IF position('public.compute_exact_receipt_cost_idr' IN v_def) > 0 THEN
    v_def := replace(v_def, 'public.compute_exact_receipt_cost_idr', 'private.compute_exact_receipt_cost_idr');
  ELSE
    IF position('v_func_total numeric;' IN v_def) = 0 THEN
      v_def := replace(v_def, v_old_decl, v_new_decl);
    END IF;
    v_def := replace(v_def,
      'v_func_unit := round(v_tx_unit * v_rate, 8);',
      $rep$SELECT c.functional_total_cost, c.functional_unit_cost
    INTO v_func_total, v_func_unit
    FROM private.compute_exact_receipt_cost_idr(
      v_item.id, v_item.quantity, v_item.unit_price, v_item.line_total,
      v_rate, v_existing, p_received_quantity
    ) c;$rep$
    );
    v_def := replace(v_def, 'round(v_func_unit * p_received_quantity, 2)', 'v_func_total');
  END IF;

  EXECUTE v_def;
  RAISE NOTICE 'Patched receive_purchase_invoice_item_impl_182046 to call private.compute_exact_receipt_cost_idr';
END;
$$;
