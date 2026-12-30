-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20261230_fix_inventory_operational_physical_ledger.sql
--
-- Fixes two verified root causes in public.inventory_operational_physical_ledger:
--   1. PROD-0004 (+20 kg phantom opening): canonical_post_cutover_changes included
--      reference_type = 'delivery_challan_reversal' even though approved_deliveries
--      already excludes reversed delivery challan items -> double-count of +20 kg.
--   2. PROD-0008 (+28,300 kg in-transit): batch_receipts included unreceived
--      in-transit batch EX/PG/26-27/M056 (current_stock = 0, no receipt movement)
--      alongside physically received stock.
--
-- Note: Zero historical data modified. Never forces balances. Preserves the
--       175 kg historical pre-cutover variance on PROD-0008 for accountant review.
-- =============================================================================

BEGIN;

CREATE OR REPLACE VIEW public.inventory_operational_physical_ledger AS
 WITH cfg AS (
         SELECT inventory_engine_certification.enforcement_started_at
           FROM inventory_engine_certification
          WHERE inventory_engine_certification.singleton
        ), batch_receipts AS (
         SELECT b.id AS source_id,
            b.product_id,
            b.id AS batch_id,
            b.import_date AS transaction_date,
            b.import_quantity AS quantity,
            'batch_receipt'::text AS source_type,
            b.batch_number AS reference_number
           FROM batches b
          WHERE COALESCE(b.import_quantity, 0::numeric) > 0::numeric
            AND b.import_date IS NOT NULL
            -- Exclude unreceived in-transit batches (current_stock = 0 with zero inventory transactions)
            AND (
              COALESCE(b.current_stock, 0::numeric) > 0::numeric
              OR EXISTS (
                SELECT 1
                FROM inventory_transactions it
                WHERE it.batch_id = b.id
              )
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
        )
 SELECT batch_receipts.source_id,
    batch_receipts.product_id,
    batch_receipts.batch_id,
    batch_receipts.transaction_date,
    batch_receipts.quantity,
    batch_receipts.source_type,
    batch_receipts.reference_number
   FROM batch_receipts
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
   FROM canonical_post_cutover_changes;

COMMIT;
