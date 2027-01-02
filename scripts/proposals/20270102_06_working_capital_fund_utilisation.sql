-- ============================================================================
-- PROPOSAL 20270102_06 (NOT EXECUTED ON PRODUCTION — REQUIRES OWNER APPROVAL)
-- Purpose:
--   Additive Working Capital & Fund Utilisation reporting, fund receipts (USD/IDR),
--   category-to-fund mappings, split allocations, and working capital request
--   persistence for PT. SHUBHAM ANZEN PHARMA JAYA.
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
  ('office_operating', 'Office Operating', 'Funded by Partner (USD)', 1),
  ('warehouse_bizpark', 'Warehouse — Bizpark', 'Separately Funded', 2),
  ('office_renovation', 'Office Renovation & One-Time Office Costs', 'Separately Funded', 3),
  ('product_import_logistics', 'Product / Import / Logistics', 'Funded by Avira', 4)
ON CONFLICT (code) DO UPDATE
  SET name = EXCLUDED.name,
      funding_source = EXCLUDED.funding_source,
      sort_order = EXCLUDED.sort_order,
      updated_at = now();

-- 2. Central Default Category-to-Fund Mappings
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
  ('salary', 'office_operating', 'Staff payroll & allowances'),
  ('bpjs', 'office_operating', 'BPJS Kesehatan & Ketenagakerjaan'),
  ('office_admin', 'office_operating', 'Office administration & supplies'),
  ('internet', 'office_operating', 'Office internet & telecom'),
  ('utilities', 'office_operating', 'Office utilities'),
  ('electricity', 'office_operating', 'Default electricity (Bizpark overrides to warehouse_bizpark)'),
  ('bank_charges', 'office_operating', 'Bank administration & transfer fees'),
  ('tax_pph', 'office_operating', 'PPh21 / PPh23 / PPh4(2) remittances'),
  ('rent', 'warehouse_bizpark', 'Warehouse / facility rent'),
  ('warehouse', 'warehouse_bizpark', 'Bizpark warehouse operations & maintenance'),
  ('renovation', 'office_renovation', 'Office renovation & interior setup'),
  ('fixed_asset', 'office_renovation', 'One-time office equipment / capital purchases'),
  ('deposit', 'office_renovation', 'Security & facility deposits'),
  ('freight_import', 'product_import_logistics', 'Import freight & shipping'),
  ('pib_import', 'product_import_logistics', 'Import duty, PIB & import PPN/PPh22'),
  ('clearing', 'product_import_logistics', 'Customs broker & port clearance'),
  ('bpom_ski_fees', 'product_import_logistics', 'BPOM / SKI regulatory & lab fees'),
  ('delivery_sales', 'product_import_logistics', 'Outbound & return logistics'),
  ('supplier_payment', 'product_import_logistics', 'Product supplier & inventory settlements')
ON CONFLICT (expense_category) DO NOTHING;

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

-- 4. Manual Overrides & Split Fund Allocations (supports mixed office/warehouse splits)
CREATE TABLE IF NOT EXISTS public.working_capital_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type text NOT NULL CHECK (
    source_type IN ('expense', 'petty_cash', 'payment', 'tax_payment', 'journal', 'bank_line')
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

-- 6. Row-Level Security (Active Finance Roles)
ALTER TABLE public.working_capital_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_category_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.working_capital_requests ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'working_capital_funds',
    'working_capital_category_mappings',
    'working_capital_receipts',
    'working_capital_allocations',
    'working_capital_requests'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "wc_select_finance" ON public.%I', v_tbl);
    EXECUTE format(
      'CREATE POLICY "wc_select_finance" ON public.%I FOR SELECT TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN (''admin'', ''accounts'', ''auditor_ca'')))',
      v_tbl
    );

    EXECUTE format('DROP POLICY IF EXISTS "wc_manage_finance" ON public.%I', v_tbl);
    EXECUTE format(
      'CREATE POLICY "wc_manage_finance" ON public.%I FOR ALL TO authenticated USING (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN (''admin'', ''accounts''))) WITH CHECK (EXISTS (SELECT 1 FROM public.user_profiles up WHERE up.id = auth.uid() AND up.is_active = true AND up.role IN (''admin'', ''accounts'')))',
      v_tbl
    );
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.working_capital_funds,
  public.working_capital_category_mappings,
  public.working_capital_receipts,
  public.working_capital_allocations,
  public.working_capital_requests
TO authenticated;

COMMIT;

-- ============================================================================
-- ROLLBACK SQL (if needed):
-- BEGIN;
--   DROP TABLE IF EXISTS public.working_capital_requests;
--   DROP TABLE IF EXISTS public.working_capital_allocations;
--   DROP TABLE IF EXISTS public.working_capital_receipts;
--   DROP TABLE IF EXISTS public.working_capital_category_mappings;
--   DROP TABLE IF EXISTS public.working_capital_funds;
-- COMMIT;
-- ============================================================================
