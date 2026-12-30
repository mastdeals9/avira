-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20261230_fix_inventory_operational_physical_ledger.sql
--
-- Fixes four verified reporting defects in public.inventory_operational_physical_ledger
-- with ZERO hardcoded document IDs:
--   1. PROD-0004 (+20 kg phantom opening): canonical_post_cutover_changes included
--      reference_type = 'delivery_challan_reversal' even though approved_deliveries
--      already excludes reversed delivery challan items -> double-count of +20 kg.
--   2. PROD-0008 (+28,300 kg in-transit): legacy batch_receipts included unreceived
--      in-transit batches (current_stock = 0, no receipt movement, no approved DC).
--   3. Partial / delayed receipts: recognize EACH physical receipt movement
--      (inventory_transactions purchase/receipt) at its OWN transaction_date and
--      OWN quantity — never attributing the full batch import_quantity to the first
--      receipt date. Post-cutover unreceived batches show 0 until received.
--   4. M014 (+175 kg double-return): generically offset sales_invoice_return_adjustment
--      rows where a batch's approved delivery_challan_items were reduced in place
--      below their immutable delivery_challan inventory_transactions deductions.
--      Genuine material_return rows (e.g. GRR-CN-26-0024) are 100% preserved.
-- =============================================================================

BEGIN;

CREATE OR REPLACE VIEW public.inventory_operational_physical_ledger AS
 WITH cfg AS (
         SELECT inventory_engine_certification.enforcement_started_at
           FROM inventory_engine_certification
          WHERE inventory_engine_certification.singleton
        ), tx_receipts AS (
         -- Each physical receipt movement recognized ONLY for its own quantity and date
         SELECT it.id AS source_id,
            it.product_id,
            it.batch_id,
            it.transaction_date,
            it.quantity,
            'partial_receipt'::text AS source_type,
            COALESCE(it.reference_number, b.batch_number) AS reference_number
           FROM inventory_transactions it
             JOIN batches b ON b.id = it.batch_id
          WHERE it.batch_id IS NOT NULL
            AND (it.transaction_type = ANY (ARRAY['purchase'::text, 'receipt'::text]))
            AND COALESCE(it.quantity, 0::numeric) > 0::numeric
            AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
        ), tx_receipt_totals AS (
         SELECT tx_receipts.batch_id,
            SUM(tx_receipts.quantity) AS received_tx_qty
           FROM tx_receipts
          GROUP BY tx_receipts.batch_id
        ), legacy_precutover_openings AS (
         -- Only for pre-cutover batches with unlogged historical opening quantity
         -- (import_quantity > logged receipt tx sum) and real physical presence.
         SELECT b.id AS source_id,
            b.product_id,
            b.id AS batch_id,
            b.import_date AS transaction_date,
            (b.import_quantity - COALESCE(trt.received_tx_qty, 0::numeric)) AS quantity,
            'batch_receipt'::text AS source_type,
            b.batch_number AS reference_number
           FROM batches b
             CROSS JOIN cfg
             LEFT JOIN tx_receipt_totals trt ON trt.batch_id = b.id
          WHERE b.import_date IS NOT NULL
            AND b.import_date < (cfg.enforcement_started_at AT TIME ZONE 'UTC')::date
            AND (b.import_quantity - COALESCE(trt.received_tx_qty, 0::numeric)) > 0::numeric
            AND (
              COALESCE(trt.received_tx_qty, 0::numeric) > 0::numeric
              OR COALESCE(b.current_stock, 0::numeric) > 0::numeric
              OR EXISTS (
                SELECT 1
                FROM delivery_challan_items dci
                JOIN delivery_challans dc ON dc.id = dci.challan_id
                WHERE dci.batch_id = b.id
                  AND dc.approval_status = 'approved'::dc_approval_status
              )
            )
        ), approved_deliveries AS (
         SELECT dci.id AS source_id,
            dci.product_id,
            dci.batch_id,
            dc.challan_date AS transaction_date,
            - abs(COALESCE(dci.quantity, 0::numeric)) AS quantity,
            'delivery_challan'::text AS source_type,
            dc.challan_number AS reference_number
           FROM delivery_challan_items dci
             JOIN delivery_challans dc ON dc.id = dci.challan_id
          WHERE dc.approval_status = 'approved'::dc_approval_status
            AND COALESCE(dci.quantity, 0::numeric) > 0::numeric
        ), dc_in_place_reductions AS (
         -- Generic detection: where immutable DC tx deductions exceed current edited
         -- delivery_challan_items quantities on the same batch, compute the exact
         -- in-place reduction already reflected in approved_deliveries (zero hardcoded IDs).
         SELECT b.id AS batch_id,
            b.product_id,
            GREATEST(0::numeric, COALESCE(tx.dc_tx_qty, 0::numeric) - COALESCE(cur.dc_curr_qty, 0::numeric)) AS reduced_qty
           FROM batches b
             LEFT JOIN (
               SELECT it.batch_id, SUM(ABS(it.quantity)) AS dc_tx_qty
               FROM inventory_transactions it
               WHERE it.transaction_type = 'delivery_challan'::text
                 AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
               GROUP BY it.batch_id
             ) tx ON tx.batch_id = b.id
             LEFT JOIN (
               SELECT dci.batch_id, SUM(dci.quantity) AS dc_curr_qty
               FROM delivery_challan_items dci
               JOIN delivery_challans dc ON dc.id = dci.challan_id
               WHERE dc.approval_status = 'approved'::dc_approval_status
               GROUP BY dci.batch_id
             ) cur ON cur.batch_id = b.id
        ), canonical_post_cutover_changes AS (
         SELECT it.id AS source_id,
            it.product_id,
            it.batch_id,
            it.transaction_date,
            it.quantity,
                CASE
                    WHEN it.transaction_type = 'return'::text THEN 'canonical_return'::text
                    ELSE 'canonical_adjustment'::text
                END AS source_type,
            it.reference_number
           FROM inventory_transactions it
             CROSS JOIN cfg
          WHERE it.created_at >= cfg.enforcement_started_at
            AND (it.transaction_type = ANY (ARRAY['return'::text, 'adjustment'::text]))
            AND (it.metadata ->> 'canonical_engine_version'::text) = '1.0'::text
            AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
            AND (COALESCE(it.reference_type, ''::text) <> ALL (ARRAY[
              'purchase_invoice_receiving'::text,
              'historical_stock_repair'::text,
              'delivery_challan_reversal'::text
            ]))
        ), return_adj_dedup_offsets AS (
         -- Offset sales_invoice_return_adjustment rows ONLY up to the exact in-place
         -- reduction already applied on approved delivery_challan_items for that batch.
         -- Genuine material_return rows (e.g. GRR-CN-*) are never offset.
         SELECT r.batch_id AS source_id,
            r.product_id,
            r.batch_id,
            ra.last_adj_date AS transaction_date,
            - LEAST(ra.ret_adj_qty, r.reduced_qty) AS quantity,
            'return_adjustment_dedup'::text AS source_type,
            'DC-REDUCTION-DEDUP'::text AS reference_number
           FROM dc_in_place_reductions r
             JOIN (
               SELECT it.batch_id,
                  SUM(it.quantity) AS ret_adj_qty,
                  MAX(it.transaction_date) AS last_adj_date
               FROM inventory_transactions it
               WHERE it.reference_type = 'sales_invoice_return_adjustment'::text
                 AND it.quantity > 0::numeric
                 AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
               GROUP BY it.batch_id
             ) ra ON ra.batch_id = r.batch_id
          WHERE r.reduced_qty > 0::numeric
        )
 SELECT tx_receipts.source_id,
    tx_receipts.product_id,
    tx_receipts.batch_id,
    tx_receipts.transaction_date,
    tx_receipts.quantity,
    tx_receipts.source_type,
    tx_receipts.reference_number
   FROM tx_receipts
UNION ALL
 SELECT legacy_precutover_openings.source_id,
    legacy_precutover_openings.product_id,
    legacy_precutover_openings.batch_id,
    legacy_precutover_openings.transaction_date,
    legacy_precutover_openings.quantity,
    legacy_precutover_openings.source_type,
    legacy_precutover_openings.reference_number
   FROM legacy_precutover_openings
UNION ALL
 SELECT approved_deliveries.source_id,
    approved_deliveries.product_id,
    approved_deliveries.batch_id,
    approved_deliveries.transaction_date,
    approved_deliveries.quantity,
    approved_deliveries.source_type,
    approved_deliveries.reference_number
   FROM approved_deliveries
UNION ALL
 SELECT canonical_post_cutover_changes.source_id,
    canonical_post_cutover_changes.product_id,
    canonical_post_cutover_changes.batch_id,
    canonical_post_cutover_changes.transaction_date,
    canonical_post_cutover_changes.quantity,
    canonical_post_cutover_changes.source_type,
    canonical_post_cutover_changes.reference_number
   FROM canonical_post_cutover_changes
UNION ALL
 SELECT return_adj_dedup_offsets.source_id,
    return_adj_dedup_offsets.product_id,
    return_adj_dedup_offsets.batch_id,
    return_adj_dedup_offsets.transaction_date,
    return_adj_dedup_offsets.quantity,
    return_adj_dedup_offsets.source_type,
    return_adj_dedup_offsets.reference_number
   FROM return_adj_dedup_offsets;

COMMIT;
