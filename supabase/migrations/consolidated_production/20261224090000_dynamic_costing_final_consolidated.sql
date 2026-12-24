-- Final-state consolidated costing migration from main b5d4050565ae6da34a551085547b3584b009bf28
-- 20261224030000_fix_dynamic_landed_cost_and_cogs_sync.sql 91879681663b182cdfb86a8433e57cbafcb22d52
-- 20261224040000_return_aware_fifo_and_cost_triggers.sql aea54ae307ca5fd73e8e0e58d0b366bf692b1b64
-- 20261224050000_exact_return_fifo_chrono_and_cn_cogs.sql 45a28edfd87795742263875f01877d4f7df7fb3f
-- 20261224060000_source_capitalization_reconciliation.sql 0e167f09f7b1590e294213ff5b1e26f6b4b38a4a
-- 20261224070000_auto_source_capitalization_sync.sql 52624cf3944bb30d58ec62d455721657ed41dd56
-- 20261224080000_harden_auto_gl_cap_auth_and_lifecycle.sql 30237e57b24a307ce30e0666af546c83a6d779de
-- 20261224090000_exclude_linked_petty_cash_from_container_pool.sql a3a0d0e251e803eceb2fabca16425d0470583f83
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


-- =============================================================================
-- AVIRA ERP — Exact Return-Layer FIFO Costing, Universal Chronological
--             Eligibility & Credit-Note COGS Reconciliation
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Fixes the remaining review blockers on d0f683f6:
--   1. Restores returned stock using the original sales_invoice_item_id and
--      its actual recalculated FIFO layer allocations (never weighted-average
--      receipt cost). Respects accepted_quantity / damaged_quantity /
--      rejected_quantity / condition / disposition AND actual physical stock
--      reintroduction in inventory_transactions.
--   2. Reconciles corresponding credit_note_cogs journal entries via balanced,
--      idempotent credit_note_cogs_adjustment JEs when original sale costs
--      change (e.g., CN-26-0024 on EX/PG/26-27/M014).
--   3. Enforces chronological eligibility (receipt_date <= effective_delivery_date)
--      for EVERY FIFO layer — both purchase receipts AND physical returns.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.propagate_batch_cost_change(p_batch_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_batch public.batches%ROWTYPE;
  v_layer_count integer;
  v_ret record;
  v_orig_alloc record;
  v_orig_total_qty numeric;
  v_restock_qty numeric;
  v_phys_return_qty numeric;
  v_alloc_rem numeric;
  v_alloc_qty numeric;
  v_ret_total_cost numeric;
  v_inv record;
  v_item record;
  v_layer record;
  v_target_item_cogs numeric;
  v_batch_posted_gl numeric;
  v_inv_delta numeric;
  v_je_id uuid;
  v_cogs_je_line_id uuid;
  v_je_number text;
  v_entry_date date;
  v_period_id uuid;
  v_period_status text;
  v_source_module text;
  v_description text;
  v_base_ref_num text;
  v_ref_num text;
  v_counter integer;
  v_cogs_account_id uuid;
  v_inventory_account_id uuid;
  v_line_number integer;
  v_adjusted_invoices_count integer := 0;
  v_adjusted_items_count integer := 0;
  v_adjusted_cn_count integer := 0;
  v_total_delta_posted numeric := 0;
  v_total_cn_delta_posted numeric := 0;
  v_rem_to_consume numeric;
  v_layer_consume numeric;
  v_item_fifo_cogs numeric;
  v_item_layer_alloc jsonb;
  v_inv_item_changes jsonb;
  v_chg jsonb;
  v_return_layers_count integer := 0;
  v_cn record;
  v_cn_batch_count integer;
  v_cn_posted_gl numeric;
  v_cn_delta numeric;
  v_cn_customer_id uuid;
  v_cn_created_by uuid;
  v_cn_alloc_count integer;
  v_cn_alloc_idx integer;
  v_orig_item_id uuid;
BEGIN
  IF current_setting('app.in_cogs_propagation', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'message', 'Propagation already active in current session');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('propagate_batch_cost:' || p_batch_id::text));
  PERFORM set_config('app.in_cogs_propagation', 'on', true);

  SELECT * INTO v_batch FROM public.batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RETURN jsonb_build_object('success', false, 'error', 'Batch not found');
  END IF;

  SELECT id INTO v_cogs_account_id FROM public.chart_of_accounts WHERE code = '5100' LIMIT 1;
  SELECT id INTO v_inventory_account_id FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
  IF v_cogs_account_id IS NULL OR v_inventory_account_id IS NULL THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RAISE EXCEPTION 'Missing COGS (5100) or Inventory (1130) account in chart_of_accounts';
  END IF;

  DROP TABLE IF EXISTS tmp_batch_fifo_layers;
  CREATE TEMP TABLE tmp_batch_fifo_layers ON COMMIT DROP AS
    SELECT
      pbcl.id AS layer_id,
      pbcl.quantity AS original_qty,
      pbcl.quantity AS remaining_qty,
      COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) AS unit_cost,
      pbcl.import_container_id,
      pi.invoice_number AS pi_number,
      -- Guard against backfilled pira.received_at timestamps later than batch creation
      COALESCE(
        LEAST(pira.received_at::date, v_batch.created_at::date),
        pi.invoice_date,
        pbcl.created_at::date
      )::timestamp AS receipt_date,
      false AS is_return_layer
    FROM public.purchase_batch_cost_layers pbcl
    LEFT JOIN public.purchase_invoices pi ON pi.id = pbcl.purchase_invoice_id
    LEFT JOIN public.purchase_invoice_receiving_allocations pira ON pira.id = pbcl.receiving_allocation_id
    WHERE pbcl.batch_id = p_batch_id
    ORDER BY receipt_date ASC, pbcl.id ASC;

  SELECT COUNT(*) INTO v_layer_count FROM tmp_batch_fifo_layers;

  DROP TABLE IF EXISTS tmp_item_fifo_allocs;
  CREATE TEMP TABLE tmp_item_fifo_allocs (
    sales_invoice_item_id uuid NOT NULL,
    sales_invoice_id uuid NOT NULL,
    layer_id uuid NOT NULL,
    pi_number text,
    receipt_date timestamp,
    unit_cost numeric NOT NULL,
    consumed_qty numeric NOT NULL
  ) ON COMMIT DROP;

  DROP TABLE IF EXISTS tmp_loaded_returns;
  CREATE TEMP TABLE tmp_loaded_returns (
    credit_note_item_id uuid PRIMARY KEY
  ) ON COMMIT DROP;

  DROP TABLE IF EXISTS tmp_cn_return_costs;
  CREATE TEMP TABLE tmp_cn_return_costs (
    credit_note_id uuid NOT NULL,
    credit_note_number text,
    credit_note_date date,
    return_cost numeric NOT NULL
  ) ON COMMIT DROP;

  -- Walk sales invoices in strict chronological order using effective delivery date
  FOR v_inv IN
    SELECT DISTINCT
      si.id,
      si.invoice_number,
      si.invoice_date,
      COALESCE(
        (SELECT MIN(dc.challan_date)
           FROM public.delivery_challans dc
          WHERE dc.id::text = ANY(si.linked_challan_ids)),
        si.invoice_date
      ) AS effective_delivery_date,
      si.customer_id,
      si.created_by
      FROM public.sales_invoices si
     WHERE NOT COALESCE(si.is_draft, false)
       AND public.is_reportable_sales_invoice(si.document_status, si.is_draft, si.notes)
       AND (
         EXISTS (
           SELECT 1 FROM public.sales_invoice_items sii
            WHERE sii.invoice_id = si.id AND sii.batch_id = p_batch_id
         )
         OR EXISTS (
           SELECT 1
             FROM public.journal_entries je
             JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
             JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
            WHERE je.reference_id = si.id
              AND jel.batch_id = p_batch_id
              AND coa.code = '5100'
              AND je.is_posted = true
              AND NOT COALESCE(je.is_reversed, false)
              AND NOT COALESCE(je.is_cancelled, false)
         )
       )
     ORDER BY effective_delivery_date ASC, si.id ASC
  LOOP
    -- Before consuming for this sale, materialize any approved physical returns
    -- dated on or before v_inv.effective_delivery_date using the ORIGINAL sale
    -- item's recalculated FIFO layer allocations.
    IF v_layer_count > 0 THEN
      FOR v_ret IN
        SELECT
          cni.id AS return_item_id,
          cn.id AS credit_note_id,
          cn.credit_note_number,
          cn.credit_note_date,
          cn.original_invoice_id,
          cni.sales_invoice_item_id,
          COALESCE(cni.quantity, 0) AS qty,
          COALESCE(cni.accepted_quantity, 0) AS accepted_qty,
          COALESCE(cni.damaged_quantity, 0) AS damaged_qty,
          COALESCE(cni.rejected_quantity, 0) AS rejected_qty,
          LOWER(COALESCE(cni.condition, 'good')) AS condition,
          LOWER(COALESCE(cni.disposition, 'saleable')) AS disposition
        FROM public.credit_notes cn
        JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
        WHERE cni.batch_id = p_batch_id
          AND cn.status = 'approved'
          AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
          AND cn.credit_note_date <= v_inv.effective_delivery_date
          AND NOT EXISTS (
            SELECT 1 FROM tmp_loaded_returns lr WHERE lr.credit_note_item_id = cni.id
          )
        ORDER BY cn.credit_note_date ASC, cni.id ASC
      LOOP
        INSERT INTO tmp_loaded_returns (credit_note_item_id) VALUES (v_ret.return_item_id);

        -- Determine saleable/restockable quantity
        IF v_ret.accepted_qty > 0 OR v_ret.damaged_qty > 0 OR v_ret.rejected_qty > 0 THEN
          v_restock_qty := GREATEST(v_ret.accepted_qty, 0);
        ELSIF v_ret.disposition IN ('saleable', 'restock', '')
          AND v_ret.condition NOT IN ('damaged', 'rejected', 'expired', 'quarantine') THEN
          v_restock_qty := GREATEST(v_ret.qty - v_ret.damaged_qty - v_ret.rejected_qty, 0);
        ELSE
          v_restock_qty := 0;
        END IF;

        -- Verify actual physical stock reintroduction when inventory_transactions exist
        SELECT COALESCE(SUM(it.quantity), 0)
          INTO v_phys_return_qty
          FROM public.inventory_transactions it
         WHERE it.batch_id = p_batch_id
           AND it.transaction_type = 'return'
           AND (
             it.reference_number = v_ret.credit_note_number
             OR it.reference_number = 'GRR-' || v_ret.credit_note_number
             OR it.notes LIKE '%' || v_ret.credit_note_number || '%'
           );

        IF v_phys_return_qty > 0 THEN
          v_restock_qty := LEAST(v_restock_qty, v_phys_return_qty);
        ELSE
          -- No physical stock reintroduction recorded; do not put back into FIFO
          v_restock_qty := 0;
        END IF;

        IF v_restock_qty <= 0.00001 THEN
          CONTINUE;
        END IF;

        -- Locate original sales_invoice_item_id allocations
        v_orig_item_id := v_ret.sales_invoice_item_id;
        IF v_orig_item_id IS NULL AND v_ret.original_invoice_id IS NOT NULL THEN
          SELECT a.sales_invoice_item_id INTO v_orig_item_id
            FROM tmp_item_fifo_allocs a
           WHERE a.sales_invoice_id = v_ret.original_invoice_id
           LIMIT 1;
        END IF;

        SELECT COALESCE(SUM(a.consumed_qty), 0), COUNT(*)
          INTO v_orig_total_qty, v_cn_alloc_count
          FROM tmp_item_fifo_allocs a
         WHERE a.sales_invoice_item_id = v_orig_item_id;

        IF v_orig_item_id IS NULL OR v_orig_total_qty <= 0.00001 OR v_cn_alloc_count = 0 THEN
          RAISE EXCEPTION 'Cannot value physical return % (batch %): original sales_invoice_item_id % has no recalculated FIFO allocations prior to %',
            v_ret.credit_note_number, v_batch.batch_number, v_orig_item_id, v_ret.credit_note_date
            USING ERRCODE = 'P0001';
        END IF;

        v_alloc_rem := v_restock_qty;
        v_cn_alloc_idx := 0;
        v_ret_total_cost := 0;

        FOR v_orig_alloc IN
          SELECT a.layer_id, a.pi_number, a.receipt_date, a.unit_cost, a.consumed_qty
            FROM tmp_item_fifo_allocs a
           WHERE a.sales_invoice_item_id = v_orig_item_id
           ORDER BY a.receipt_date ASC, a.layer_id ASC
        LOOP
          v_cn_alloc_idx := v_cn_alloc_idx + 1;
          IF v_cn_alloc_idx = v_cn_alloc_count THEN
            v_alloc_qty := v_alloc_rem;
          ELSE
            v_alloc_qty := LEAST(v_alloc_rem, ROUND(v_restock_qty * (v_orig_alloc.consumed_qty / v_orig_total_qty), 6));
          END IF;

          IF v_alloc_qty > 0.00001 THEN
            INSERT INTO tmp_batch_fifo_layers (
              layer_id, original_qty, remaining_qty, unit_cost,
              import_container_id, pi_number, receipt_date, is_return_layer
            ) VALUES (
              gen_random_uuid(),
              v_alloc_qty,
              v_alloc_qty,
              v_orig_alloc.unit_cost,
              v_batch.import_container_id,
              'RET:' || COALESCE(v_ret.credit_note_number, v_ret.return_item_id::text) || '<-' || COALESCE(v_orig_alloc.pi_number, ''),
              v_ret.credit_note_date::timestamp,
              true
            );
            v_ret_total_cost := v_ret_total_cost + (v_alloc_qty * v_orig_alloc.unit_cost);
            v_alloc_rem := v_alloc_rem - v_alloc_qty;
            v_return_layers_count := v_return_layers_count + 1;
          END IF;
        END LOOP;

        INSERT INTO tmp_cn_return_costs (credit_note_id, credit_note_number, credit_note_date, return_cost)
        VALUES (v_ret.credit_note_id, v_ret.credit_note_number, v_ret.credit_note_date, ROUND(v_ret_total_cost, 2));
      END LOOP;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('propagate_invoice_cogs:' || v_inv.id::text));
    PERFORM 1 FROM public.sales_invoices WHERE id = v_inv.id FOR UPDATE;
    v_inv_item_changes := '[]'::jsonb;

    FOR v_item IN
      SELECT sii.id, sii.product_id, sii.quantity,
             COALESCE(sii.cogs_total_cost, 0) AS old_cogs,
             COALESCE(sii.cogs_unit_cost, 0) AS old_cogs_unit_cost
        FROM public.sales_invoice_items sii
       WHERE sii.invoice_id = v_inv.id
         AND sii.batch_id = p_batch_id
       ORDER BY sii.id
    LOOP
      v_rem_to_consume := COALESCE(v_item.quantity, 0);
      v_item_fifo_cogs := 0;
      v_item_layer_alloc := '[]'::jsonb;

      IF v_layer_count > 0 THEN
        -- Strict chronological eligibility for EVERY FIFO layer (receipts AND returns)
        FOR v_layer IN
          SELECT * FROM tmp_batch_fifo_layers
           WHERE remaining_qty > 0.00001
             AND receipt_date::date <= v_inv.effective_delivery_date
           ORDER BY receipt_date ASC, is_return_layer ASC, layer_id ASC
        LOOP
          EXIT WHEN v_rem_to_consume <= 0.00001;
          v_layer_consume := LEAST(v_layer.remaining_qty, v_rem_to_consume);
          v_item_fifo_cogs := v_item_fifo_cogs + (v_layer_consume * v_layer.unit_cost);

          UPDATE tmp_batch_fifo_layers
             SET remaining_qty = remaining_qty - v_layer_consume
           WHERE layer_id = v_layer.layer_id;

          INSERT INTO tmp_item_fifo_allocs (
            sales_invoice_item_id, sales_invoice_id, layer_id, pi_number,
            receipt_date, unit_cost, consumed_qty
          ) VALUES (
            v_item.id, v_inv.id, v_layer.layer_id, v_layer.pi_number,
            v_layer.receipt_date, v_layer.unit_cost, v_layer_consume
          );

          v_item_layer_alloc := v_item_layer_alloc || jsonb_build_object(
            'layer_id', v_layer.layer_id,
            'pi_number', v_layer.pi_number,
            'receipt_date', v_layer.receipt_date,
            'is_return_layer', v_layer.is_return_layer,
            'consumed_qty', v_layer_consume,
            'unit_cost', v_layer.unit_cost,
            'cost', ROUND(v_layer_consume * v_layer.unit_cost, 2)
          );

          v_rem_to_consume := v_rem_to_consume - v_layer_consume;
        END LOOP;

        -- Safety guard retained: still fail loudly if FIFO quantity is insufficient
        IF v_rem_to_consume > 0.00001 THEN
          RAISE EXCEPTION 'Insufficient FIFO layer quantity for batch % on invoice % (effective date %, shortage: %)',
            v_batch.batch_number, v_inv.invoice_number, v_inv.effective_delivery_date, ROUND(v_rem_to_consume, 4)
            USING ERRCODE = 'P0001';
        END IF;
      ELSE
        v_item_fifo_cogs := v_rem_to_consume * COALESCE(v_batch.landed_cost_per_unit, v_batch.cost_per_unit, 0);
      END IF;

      v_target_item_cogs := ROUND(v_item_fifo_cogs, 2);

      IF COALESCE(v_item.quantity, 0) > 0 AND EXISTS (
        SELECT 1
        FROM public.cogs_trueup_allocations cta
        JOIN public.journal_entries prior_je ON prior_je.id = cta.journal_entry_id
        WHERE cta.sales_invoice_item_id = v_item.id
          AND cta.batch_id = p_batch_id
          AND prior_je.source_module = 'sales_invoice_cogs_adjustment'
          AND prior_je.is_posted = true
          AND (COALESCE(prior_je.is_cancelled, false) OR COALESCE(prior_je.is_reversed, false))
          AND prior_je.cancellation_reason LIKE 'Audited rollback of the 2026-11-30 bulk FIFO propagation.%'
          AND ROUND(COALESCE(cta.original_unit_cost, 0), 2) = ROUND(COALESCE(v_item.old_cogs_unit_cost, 0), 2)
          AND ABS(COALESCE(cta.quantity_sold, 0) - COALESCE(v_item.quantity, 0)) <= 0.00001
          AND ROUND(COALESCE(cta.corrected_unit_cost, 0), 4) =
              ROUND(v_target_item_cogs / NULLIF(v_item.quantity, 0), 4)
      ) THEN
        v_target_item_cogs := ROUND(v_item.old_cogs, 2);
      END IF;

      IF v_target_item_cogs IS DISTINCT FROM ROUND(v_item.old_cogs, 2) THEN
        UPDATE public.sales_invoice_items
           SET cogs_unit_cost = CASE WHEN v_item.quantity > 0 THEN ROUND(v_target_item_cogs / v_item.quantity, 4) ELSE 0 END,
               cogs_total_cost = v_target_item_cogs,
               cogs_layer_allocations = v_item_layer_alloc
         WHERE id = v_item.id;
        v_adjusted_items_count := v_adjusted_items_count + 1;

        v_inv_item_changes := v_inv_item_changes || jsonb_build_object(
          'sales_invoice_item_id', v_item.id,
          'product_id', v_item.product_id,
          'quantity', v_item.quantity,
          'old_cogs', ROUND(v_item.old_cogs, 2),
          'new_cogs', v_target_item_cogs,
          'delta', ROUND(v_target_item_cogs - v_item.old_cogs, 2),
          'layer_allocations', v_item_layer_alloc
        );
      END IF;
    END LOOP;

    IF jsonb_array_length(v_inv_item_changes) > 0 THEN
      SELECT ROUND(COALESCE(SUM((elem->>'delta')::numeric), 0), 2)
        INTO v_inv_delta
        FROM jsonb_array_elements(v_inv_item_changes) elem;
    ELSIF NOT EXISTS (
      SELECT 1 FROM public.sales_invoice_items sii_rem
       WHERE sii_rem.invoice_id = v_inv.id AND sii_rem.batch_id = p_batch_id
    ) THEN
      SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
        INTO v_batch_posted_gl
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.reference_id = v_inv.id
         AND jel.batch_id = p_batch_id
         AND coa.code = '5100'
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false);

      v_batch_posted_gl := v_batch_posted_gl + COALESCE((
        SELECT SUM(cta.allocated_amount)
          FROM public.cogs_trueup_allocations cta
          JOIN public.journal_entries je ON je.id = cta.journal_entry_id
         WHERE cta.sales_invoice_id = v_inv.id
           AND cta.batch_id = p_batch_id
           AND je.source_module = 'cogs_landed_cost_trueup'
           AND je.is_posted = true
           AND NOT COALESCE(je.is_reversed, false)
           AND NOT COALESCE(je.is_cancelled, false)
      ), 0);

      v_inv_delta := ROUND(0 - v_batch_posted_gl, 2);
    ELSE
      v_inv_delta := 0;
    END IF;

    IF ABS(v_inv_delta) >= 0.01 THEN
      SELECT ap.id, ap.status INTO v_period_id, v_period_status
        FROM public.accounting_periods ap
       WHERE ap.start_date <= v_inv.invoice_date AND ap.end_date >= v_inv.invoice_date
       ORDER BY ap.start_date DESC LIMIT 1;

      IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
        v_entry_date := v_inv.invoice_date;
      ELSE
        v_entry_date := CURRENT_DATE;
        SELECT ap.id INTO v_period_id
          FROM public.accounting_periods ap
         WHERE ap.status = 'open'
           AND ap.start_date <= v_entry_date
           AND ap.end_date >= v_entry_date
         ORDER BY ap.start_date DESC LIMIT 1;

        IF v_period_id IS NULL THEN
          RAISE EXCEPTION 'Cannot post COGS adjustment for closed-period invoice %: no open accounting period exists for %',
            v_inv.invoice_number, v_entry_date
            USING ERRCODE = 'P0001';
        END IF;
      END IF;

      v_source_module := 'sales_invoice_cogs_adjustment';
      v_description := 'FIFO COGS True-Up: ' || v_inv.invoice_number || ' (Batch ' || v_batch.batch_number || ')';
      v_base_ref_num := v_inv.invoice_number || '-FIFO-ADJ';
      v_ref_num := v_base_ref_num;
      v_counter := 2;
      WHILE EXISTS (
        SELECT 1 FROM public.journal_entries
         WHERE source_module = v_source_module
           AND reference_number = v_ref_num
      ) LOOP
        v_ref_num := v_base_ref_num || '-' || v_counter;
        v_counter := v_counter + 1;
      END LOOP;

      v_je_number := public.next_journal_entry_number();

      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, posted_by, created_by
      ) VALUES (
        v_je_number, v_entry_date, v_period_id, v_source_module, v_inv.id, v_ref_num,
        v_description, ABS(v_inv_delta), ABS(v_inv_delta),
        true, COALESCE(auth.uid(), v_inv.created_by), COALESCE(auth.uid(), v_inv.created_by)
      ) RETURNING id INTO v_je_id;

      v_line_number := 1;
      IF v_inv_delta > 0 THEN
        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_cogs_account_id,
          'FIFO COGS adjustment - ' || v_inv.invoice_number, v_inv_delta, 0,
          v_inv.customer_id, p_batch_id
        ) RETURNING id INTO v_cogs_je_line_id;
        v_line_number := v_line_number + 1;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_inventory_account_id,
          'FIFO Inventory revaluation - ' || v_inv.invoice_number, 0, v_inv_delta,
          v_inv.customer_id, p_batch_id
        );
      ELSE
        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_inventory_account_id,
          'FIFO Inventory revaluation (downward) - ' || v_inv.invoice_number, ABS(v_inv_delta), 0,
          v_inv.customer_id, p_batch_id
        );
        v_line_number := v_line_number + 1;

        INSERT INTO public.journal_entry_lines (
          journal_entry_id, line_number, account_id, description, debit, credit,
          customer_id, batch_id
        ) VALUES (
          v_je_id, v_line_number, v_cogs_account_id,
          'FIFO COGS adjustment (downward) - ' || v_inv.invoice_number, 0, ABS(v_inv_delta),
          v_inv.customer_id, p_batch_id
        ) RETURNING id INTO v_cogs_je_line_id;
      END IF;

      FOR v_chg IN SELECT * FROM jsonb_array_elements(v_inv_item_changes) LOOP
        INSERT INTO public.cogs_trueup_allocations (
          journal_entry_id, journal_entry_line_id, import_container_id,
          batch_id, sales_invoice_item_id, sales_invoice_id, product_id,
          allocated_amount, allocation_basis, original_unit_cost, corrected_unit_cost,
          quantity_sold, layer_allocations
        ) VALUES (
          v_je_id,
          v_cogs_je_line_id,
          v_batch.import_container_id,
          p_batch_id,
          (v_chg->>'sales_invoice_item_id')::uuid,
          v_inv.id,
          (v_chg->>'product_id')::uuid,
          (v_chg->>'delta')::numeric,
          'exact_return_fifo_propagation',
          CASE WHEN COALESCE((v_chg->>'quantity')::numeric, 0) > 0
            THEN ROUND((v_chg->>'old_cogs')::numeric / (v_chg->>'quantity')::numeric, 4)
            ELSE 0 END,
          CASE WHEN COALESCE((v_chg->>'quantity')::numeric, 0) > 0
            THEN ROUND((v_chg->>'new_cogs')::numeric / (v_chg->>'quantity')::numeric, 4)
            ELSE 0 END,
          (v_chg->>'quantity')::numeric,
          COALESCE(v_chg->'layer_allocations', '[]'::jsonb)
        );
      END LOOP;

      v_adjusted_invoices_count := v_adjusted_invoices_count + 1;
      v_total_delta_posted := v_total_delta_posted + v_inv_delta;
    END IF;
  END LOOP;

  -- Also compute return cost for any approved physical return on this batch that
  -- has not been followed by a subsequent sale yet.
  IF v_layer_count > 0 THEN
    FOR v_ret IN
      SELECT
        cni.id AS return_item_id,
        cn.id AS credit_note_id,
        cn.credit_note_number,
        cn.credit_note_date,
        cn.original_invoice_id,
        cni.sales_invoice_item_id,
        COALESCE(cni.quantity, 0) AS qty,
        COALESCE(cni.accepted_quantity, 0) AS accepted_qty,
        COALESCE(cni.damaged_quantity, 0) AS damaged_qty,
        COALESCE(cni.rejected_quantity, 0) AS rejected_qty,
        LOWER(COALESCE(cni.condition, 'good')) AS condition,
        LOWER(COALESCE(cni.disposition, 'saleable')) AS disposition
      FROM public.credit_notes cn
      JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
      WHERE cni.batch_id = p_batch_id
        AND cn.status = 'approved'
        AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
        AND NOT EXISTS (
          SELECT 1 FROM tmp_loaded_returns lr WHERE lr.credit_note_item_id = cni.id
        )
      ORDER BY cn.credit_note_date ASC, cni.id ASC
    LOOP
      INSERT INTO tmp_loaded_returns (credit_note_item_id) VALUES (v_ret.return_item_id);

      IF v_ret.accepted_qty > 0 OR v_ret.damaged_qty > 0 OR v_ret.rejected_qty > 0 THEN
        v_restock_qty := GREATEST(v_ret.accepted_qty, 0);
      ELSIF v_ret.disposition IN ('saleable', 'restock', '')
        AND v_ret.condition NOT IN ('damaged', 'rejected', 'expired', 'quarantine') THEN
        v_restock_qty := GREATEST(v_ret.qty - v_ret.damaged_qty - v_ret.rejected_qty, 0);
      ELSE
        v_restock_qty := 0;
      END IF;

      SELECT COALESCE(SUM(it.quantity), 0)
        INTO v_phys_return_qty
        FROM public.inventory_transactions it
       WHERE it.batch_id = p_batch_id
         AND it.transaction_type = 'return'
         AND (
           it.reference_number = v_ret.credit_note_number
           OR it.reference_number = 'GRR-' || v_ret.credit_note_number
           OR it.notes LIKE '%' || v_ret.credit_note_number || '%'
         );

      IF v_phys_return_qty > 0 THEN
        v_restock_qty := LEAST(v_restock_qty, v_phys_return_qty);
      ELSE
        v_restock_qty := 0;
      END IF;

      IF v_restock_qty <= 0.00001 THEN
        CONTINUE;
      END IF;

      v_orig_item_id := v_ret.sales_invoice_item_id;
      IF v_orig_item_id IS NULL AND v_ret.original_invoice_id IS NOT NULL THEN
        SELECT a.sales_invoice_item_id INTO v_orig_item_id
          FROM tmp_item_fifo_allocs a
         WHERE a.sales_invoice_id = v_ret.original_invoice_id
         LIMIT 1;
      END IF;

      SELECT COALESCE(SUM(a.consumed_qty), 0), COALESCE(SUM(a.consumed_qty * a.unit_cost), 0)
        INTO v_orig_total_qty, v_ret_total_cost
        FROM tmp_item_fifo_allocs a
       WHERE a.sales_invoice_item_id = v_orig_item_id;

      IF v_orig_item_id IS NOT NULL AND v_orig_total_qty > 0.00001 THEN
        INSERT INTO tmp_cn_return_costs (credit_note_id, credit_note_number, credit_note_date, return_cost)
        VALUES (
          v_ret.credit_note_id,
          v_ret.credit_note_number,
          v_ret.credit_note_date,
          ROUND(v_ret_total_cost * (v_restock_qty / v_orig_total_qty), 2)
        );
      END IF;
    END LOOP;
  END IF;

  -- Reconcile credit_note_cogs journals when original sale costs changed
  FOR v_cn IN
    SELECT credit_note_id, credit_note_number, credit_note_date,
           ROUND(SUM(return_cost), 2) AS new_cn_cogs
      FROM tmp_cn_return_costs
     GROUP BY credit_note_id, credit_note_number, credit_note_date
  LOOP
    SELECT COUNT(DISTINCT batch_id) INTO v_cn_batch_count
      FROM public.credit_note_items
     WHERE credit_note_id = v_cn.credit_note_id;

    SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
      INTO v_cn_posted_gl
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = v_cn.credit_note_id
       AND je.source_module IN ('credit_note_cogs', 'credit_note_cogs_adjustment')
       AND coa.code = '1130'
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND (jel.batch_id = p_batch_id OR (jel.batch_id IS NULL AND v_cn_batch_count = 1));

    -- Skip if no active credit_note_cogs posting exists for this scope yet
    IF ABS(v_cn_posted_gl) < 0.01 THEN
      CONTINUE;
    END IF;

    v_cn_delta := ROUND(v_cn.new_cn_cogs - v_cn_posted_gl, 2);
    IF ABS(v_cn_delta) >= 0.01 THEN
      SELECT customer_id, created_by INTO v_cn_customer_id, v_cn_created_by
        FROM public.credit_notes WHERE id = v_cn.credit_note_id;

      SELECT ap.id, ap.status INTO v_period_id, v_period_status
        FROM public.accounting_periods ap
       WHERE ap.start_date <= v_cn.credit_note_date AND ap.end_date >= v_cn.credit_note_date
       ORDER BY ap.start_date DESC LIMIT 1;

      IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
        v_entry_date := v_cn.credit_note_date;
      ELSE
        v_entry_date := CURRENT_DATE;
        SELECT ap.id INTO v_period_id
          FROM public.accounting_periods ap
         WHERE ap.status = 'open'
           AND ap.start_date <= v_entry_date
           AND ap.end_date >= v_entry_date
         ORDER BY ap.start_date DESC LIMIT 1;
      END IF;

      v_source_module := 'credit_note_cogs_adjustment';
      v_base_ref_num := COALESCE(v_cn.credit_note_number, v_cn.credit_note_id::text) || '-COGS-ADJ';
      v_ref_num := v_base_ref_num;
      v_counter := 2;
      WHILE EXISTS (
        SELECT 1 FROM public.journal_entries
         WHERE source_module = v_source_module
           AND reference_number = v_ref_num
      ) LOOP
        v_ref_num := v_base_ref_num || '-' || v_counter;
        v_counter := v_counter + 1;
      END LOOP;

      v_je_number := public.next_journal_entry_number();
      INSERT INTO public.journal_entries (
        entry_number, entry_date, period_id, source_module, reference_id, reference_number,
        description, total_debit, total_credit, is_posted, posted_by, created_by
      ) VALUES (
        v_je_number, v_entry_date, v_period_id, v_source_module, v_cn.credit_note_id, v_ref_num,
        'Credit Note FIFO COGS True-Up: ' || COALESCE(v_cn.credit_note_number, '') || ' (Batch ' || v_batch.batch_number || ')',
        ABS(v_cn_delta), ABS(v_cn_delta),
        true, COALESCE(auth.uid(), v_cn_created_by), COALESCE(auth.uid(), v_cn_created_by)
      ) RETURNING id INTO v_je_id;

      IF v_cn_delta > 0 THEN
        INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit, customer_id, batch_id)
        VALUES
          (v_je_id, 1, v_inventory_account_id, 'Return inventory cost increase - ' || v_cn.credit_note_number, v_cn_delta, 0, v_cn_customer_id, p_batch_id),
          (v_je_id, 2, v_cogs_account_id, 'Return COGS reversal increase - ' || v_cn.credit_note_number, 0, v_cn_delta, v_cn_customer_id, p_batch_id);
      ELSE
        INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit, customer_id, batch_id)
        VALUES
          (v_je_id, 1, v_cogs_account_id, 'Return COGS reversal decrease - ' || v_cn.credit_note_number, ABS(v_cn_delta), 0, v_cn_customer_id, p_batch_id),
          (v_je_id, 2, v_inventory_account_id, 'Return inventory cost decrease - ' || v_cn.credit_note_number, 0, ABS(v_cn_delta), v_cn_customer_id, p_batch_id);
      END IF;

      v_adjusted_cn_count := v_adjusted_cn_count + 1;
      v_total_cn_delta_posted := v_total_cn_delta_posted + v_cn_delta;
    END IF;
  END LOOP;

  PERFORM set_config('app.in_cogs_propagation', 'off', true);

  RETURN jsonb_build_object(
    'success', true,
    'batch_id', p_batch_id,
    'batch_number', v_batch.batch_number,
    'return_layers_count', v_return_layers_count,
    'adjusted_invoices_count', v_adjusted_invoices_count,
    'adjusted_items_count', v_adjusted_items_count,
    'adjusted_cn_count', v_adjusted_cn_count,
    'total_delta_posted', v_total_delta_posted,
    'total_cn_delta_posted', v_total_cn_delta_posted
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_cogs_propagation', 'off', true);
  RAISE;
END;
$function$;


-- =============================================================================
-- AVIRA ERP — Automatic Source-Based Capitalization GL Synchronization
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Addresses all review requirements for 20261224060000:
--   1. Integrates GL capitalization reconciliation directly into existing
--      finance_expenses and petty_cash_transactions triggers (INSERT/UPDATE/
--      DELETE) — no manual RPC calls required in normal operations.
--   2. Reuses public.calculate_expense_landed_cost_amount() as the single
--      authoritative calculation (preserving special pib_import BM treatment).
--   3. Matches exact source transaction UUIDs (je.reference_id = source id),
--      with strict token-boundary matching only for legacy unlinked batch
--      reclass entries (never loose ILIKE substring matching).
--   4. Excludes petty_cash_transactions with finance_expense_id IS NOT NULL
--      to prevent double-counting linked records.
--   5. Resolves the adjustment offset account from the source voucher's
--      original non-1130/non-tax/non-settlement JE line (falling back to 5300
--      only when no original expense/reclass line exists).
--   6. Enforces security_invoker = true on the audit view and server-side
--      permission checks on posting RPC calls.
-- =============================================================================

-- 1. Hardened audit view (security_invoker + exact ID / token-boundary match)
DROP VIEW IF EXISTS public.vw_source_landed_cost_gl_reconciliation;
CREATE VIEW public.vw_source_landed_cost_gl_reconciliation
WITH (security_invoker = true) AS
WITH exp_je AS (
  SELECT
    je.reference_id AS expense_id,
    string_agg(DISTINCT je.entry_number, ', ' ORDER BY je.entry_number) AS primary_je_numbers,
    COALESCE(SUM(CASE WHEN coa.code = '1130' THEN jel.debit - jel.credit ELSE 0 END), 0)::numeric(18,2) AS primary_1130
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.source_module IN ('expense', 'expenses')
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY je.reference_id
),
recon_je AS (
  SELECT
    je.reference_id AS expense_id,
    COALESCE(SUM(CASE WHEN coa.code = '1130' THEN jel.debit - jel.credit ELSE 0 END), 0)::numeric(18,2) AS recon_1130
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.source_module = 'landed_cost_gl_reconciliation'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
  GROUP BY je.reference_id
),
reclass_lines AS (
  SELECT
    je.reference_id,
    je.entry_number,
    jel.description,
    (jel.debit - jel.credit)::numeric(18,2) AS amt_1130
  FROM public.journal_entries je
  JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
  WHERE je.source_module IN ('landed_cost_inventory_reclass', 'petty_cash_landed_cost_reclass')
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
),
matched AS (
  SELECT
    fe.id AS expense_id,
    fe.voucher_number,
    fe.expense_date,
    fe.import_container_id,
    ic.container_ref,
    fe.expense_category,
    fe.approval_status,
    fe.include_in_landed_cost,
    fe.amount::numeric(18,2) AS parent_amount,
    COALESCE(fe.ppn_amount, 0)::numeric(18,2) AS parent_ppn,
    COALESCE(fe.pib_bm_amount, 0)::numeric(18,2) AS pib_bm_amount,
    (CASE
      WHEN lower(replace(COALESCE(fe.expense_category, ''), ' ', '_')) = 'pib_import'
           AND fe.approval_status = 'approved'
        THEN COALESCE(fe.pib_bm_amount, 0)
      ELSE public.calculate_expense_landed_cost_amount(
        fe.expense_category, fe.amount, fe.ppn_amount, fe.stamp_duty_amount,
        fe.broker_items, fe.pib_bm_amount, fe.include_in_landed_cost,
        fe.approval_status, fe.expense_date
      )
    END)::numeric(18,2) AS expected_gl_1130,
    COALESCE(ej.primary_1130, 0)::numeric(18,2) AS primary_1130,
    ej.primary_je_numbers,
    COALESCE((
      SELECT SUM(rl.amt_1130)
        FROM reclass_lines rl
       WHERE rl.reference_id = fe.id
          OR (rl.reference_id IS NULL
              AND fe.voucher_number IS NOT NULL
              AND rl.description ~* ('(^|[^A-Za-z0-9/_-])' || regexp_replace(fe.voucher_number, '([.^$*+?()[\]{}|\\])', '\\\1', 'g') || '($|[^A-Za-z0-9/_-])'))
    ), 0)::numeric(18,2) AS reclass_1130,
    COALESCE(rj.recon_1130, 0)::numeric(18,2) AS recon_1130
  FROM public.finance_expenses fe
  LEFT JOIN public.import_containers ic ON ic.id = fe.import_container_id
  LEFT JOIN exp_je ej ON ej.expense_id = fe.id
  LEFT JOIN recon_je rj ON rj.expense_id = fe.id
  WHERE fe.import_container_id IS NOT NULL
     OR COALESCE(ej.primary_1130, 0) <> 0
     OR COALESCE(rj.recon_1130, 0) <> 0
)
SELECT
  m.*,
  (m.primary_1130 + m.reclass_1130 + m.recon_1130)::numeric(18,2) AS total_gl_1130,
  (m.expected_gl_1130 - (m.primary_1130 + m.reclass_1130 + m.recon_1130))::numeric(18,2) AS variance_expected_minus_gl,
  (m.primary_1130 > 0 AND m.reclass_1130 > 0) AS has_duplicate_reclass,
  (m.import_container_id IS NOT NULL
    AND m.approval_status = 'approved'
    AND m.expected_gl_1130 > 0
    AND (m.primary_1130 + m.reclass_1130 + m.recon_1130) = 0) AS is_missing_gl_cap
FROM matched m;

REVOKE ALL ON public.vw_source_landed_cost_gl_reconciliation FROM PUBLIC, anon;
GRANT SELECT ON public.vw_source_landed_cost_gl_reconciliation TO authenticated, service_role;

-- 2. Authoritative reconciliation RPC for finance_expenses


-- =============================================================================
-- AVIRA ERP — Harden Auto GL Capitalization Auth & Complete Lifecycle Coverage
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Fixes all review items on 2f8d507e:
--   1. Removes SECURITY DEFINER current_user bypass and spoofable GUC bypass.
--      Uses actual signature user_has_permission(p_permission_key, p_user_id)
--      with existing ERP finance keys ('action.finance.vouchers.post',
--      'action.finance.expenses.edit'), which enforce user_profiles.is_active.
--   2. Isolates internal trigger execution in private.* (revoked from PUBLIC,
--      anon, authenticated).
--   3. Reconciles GL 1130 on:
--        - Source expense / petty cash DELETE
--        - Direct batch-linked expenses without a container
--        - Standalone petty cash subsequently linked to a finance_expense
--          (reverses standalone PC capitalization to prevent double counting)
--        - Unlinking that petty cash from the finance_expense again
--   4. Fires post-posting reconciliation trigger on public.journal_entries
--      so reconciliation always runs after primary JE posting completes.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS private;

-- 1. Internal expense GL capitalization reconciliation (trigger-only)
CREATE OR REPLACE FUNCTION private.reconcile_source_gl_internal(
  p_expense_id uuid,
  p_post_adjustments boolean DEFAULT false,
  p_deleted_voucher text DEFAULT NULL,
  p_deleted_date date DEFAULT NULL,
  p_deleted_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%ROWTYPE;
  v_found boolean := false;
  v_voucher text;
  v_eff_date date;
  v_actor uuid;
  v_expected numeric := 0;
  v_actual numeric := 0;
  v_delta numeric := 0;
  v_inv_acct uuid;
  v_offset_acct uuid;
  v_offset_code text;
  v_period_id uuid;
  v_period_status text;
  v_entry_date date;
  v_je_id uuid;
  v_je_number text;
  v_base_ref text;
  v_ref text;
  v_counter integer := 2;
  v_token_regex text;
BEGIN
  IF current_setting('app.in_lc_gl_recon', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 're-entrant');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reconcile_lc_gl:' || p_expense_id::text));

  SELECT * INTO v_exp FROM public.finance_expenses WHERE id = p_expense_id;
  v_found := FOUND;

  IF v_found THEN
    v_voucher := v_exp.voucher_number;
    v_eff_date := v_exp.expense_date;
    v_actor := COALESCE(auth.uid(), v_exp.created_by);

    -- Direct container OR direct batch-linked expense
    IF (v_exp.import_container_id IS NULL AND v_exp.batch_id IS NULL)
       OR v_exp.approval_status <> 'approved' THEN
      v_expected := 0;
    ELSIF lower(replace(COALESCE(v_exp.expense_category, ''), ' ', '_')) = 'pib_import' THEN
      v_expected := COALESCE(v_exp.pib_bm_amount, 0);
    ELSE
      v_expected := public.calculate_expense_landed_cost_amount(
        v_exp.expense_category,
        v_exp.amount,
        v_exp.ppn_amount,
        v_exp.stamp_duty_amount,
        v_exp.broker_items,
        v_exp.pib_bm_amount,
        v_exp.include_in_landed_cost,
        v_exp.approval_status,
        v_exp.expense_date
      );
    END IF;
  ELSE
    -- Deleted source expense: expected GL 1130 capitalization is 0
    v_voucher := COALESCE(p_deleted_voucher, p_expense_id::text);
    v_eff_date := COALESCE(p_deleted_date, CURRENT_DATE);
    v_actor := COALESCE(auth.uid(), p_deleted_by);
    v_expected := 0;
  END IF;
  v_expected := ROUND(COALESCE(v_expected, 0), 2);

  IF v_voucher IS NOT NULL AND v_voucher <> '' THEN
    v_token_regex := '(^|[^A-Za-z0-9/_-])'
      || regexp_replace(v_voucher, '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
      || '($|[^A-Za-z0-9/_-])';
  END IF;

  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
    INTO v_actual
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
   WHERE je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false)
     AND (
       (je.reference_id = p_expense_id AND je.source_module IN ('expense', 'expenses', 'landed_cost_gl_reconciliation'))
       OR (je.source_module = 'landed_cost_inventory_reclass'
           AND (je.reference_id = p_expense_id
                OR (je.reference_id IS NULL AND v_token_regex IS NOT NULL AND jel.description ~* v_token_regex)))
     );
  v_actual := ROUND(v_actual, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    IF v_inv_acct IS NULL THEN
      PERFORM set_config('app.in_lc_gl_recon', 'off', true);
      RAISE EXCEPTION 'Missing account 1130 (Inventory)';
    END IF;

    -- Resolve original expense/reclass offset account
    SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = p_expense_id
       AND je.source_module IN ('expense', 'expenses')
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND coa.account_type = 'expense'
       AND coa.code <> '1130'
     ORDER BY jel.debit DESC, jel.line_number ASC
     LIMIT 1;

    IF v_offset_acct IS NULL THEN
      SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
        FROM public.journal_entries je
        JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
        JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
       WHERE je.source_module = 'landed_cost_inventory_reclass'
         AND je.is_posted = true
         AND NOT COALESCE(je.is_reversed, false)
         AND NOT COALESCE(je.is_cancelled, false)
         AND coa.code <> '1130'
         AND (je.reference_id = p_expense_id
              OR (je.reference_id IS NULL AND v_token_regex IS NOT NULL AND jel.description ~* v_token_regex))
       ORDER BY jel.credit DESC, jel.line_number ASC
       LIMIT 1;
    END IF;

    IF v_offset_acct IS NULL THEN
      SELECT id, code INTO v_offset_acct, v_offset_code FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1;
    END IF;

    SELECT ap.id, ap.status INTO v_period_id, v_period_status
      FROM public.accounting_periods ap
     WHERE ap.start_date <= v_eff_date AND ap.end_date >= v_eff_date
     ORDER BY ap.start_date DESC LIMIT 1;

    IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
      v_entry_date := v_eff_date;
    ELSE
      v_entry_date := CURRENT_DATE;
      SELECT ap.id INTO v_period_id
        FROM public.accounting_periods ap
       WHERE ap.status = 'open'
         AND ap.start_date <= v_entry_date
         AND ap.end_date >= v_entry_date
       ORDER BY ap.start_date DESC LIMIT 1;
      IF v_period_id IS NULL THEN
        PERFORM set_config('app.in_lc_gl_recon', 'off', true);
        RAISE EXCEPTION 'No open accounting period for landed-cost GL reconciliation of %', v_voucher
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_base_ref := COALESCE(v_voucher, p_expense_id::text) || '-LC-GL-RECON';
    v_ref := v_base_ref;
    WHILE EXISTS (
      SELECT 1 FROM public.journal_entries
       WHERE source_module = 'landed_cost_gl_reconciliation'
         AND reference_number = v_ref
    ) LOOP
      v_ref := v_base_ref || '-' || v_counter;
      v_counter := v_counter + 1;
    END LOOP;

    v_je_number := public.next_journal_entry_number();
    INSERT INTO public.journal_entries (
      entry_number, entry_date, period_id, source_module, reference_id, reference_number,
      description, total_debit, total_credit, is_posted, posted_by, created_by
    ) VALUES (
      v_je_number, v_entry_date, v_period_id, 'landed_cost_gl_reconciliation',
      CASE WHEN v_found THEN p_expense_id ELSE NULL END, v_ref,
      'Source-based landed-cost GL reconciliation: ' || COALESCE(v_voucher, p_expense_id::text),
      ABS(v_delta), ABS(v_delta), true, v_actor, v_actor
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize landed cost delta - ' || COALESCE(v_voucher, ''), v_delta, 0),
        (v_je_id, 2, v_offset_acct, 'Offset account ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_voucher, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess capitalization (' || COALESCE(v_offset_code, '') || ') - ' || COALESCE(v_voucher, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_voucher, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true,
      'expense_id', p_expense_id,
      'voucher_number', v_voucher,
      'expected_gl_1130', v_expected,
      'actual_gl_1130_before', v_actual,
      'delta_posted', v_delta,
      'offset_account', v_offset_code,
      'journal_entry_id', v_je_id,
      'entry_number', v_je_number,
      'posted', true
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'expense_id', p_expense_id,
    'voucher_number', v_voucher,
    'expected_gl_1130', v_expected,
    'actual_gl_1130', v_actual,
    'delta', v_delta,
    'posted', false
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION private.reconcile_source_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;

-- 2. Internal petty cash GL capitalization reconciliation (trigger-only)
CREATE OR REPLACE FUNCTION private.reconcile_petty_cash_gl_internal(
  p_pc_id uuid,
  p_post_adjustments boolean DEFAULT false,
  p_deleted_number text DEFAULT NULL,
  p_deleted_date date DEFAULT NULL,
  p_deleted_by uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_pc public.petty_cash_transactions%ROWTYPE;
  v_found boolean := false;
  v_tx_num text;
  v_eff_date date;
  v_actor uuid;
  v_expected numeric := 0;
  v_actual numeric := 0;
  v_delta numeric := 0;
  v_inv_acct uuid;
  v_offset_acct uuid;
  v_offset_code text;
  v_period_id uuid;
  v_period_status text;
  v_entry_date date;
  v_je_id uuid;
  v_je_number text;
  v_base_ref text;
  v_ref text;
  v_counter integer := 2;
BEGIN
  IF current_setting('app.in_lc_gl_recon', true) = 'on' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 're-entrant');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reconcile_pc_lc_gl:' || p_pc_id::text));

  SELECT * INTO v_pc FROM public.petty_cash_transactions WHERE id = p_pc_id;
  v_found := FOUND;

  IF v_found THEN
    v_tx_num := v_pc.transaction_number;
    v_eff_date := v_pc.transaction_date;
    v_actor := COALESCE(auth.uid(), v_pc.created_by);

    -- Linked to a finance_expense: expected standalone GL 1130 is 0 (reverses prior standalone cap if newly linked!)
    IF v_pc.finance_expense_id IS NOT NULL THEN
      v_expected := 0;
    ELSIF v_pc.import_container_id IS NULL
       OR v_pc.approval_status <> 'approved'
       OR COALESCE(v_pc.transaction_type, 'expense') <> 'expense' THEN
      v_expected := 0;
    ELSE
      v_expected := public.calculate_expense_landed_cost_amount(
        v_pc.expense_category, v_pc.amount, 0, 0, NULL, 0,
        v_pc.include_in_landed_cost, v_pc.approval_status, v_pc.transaction_date
      );
    END IF;
  ELSE
    -- Deleted petty cash row: expected GL 1130 capitalization is 0
    v_tx_num := COALESCE(p_deleted_number, p_pc_id::text);
    v_eff_date := COALESCE(p_deleted_date, CURRENT_DATE);
    v_actor := COALESCE(auth.uid(), p_deleted_by);
    v_expected := 0;
  END IF;
  v_expected := ROUND(COALESCE(v_expected, 0), 2);

  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
    INTO v_actual
    FROM public.journal_entries je
    JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = '1130'
   WHERE je.reference_id = p_pc_id
     AND je.source_module IN ('petty_cash', 'petty_cash_landed_cost_reclass', 'landed_cost_gl_reconciliation')
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);
  v_actual := ROUND(v_actual, 2);
  v_delta := ROUND(v_expected - v_actual, 2);

  -- If linked and no standalone GL 1130 exists to reverse, report cleanly as skipped
  IF v_found AND v_pc.finance_expense_id IS NOT NULL AND ABS(v_delta) < 0.01 THEN
    RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'skipped', true, 'reason', 'linked_to_finance_expense', 'delta', 0);
  END IF;

  IF p_post_adjustments AND ABS(v_delta) >= 0.01 THEN
    PERFORM set_config('app.in_lc_gl_recon', 'on', true);

    SELECT id INTO v_inv_acct FROM public.chart_of_accounts WHERE code = '1130' LIMIT 1;
    SELECT coa.id, coa.code INTO v_offset_acct, v_offset_code
      FROM public.journal_entries je
      JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
     WHERE je.reference_id = p_pc_id
       AND je.source_module = 'petty_cash'
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
       AND coa.account_type = 'expense'
       AND coa.code <> '1130'
     ORDER BY jel.debit DESC, jel.line_number ASC
     LIMIT 1;

    IF v_offset_acct IS NULL THEN
      SELECT id, code INTO v_offset_acct, v_offset_code FROM public.chart_of_accounts WHERE code = '5300' LIMIT 1;
    END IF;

    SELECT ap.id, ap.status INTO v_period_id, v_period_status
      FROM public.accounting_periods ap
     WHERE ap.start_date <= v_eff_date AND ap.end_date >= v_eff_date
     ORDER BY ap.start_date DESC LIMIT 1;

    IF v_period_status = 'open' AND v_period_id IS NOT NULL THEN
      v_entry_date := v_eff_date;
    ELSE
      v_entry_date := CURRENT_DATE;
      SELECT ap.id INTO v_period_id
        FROM public.accounting_periods ap
       WHERE ap.status = 'open'
         AND ap.start_date <= v_entry_date
         AND ap.end_date >= v_entry_date
       ORDER BY ap.start_date DESC LIMIT 1;
      IF v_period_id IS NULL THEN
        PERFORM set_config('app.in_lc_gl_recon', 'off', true);
        RAISE EXCEPTION 'No open accounting period for petty cash GL reconciliation of %', v_tx_num
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_base_ref := COALESCE(v_tx_num, p_pc_id::text) || '-LC-GL-RECON';
    v_ref := v_base_ref;
    WHILE EXISTS (
      SELECT 1 FROM public.journal_entries
       WHERE source_module = 'landed_cost_gl_reconciliation'
         AND reference_number = v_ref
    ) LOOP
      v_ref := v_base_ref || '-' || v_counter;
      v_counter := v_counter + 1;
    END LOOP;

    v_je_number := public.next_journal_entry_number();
    INSERT INTO public.journal_entries (
      entry_number, entry_date, period_id, source_module, reference_id, reference_number,
      description, total_debit, total_credit, is_posted, posted_by, created_by
    ) VALUES (
      v_je_number, v_entry_date, v_period_id, 'landed_cost_gl_reconciliation',
      CASE WHEN v_found THEN p_pc_id ELSE NULL END, v_ref,
      'Petty cash landed-cost GL reconciliation: ' || COALESCE(v_tx_num, p_pc_id::text),
      ABS(v_delta), ABS(v_delta), true, v_actor, v_actor
    ) RETURNING id INTO v_je_id;

    IF v_delta > 0 THEN
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_inv_acct, 'Capitalize petty cash landed cost - ' || COALESCE(v_tx_num, ''), v_delta, 0),
        (v_je_id, 2, v_offset_acct, 'Offset ' || COALESCE(v_offset_code, '') || ' - ' || COALESCE(v_tx_num, ''), 0, v_delta);
    ELSE
      INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, description, debit, credit)
      VALUES
        (v_je_id, 1, v_offset_acct, 'Reverse excess petty cash capitalization - ' || COALESCE(v_tx_num, ''), ABS(v_delta), 0),
        (v_je_id, 2, v_inv_acct, 'Reduce over-capitalized inventory - ' || COALESCE(v_tx_num, ''), 0, ABS(v_delta));
    END IF;

    PERFORM set_config('app.in_lc_gl_recon', 'off', true);
    RETURN jsonb_build_object(
      'success', true,
      'petty_cash_id', p_pc_id,
      'expected_gl_1130', v_expected,
      'actual_gl_1130_before', v_actual,
      'delta_posted', v_delta,
      'offset_account', v_offset_code,
      'journal_entry_id', v_je_id,
      'entry_number', v_je_number,
      'posted', true
    );
  END IF;

  RETURN jsonb_build_object('success', true, 'petty_cash_id', p_pc_id, 'expected_gl_1130', v_expected, 'actual_gl_1130', v_actual, 'delta', v_delta, 'posted', false);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.in_lc_gl_recon', 'off', true);
  RAISE;
END;
$function$;

REVOKE ALL ON FUNCTION private.reconcile_petty_cash_gl_internal(uuid, boolean, text, date, uuid) FROM PUBLIC, anon, authenticated;

-- 3. Public RPCs: strict authorization (NO current_user bypass, NO GUC bypass)
CREATE OR REPLACE FUNCTION public.reconcile_source_landed_cost_capitalization(
  p_expense_id uuid,
  p_post_adjustments boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
    END IF;
    IF p_post_adjustments AND NOT (
      public.user_has_permission('action.finance.vouchers.post', auth.uid())
      OR public.user_has_permission('action.finance.expenses.edit', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance posting permission required to reconcile GL capitalization'
        USING ERRCODE = '42501';
    END IF;
    IF NOT p_post_adjustments AND NOT (
      public.user_has_permission('finance.expenses', auth.uid())
      OR public.user_has_permission('finance.journal', auth.uid())
      OR public.user_has_permission('action.finance.expenses.view', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance view permission required'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN private.reconcile_source_gl_internal(p_expense_id, p_post_adjustments);
END;
$function$;

CREATE OR REPLACE FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(
  p_pc_id uuid,
  p_post_adjustments boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL THEN
      RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
    END IF;
    IF p_post_adjustments AND NOT (
      public.user_has_permission('action.finance.vouchers.post', auth.uid())
      OR public.user_has_permission('action.finance.expenses.edit', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: finance posting permission required to reconcile petty cash capitalization'
        USING ERRCODE = '42501';
    END IF;
    IF NOT p_post_adjustments AND NOT (
      public.user_has_permission('finance.petty_cash', auth.uid())
      OR public.user_has_permission('finance.journal', auth.uid())
    ) THEN
      RAISE EXCEPTION 'Permission denied: petty cash view permission required'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN private.reconcile_petty_cash_gl_internal(p_pc_id, p_post_adjustments);
END;
$function$;

REVOKE ALL ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_source_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_petty_cash_landed_cost_capitalization(uuid, boolean) TO authenticated, service_role;

-- 4. Trigger integration calling private.* (covers INSERT, UPDATE, DELETE,
--    direct batch-linked expenses, and PC linking/unlinking)
CREATE OR REPLACE FUNCTION public.trigger_recalc_batches_on_expense_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_relevant_change boolean := false;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.approval_status <> 'approved' THEN
      RETURN NEW;
    END IF;
    v_relevant_change := (NEW.import_container_id IS NOT NULL OR NEW.batch_id IS NOT NULL);
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.approval_status <> 'approved' THEN
      RETURN OLD;
    END IF;
    v_relevant_change := (OLD.import_container_id IS NOT NULL OR OLD.batch_id IS NOT NULL);
  ELSE
    v_relevant_change := (
      NEW.import_container_id IS DISTINCT FROM OLD.import_container_id
      OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
      OR NEW.expense_category IS DISTINCT FROM OLD.expense_category
      OR NEW.amount IS DISTINCT FROM OLD.amount
      OR NEW.ppn_amount IS DISTINCT FROM OLD.ppn_amount
      OR NEW.stamp_duty_amount IS DISTINCT FROM OLD.stamp_duty_amount
      OR NEW.broker_items IS DISTINCT FROM OLD.broker_items
      OR NEW.pib_bm_amount IS DISTINCT FROM OLD.pib_bm_amount
      OR NEW.include_in_landed_cost IS DISTINCT FROM OLD.include_in_landed_cost
      OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
      OR NEW.expense_date IS DISTINCT FROM OLD.expense_date
    );
  END IF;

  IF NOT v_relevant_change THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(NEW.import_container_id);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.import_container_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.import_container_id IS DISTINCT FROM NEW.import_container_id) THEN
    PERFORM public.reallocate_container_costs(OLD.import_container_id);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.batch_id IS NOT NULL THEN
    PERFORM public.recalculate_batch_landed_cost(NEW.batch_id);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.batch_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.batch_id IS DISTINCT FROM NEW.batch_id) THEN
    PERFORM public.recalculate_batch_landed_cost(OLD.batch_id);
  END IF;

  -- Internal GL capitalization sync (including DELETE and direct batch-linked)
  IF TG_OP = 'DELETE' THEN
    PERFORM private.reconcile_source_gl_internal(OLD.id, true, OLD.voucher_number, OLD.expense_date, OLD.created_by);
  ELSIF EXISTS (
    SELECT 1 FROM public.journal_entries je
     WHERE je.reference_id = NEW.id
       AND je.source_module IN ('expense', 'expenses', 'landed_cost_gl_reconciliation')
       AND je.is_posted = true
       AND NOT COALESCE(je.is_reversed, false)
       AND NOT COALESCE(je.is_cancelled, false)
  ) THEN
    PERFORM private.reconcile_source_gl_internal(NEW.id, true);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

CREATE OR REPLACE FUNCTION public.trigger_recalc_batches_on_petty_cash_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
DECLARE
  v_relevant_change boolean := false;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.approval_status <> 'approved' THEN
      RETURN NEW;
    END IF;
    v_relevant_change := (NEW.import_container_id IS NOT NULL);
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.approval_status <> 'approved' THEN
      RETURN OLD;
    END IF;
    v_relevant_change := (OLD.import_container_id IS NOT NULL);
  ELSE
    v_relevant_change := (
      NEW.import_container_id IS DISTINCT FROM OLD.import_container_id
      OR NEW.expense_category IS DISTINCT FROM OLD.expense_category
      OR NEW.transaction_type IS DISTINCT FROM OLD.transaction_type
      OR NEW.amount IS DISTINCT FROM OLD.amount
      OR NEW.include_in_landed_cost IS DISTINCT FROM OLD.include_in_landed_cost
      OR NEW.approval_status IS DISTINCT FROM OLD.approval_status
      OR NEW.transaction_date IS DISTINCT FROM OLD.transaction_date
      OR NEW.finance_expense_id IS DISTINCT FROM OLD.finance_expense_id
    );
  END IF;

  IF NOT v_relevant_change THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.import_container_id IS NOT NULL THEN
    PERFORM public.reallocate_container_costs(NEW.import_container_id);
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.import_container_id IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.import_container_id IS DISTINCT FROM NEW.import_container_id) THEN
    PERFORM public.reallocate_container_costs(OLD.import_container_id);
  END IF;

  -- Internal GL sync covers DELETE, newly linked (reverses standalone cap),
  -- unlinked (re-capitalizes standalone), and standalone approved rows.
  IF TG_OP = 'DELETE' THEN
    PERFORM private.reconcile_petty_cash_gl_internal(OLD.id, true, OLD.transaction_number, OLD.transaction_date, OLD.created_by);
  ELSE
    PERFORM private.reconcile_petty_cash_gl_internal(NEW.id, true);
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

-- 5. Post-primary-JE trigger so reconciliation always runs AFTER primary JE posting
CREATE OR REPLACE FUNCTION private.trg_reconcile_lc_after_je_post()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $function$
BEGIN
  IF current_setting('app.in_lc_gl_recon', true) = 'on'
     OR current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.is_posted = true
     AND NOT COALESCE(NEW.is_reversed, false)
     AND NOT COALESCE(NEW.is_cancelled, false)
     AND NEW.reference_id IS NOT NULL THEN
    IF NEW.source_module IN ('expense', 'expenses') THEN
      PERFORM private.reconcile_source_gl_internal(NEW.reference_id, true);
    ELSIF NEW.source_module = 'petty_cash' THEN
      PERFORM private.reconcile_petty_cash_gl_internal(NEW.reference_id, true);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.trg_reconcile_lc_after_je_post() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_reconcile_lc_after_je_post ON public.journal_entries;
CREATE TRIGGER trg_reconcile_lc_after_je_post
  AFTER INSERT OR UPDATE OF is_posted, is_reversed, is_cancelled ON public.journal_entries
  FOR EACH ROW
  WHEN (NEW.source_module IN ('expense', 'expenses', 'petty_cash'))
  EXECUTE FUNCTION private.trg_reconcile_lc_after_je_post();


-- =============================================================================
-- AVIRA ERP — Align Linked Petty Cash Exclusion in Container Cost Pool
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Fixes 4b petty cash linking mismatch:
--   Ensures any petty_cash_transactions row with finance_expense_id IS NOT NULL
--   is excluded from calculate_container_landed_cost_pool(), matching
--   private.reconcile_petty_cash_gl_internal() so linked petty cash is counted
--   strictly once through its corresponding finance_expense in BOTH the
--   container cost pool AND GL 1130 / 5100.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.calculate_container_landed_cost_pool(p_container_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expenses numeric := 0;
  v_petty    numeric := 0;
  v_legacy   numeric := 0;
BEGIN
  -- Shared expenses linked to this container (excluding pib_import, which is allocated
  -- directly to duty-bearing batches).
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      fe.expense_category,
      fe.amount,
      fe.ppn_amount,
      fe.stamp_duty_amount,
      fe.broker_items,
      fe.pib_bm_amount,
      fe.include_in_landed_cost,
      fe.approval_status,
      COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_expenses
  FROM public.finance_expenses fe
  WHERE fe.import_container_id = p_container_id
    AND fe.expense_category <> 'pib_import'
    AND fe.include_in_landed_cost = true
    AND fe.approval_status = 'approved';

  -- Standalone petty-cash expense transactions only. Linked petty cash rows
  -- (finance_expense_id IS NOT NULL) are accounted for exclusively through
  -- their corresponding finance_expense in both the container pool and GL.
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      COALESCE(pct.expense_category, pct.transaction_type),
      pct.amount,
      0,
      0,
      NULL,
      0,
      pct.include_in_landed_cost,
      pct.approval_status,
      COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_petty
  FROM public.petty_cash_transactions pct
  WHERE pct.import_container_id = p_container_id
    AND pct.transaction_type = 'expense'
    AND pct.include_in_landed_cost = true
    AND pct.approval_status = 'approved'
    AND pct.finance_expense_id IS NULL;

  -- Legacy other_import_costs: only for pre-cutover containers (< 2026-11-27)
  SELECT CASE
           WHEN COALESCE(ic.import_date, ic.created_at::date, CURRENT_DATE) < DATE '2026-11-27'
           THEN COALESCE(ic.other_import_costs, 0)
           ELSE 0
         END
  INTO v_legacy
  FROM public.import_containers ic
  WHERE ic.id = p_container_id;

  RETURN COALESCE(v_expenses, 0) + COALESCE(v_petty, 0) + COALESCE(v_legacy, 0);
END;
$function$;


DROP TRIGGER IF EXISTS trigger_recalc_batches_on_expense ON public.finance_expenses;
CREATE TRIGGER trigger_recalc_batches_on_expense
  AFTER INSERT OR UPDATE ON public.finance_expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_recalc_batches_on_expense_change();

DROP TRIGGER IF EXISTS trigger_recalc_batches_on_expense_del ON public.finance_expenses;
CREATE TRIGGER trigger_recalc_batches_on_expense_del
  AFTER DELETE ON public.finance_expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_recalc_batches_on_expense_change();

DROP TRIGGER IF EXISTS trigger_recalc_batches_on_petty_cash ON public.petty_cash_transactions;
CREATE TRIGGER trigger_recalc_batches_on_petty_cash
  AFTER INSERT OR UPDATE ON public.petty_cash_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_recalc_batches_on_petty_cash_change();

DROP TRIGGER IF EXISTS trigger_recalc_batches_on_petty_cash_del ON public.petty_cash_transactions;
CREATE TRIGGER trigger_recalc_batches_on_petty_cash_del
  AFTER DELETE ON public.petty_cash_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_recalc_batches_on_petty_cash_change();
