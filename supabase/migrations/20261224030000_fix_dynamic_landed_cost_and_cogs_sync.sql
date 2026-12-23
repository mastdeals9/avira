-- =============================================================================
-- AVIRA ERP — Dynamic Landed-Cost & FIFO COGS Synchronization Fix
-- Branch: main (NOT applied to production yet — verify in ROLLBACK first!)
--
-- Confirmed live discrepancies (read-only forensics, 2026-12-23):
--   - PRGI/B2606008 (E0000117/2627): alloc 26,234,687.00 vs pool 24,734,688.00 (+1,499,999.00)
--   - EX/PG/26-27/M014 (E0000120/2627): alloc 24,271,958.00 vs pool 23,801,220.00 (+470,738.00)
--     Note: auto FIFO propagation on M014 is blocked by an approved physical
--     return (CN-26-0024) preceding a later sale; requires return-aware FIFO.
--   - 1st 20MT FCL NOV 25: alloc 34,975,858.59 vs pool 34,049,504.00 (+926,354.59)
--
-- Root causes fixed here (zero balancing plugs, zero bulk historical repairs):
--   1. Propagate COGS whenever ANY individual FIFO layer's unit cost or
--      landed_cost_amount changes — even if weighted-average batch cost is
--      unchanged.
--   2. Propagate COGS whenever import_cost_allocated changes — including on
--      fully sold batches (current_stock = 0).
--   3. Add read-only vw_container_landed_cost_drift monitor exposing any
--      container where SUM(import_cost_allocated) <> live landed-cost pool.
-- =============================================================================

-- 1. Read-only drift monitor (never hides stale allocations or locked drift)
CREATE OR REPLACE VIEW public.vw_container_landed_cost_drift
WITH (security_invoker = true) AS
SELECT
  ic.id AS import_container_id,
  ic.container_ref,
  COUNT(b.id)::int AS batch_count,
  BOOL_OR(COALESCE(b.cost_locked, false)) AS has_locked_batches,
  ROUND(public.calculate_container_landed_cost_pool(ic.id)::numeric, 2) AS live_pool_idr,
  ROUND(COALESCE(SUM(b.import_cost_allocated), 0)::numeric, 2) AS allocated_total_idr,
  ROUND((COALESCE(SUM(b.import_cost_allocated), 0) - public.calculate_container_landed_cost_pool(ic.id))::numeric, 2) AS drift_allocated_minus_pool
FROM public.import_containers ic
LEFT JOIN public.batches b ON b.import_container_id = ic.id
GROUP BY ic.id, ic.container_ref
HAVING ABS(COALESCE(SUM(b.import_cost_allocated), 0) - public.calculate_container_landed_cost_pool(ic.id)) > 0.01;

-- 2. Upgrade recalculate_batch_landed_cost to propagate on allocation delta too
CREATE OR REPLACE FUNCTION public.recalculate_batch_landed_cost(p_batch_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_direct_cost numeric;
  v_b record;
  v_new_unit_cost numeric;
  v_old_unit_cost numeric;
  v_old_alloc numeric;
BEGIN
  SELECT * INTO v_b FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF v_b.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(v_b.import_container_id);
    RETURN;
  END IF;

  v_direct_cost := ROUND(public.calculate_batch_direct_landed_cost(p_batch_id), 2);
  v_old_alloc := ROUND(COALESCE(v_b.import_cost_allocated, 0), 2);

  IF COALESCE(v_b.cost_locked, false) THEN
    IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') <> 'on'
       AND ABS(v_old_alloc - v_direct_cost) > 0.01 THEN
      RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
        COALESCE(v_b.batch_number, v_b.id::text),
        v_old_alloc,
        v_direct_cost
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;

  v_new_unit_cost := ROUND(
    COALESCE(v_b.import_price, 0)
    + COALESCE(v_b.duty_charges, 0)
    + COALESCE(v_b.freight_charges, 0) / NULLIF(v_b.import_quantity, 0)
    + COALESCE(v_b.other_charges, 0) / NULLIF(v_b.import_quantity, 0)
    + v_direct_cost / NULLIF(v_b.import_quantity, 0),
    8
  );
  v_old_unit_cost := ROUND(COALESCE(v_b.landed_cost_per_unit, v_b.cost_per_unit, 0), 8);

  UPDATE public.batches
     SET import_cost_allocated = v_direct_cost,
         final_landed_cost = ROUND((COALESCE(v_b.import_price, 0) + COALESCE(v_b.duty_charges, 0)) * COALESCE(v_b.import_quantity, 0) + COALESCE(v_b.freight_charges, 0) + COALESCE(v_b.other_charges, 0) + v_direct_cost, 2),
         landed_cost_per_unit = v_new_unit_cost,
         cost_per_unit = v_new_unit_cost,
         updated_at = now()
   WHERE id = p_batch_id;

  -- Propagate whenever unit cost OR allocated cost changes (incl. fully sold batches)
  IF (v_new_unit_cost IS DISTINCT FROM v_old_unit_cost)
     OR (ABS(v_direct_cost - v_old_alloc) > 0.01) THEN
    PERFORM public.propagate_batch_cost_change(p_batch_id);
  END IF;
END;
$function$;

-- 3. Upgrade private.reallocate_container_costs_impl_95382 to detect per-layer
--    FIFO cost changes even when weighted-average batch unit cost is unchanged.
CREATE OR REPLACE FUNCTION private.reallocate_container_costs_impl_95382(p_container_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_container record;
  v_shared_pool numeric;
  v_total_alloc_basis numeric := 0;
  v_method text;
  l record;
  v_batch_id uuid;
  v_batch_rec record;
  v_batch_cost numeric;
  v_batch_duty_total numeric;
  v_batch_layer_qty_sum numeric;
  v_batch_duty_alloc_sum numeric := 0;
  v_curr_batch_id uuid := NULL;
  v_last_layer_in_batch uuid;
  v_layer_duty numeric;
  v_layer_shared numeric;
  v_total_landed numeric;
  v_new_layer_unit_cost numeric;
  v_layer_changed_batches uuid[] := ARRAY[]::uuid[];
  v_affected_batches uuid[] := ARRAY[]::uuid[];
  v_pre_unit_costs jsonb := '{}'::jsonb;
  total_val numeric;
  batch_cost numeric;
  v_new_unit_cost numeric;
  v_new_landed_unit_cost numeric;
  v_new_alloc numeric;
  v_new_batch_alloc numeric;
  v_old_batch_alloc numeric;
  v_old_unit_cost numeric;
  v_authorized_locked_recalc boolean := false;
BEGIN
  IF auth.role() = 'anon' THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  ELSIF auth.role() = 'authenticated'
    AND NOT public.inventory_v1_actor_allowed(ARRAY['admin', 'accounts', 'warehouse']::text[]) THEN
    RAISE EXCEPTION 'Permission denied: role cannot reallocate container costs' USING ERRCODE = '42501';
  END IF;

  v_authorized_locked_recalc := (
    COALESCE(current_setting('app.allow_locked_cost_recalc', true), 'off') = 'on'
    OR auth.role() IS NULL
    OR auth.role() IN ('service_role', 'postgres')
    OR public.inventory_v1_actor_allowed(ARRAY['admin', 'accounts', 'warehouse']::text[])
  );

  PERFORM pg_advisory_xact_lock(hashtext('reallocate_container:' || p_container_id::text));

  SELECT id, allocation_method, import_date, created_at INTO v_container
    FROM public.import_containers
   WHERE id = p_container_id;

  IF NOT FOUND THEN RETURN; END IF;

  v_shared_pool := public.calculate_container_landed_cost_pool(p_container_id);
  v_method := COALESCE(v_container.allocation_method, 'invoice_value');

  UPDATE public.purchase_batch_cost_layers cl
     SET import_container_id = p_container_id
   WHERE cl.import_container_id IS NULL
     AND cl.batch_id IN (
       SELECT b.id FROM public.batches b WHERE b.import_container_id = p_container_id
     );

  IF EXISTS (SELECT 1 FROM public.purchase_batch_cost_layers WHERE import_container_id = p_container_id) THEN
    SELECT COALESCE(jsonb_object_agg(b.id::text, ROUND(COALESCE(b.cost_per_unit, b.landed_cost_per_unit, 0), 8)), '{}'::jsonb)
      INTO v_pre_unit_costs
      FROM public.batches b
     WHERE b.id IN (
       SELECT DISTINCT cl.batch_id FROM public.purchase_batch_cost_layers cl WHERE cl.import_container_id = p_container_id
     );

    PERFORM set_config('app.defer_cogs_propagation', 'on', true);
    BEGIN
      IF v_method = 'quantity' THEN
        SELECT COALESCE(SUM(quantity), 0) INTO v_total_alloc_basis
          FROM public.purchase_batch_cost_layers
         WHERE import_container_id = p_container_id;
      ELSE
        SELECT COALESCE(SUM(
          COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) * cl.quantity
        ), 0) INTO v_total_alloc_basis
          FROM public.purchase_batch_cost_layers cl
          JOIN public.batches b ON b.id = cl.batch_id
         WHERE cl.import_container_id = p_container_id;
      END IF;

      FOR l IN
        SELECT cl.id, cl.batch_id, cl.quantity,
               cl.landed_cost_amount AS existing_landed_cost_amount,
               cl.final_functional_unit_cost AS existing_final_unit_cost,
               COALESCE(NULLIF(cl.functional_unit_cost, 0), b.import_price, 0) AS functional_unit_cost,
               COALESCE(NULLIF(b.actual_duty_charges, 0), COALESCE(b.duty_charges, 0) * COALESCE(b.import_quantity, 0), 0) AS batch_total_duty,
               b.exchange_rate_usd_to_idr AS batch_fx,
               COALESCE(b.cost_locked, false) AS cost_locked,
               b.batch_number
          FROM public.purchase_batch_cost_layers cl
          JOIN public.batches b ON b.id = cl.batch_id
         WHERE cl.import_container_id = p_container_id
         ORDER BY cl.batch_id, cl.created_at, cl.id
         FOR UPDATE OF cl
      LOOP
        IF v_curr_batch_id IS DISTINCT FROM l.batch_id THEN
          v_curr_batch_id := l.batch_id;
          v_batch_duty_alloc_sum := 0;
          SELECT COALESCE(SUM(quantity), 0) INTO v_batch_layer_qty_sum
            FROM public.purchase_batch_cost_layers
           WHERE batch_id = l.batch_id AND import_container_id = p_container_id;
          SELECT id INTO v_last_layer_in_batch
            FROM public.purchase_batch_cost_layers
           WHERE batch_id = l.batch_id AND import_container_id = p_container_id
           ORDER BY created_at DESC, id DESC
           LIMIT 1;
        END IF;

        IF v_total_alloc_basis > 0 THEN
          IF v_method = 'quantity' THEN
            v_layer_shared := ROUND(v_shared_pool * (l.quantity / v_total_alloc_basis), 2);
          ELSE
            v_layer_shared := ROUND(v_shared_pool * ((l.functional_unit_cost * l.quantity) / v_total_alloc_basis), 2);
          END IF;
        ELSE
          v_layer_shared := 0;
        END IF;

        v_batch_duty_total := COALESCE(l.batch_total_duty, 0);
        IF v_batch_duty_total > 0 AND v_batch_layer_qty_sum > 0 THEN
          IF l.id = v_last_layer_in_batch THEN
            v_layer_duty := ROUND(GREATEST(v_batch_duty_total - v_batch_duty_alloc_sum, 0), 2);
          ELSE
            v_layer_duty := ROUND(v_batch_duty_total * (l.quantity / v_batch_layer_qty_sum), 2);
            v_batch_duty_alloc_sum := v_batch_duty_alloc_sum + v_layer_duty;
          END IF;
        ELSE
          v_layer_duty := 0;
        END IF;

        v_total_landed := v_layer_duty + v_layer_shared;
        v_new_layer_unit_cost := ROUND(l.functional_unit_cost + (v_total_landed / NULLIF(l.quantity, 0)), 8);

        IF l.cost_locked THEN
          IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') = 'on' THEN
            CONTINUE;
          ELSIF NOT v_authorized_locked_recalc
                AND ABS(COALESCE(l.existing_landed_cost_amount, 0) - v_total_landed) > 0.01 THEN
            RAISE EXCEPTION 'Batch % is cost-locked (locked landed cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
              COALESCE(l.batch_number, l.batch_id::text),
              COALESCE(l.existing_landed_cost_amount, 0),
              v_total_landed
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;

        -- Track ANY individual FIFO layer cost change even when weighted-average is unchanged
        IF ABS(COALESCE(l.existing_landed_cost_amount, 0) - v_total_landed) > 0.005
           OR COALESCE(l.existing_final_unit_cost, 0) IS DISTINCT FROM v_new_layer_unit_cost THEN
          IF NOT (l.batch_id = ANY(v_layer_changed_batches)) THEN
            v_layer_changed_batches := array_append(v_layer_changed_batches, l.batch_id);
          END IF;
        END IF;

        UPDATE public.purchase_batch_cost_layers
           SET functional_unit_cost = l.functional_unit_cost,
               functional_total_cost = ROUND(l.functional_unit_cost * l.quantity, 2),
               exchange_rate = COALESCE(NULLIF(l.batch_fx, 0), exchange_rate),
               landed_cost_amount = v_total_landed,
               final_functional_unit_cost = v_new_layer_unit_cost
         WHERE id = l.id;
      END LOOP;

      FOR v_batch_id IN
        SELECT DISTINCT cl.batch_id
          FROM public.purchase_batch_cost_layers cl
         WHERE cl.import_container_id = p_container_id
      LOOP
        SELECT * INTO v_batch_rec FROM public.batches WHERE id = v_batch_id FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;
        IF COALESCE(v_batch_rec.cost_locked, false)
           AND COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') = 'on' THEN
          CONTINUE;
        END IF;

        SELECT COALESCE(SUM(quantity * final_functional_unit_cost) / NULLIF(SUM(quantity), 0), 0)
          INTO v_batch_cost
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = v_batch_id;

        v_new_unit_cost := ROUND(v_batch_cost, 8);
        v_new_landed_unit_cost := ROUND(v_batch_cost, 8);
        v_old_unit_cost := COALESCE((v_pre_unit_costs ->> v_batch_id::text)::numeric, 0);
        v_old_batch_alloc := ROUND(COALESCE(v_batch_rec.import_cost_allocated, 0), 2);

        SELECT COALESCE(SUM(landed_cost_amount), 0) INTO v_new_alloc
          FROM public.purchase_batch_cost_layers
         WHERE batch_id = v_batch_id;

        v_new_batch_alloc := ROUND(v_new_alloc - COALESCE(NULLIF(v_batch_rec.actual_duty_charges, 0), COALESCE(v_batch_rec.duty_charges, 0) * COALESCE(v_batch_rec.import_quantity, 0), 0), 2);

        UPDATE public.batches b
           SET cost_per_unit = v_new_unit_cost,
               landed_cost_per_unit = v_new_landed_unit_cost,
               final_landed_cost = ROUND(v_batch_cost * COALESCE(import_quantity, 1), 2),
               import_cost_allocated = v_new_batch_alloc,
               updated_at = now()
         WHERE id = v_batch_id;

        -- Propagate when weighted-avg cost changed OR ANY FIFO layer shifted OR allocated cost changed
        IF (v_new_unit_cost IS DISTINCT FROM v_old_unit_cost)
           OR (v_batch_id = ANY(v_layer_changed_batches))
           OR (ABS(v_new_batch_alloc - v_old_batch_alloc) > 0.01) THEN
          v_affected_batches := array_append(v_affected_batches, v_batch_id);
        END IF;
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('app.defer_cogs_propagation', 'off', true);
      RAISE;
    END;
    PERFORM set_config('app.defer_cogs_propagation', 'off', true);

    FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
      PERFORM public.propagate_batch_cost_change(v_batch_id);
    END LOOP;

    RETURN;
  END IF;

  IF v_method = 'quantity' THEN
    SELECT COALESCE(SUM(COALESCE(import_quantity, 0)), 0)
      INTO total_val
      FROM public.batches
     WHERE import_container_id = p_container_id;
  ELSE
    SELECT COALESCE(SUM(COALESCE(import_price, 0) * COALESCE(import_quantity, 0)), 0)
      INTO total_val
      FROM public.batches
     WHERE import_container_id = p_container_id;
  END IF;

  IF total_val <= 0 THEN RETURN; END IF;

  FOR l IN
    SELECT id, batch_number, import_price, import_quantity, duty_charges, actual_duty_charges,
           freight_charges, other_charges, landed_cost_per_unit, cost_per_unit,
           import_cost_allocated, COALESCE(cost_locked, false) AS cost_locked
      FROM public.batches
     WHERE import_container_id = p_container_id
     FOR UPDATE
  LOOP
    IF v_method = 'quantity' THEN
      batch_cost := v_shared_pool * COALESCE(l.import_quantity, 0) / total_val;
    ELSE
      batch_cost := v_shared_pool * (COALESCE(l.import_price, 0) * COALESCE(l.import_quantity, 0)) / total_val;
    END IF;

    v_new_alloc := ROUND(batch_cost, 2);
    v_old_batch_alloc := ROUND(COALESCE(l.import_cost_allocated, 0), 2);

    IF l.cost_locked THEN
      IF COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off') = 'on' THEN
        CONTINUE;
      ELSIF NOT v_authorized_locked_recalc
            AND ABS(v_old_batch_alloc - v_new_alloc) > 0.01 THEN
        RAISE EXCEPTION 'Batch % is cost-locked (locked allocated cost % vs recalculated %); unlock or use a controlled cost-adjustment workflow before changing linked landed-cost expenses.',
          COALESCE(l.batch_number, l.id::text),
          v_old_batch_alloc,
          v_new_alloc
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    v_new_unit_cost := ROUND(
      COALESCE(l.import_price, 0)
      + COALESCE(l.duty_charges, 0)
      + COALESCE(l.freight_charges, 0) / NULLIF(l.import_quantity, 0)
      + COALESCE(l.other_charges, 0) / NULLIF(l.import_quantity, 0)
      + batch_cost / NULLIF(l.import_quantity, 0),
      8
    );
    v_new_landed_unit_cost := v_new_unit_cost;
    v_old_unit_cost := ROUND(COALESCE(l.cost_per_unit, l.landed_cost_per_unit, 0), 8);

    UPDATE public.batches
       SET import_cost_allocated = v_new_alloc,
           final_landed_cost = ROUND((COALESCE(l.import_price, 0) + COALESCE(l.duty_charges, 0)) * COALESCE(l.import_quantity, 0) + COALESCE(l.freight_charges, 0) + COALESCE(l.other_charges, 0) + batch_cost, 2),
           landed_cost_per_unit = v_new_unit_cost,
           cost_per_unit = v_new_unit_cost,
           updated_at = now()
     WHERE id = l.id;

    IF (v_new_unit_cost IS DISTINCT FROM v_old_unit_cost)
       OR (ABS(v_new_alloc - v_old_batch_alloc) > 0.01) THEN
      v_affected_batches := array_append(v_affected_batches, l.id);
    END IF;
  END LOOP;

  FOREACH v_batch_id IN ARRAY v_affected_batches LOOP
    PERFORM public.propagate_batch_cost_change(v_batch_id);
  END LOOP;
END;
$function$;
