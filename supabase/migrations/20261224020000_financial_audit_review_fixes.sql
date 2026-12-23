-- =============================================================================
-- AVIRA ERP — Independent Review Fixes for Commit d35a56f3
-- Branch: fix/financial-audit-phases-1-2-3 (DO NOT APPLY TO PROD YET)
--
-- Fixes:
--   1. Historical AR (1120) & Petty Cash (1102) as-of-date RPCs using dated
--      posted journal_entry_lines (never mutable paid_amount/status).
--   2. Final AP reconciliation RPC: removes the FX-rate fallback to 1,
--      adds missing_fx_pv_count, and excludes reversed/cancelled voucher JEs.
--   3. Upgrades duplicate-payment trigger across ALL payment modules while
--      preserving legitimate split and partial payments.
--   4. Restricts document READ access on batch-documents, product-documents,
--      and product-source-documents (storage + metadata tables).
--   5. Requires active user (is_active = true) EVEN on storage owner UPDATE/DELETE
--      policies; revokes anon/PUBLIC on all new SECURITY DEFINER RPCs.
--   6. Adds read-only inventory/COGS bridge and tax compliance audit RPCs
--      (keeping batch costs and tax periods unlocked, zero forced plugs).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Historical Dated Reporting RPCs: AR (1120) and Petty Cash (1102)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_ar_balance_as_of(p_as_of_date date)
RETURNS TABLE (
  as_of_date date,
  gross_debit_idr numeric,
  gross_credit_idr numeric,
  net_ar_balance numeric,
  journal_line_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.receivables')
    OR public.user_has_permission('finance.reports')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: finance.receivables or finance.reports required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    p_as_of_date,
    COALESCE(SUM(jel.debit), 0),
    COALESCE(SUM(jel.credit), 0),
    COALESCE(SUM(jel.debit - jel.credit), 0),
    COUNT(jel.id)
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1120'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_petty_cash_balance_as_of(p_as_of_date date)
RETURNS TABLE (
  as_of_date date,
  gross_debit_idr numeric,
  gross_credit_idr numeric,
  net_petty_cash_balance numeric,
  journal_line_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.petty_cash')
    OR public.user_has_permission('finance.reports')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: finance.petty_cash or finance.reports required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    p_as_of_date,
    COALESCE(SUM(jel.debit), 0),
    COALESCE(SUM(jel.credit), 0),
    COALESCE(SUM(jel.debit - jel.credit), 0),
    COUNT(jel.id)
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1102'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND je.entry_date <= p_as_of_date;
END;
$$;

REVOKE ALL ON FUNCTION public.get_ar_balance_as_of(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ar_balance_as_of(date) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_petty_cash_balance_as_of(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_petty_cash_balance_as_of(date) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. Final AP Reconciliation RPC — NO FX fallback to 1, exclude reversed/cancelled JEs
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_independent_ap_subledger_reconciliation();
CREATE OR REPLACE FUNCTION public.get_independent_ap_subledger_reconciliation()
RETURNS TABLE (
  trade_pi_outstanding_idr numeric,
  missing_fx_pi_count bigint,
  missing_fx_pv_count bigint,
  approved_expense_unpaid_idr numeric,
  unallocated_supplier_ap_payments_idr numeric,
  supplier_advances_1170_idr numeric,
  subledger_total_idr numeric,
  gl_2110_balance_idr numeric,
  variance_subledger_minus_gl numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pi numeric := 0;
  v_missing_fx_pi bigint := 0;
  v_missing_fx_pv bigint := 0;
  v_exp numeric := 0;
  v_unalloc_ap numeric := 0;
  v_adv_1170 numeric := 0;
  v_gl numeric := 0;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_has_permission('finance.payables') THEN
    RAISE EXCEPTION 'Unauthorized: finance.payables required' USING ERRCODE = '42501';
  END IF;

  SELECT count(*)
  INTO v_missing_fx_pi
  FROM public.purchase_invoices pi
  WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void', 'draft')
    AND upper(COALESCE(pi.currency, 'IDR')) <> 'IDR'
    AND (pi.exchange_rate IS NULL OR pi.exchange_rate <= 0);

  SELECT COALESCE(sum(
    GREATEST(0, COALESCE(pi.total_amount, 0) - COALESCE(pi.paid_amount, 0))
    * CASE WHEN upper(COALESCE(pi.currency, 'IDR')) = 'IDR' THEN 1 ELSE pi.exchange_rate END
  ), 0)
  INTO v_pi
  FROM public.purchase_invoices pi
  WHERE COALESCE(pi.status, '') NOT IN ('cancelled', 'void', 'draft')
    AND (upper(COALESCE(pi.currency, 'IDR')) = 'IDR' OR pi.exchange_rate > 0);

  SELECT COALESCE(sum(GREATEST(0, COALESCE(fe.settlement_amount, fe.amount, 0) - COALESCE(fe.paid_amount, 0))), 0)
  INTO v_exp
  FROM public.finance_expenses fe
  WHERE fe.approval_status = 'approved';

  -- Count foreign-currency voucher allocations lacking a valid FX rate (> 0)
  -- instead of silently defaulting to 1.
  SELECT count(DISTINCT pv.id)
  INTO v_missing_fx_pv
  FROM public.payment_vouchers pv
  JOIN public.journal_entries je ON je.id = pv.journal_entry_id
  JOIN public.voucher_allocations va ON va.payment_voucher_id = pv.id
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND COALESCE(va.status, 'approved') = 'approved'
    AND upper(COALESCE(va.allocated_currency, 'IDR')) <> 'IDR'
    AND (pv.exchange_rate IS NULL OR pv.exchange_rate <= 0);

  -- Unallocated AP 2110 per ACTIVE (posted, non-reversed, non-cancelled) supplier PV journal.
  SELECT COALESCE(sum(
    GREATEST(
      0,
      round(
        COALESCE((
          SELECT sum(jel.debit)
          FROM public.journal_entry_lines jel
          JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
          WHERE jel.journal_entry_id = pv.journal_entry_id
            AND coa.code = '2110'
        ), 0)
        - COALESCE((
          SELECT sum(jel.credit - jel.debit)
          FROM public.journal_entry_lines jel
          JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
          WHERE jel.journal_entry_id = pv.journal_entry_id
            AND coa.code IN ('4930', '7300', '7310')
        ), 0)
        - COALESCE((
          SELECT sum(
            (COALESCE(va.allocated_amount, 0) + COALESCE(va.settlement_discount, 0))
            * CASE
                WHEN upper(COALESCE(va.allocated_currency, 'IDR')) = 'IDR' THEN 1
                ELSE pv.exchange_rate
              END
          )
          FROM public.voucher_allocations va
          WHERE va.payment_voucher_id = pv.id
            AND COALESCE(va.status, 'approved') = 'approved'
            AND (upper(COALESCE(va.allocated_currency, 'IDR')) = 'IDR' OR pv.exchange_rate > 0)
        ), 0),
        0
      )
    )
  ), 0)
  INTO v_unalloc_ap
  FROM public.payment_vouchers pv
  JOIN public.journal_entries je ON je.id = pv.journal_entry_id
  WHERE pv.is_posted = true
    AND pv.party_type = 'supplier'
    AND je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND NOT EXISTS (
      SELECT 1
      FROM public.voucher_allocations va
      WHERE va.payment_voucher_id = pv.id
        AND COALESCE(va.status, 'approved') = 'approved'
        AND upper(COALESCE(va.allocated_currency, 'IDR')) <> 'IDR'
        AND (pv.exchange_rate IS NULL OR pv.exchange_rate <= 0)
    );

  SELECT COALESCE(sum(jel.debit) - sum(jel.credit), 0)
  INTO v_adv_1170
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '1170';

  SELECT COALESCE(sum(jel.credit) - sum(jel.debit), 0)
  INTO v_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND NOT COALESCE(je.is_reversed, false)
    AND NOT COALESCE(je.is_cancelled, false)
    AND coa.code = '2110';

  RETURN QUERY SELECT v_pi, v_missing_fx_pi, v_missing_fx_pv, v_exp, v_unalloc_ap, v_adv_1170, (v_pi + v_exp - v_unalloc_ap), v_gl, ((v_pi + v_exp - v_unalloc_ap) - v_gl);
END;
$$;

REVOKE ALL ON FUNCTION public.get_independent_ap_subledger_reconciliation() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_independent_ap_subledger_reconciliation() TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Duplicate Payment Trigger Across ALL Payment Modules (Identity-Based)
--    Includes: historical_repair, expense_payment, payment, payment_voucher,
--              bank_reconciliation, tax_payment, bpjs_payment.
--    Blocks:
--      a) historical_repair overlapping any real payment module on same
--         reference_id + entry_date
--      b) exact duplicate transaction/allocation identity (same source_module,
--         reference_id, and matching non-blank reference_number)
--      c) when reference_number is blank, blocks only identical source_module,
--         reference_id, entry_date, description, and total_debit
--    Preserves:
--      - legitimate EQUAL-AMOUNT split payments (distinct reference_number
--        such as BSL-1 vs BSL-2 or EXP-PAY-alloc1 vs EXP-PAY-alloc2)
--      - legitimate partial payments
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_duplicate_expense_payment_journal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ref_num text := NULLIF(btrim(NEW.reference_number), '');
  v_modules text[] := ARRAY[
    'historical_repair',
    'expense_payment',
    'payment',
    'payment_voucher',
    'bank_reconciliation',
    'tax_payment',
    'bpjs_payment'
  ];
BEGIN
  IF NEW.is_posted = true
     AND NOT COALESCE(NEW.is_reversed, false)
     AND NOT COALESCE(NEW.is_cancelled, false)
     AND NEW.reference_id IS NOT NULL
     AND NEW.source_module = ANY(v_modules) THEN

    -- Serialize ALL concurrent payment attempts on the same economic reference_id
    -- (intentionally date-independent so retries with changed payment dates and
    -- cross-module historical_repair checks always serialize with zero deadlock risk).
    PERFORM pg_advisory_xact_lock(hashtext('dup_pay_ref:' || NEW.reference_id::text));
    IF v_ref_num IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(
        hashtext('dup_pay:' || NEW.reference_id::text || ':' || NEW.source_module || ':' || v_ref_num)
      );
    END IF;

    -- Rule A: block historical_repair colliding with real payment modules
    IF EXISTS (
      SELECT 1
      FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.entry_date = NEW.entry_date
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
        AND (
          (NEW.source_module = 'historical_repair' AND je.source_module = ANY(v_modules) AND je.source_module <> 'historical_repair')
          OR (je.source_module = 'historical_repair' AND NEW.source_module <> 'historical_repair')
        )
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: active payment journal already exists for reference_id % on %.', NEW.reference_id, NEW.entry_date
        USING ERRCODE = '23505';
    END IF;

    -- Rule B1: transaction/allocation identity check when reference_number is present
    --          Allows equal-amount split payments with distinct reference_number!
    IF v_ref_num IS NOT NULL AND EXISTS (
      SELECT 1
      FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.source_module = NEW.source_module
        AND NULLIF(btrim(je.reference_number), '') = v_ref_num
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: transaction reference % already posted for % (reference_id %).', v_ref_num, NEW.source_module, NEW.reference_id
        USING ERRCODE = '23505';
    END IF;

    -- Rule B2: fallback when reference_number is omitted — require matching date,
    --          description AND amount so distinct split descriptions still pass.
    IF v_ref_num IS NULL AND COALESCE(NEW.total_debit, 0) > 0 AND EXISTS (
      SELECT 1
      FROM public.journal_entries je
      WHERE je.id <> NEW.id
        AND je.reference_id = NEW.reference_id
        AND je.source_module = NEW.source_module
        AND je.entry_date = NEW.entry_date
        AND NULLIF(btrim(je.reference_number), '') IS NULL
        AND COALESCE(btrim(je.description), '') = COALESCE(btrim(NEW.description), '')
        AND COALESCE(je.total_debit, 0) = COALESCE(NEW.total_debit, 0)
        AND je.is_posted = true
        AND NOT COALESCE(je.is_reversed, false)
        AND NOT COALESCE(je.is_cancelled, false)
    ) THEN
      RAISE EXCEPTION 'Duplicate payment blocked: identical unreferenced % journal for reference_id % on % (amount %).', NEW.source_module, NEW.reference_id, NEW.entry_date, NEW.total_debit
        USING ERRCODE = '23505';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.prevent_duplicate_expense_payment_journal() FROM PUBLIC, anon;

-- -----------------------------------------------------------------------------
-- 4 & 5. Tighten Document READ Access + Require is_active=true on ALL Storage
--        Owner UPDATE/DELETE Policies
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Authenticated users can read batch documents" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can read product documents" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated users can read source documents" ON storage.objects;

CREATE POLICY "sec_select_batch_documents"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'batch-documents'
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse')
    )
  );

CREATE POLICY "sec_select_product_documents"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'product-documents'
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse', 'sales')
    )
  );

CREATE POLICY "sec_select_product_source_documents"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'product-source-documents'
    AND EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse')
    )
  );

-- Tighten metadata table SELECT policies (batch_documents, product_documents, product_files)
DROP POLICY IF EXISTS "All authenticated users can view batch documents" ON public.batch_documents;
CREATE POLICY "Active authorized users can view batch documents"
  ON public.batch_documents FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse')
    )
  );

DROP POLICY IF EXISTS "Authenticated users can view product documents" ON public.product_documents;
CREATE POLICY "Active authorized users can view product documents"
  ON public.product_documents FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse', 'sales')
    )
  );

DROP POLICY IF EXISTS "All authenticated users can view product files" ON public.product_files;
CREATE POLICY "Active authorized users can view product files"
  ON public.product_files FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, false) = true
        AND up.role IN ('admin', 'manager', 'accounts', 'warehouse', 'sales')
    )
  );

-- Require is_active=true EVEN for owner branch on ALL sec_update_* & sec_delete_* storage policies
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
           AND EXISTS (
             SELECT 1 FROM public.user_profiles up
             WHERE up.id = (SELECT auth.uid())
               AND COALESCE(up.is_active, false) = true
               AND (owner = (SELECT auth.uid()) OR up.role IN (''admin'', ''manager''))
           )
         )
         WITH CHECK (bucket_id = %L)',
      'sec_update_' || replace(v_bucket, '-', '_'),
      v_bucket,
      v_bucket
    );

    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', 'sec_delete_' || replace(v_bucket, '-', '_'));
    EXECUTE format(
      'CREATE POLICY %I ON storage.objects FOR DELETE TO authenticated
         USING (
           bucket_id = %L
           AND EXISTS (
             SELECT 1 FROM public.user_profiles up
             WHERE up.id = (SELECT auth.uid())
               AND COALESCE(up.is_active, false) = true
               AND (owner = (SELECT auth.uid()) OR up.role IN (''admin'', ''manager''))
           )
         )',
      'sec_delete_' || replace(v_bucket, '-', '_'),
      v_bucket
    );
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 6. Read-only Inventory/COGS Bridge & Tax Compliance Audit RPCs
--    (Zero forced plugs; batch costs and tax periods remain UNLOCKED.)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_inventory_cogs_bridge()
RETURNS TABLE (
  active_batch_count bigint,
  batch_physical_value_idr numeric,
  gl_1130_inventory_idr numeric,
  inventory_variance_gl_minus_batch numeric,
  gl_5100_cogs_idr numeric,
  zero_cost_active_batches bigint,
  negative_stock_batches bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT (
    public.user_has_permission('finance.reports')
    OR public.user_has_permission('inventory.view')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: finance.reports or inventory.view required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH b AS (
    SELECT
      COUNT(*) AS cnt,
      COALESCE(ROUND(SUM(COALESCE(current_stock, 0) * COALESCE(landed_cost_per_unit, 0))::numeric, 2), 0) AS val,
      COUNT(*) FILTER (WHERE COALESCE(current_stock, 0) > 0 AND COALESCE(landed_cost_per_unit, 0) = 0) AS zc,
      COUNT(*) FILTER (WHERE COALESCE(current_stock, 0) < 0) AS neg
    FROM public.batches
    WHERE COALESCE(current_stock, 0) <> 0
  ),
  gl1130 AS (
    SELECT COALESCE(ROUND(SUM(jel.debit - jel.credit)::numeric, 2), 0) AS bal
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '1130'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
  ),
  gl5100 AS (
    SELECT COALESCE(ROUND(SUM(jel.debit - jel.credit)::numeric, 2), 0) AS bal
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '5100'
      AND je.is_posted = true
      AND NOT COALESCE(je.is_reversed, false)
      AND NOT COALESCE(je.is_cancelled, false)
  )
  SELECT b.cnt, b.val, gl1130.bal, (gl1130.bal - b.val), gl5100.bal, b.zc, b.neg
  FROM b, gl1130, gl5100;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_tax_period_compliance_audit()
RETURNS TABLE (
  tax_type text,
  total_periods bigint,
  filed_missing_timestamp bigint,
  paid_unverified bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.user_has_permission('finance.tax') THEN
    RAISE EXCEPTION 'Unauthorized: finance.tax required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    tp.tax_type::text,
    COUNT(*)::bigint,
    COUNT(*) FILTER (WHERE tp.filing_status = 'filed' AND tp.filed_at IS NULL)::bigint,
    COUNT(*) FILTER (WHERE tp.status = 'paid' AND NOT COALESCE(tp.filing_verified, false))::bigint
  FROM public.tax_periods tp
  GROUP BY tp.tax_type
  ORDER BY tp.tax_type;
END;
$$;

REVOKE ALL ON FUNCTION public.get_inventory_cogs_bridge() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_inventory_cogs_bridge() TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_tax_period_compliance_audit() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tax_period_compliance_audit() TO authenticated, service_role;
