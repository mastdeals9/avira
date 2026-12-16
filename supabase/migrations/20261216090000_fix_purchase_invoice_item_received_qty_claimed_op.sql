-- Fix double-counting of inventory_transactions already claimed by another
-- purchase_invoice_item's canonical receiving allocation (e.g. E0000244/2627
-- 225.000 kg vs 24.890 kg on the same product and batch BDM/2609056).

CREATE OR REPLACE FUNCTION private.purchase_invoice_item_received_quantity_impl_183370(p_item_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_item public.purchase_invoice_items%ROWTYPE;
  v_invoice public.purchase_invoices%ROWTYPE;
  v_batch public.batches%ROWTYPE;
  v_allocated numeric := 0;
  v_legacy_tx numeric := 0;
  v_legacy_batch_share numeric := 0;
  v_prior_claimed numeric := 0;
BEGIN
  SELECT * INTO v_item FROM public.purchase_invoice_items WHERE id = p_item_id;
  IF NOT FOUND THEN RETURN 0; END IF;

  SELECT * INTO v_invoice FROM public.purchase_invoices WHERE id = v_item.purchase_invoice_id;

  -- 1. Canonical allocations
  SELECT COALESCE(sum(received_quantity), 0)
    INTO v_allocated
    FROM public.purchase_invoice_receiving_allocations
   WHERE purchase_invoice_item_id = p_item_id
     AND status = 'received';

  -- Resolve associated batch
  SELECT * INTO v_batch
    FROM public.batches b
   WHERE (v_item.batch_id IS NOT NULL AND b.id = v_item.batch_id)
      OR (v_item.batch_id IS NULL
          AND NULLIF(v_item.receiving_batch_number, '') IS NOT NULL
          AND b.product_id = v_item.product_id
          AND b.batch_number = v_item.receiving_batch_number)
   ORDER BY CASE WHEN v_item.batch_id IS NOT NULL AND b.id = v_item.batch_id THEN 0 ELSE 1 END,
            b.created_at
   LIMIT 1;

  -- 2. Legacy / actual purchase inventory transactions
  -- Exclude any inventory_transactions movement whose operation_id is already claimed
  -- by ANY canonical purchase_invoice_receiving_allocations row (not only p_item_id),
  -- preventing one line's receipt from crediting a sibling line on the same batch.
  SELECT COALESCE(sum(abs(it.quantity)), 0)
    INTO v_legacy_tx
    FROM public.inventory_transactions it
    JOIN public.batches b ON b.id = it.batch_id
   WHERE it.transaction_type = 'purchase'
     AND it.quantity > 0
     AND NOT EXISTS (
       SELECT 1
         FROM public.purchase_invoice_receiving_allocations a
        WHERE a.status = 'received'
          AND a.operation_id = it.operation_id
     )
     AND (
       it.reference_id = p_item_id
       OR (
         it.reference_id = v_item.purchase_invoice_id
         AND b.product_id = v_item.product_id
         AND ((v_item.batch_id IS NOT NULL AND b.id = v_item.batch_id)
           OR (NULLIF(v_item.receiving_batch_number, '') IS NOT NULL AND b.batch_number = v_item.receiving_batch_number))
       )
       OR (
         b.purchase_invoice_id = v_item.purchase_invoice_id
         AND b.product_id = v_item.product_id
         AND ((v_item.batch_id IS NOT NULL AND b.id = v_item.batch_id)
           OR (NULLIF(v_item.receiving_batch_number, '') IS NOT NULL AND b.batch_number = v_item.receiving_batch_number))
       )
       OR (
         it.reference_number = v_item.receiving_batch_number
         AND NULLIF(v_item.receiving_batch_number, '') IS NOT NULL
         AND b.purchase_invoice_id = v_item.purchase_invoice_id
         AND b.product_id = v_item.product_id
       )
     );

  /*
    3. Legacy batch import_quantity fallback (pre-September-2026 only).
  */
  IF v_allocated = 0
     AND v_legacy_tx = 0
     AND v_batch.id IS NOT NULL
     AND COALESCE(v_batch.import_quantity, 0) > 0
     AND NOT (
       COALESCE(v_batch.current_stock, 0) = 0
       AND NOT EXISTS (
         SELECT 1 FROM public.inventory_transactions it WHERE it.batch_id = v_batch.id
       )
     )
     AND NOT (
       COALESCE(v_invoice.receiving_approval_status, '') <> ''
       OR v_item.created_at >= '2026-09-02'::timestamptz
       OR v_batch.created_at >= '2026-09-02'::timestamptz
     )
  THEN
    SELECT COALESCE(sum(x.quantity), 0)
      INTO v_prior_claimed
      FROM public.purchase_invoice_items x
     WHERE x.item_type = 'inventory'
       AND x.product_id = v_item.product_id
       AND (x.batch_id = v_batch.id OR (x.batch_id IS NULL AND NULLIF(x.receiving_batch_number, '') IS NOT NULL AND x.receiving_batch_number = v_batch.batch_number))
       AND (x.created_at < v_item.created_at OR (x.created_at = v_item.created_at AND x.id::text < v_item.id::text));

    v_legacy_batch_share := GREATEST(0, LEAST(
      COALESCE(v_item.quantity, 0),
      COALESCE(v_batch.import_quantity, 0) - v_prior_claimed
    ));
  END IF;

  IF v_allocated >= v_item.quantity THEN
    RETURN v_allocated;
  END IF;

  RETURN LEAST(COALESCE(v_item.quantity, 0), COALESCE(v_allocated, 0) + GREATEST(COALESCE(v_legacy_tx, 0), COALESCE(v_legacy_batch_share, 0)));
END;
$function$;
