-- ============================================================================
-- PROPOSAL 20270102_05 (NOT EXECUTED ON PRODUCTION)
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
-- Purpose:
--   Harden private.update_petty_cash_analytical_allocation_impl_263054 to
--   reject negative allocations and nonexistent delivery_challan_item_id
--   references server-side, while preserving general_overhead support,
--   existing posted journals, and audit trails.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION private.update_petty_cash_analytical_allocation_impl_263054(
  p_pc_id uuid,
  p_delivery_challan_id uuid DEFAULT NULL::uuid,
  p_allocations jsonb DEFAULT '[]'::jsonb
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_pc public.petty_cash_transactions%ROWTYPE;
  v_alloc_sum numeric := 0;
  v_elem jsonb;
  v_elem_amt numeric;
  v_dci_id_text text;
  v_dci_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_pc_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Petty cash transaction not found';
  END IF;

  IF p_allocations IS NOT NULL THEN
    IF jsonb_typeof(p_allocations) <> 'array' THEN
      RAISE EXCEPTION 'p_allocations must be a JSON array';
    END IF;

    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_allocations)
    LOOP
      v_elem_amt := COALESCE((v_elem->>'allocated_amount')::numeric, 0);
      IF v_elem_amt < 0 THEN
        RAISE EXCEPTION 'Negative allocation amount (%) is not allowed', v_elem_amt;
      END IF;

      IF COALESCE(v_elem->>'allocation_type', '') = 'do_item' OR (v_elem ? 'delivery_challan_item_id') THEN
        v_dci_id_text := NULLIF(trim(COALESCE(v_elem->>'delivery_challan_item_id', '')), '');
        IF v_dci_id_text IS NULL THEN
          RAISE EXCEPTION 'Delivery Challan item reference is required for do_item allocation';
        END IF;
        BEGIN
          v_dci_id := v_dci_id_text::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
          RAISE EXCEPTION 'Invalid delivery_challan_item_id UUID: %', v_dci_id_text;
        END;
        IF NOT EXISTS (SELECT 1 FROM public.delivery_challan_items dci WHERE dci.id = v_dci_id) THEN
          RAISE EXCEPTION 'Delivery Challan item (%) does not exist', v_dci_id;
        END IF;
      END IF;

      v_alloc_sum := v_alloc_sum + v_elem_amt;
    END LOOP;

    IF v_alloc_sum > COALESCE(v_pc.amount, 0) + 0.05 THEN
      RAISE EXCEPTION 'Allocated total (%) exceeds petty cash amount (%)', v_alloc_sum, v_pc.amount;
    END IF;
  END IF;

  UPDATE public.petty_cash_transactions
     SET delivery_challan_id = p_delivery_challan_id,
         sales_order_allocations = COALESCE(p_allocations, '[]'::jsonb)
   WHERE id = p_pc_id;

  RETURN p_pc_id;
END;
$function$;

COMMIT;

-- ============================================================================
-- COMPLETE EXECUTABLE ROLLBACK SQL:
-- ============================================================================
/*
BEGIN;
CREATE OR REPLACE FUNCTION private.update_petty_cash_analytical_allocation_impl_263054(
  p_pc_id uuid,
  p_delivery_challan_id uuid DEFAULT NULL::uuid,
  p_allocations jsonb DEFAULT '[]'::jsonb
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_pc public.petty_cash_transactions%ROWTYPE;
  v_alloc_sum numeric := 0;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_pc_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Petty cash transaction not found';
  END IF;

  IF p_allocations IS NOT NULL AND jsonb_typeof(p_allocations) = 'array' AND jsonb_array_length(p_allocations) > 0 THEN
    SELECT COALESCE(SUM(COALESCE((elem->>'allocated_amount')::numeric, 0)), 0)
      INTO v_alloc_sum
      FROM jsonb_array_elements(p_allocations) AS elem;
    IF v_alloc_sum > COALESCE(v_pc.amount, 0) + 0.05 THEN
      RAISE EXCEPTION 'Allocated total (%) exceeds petty cash amount (%)', v_alloc_sum, v_pc.amount;
    END IF;
  END IF;

  UPDATE public.petty_cash_transactions
     SET delivery_challan_id = p_delivery_challan_id,
         sales_order_allocations = COALESCE(p_allocations, '[]'::jsonb)
   WHERE id = p_pc_id;

  RETURN p_pc_id;
END;
$function$;
COMMIT;
*/
