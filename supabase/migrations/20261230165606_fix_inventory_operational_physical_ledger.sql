-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20261230_fix_inventory_operational_physical_ledger.sql
--
-- Generic transaction-level physical inventory ledger (ZERO hardcoded IDs,
-- ZERO batch-level pooled offsets):
--   1. tx_receipts (partial_receipt): recognizes EACH physical receipt movement —
--      both transaction_type IN ('purchase','receipt') and canonical incremental
--      (transaction_type = 'adjustment' AND reference_type = 'purchase_invoice_receiving')
--      — at its OWN transaction_date and OWN quantity.
--   2. legacy_precutover_openings: preserves residual unlogged historical opening
--      balances strictly for pre-cutover batches with real physical presence.
--   3. tx_dispatches: for every approved DC + batch that has immutable canonical
--      inventory_transactions dispatch row(s) (transaction_type = 'delivery_challan'),
--      uses the ORIGINAL dated dispatch movement(s) so later in-place DC edits
--      NEVER retrospectively alter historical physical movements.
--   4. legacy_dc_deliveries: falls back to delivery_challan_items ONLY for individual
--      (challan_number, batch_id) pairs that lack an immutable dispatch tx row.
--   5. canonical_post_cutover_changes: preserves genuine dated returns & adjustments
--      (e.g. sales_invoice_return_adjustment, material_return) exactly once on their
--      actual effective transaction_date, while excluding delivery_challan_reversal
--      (already excluded from approved DCs).
-- =============================================================================

CREATE OR REPLACE VIEW public.inventory_operational_physical_ledger WITH (security_invoker=true) AS
 WITH cfg AS (
         SELECT inventory_engine_certification.enforcement_started_at
           FROM inventory_engine_certification
          WHERE inventory_engine_certification.singleton
        ), tx_receipts AS (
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
            AND (
              it.transaction_type = ANY (ARRAY['purchase'::text, 'receipt'::text])
              OR (
                it.transaction_type = 'adjustment'::text
                AND it.reference_type = 'purchase_invoice_receiving'::text
              )
            )
            AND COALESCE(it.quantity, 0::numeric) > 0::numeric
            AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
        ), tx_receipt_totals AS (
         SELECT tx_receipts.batch_id,
            SUM(tx_receipts.quantity) AS received_tx_qty
           FROM tx_receipts
          GROUP BY tx_receipts.batch_id
        ), legacy_precutover_openings AS (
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
        ), tx_dispatches AS (
         -- Authoritative original dated dispatch movements for approved (DC, batch) pairs.
         -- Excludes reversed/cancelled DCs because they are no longer approval_status = 'approved'.
         SELECT it.id AS source_id,
            it.product_id,
            it.batch_id,
            it.transaction_date,
            - abs(COALESCE(it.quantity, 0::numeric)) AS quantity,
            'delivery_challan'::text AS source_type,
            it.reference_number
           FROM inventory_transactions it
          WHERE it.transaction_type = 'delivery_challan'::text
            AND it.reference_type = 'delivery_challan'::text
            AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
            AND COALESCE(it.quantity, 0::numeric) <> 0::numeric
            AND EXISTS (
              SELECT 1
              FROM delivery_challans dc
              WHERE dc.challan_number = it.reference_number
                AND dc.approval_status = 'approved'::dc_approval_status
            )
        ), legacy_dc_deliveries AS (
         -- Fallback ONLY for individual approved (challan_number, batch_id) pairs that
         -- have NO immutable canonical delivery_challan transaction row.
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
            AND NOT EXISTS (
              SELECT 1
              FROM inventory_transactions it
              WHERE it.transaction_type = 'delivery_challan'::text
                AND it.reference_type = 'delivery_challan'::text
                AND it.reference_number = dc.challan_number
                AND it.batch_id = dci.batch_id
                AND COALESCE((it.metadata ->> 'superseded'::text)::boolean, false) = false
            )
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
              'historical_stock_repair'::text
            ]))
            -- Only include delivery_challan_reversal when its paired original dispatch
            -- is present in tx_dispatches for the same (reference_number, batch_id).
            AND (
              COALESCE(it.reference_type, ''::text) <> 'delivery_challan_reversal'::text
              OR EXISTS (
                SELECT 1
                FROM inventory_transactions dtx
                JOIN delivery_challans dc ON dc.challan_number = dtx.reference_number
                WHERE dtx.transaction_type = 'delivery_challan'::text
                  AND dtx.reference_type = 'delivery_challan'::text
                  AND dtx.reference_number = it.reference_number
                  AND dtx.batch_id = it.batch_id
                  AND dc.approval_status = 'approved'::dc_approval_status
                  AND COALESCE((dtx.metadata ->> 'superseded'::text)::boolean, false) = false
              )
            )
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
 SELECT tx_dispatches.source_id,
    tx_dispatches.product_id,
    tx_dispatches.batch_id,
    tx_dispatches.transaction_date,
    tx_dispatches.quantity,
    tx_dispatches.source_type,
    tx_dispatches.reference_number
   FROM tx_dispatches
UNION ALL
 SELECT legacy_dc_deliveries.source_id,
    legacy_dc_deliveries.product_id,
    legacy_dc_deliveries.batch_id,
    legacy_dc_deliveries.transaction_date,
    legacy_dc_deliveries.quantity,
    legacy_dc_deliveries.source_type,
    legacy_dc_deliveries.reference_number
   FROM legacy_dc_deliveries
UNION ALL
 SELECT canonical_post_cutover_changes.source_id,
    canonical_post_cutover_changes.product_id,
    canonical_post_cutover_changes.batch_id,
    canonical_post_cutover_changes.transaction_date,
    canonical_post_cutover_changes.quantity,
    canonical_post_cutover_changes.source_type,
    canonical_post_cutover_changes.reference_number
   FROM canonical_post_cutover_changes;

