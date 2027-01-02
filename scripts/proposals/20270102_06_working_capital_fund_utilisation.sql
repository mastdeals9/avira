-- ============================================================================
-- PROPOSAL 20270102_06 (NOT EXECUTED ON PRODUCTION — REQUIRES OWNER APPROVAL)
-- Purpose:
--   Hardened Working Capital & Fund Utilisation reporting, USD fund receipts,
--   canonical production category-to-fund mappings, atomic split allocations,
--   working capital request persistence, and immutable audit logging for
--   PT. SHUBHAM ANZEN PHARMA JAYA.
--   Zero changes to existing GL, COGS, FIFO, inventory, taxation, or bank
--   reconciliation tables/postings.
-- ============================================================================
BEGIN;

-- 1. Canonical Funds Master
CREATE TABLE IF NOT EXISTS public.working_capital_funds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (
    code IN (
      'office_operating',
      'warehouse_bizpark',
      'office_renovation',
      'product_import_logistics'
    )
  ),
  name text NOT NULL,
  funding_source text NOT NULL,
  sort_order integer NOT NULL DEFAULT 1,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.working_capital_funds (code, name, funding_source, sort_order)
VALUES
  ('office_operating', 'Office Operating', 'Funded by Indian Partner (USD)', 1),
  ('warehouse_bizpark', 'Warehouse — Bizpark', 'Separately Funded', 2),
  ('office_renovation', 'Office Renovation & One-Time Office Costs', 'Separately Funded', 3),
  ('product_import_logistics', 'Product / Import / Logistics', 'Funded by Avira', 4)
ON CONFLICT (code) DO UPDATE
  SET name = EXCLUDED.name,
      funding_source = EXCLUDED.funding_source,
      sort_order = EXCLUDED.sort_order,
      updated_at = now();

-- 2. Central Default Category-to-Fund Mappings (Aligned to Actual Production Categories)
CREATE TABLE IF NOT EXISTS public.working_capital_category_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_category text NOT NULL UNIQUE,
  fund_code text NOT NULL REFERENCES public.working_capital_funds(code) ON UPDATE CASCADE,
  notes text,
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.working_capital_category_mappings (expense_category, fund_code, notes)
VALUES
  ('office_admin', 'office_operating', 'Office administration & operations'),
  ('travel_conveyance', 'office_operating', 'Staff travel & conveyance'),
  ('salary', 'office_operating', 'Staff payroll & allowances'),
  ('staff_welfare', 'office_operating', 'Staff welfare'),
  ('bank_charges', 'office_operating', 'Bank administration & transfer fees'),
  ('internet_phone', 'office_operating', 'Office internet & telecom'),
  ('fuel', 'office_operating', 'Fuel & transport'),
  ('facility_maintenance', 'office_operating', 'Facility maintenance (Bizpark description overrides to warehouse_bizpark)'),
  ('electricity', 'office_operating', 'Electricity (Bizpark description overrides to warehouse_bizpark)'),
  ('professional_services', 'office_operating', 'Legal, accounting & professional services'),
  ('non_permanent_employee_fee', 'office_operating', 'Non-permanent staff fees'),
  ('water', 'office_operating', 'Water utility'),
  ('marketing_advertising', 'office_operating', 'Marketing & advertising'),
  ('staff_overtime', 'office_operating', 'Staff overtime'),
  ('vehicle_maintenance', 'office_operating', 'Vehicle maintenance'),
  ('employee_benefits', 'office_operating', 'Employee benefits'),
  ('staff_advance', 'office_operating', 'Staff advances'),
  ('office_supplies', 'office_operating', 'Office stationery & supplies'),
  ('donations', 'office_operating', 'Donations'),
  ('utilities', 'office_operating', 'General utilities'),
  ('bpjs', 'office_operating', 'BPJS Kesehatan & Ketenagakerjaan'),
  ('tax_pph', 'office_operating', 'PPh21 / PPh23 / PPh4(2) remittances'),
  ('new_warehouse_renovation', 'warehouse_bizpark', 'Bizpark warehouse setup & renovation'),
  ('warehouse_rent', 'warehouse_bizpark', 'Warehouse rent'),
  ('new_warehouse_other', 'warehouse_bizpark', 'Bizpark warehouse miscellaneous'),
  ('new_warehouse_cleaning', 'warehouse_bizpark', 'Bizpark warehouse cleaning'),
  ('new_warehouse_rent', 'warehouse_bizpark', 'Bizpark warehouse rent'),
  ('new_warehouse_electricity', 'warehouse_bizpark', 'Bizpark warehouse electricity'),
  ('office_shifting_renovation', 'office_renovation', 'Office shifting, renovation & one-time office setup'),
  ('fixed_asset', 'office_renovation', 'One-time capital equipment purchases'),
  ('renovation', 'office_renovation', 'Office renovation'),
  ('deposit', 'office_renovation', 'Security & office deposits'),
  ('bpom_ski_fees', 'product_import_logistics', 'BPOM / SKI regulatory & lab fees'),
  ('delivery_sales', 'product_import_logistics', 'Outbound & return sales delivery'),
  ('loading_sales', 'product_import_logistics', 'Sales loading & handling'),
  ('loading_import', 'product_import_logistics', 'Import container loading/unloading'),
  ('import_broker', 'product_import_logistics', 'Customs broker fees'),
  ('pib_import', 'product_import_logistics', 'Import duty, PIB, PPh22 & import PPN'),
  ('clearing_forwarding', 'product_import_logistics', 'Clearing & forwarding'),
  ('port_charges', 'product_import_logistics', 'Port charges & demurrage'),
  ('transport_import', 'product_import_logistics', 'Import inland transport'),
  ('freight_import', 'product_import_logistics', 'Import freight'),
  ('supplier_payment', 'product_import_logistics', 'Product supplier & inventory settlements')
ON CONFLICT (expense_category) DO UPDATE
  SET fund_code = EXCLUDED.fund_code,
      notes = EXCLUDED.notes,
      updated_at = now();

-- 3. USD Partner Fund Receipts (Informational FX — never creates accounting FX journals)
CREATE TABLE IF NOT EXISTS public.working_capital_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_date date NOT NULL,
  sender text NOT NULL,
  fund_code text NOT NULL REFERENCES public.working_capital_funds(code) ON UPDATE CASCADE,
  usd_amount numeric(18, 2) NOT NULL CHECK (usd_amount > 0),
  exchange_rate numeric(18, 6) NOT NULL CHECK (exchange_rate > 0),
  idr_received numeric(18, 2) NOT NULL CHECK (idr_received > 0),
  bank_charges_idr numeric(18, 2) NOT NULL DEFAULT 0 CHECK (bank_charges_idr >= 0),
  bank_statement_line_id uuid REFERENCES public.bank_statement_lines(id) ON DELETE SET NULL,
  journal_entry_id uuid REFERENCES public.journal_entries(id) ON DELETE SET NULL,
  bank_reference text,
  remarks text,
  document_url text,
  is_cancelled boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wc_receipts_fund_date
  ON public.working_capital_receipts (fund_code, receipt_date)
  WHERE NOT is_cancelled;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wc_receipts_unique_bank_line
  ON public.working_capital_receipts (bank_statement_line_id)
  WHERE bank_statement_line_id IS NOT NULL AND NOT is_cancelled;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wc_receipts_unique_unlinked
  ON public.working_capital_receipts (receipt_date, sender, fund_code, usd_amount, idr_received)
  WHERE bank_statement_line_id IS NULL AND NOT is_cancelled;

-- 4. Manual Overrides & Split Fund Allocations
CREATE TABLE IF NOT EXISTS public.working_capital_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type text NOT NULL CHECK (
    source_type IN ('expense', 'bank_allocation', 'petty_cash', 'payment', 'tax_payment', 'journal', 'bank_line')
  ),
  source_id uuid NOT NULL,
  fund_code text NOT NULL REFERENCES public.working_capital_funds(code) ON UPDATE CASCADE,
  allocated_idr numeric(18, 2) NOT NULL CHECK (allocated_idr > 0),
  override_reason text,
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_type, source_id, fund_code)
);

CREATE INDEX IF NOT EXISTS idx_wc_allocations_source
  ON public.working_capital_allocations (source_type, source_id);

-- 5. Working Capital Request Snapshots (Planning / Export only — zero journal postings)
CREATE TABLE IF NOT EXISTS public.working_capital_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_month text NOT NULL,
  fund_code text NOT NULL REFERENCES public.working_capital_funds(code) ON UPDATE CASCADE,
  current_balance_idr numeric(18, 2) NOT NULL DEFAULT 0,
  upcoming_obligations_idr numeric(18, 2) NOT NULL DEFAULT 0,
  predicted_expenses_idr numeric(18, 2) NOT NULL DEFAULT 0,
  safety_buffer_idr numeric(18, 2) NOT NULL DEFAULT 0,
  confirmed_future_receipts_idr numeric(18, 2) NOT NULL DEFAULT 0,
  recommended_idr numeric(18, 2) NOT NULL DEFAULT 0,
  adjusted_idr numeric(18, 2) NOT NULL DEFAULT 0,
  expected_usd_idr_rate numeric(18, 6) NOT NULL CHECK (expected_usd_idr_rate > 0),
  requested_usd numeric(18, 2) NOT NULL DEFAULT 0,
  notes text,
  created_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 6. Immutable Audit Log for Working Capital Receipts & Allocations
CREATE TABLE IF NOT EXISTS public.working_capital_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_name text NOT NULL,
  record_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  old_data jsonb,
  new_data jsonb,
  actor_id uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION private.log_working_capital_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  INSERT INTO public.working_capital_audit_log (
    table_name, record_id, action, old_data, new_data, actor_id
  )
  VALUES (
    TG_TABLE_NAME,
    COALESCE(NEW.id, OLD.id),
    TG_OP,
    CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) ELSE NULL END,
    CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) ELSE NULL END,
    auth.uid()
  );
  RETURN COALESCE(NEW, OLD);
END;
$function$;

DROP TRIGGER IF EXISTS trg_wc_receipts_audit ON public.working_capital_receipts;
CREATE TRIGGER trg_wc_receipts_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.working_capital_receipts
  FOR EACH ROW EXECUTE FUNCTION private.log_working_capital_audit();

DROP TRIGGER IF EXISTS trg_wc_allocations_audit ON public.working_capital_allocations;
CREATE TRIGGER trg_wc_allocations_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.working_capital_allocations
  FOR EACH ROW EXECUTE FUNCTION private.log_working_capital_audit();

-- 7. Atomic RPC: Save USD Fund Receipt with Bank Credit Evidence Validation
CREATE OR REPLACE FUNCTION public.save_working_capital_receipt(
  p_receipt_date date,
  p_sender text,
  p_fund_code text,
  p_usd_amount numeric,
  p_exchange_rate numeric,
  p_idr_received numeric,
  p_bank_charges_idr numeric DEFAULT 0,
  p_bank_statement_line_id uuid DEFAULT NULL,
  p_bank_reference text DEFAULT NULL,
  p_remarks text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_bsl public.bank_statement_lines%ROWTYPE;
  v_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  PERFORM public._sec_check_finance_role();

  IF COALESCE(trim(p_sender), '') = '' THEN
    RAISE EXCEPTION 'Sender is required';
  END IF;
  IF COALESCE(p_usd_amount, 0) <= 0 OR COALESCE(p_idr_received, 0) <= 0 OR COALESCE(p_exchange_rate, 0) <= 0 THEN
    RAISE EXCEPTION 'USD amount, IDR received, and exchange rate must be positive';
  END IF;
  IF COALESCE(p_bank_charges_idr, 0) < 0 THEN
    RAISE EXCEPTION 'Bank charges cannot be negative';
  END IF;
  IF ABS((p_idr_received / p_usd_amount) - p_exchange_rate) / p_exchange_rate > 0.05 THEN
    RAISE EXCEPTION 'Exchange rate (%) is inconsistent with IDR received / USD sent (%)',
      p_exchange_rate, ROUND(p_idr_received / p_usd_amount, 6);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.working_capital_funds f WHERE f.code = p_fund_code AND f.is_active) THEN
    RAISE EXCEPTION 'Invalid working capital fund code: %', p_fund_code;
  END IF;

  IF p_bank_statement_line_id IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.working_capital_receipts wcr
      WHERE wcr.bank_statement_line_id IS NULL
        AND NOT wcr.is_cancelled
        AND wcr.receipt_date = p_receipt_date
        AND wcr.sender = trim(p_sender)
        AND wcr.fund_code = p_fund_code
        AND wcr.usd_amount = ROUND(p_usd_amount, 2)
        AND wcr.idr_received = ROUND(p_idr_received, 2)
    ) THEN
      RAISE EXCEPTION 'Duplicate unlinked working capital receipt for %, %, %', p_receipt_date, trim(p_sender), p_fund_code;
    END IF;
  ELSE
    SELECT * INTO v_bsl
    FROM public.bank_statement_lines
    WHERE id = p_bank_statement_line_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked bank statement line (%) not found', p_bank_statement_line_id;
    END IF;
    IF COALESCE(v_bsl.credit_amount, 0) <= 0 OR COALESCE(v_bsl.debit_amount, 0) > 0.01 THEN
      RAISE EXCEPTION 'Linked bank statement line must be a bank credit (cash in)';
    END IF;
    IF p_idr_received > v_bsl.credit_amount + 0.01 THEN
      RAISE EXCEPTION 'IDR received (%) exceeds bank statement credit (%)', p_idr_received, v_bsl.credit_amount;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.working_capital_receipts wcr
      WHERE wcr.bank_statement_line_id = p_bank_statement_line_id
        AND NOT wcr.is_cancelled
    ) THEN
      RAISE EXCEPTION 'Bank statement line (%) is already linked to an active working capital receipt', p_bank_statement_line_id;
    END IF;
  END IF;

  INSERT INTO public.working_capital_receipts (
    receipt_date, sender, fund_code, usd_amount, exchange_rate, idr_received,
    bank_charges_idr, bank_statement_line_id, bank_reference, remarks, created_by
  )
  VALUES (
    p_receipt_date, trim(p_sender), p_fund_code, ROUND(p_usd_amount, 2),
    ROUND(p_exchange_rate, 6), ROUND(p_idr_received, 2),
    ROUND(COALESCE(p_bank_charges_idr, 0), 2), p_bank_statement_line_id,
    NULLIF(trim(COALESCE(p_bank_reference, '')), ''),
    NULLIF(trim(COALESCE(p_remarks, '')), ''), v_uid
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

-- 8. Atomic RPC: Save Split / Override Fund Allocations (All-or-Nothing)
CREATE OR REPLACE FUNCTION public.save_working_capital_allocation_splits(
  p_source_type text,
  p_source_id uuid,
  p_splits jsonb DEFAULT '[]'::jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_source_exists boolean := false;
  v_source_cap numeric := 0;
  v_elem jsonb;
  v_fund text;
  v_amt numeric;
  v_reason text;
  v_sum numeric := 0;
  v_seen text[] := ARRAY[]::text[];
  v_inserted integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  PERFORM public._sec_check_finance_role();

  IF p_source_type NOT IN ('expense', 'bank_allocation', 'petty_cash', 'payment', 'tax_payment', 'journal', 'bank_line') THEN
    RAISE EXCEPTION 'Invalid source_type: %', p_source_type;
  END IF;
  IF p_splits IS NULL OR jsonb_typeof(p_splits) <> 'array' THEN
    RAISE EXCEPTION 'p_splits must be a JSON array';
  END IF;

  IF p_source_type = 'expense' THEN
    SELECT true,
           GREATEST(
             COALESCE(paid_amount, 0),
             COALESCE((
               SELECT SUM(bsa.allocation_amount)
               FROM public.bank_statement_allocations bsa
               WHERE bsa.document_type = 'expense' AND bsa.document_id = p_source_id
             ), 0)
           )
      INTO v_source_exists, v_source_cap
      FROM public.finance_expenses WHERE id = p_source_id AND approval_status IN ('approved', 'posted');
  ELSIF p_source_type = 'bank_allocation' THEN
    SELECT true, COALESCE(allocation_amount, 0)
      INTO v_source_exists, v_source_cap
      FROM public.bank_statement_allocations WHERE id = p_source_id;
  ELSIF p_source_type = 'petty_cash' THEN
    SELECT true, COALESCE(amount, 0)
      INTO v_source_exists, v_source_cap
      FROM public.petty_cash_transactions WHERE id = p_source_id AND transaction_type = 'expense' AND approval_status = 'approved';
  ELSIF p_source_type = 'payment' THEN
    SELECT true, COALESCE(NULLIF(actual_bank_debit, 0), NULLIF(bank_amount, 0), amount, 0)
      INTO v_source_exists, v_source_cap
      FROM public.payment_vouchers WHERE id = p_source_id AND is_posted = true AND status <> 'cancelled';
  ELSIF p_source_type = 'tax_payment' THEN
    SELECT true, COALESCE(amount, 0)
      INTO v_source_exists, v_source_cap
      FROM public.tax_payments WHERE id = p_source_id AND COALESCE(status, 'posted') NOT IN ('cancelled', 'rejected', 'draft');
  ELSIF p_source_type = 'journal' THEN
    SELECT true, GREATEST(COALESCE(total_debit, 0), COALESCE(total_credit, 0))
      INTO v_source_exists, v_source_cap
      FROM public.journal_entries WHERE id = p_source_id AND is_posted = true AND NOT COALESCE(is_reversed, false) AND NOT COALESCE(is_cancelled, false);
  ELSIF p_source_type = 'bank_line' THEN
    SELECT true, GREATEST(COALESCE(debit_amount, 0), COALESCE(credit_amount, 0))
      INTO v_source_exists, v_source_cap
      FROM public.bank_statement_lines WHERE id = p_source_id;
  END IF;

  IF NOT COALESCE(v_source_exists, false) OR COALESCE(v_source_cap, 0) <= 0 THEN
    RAISE EXCEPTION 'Source record (%: %) not found or has zero settled cash amount', p_source_type, p_source_id;
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_splits)
  LOOP
    v_fund := COALESCE(v_elem->>'fund_code', v_elem->>'fundCode', '');
    v_amt := COALESCE((v_elem->>'allocated_idr')::numeric, (v_elem->>'allocatedIdr')::numeric, 0);
    v_reason := NULLIF(trim(COALESCE(v_elem->>'override_reason', v_elem->>'overrideReason', '')), '');

    IF v_amt <= 0 THEN
      RAISE EXCEPTION 'Allocated amount (%) must be positive', v_amt;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.working_capital_funds f WHERE f.code = v_fund AND f.is_active) THEN
      RAISE EXCEPTION 'Invalid fund code: %', v_fund;
    END IF;
    IF v_fund = ANY(v_seen) THEN
      RAISE EXCEPTION 'Duplicate fund_code (%) in split payload', v_fund;
    END IF;

    v_seen := array_append(v_seen, v_fund);
    v_sum := v_sum + v_amt;
  END LOOP;

  IF v_sum > v_source_cap + 0.01 THEN
    RAISE EXCEPTION 'Total split allocation (%) exceeds source cash amount (%)', v_sum, v_source_cap;
  END IF;

  DELETE FROM public.working_capital_allocations
   WHERE source_type = p_source_type AND source_id = p_source_id;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_splits)
  LOOP
    v_fund := COALESCE(v_elem->>'fund_code', v_elem->>'fundCode', '');
    v_amt := ROUND(COALESCE((v_elem->>'allocated_idr')::numeric, (v_elem->>'allocatedIdr')::numeric, 0), 2);
    v_reason := NULLIF(trim(COALESCE(v_elem->>'override_reason', v_elem->>'overrideReason', '')), '');

    INSERT INTO public.working_capital_allocations (
      source_type, source_id, fund_code, allocated_idr, override_reason, updated_by
    )
    VALUES (p_source_type, p_source_id, v_fund, v_amt, v_reason, v_uid);
    v_inserted := v_inserted + 1;
  END LOOP;

  RETURN v_inserted;
END;
$function$;

-- 9. Row-Level Security (Active Finance Roles; auditor_ca is strictly read-only)
ALTER TABLE public.working_capital_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_category_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_audit_log ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'working_capital_funds',
    'working_capital_category_mappings',
    'working_capital_receipts',
    'working_capital_allocations',
    'working_capital_requests',
    'working_capital_audit_log'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "wc_select_finance" ON public.%I', v_tbl);
    EXECUTE format(
      'CREATE POLICY "wc_select_finance" ON public.%I FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN (''admin'', ''accounts'', ''auditor_ca'')))',
      v_tbl
    );

    IF v_tbl NOT IN ('working_capital_audit_log', 'working_capital_receipts', 'working_capital_allocations') THEN
      EXECUTE format('DROP POLICY IF EXISTS "wc_manage_finance" ON public.%I', v_tbl);
      EXECUTE format(
        'CREATE POLICY "wc_manage_finance" ON public.%I FOR ALL TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN (''admin'', ''accounts''))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN (''admin'', ''accounts'')))',
        v_tbl
      );
    END IF;
  END LOOP;
END $$;

REVOKE ALL ON public.working_capital_audit_log, public.working_capital_receipts, public.working_capital_allocations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.working_capital_audit_log, public.working_capital_receipts, public.working_capital_allocations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.working_capital_funds,
  public.working_capital_category_mappings,
  public.working_capital_requests
TO authenticated;

REVOKE ALL ON FUNCTION public.save_working_capital_receipt(date, text, text, numeric, numeric, numeric, numeric, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_working_capital_receipt(date, text, text, numeric, numeric, numeric, numeric, uuid, text, text) TO authenticated;
REVOKE ALL ON FUNCTION public.save_working_capital_allocation_splits(text, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_working_capital_allocation_splits(text, uuid, jsonb) TO authenticated;

COMMIT;

-- ============================================================================
-- COMPLETE EXECUTABLE ROLLBACK SQL:
-- BEGIN;
--   DROP FUNCTION IF EXISTS public.save_working_capital_allocation_splits(text, uuid, jsonb);
--   DROP FUNCTION IF EXISTS public.save_working_capital_receipt(date, text, text, numeric, numeric, numeric, numeric, uuid, text, text);
--   DROP TRIGGER IF EXISTS trg_wc_allocations_audit ON public.working_capital_allocations;
--   DROP TRIGGER IF EXISTS trg_wc_receipts_audit ON public.working_capital_receipts;
--   DROP FUNCTION IF EXISTS private.log_working_capital_audit();
--   DROP TABLE IF EXISTS public.working_capital_audit_log;
--   DROP TABLE IF EXISTS public.working_capital_requests;
--   DROP TABLE IF EXISTS public.working_capital_allocations;
--   DROP TABLE IF EXISTS public.working_capital_receipts;
--   DROP TABLE IF EXISTS public.working_capital_category_mappings;
--   DROP TABLE IF EXISTS public.working_capital_funds;
-- COMMIT;
-- ============================================================================
