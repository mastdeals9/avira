-- 20261130130000_fix_fifo_propagation_noop_return_guard.sql
-- Idempotently hardens the batch-level FIFO COGS propagation function.
-- Preserves the deployed function body and existing function grants.

DO $migration$
DECLARE
  v_def text;
  v_anchor text;
  v_elsif_pos integer;
  v_else_rel integer;
  v_else_abs integer;
  v_end_rel integer;
  v_end_abs_after integer;
  v_after_elsif text;
  v_after_else text;
  v_noop_branch text := E'    ELSE\n      -- No line cost changed in this batch. Do not reconcile the whole invoice\n      -- from a batch-scoped trigger or post a duplicate invoice-wide adjustment.\n      v_inv_delta := 0;\n    END IF;';
BEGIN
  SELECT pg_get_functiondef('public.propagate_batch_cost_change(uuid)'::regprocedure)
    INTO v_def;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'public.propagate_batch_cost_change(uuid) was not found';
  END IF;

  -- Refuse unsafe FIFO replay when a physical return predates a later sale.
  IF position('return-aware FIFO allocation is required' IN v_def) = 0 THEN
    v_anchor := '  SELECT id INTO v_cogs_account_id FROM public.chart_of_accounts WHERE code = ''5100'' LIMIT 1;';
    IF position(v_anchor IN v_def) = 0 THEN
      RAISE EXCEPTION 'FIFO guard insertion point not found; inspect function';
    END IF;
    v_def := replace(v_def, v_anchor,
$guard$  -- This replay models purchase receipts, not returned stock as new layers.
  -- Until returned stock is reintroduced at its return date, refuse any batch
  -- with a physical return followed by another sale.
  IF EXISTS (
    SELECT 1
    FROM public.credit_notes cn
    JOIN public.credit_note_items cni ON cni.credit_note_id = cn.id
    JOIN public.sales_invoice_items later_sii ON later_sii.batch_id = cni.batch_id
    JOIN public.sales_invoices later_si ON later_si.id = later_sii.invoice_id
    WHERE cni.batch_id = p_batch_id
      AND cn.status = 'approved'
      AND COALESCE(cn.credit_note_type, 'physical_return') = 'physical_return'
      AND later_si.invoice_date >= cn.credit_note_date
      AND NOT COALESCE(later_si.is_draft, false)
      AND public.is_reportable_sales_invoice(later_si.document_status, later_si.is_draft, later_si.notes)
  ) THEN
    PERFORM set_config('app.in_cogs_propagation', 'off', true);
    RAISE EXCEPTION 'FIFO propagation blocked for batch %: approved physical return precedes a later sale; return-aware FIFO allocation is required',
      v_batch.batch_number
      USING ERRCODE = 'P0001';
  END IF;

$guard$ || v_anchor);
  END IF;

  -- Use functional FIFO cost if final_functional_unit_cost is NULL.
  IF position('COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) AS unit_cost' IN v_def) = 0 THEN
    v_def := replace(v_def,
      'pbcl.final_functional_unit_cost AS unit_cost,',
      'COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) AS unit_cost,');
    IF position('COALESCE(pbcl.final_functional_unit_cost, pbcl.functional_unit_cost) AS unit_cost' IN v_def) = 0 THEN
      RAISE EXCEPTION 'FIFO layer unit-cost expression not found; inspect function';
    END IF;
  END IF;

  -- Read the prior per-unit snapshot for the audited rollback tombstone.
  IF position('v_item.old_cogs_unit_cost' IN v_def) = 0 THEN
    v_def := replace(v_def,
      '      SELECT sii.id, sii.product_id, sii.quantity, COALESCE(sii.cogs_total_cost, 0) AS old_cogs',
      E'      SELECT sii.id, sii.product_id, sii.quantity,\n             COALESCE(sii.cogs_total_cost, 0) AS old_cogs,\n             COALESCE(sii.cogs_unit_cost, 0) AS old_cogs_unit_cost');
    IF position('v_item.old_cogs_unit_cost' IN v_def) = 0 THEN
      RAISE EXCEPTION 'Invoice-item COGS SELECT not found; inspect function';
    END IF;
  END IF;

  -- Do not silently re-create an audited and cancelled 2026-11-30 adjustment.
  IF position('Audited rollback of the 2026-11-30 bulk FIFO propagation.%' IN v_def) = 0 THEN
    v_anchor := '      v_target_item_cogs := ROUND(v_item_fifo_cogs, 2);';
    IF position(v_anchor IN v_def) = 0 THEN
      RAISE EXCEPTION 'FIFO target-cost insertion point not found; inspect function';
    END IF;
    v_def := replace(v_def, v_anchor,
$tombstone$      v_target_item_cogs := ROUND(v_item_fifo_cogs, 2);

      -- Preserve the audited recovery if source cost and sold quantity are unchanged.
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
      END IF;$tombstone$);
  END IF;

  -- A no-change batch pass must not post an invoice-wide COGS adjustment.
  -- Retain the separate ELSIF branch that handles a batch whose invoice lines were deleted.
  IF position('Do not reconcile the whole invoice' IN v_def) = 0 THEN
    v_elsif_pos := position('    ELSIF NOT EXISTS (' IN v_def);
    IF v_elsif_pos = 0 THEN
      RAISE EXCEPTION 'Batch no-op branch anchor not found; inspect function';
    END IF;
    v_after_elsif := substring(v_def FROM v_elsif_pos);
    v_else_rel := position(E'    ELSE\n' IN v_after_elsif);
    IF v_else_rel = 0 THEN
      RAISE EXCEPTION 'Batch no-op ELSE branch not found; inspect function';
    END IF;
    v_else_abs := v_elsif_pos + v_else_rel - 1;
    v_after_else := substring(v_after_elsif FROM v_else_rel);
    v_end_rel := position(E'    END IF;' IN v_after_else);
    IF v_end_rel = 0 THEN
      RAISE EXCEPTION 'Batch no-op END IF not found; inspect function';
    END IF;
    v_end_abs_after := v_else_abs + v_end_rel - 1 + length('    END IF;');
    v_def := substring(v_def FROM 1 FOR v_else_abs - 1)
             || v_noop_branch
             || substring(v_def FROM v_end_abs_after);
  END IF;

  IF position('return-aware FIFO allocation is required' IN v_def) = 0
     OR position('Do not reconcile the whole invoice' IN v_def) = 0
     OR position('Audited rollback of the 2026-11-30 bulk FIFO propagation.%' IN v_def) = 0
     OR position('v_item.old_cogs_unit_cost' IN v_def) = 0
 THEN
    RAISE EXCEPTION 'FIFO propagation post-patch verification failed; no function change applied';
  END IF;

  EXECUTE v_def;
END;
$migration$;
