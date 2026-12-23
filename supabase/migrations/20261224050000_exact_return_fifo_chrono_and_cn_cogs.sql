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
