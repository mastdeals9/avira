-- ============================================================================
-- EXECUTABLE PROPOSAL 01 (NOT EXECUTED ON PRODUCTION)
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
-- Exact live production base: private.get_credit_note_item_fifo_cogs_impl_191510(uuid)
-- Fix: prefer exact proportional sii.cogs_total_cost / sii.quantity over 2-decimal rounded
--   sii.cogs_unit_cost and remove ROUND(unit_cost, 4) truncation in legacy fallback.
-- Live proof: CN-26-0001 (+0.39 -> 0.00), CN-26-0023 (-0.09 -> 0.00), CN-26-0024 (-0.06 -> 0.00).
-- Strict 0.05 mismatch threshold PRESERVED unchanged.
-- ============================================================================
BEGIN;
CREATE OR REPLACE FUNCTION private.get_credit_note_item_fifo_cogs_impl_191510(p_cni_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cni record;
  v_cn record;
  v_original_invoice_id uuid;
  v_unit_cogs numeric;
  v_min_unit_cogs numeric;
  v_total_candidates bigint;
  v_null_candidates bigint;
  v_distinct_unit_cogs bigint;
BEGIN
  PERFORM public._sec_check_finance_read_role();
  SELECT * INTO v_cni
  FROM public.credit_note_items
  WHERE id = p_cni_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_cn
  FROM public.credit_notes
  WHERE id = v_cni.credit_note_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF COALESCE(v_cn.credit_note_type, 'physical_return') = 'commercial_credit' THEN
    RETURN 0;
  END IF;

  -- Resolve original invoice from the credit note or its material return first
  -- so an explicit sales_invoice_item_id can be validated against it.
  v_original_invoice_id := v_cn.original_invoice_id;
  IF v_original_invoice_id IS NULL AND v_cn.material_return_id IS NOT NULL THEN
    SELECT mr.original_invoice_id
      INTO v_original_invoice_id
    FROM public.material_returns mr
    WHERE mr.id = v_cn.material_return_id;
  END IF;

  -- Exact original invoice-line link, when present (must belong to original invoice if populated).
  IF v_cni.sales_invoice_item_id IS NOT NULL THEN
    SELECT CASE
             WHEN sii.cogs_total_cost IS NOT NULL AND sii.cogs_total_cost > 0 AND sii.quantity <> 0
               THEN sii.cogs_total_cost / sii.quantity
             WHEN sii.cogs_unit_cost IS NOT NULL AND sii.cogs_unit_cost > 0 THEN sii.cogs_unit_cost
             ELSE NULL
           END
      INTO v_unit_cogs
    FROM public.sales_invoice_items sii
    WHERE sii.id = v_cni.sales_invoice_item_id
      AND sii.product_id = v_cni.product_id
      AND (v_original_invoice_id IS NULL OR sii.invoice_id = v_original_invoice_id)
      AND (v_cni.batch_id IS NULL OR sii.batch_id = v_cni.batch_id);

    IF v_unit_cogs IS NULL THEN
      SELECT SUM(jel.debit - jel.credit) / NULLIF(sii.quantity, 0)
        INTO v_unit_cogs
      FROM public.sales_invoice_items sii
      JOIN public.journal_entry_lines jel ON jel.sales_invoice_item_id = sii.id
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE sii.id = v_cni.sales_invoice_item_id
        AND sii.product_id = v_cni.product_id
        AND (v_original_invoice_id IS NULL OR sii.invoice_id = v_original_invoice_id)
        AND (v_cni.batch_id IS NULL OR sii.batch_id = v_cni.batch_id)
        AND coa.code = '5100'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.source_module LIKE '%cogs%';
    END IF;

    IF v_unit_cogs IS NOT NULL THEN
      RETURN ROUND(v_cni.quantity * v_unit_cogs, 2);
    END IF;
  END IF;

  -- Legacy notes may have no item FK. A batch/invoice match is accepted ONLY if
  -- every matching original invoice line has a known (non-NULL), identical unit COGS.
  IF v_original_invoice_id IS NOT NULL THEN
    SELECT COUNT(*),
           COUNT(*) FILTER (WHERE unit_cost IS NULL),
           COUNT(DISTINCT ROUND(unit_cost, 4)),
           MIN(unit_cost)
      INTO v_total_candidates, v_null_candidates, v_distinct_unit_cogs, v_min_unit_cogs
    FROM (
      SELECT CASE
               WHEN sii.cogs_total_cost IS NOT NULL AND sii.cogs_total_cost > 0 AND sii.quantity <> 0
               THEN sii.cogs_total_cost / sii.quantity
             WHEN sii.cogs_unit_cost IS NOT NULL AND sii.cogs_unit_cost > 0 THEN sii.cogs_unit_cost
               ELSE NULL
             END AS unit_cost
      FROM public.sales_invoice_items sii
      WHERE sii.invoice_id = v_original_invoice_id
        AND sii.product_id = v_cni.product_id
        AND (
          (v_cni.batch_id IS NOT NULL AND sii.batch_id = v_cni.batch_id)
          OR (v_cni.batch_id IS NULL)
        )
    ) candidates;

    IF v_total_candidates > 0 AND v_null_candidates = 0 AND v_distinct_unit_cogs = 1 THEN
      RETURN ROUND(v_cni.quantity * v_min_unit_cogs, 2);
    END IF;
  END IF;

  -- NULL is intentional: unresolved historical COGS must not become zero,
  -- invent non-existent inventory_transactions columns, or use today's batch cost.
  RETURN NULL;
END;
$function$;
COMMIT;

-- COMPLETE EXECUTABLE ROLLBACK SQL:
/*
BEGIN;
CREATE OR REPLACE FUNCTION private.get_credit_note_item_fifo_cogs_impl_191510(p_cni_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_cni record;
  v_cn record;
  v_original_invoice_id uuid;
  v_unit_cogs numeric;
  v_min_unit_cogs numeric;
  v_total_candidates bigint;
  v_null_candidates bigint;
  v_distinct_unit_cogs bigint;
BEGIN
  PERFORM public._sec_check_finance_read_role();
  SELECT * INTO v_cni
  FROM public.credit_note_items
  WHERE id = p_cni_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_cn
  FROM public.credit_notes
  WHERE id = v_cni.credit_note_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF COALESCE(v_cn.credit_note_type, 'physical_return') = 'commercial_credit' THEN
    RETURN 0;
  END IF;

  -- Resolve original invoice from the credit note or its material return first
  -- so an explicit sales_invoice_item_id can be validated against it.
  v_original_invoice_id := v_cn.original_invoice_id;
  IF v_original_invoice_id IS NULL AND v_cn.material_return_id IS NOT NULL THEN
    SELECT mr.original_invoice_id
      INTO v_original_invoice_id
    FROM public.material_returns mr
    WHERE mr.id = v_cn.material_return_id;
  END IF;

  -- Exact original invoice-line link, when present (must belong to original invoice if populated).
  IF v_cni.sales_invoice_item_id IS NOT NULL THEN
    SELECT CASE
             WHEN sii.cogs_unit_cost IS NOT NULL AND sii.cogs_unit_cost > 0 THEN sii.cogs_unit_cost
             WHEN sii.cogs_total_cost IS NOT NULL AND sii.quantity <> 0
               THEN sii.cogs_total_cost / sii.quantity
             ELSE NULL
           END
      INTO v_unit_cogs
    FROM public.sales_invoice_items sii
    WHERE sii.id = v_cni.sales_invoice_item_id
      AND sii.product_id = v_cni.product_id
      AND (v_original_invoice_id IS NULL OR sii.invoice_id = v_original_invoice_id)
      AND (v_cni.batch_id IS NULL OR sii.batch_id = v_cni.batch_id);

    IF v_unit_cogs IS NULL THEN
      SELECT SUM(jel.debit - jel.credit) / NULLIF(sii.quantity, 0)
        INTO v_unit_cogs
      FROM public.sales_invoice_items sii
      JOIN public.journal_entry_lines jel ON jel.sales_invoice_item_id = sii.id
      JOIN public.journal_entries je ON je.id = jel.journal_entry_id
      JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
      WHERE sii.id = v_cni.sales_invoice_item_id
        AND sii.product_id = v_cni.product_id
        AND (v_original_invoice_id IS NULL OR sii.invoice_id = v_original_invoice_id)
        AND (v_cni.batch_id IS NULL OR sii.batch_id = v_cni.batch_id)
        AND coa.code = '5100'
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND je.source_module LIKE '%cogs%';
    END IF;

    IF v_unit_cogs IS NOT NULL THEN
      RETURN ROUND(v_cni.quantity * v_unit_cogs, 2);
    END IF;
  END IF;

  -- Legacy notes may have no item FK. A batch/invoice match is accepted ONLY if
  -- every matching original invoice line has a known (non-NULL), identical unit COGS.
  IF v_original_invoice_id IS NOT NULL THEN
    SELECT COUNT(*),
           COUNT(*) FILTER (WHERE unit_cost IS NULL),
           COUNT(DISTINCT ROUND(unit_cost, 4)),
           MIN(ROUND(unit_cost, 4))
      INTO v_total_candidates, v_null_candidates, v_distinct_unit_cogs, v_min_unit_cogs
    FROM (
      SELECT CASE
               WHEN sii.cogs_unit_cost IS NOT NULL AND sii.cogs_unit_cost > 0 THEN sii.cogs_unit_cost
               WHEN sii.cogs_total_cost IS NOT NULL AND sii.quantity <> 0
                 THEN sii.cogs_total_cost / sii.quantity
               ELSE NULL
             END AS unit_cost
      FROM public.sales_invoice_items sii
      WHERE sii.invoice_id = v_original_invoice_id
        AND sii.product_id = v_cni.product_id
        AND (
          (v_cni.batch_id IS NOT NULL AND sii.batch_id = v_cni.batch_id)
          OR (v_cni.batch_id IS NULL)
        )
    ) candidates;

    IF v_total_candidates > 0 AND v_null_candidates = 0 AND v_distinct_unit_cogs = 1 THEN
      RETURN ROUND(v_cni.quantity * v_min_unit_cogs, 2);
    END IF;
  END IF;

  -- NULL is intentional: unresolved historical COGS must not become zero,
  -- invent non-existent inventory_transactions columns, or use today's batch cost.
  RETURN NULL;
END;
$function$;
COMMIT;
*/