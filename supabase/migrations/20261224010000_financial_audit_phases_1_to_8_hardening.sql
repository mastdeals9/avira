-- =============================================================================
-- AVIRA ERP — Financial, Security & System Audit Hardening (Phases 1–8)
--
-- Branch: fix/financial-audit-phases-1-2-3
-- Scope:  Additive / security-hardening ONLY.
--   - Does NOT mutate historical financial records, balances, or journals.
--   - Does NOT lock batch costs or tax periods.
--   - Does NOT touch Import Control Tower branches/tables.
--   - Verified in BEGIN ... ROLLBACK before deployment approval.
-- =============================================================================

-- =============================================================================
-- 1. PHASE 5 (CRITICAL): Remove legacy overbroad storage DELETE/UPDATE policies
--    (Previously allowed ANY authenticated/public user to delete/overwrite any
--     object in 9 document buckets, silently overriding sec_delete_* policies.)
-- =============================================================================
DROP POLICY IF EXISTS "Allow authenticated users to delete sales order documents" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can delete PO documents" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can delete petty cash receipts" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can delete purchase invoices" ON storage.objects;
DROP POLICY IF EXISTS "Users can delete batch documents" ON storage.objects;
DROP POLICY IF EXISTS "Users can delete expense documents" ON storage.objects;
DROP POLICY IF EXISTS "Users can delete product documents" ON storage.objects;

DROP POLICY IF EXISTS "Allow authenticated users to update batch documents" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update crm documents" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update documents" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update expense documents" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update petty cash receipts" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update product documents" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update source documents" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to update their sales order documents" ON storage.objects;

-- Ensure owner-or-admin UPDATE/DELETE protection across the remaining buckets
DO $$
DECLARE
  v_bucket text;
BEGIN
  FOREACH v_bucket IN ARRAY ARRAY[
    'batch-documents',
    'crm-documents',
    'documents',
    'expense-documents',
    'petty-cash-receipts',
    'product-documents',
    'product-source-documents',
    'purchase-invoices',
    'sales-order-documents'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', 'sec_update_' || replace(v_bucket, '-', '_'));
    EXECUTE format(
      'CREATE POLICY %I ON storage.objects FOR UPDATE TO authenticated
         USING (
           bucket_id = %L
           AND (
             owner = (SELECT auth.uid())
             OR EXISTS (
               SELECT 1 FROM public.user_profiles up
               WHERE up.id = (SELECT auth.uid())
                 AND COALESCE(up.is_active, false) = true
                 AND up.role IN (''admin'', ''manager'')
             )
           )
         )
         WITH CHECK (bucket_id = %L)',
      'sec_update_' || replace(v_bucket, '-', '_'),
      v_bucket,
      v_bucket
    );
  END LOOP;

  -- Add missing sec_delete_* for petty-cash-receipts and purchase-invoices
  FOREACH v_bucket IN ARRAY ARRAY['petty-cash-receipts', 'purchase-invoices']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', 'sec_delete_' || replace(v_bucket, '-', '_'));
    EXECUTE format(
      'CREATE POLICY %I ON storage.objects FOR DELETE TO authenticated
         USING (
           bucket_id = %L
           AND (
             owner = (SELECT auth.uid())
             OR EXISTS (
               SELECT 1 FROM public.user_profiles up
               WHERE up.id = (SELECT auth.uid())
                 AND COALESCE(up.is_active, false) = true
                 AND up.role IN (''admin'', ''manager'')
             )
           )
         )',
      'sec_delete_' || replace(v_bucket, '-', '_'),
      v_bucket
    );
  END LOOP;
END $$;

-- =============================================================================
-- 2. PHASE 5 (HIGH): Revoke anon/PUBLIC EXECUTE on all 14 SECURITY DEFINER
--    functions/triggers exposed to anonymous callers in public schema.
-- =============================================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig, p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef
      AND p.proname IN (
        'enforce_import_approval_gate_actor',
        'enforce_regulatory_rule_immutability_and_audit',
        'enqueue_pph_period_recompute',
        'flush_pending_pph_period_recomputes',
        'get_batch_costing_secure',
        'get_batches_costing_list',
        'is_active_india_supplier',
        'is_internal_sourcing_reviewer',
        'log_regulatory_rule_created',
        'prevent_reminder_on_archived_inquiry',
        'protect_shipment_requirement_snapshot',
        'update_batch_customs_duty_and_ndpbm',
        'user_has_permission',
        'validate_crm_inquiry_canonical_link'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', r.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', r.sig);
  END LOOP;
END $$;

-- =============================================================================
-- 3. PHASE 5 (HIGH): Block deactivated/inactive users from gmail_connections
-- =============================================================================
DROP POLICY IF EXISTS "Users can view own Gmail connections" ON public.gmail_connections;
CREATE POLICY "Users can view own Gmail connections"
  ON public.gmail_connections FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
    )
  );

DROP POLICY IF EXISTS "Users can insert own Gmail connections" ON public.gmail_connections;
CREATE POLICY "Users can insert own Gmail connections"
  ON public.gmail_connections FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
    )
  );

DROP POLICY IF EXISTS "Users can update own Gmail connections" ON public.gmail_connections;
CREATE POLICY "Users can update own Gmail connections"
  ON public.gmail_connections FOR UPDATE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
    )
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
    )
  );

DROP POLICY IF EXISTS "Users can delete own Gmail connections" ON public.gmail_connections;
CREATE POLICY "Users can delete own Gmail connections"
  ON public.gmail_connections FOR DELETE TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
    )
  );

-- =============================================================================
-- 4. PHASE 5 (MEDIUM): Tighten broad SELECT (qual=true) on sensitive tables
--    (pricing_settings, import_data) to active authenticated users only.
-- =============================================================================
DROP POLICY IF EXISTS "Authenticated users can read pricing settings" ON public.pricing_settings;
CREATE POLICY "Active users can read pricing settings"
  ON public.pricing_settings FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
    )
  );

DROP POLICY IF EXISTS "Authenticated users can view import data" ON public.import_data;
CREATE POLICY "Active users can view import data"
  ON public.import_data FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse')
    )
  );

-- =============================================================================
-- 5. PHASE 8 (PERF): Add missing indexes on 17 high-traffic finance/tax/doc FKs
-- =============================================================================
CREATE INDEX IF NOT EXISTS idx_bsa_created_by ON public.bank_statement_allocations (created_by);
CREATE INDEX IF NOT EXISTS idx_fe_approved_by ON public.finance_expenses (approved_by);
CREATE INDEX IF NOT EXISTS idx_fe_fixed_asset_account_id ON public.finance_expenses (fixed_asset_account_id);
CREATE INDEX IF NOT EXISTS idx_fe_pph_code_id ON public.finance_expenses (pph_code_id);
CREATE INDEX IF NOT EXISTS idx_fe_sales_order_id ON public.finance_expenses (sales_order_id);
CREATE INDEX IF NOT EXISTS idx_je_cancelled_by ON public.journal_entries (cancelled_by);
CREATE INDEX IF NOT EXISTS idx_je_replacement_journal_id ON public.journal_entries (replacement_journal_id);
CREATE INDEX IF NOT EXISTS idx_pv_adjustment_account_id ON public.payment_vouchers (adjustment_account_id);
CREATE INDEX IF NOT EXISTS idx_pii_receiving_import_container_id ON public.purchase_invoice_items (receiving_import_container_id);
CREATE INDEX IF NOT EXISTS idx_pii_receiving_make_id ON public.purchase_invoice_items (receiving_make_id);
CREATE INDEX IF NOT EXISTS idx_pi_fx_rate_id ON public.purchase_invoices (fx_rate_id);
CREATE INDEX IF NOT EXISTS idx_pi_receiving_approved_by ON public.purchase_invoices (receiving_approved_by);
CREATE INDEX IF NOT EXISTS idx_pi_receiving_submitted_by ON public.purchase_invoices (receiving_submitted_by);
CREATE INDEX IF NOT EXISTS idx_tp_bank_account_id ON public.tax_payments (bank_account_id);
CREATE INDEX IF NOT EXISTS idx_tp_created_by ON public.tax_payments (created_by);
CREATE INDEX IF NOT EXISTS idx_udl_created_by ON public.universal_document_links (created_by);
CREATE INDEX IF NOT EXISTS idx_udl_document_version_id ON public.universal_document_links (document_version_id);
