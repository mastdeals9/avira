-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20261230_finance_planning_modules.sql
--
-- Additive schema for the 5 native Finance planning & close modules:
--   1. finance_fixed_assets
--   2. finance_prepaid_schedules
--   3. finance_accrual_schedules
--   4. finance_budget_lines
--   5. finance_cash_forecast_items
--   6. finance_month_end_close_items
--   7. finance_planning_audit_log (append-only audit trail)
--
-- Design invariants:
--   - Draft-only: ZERO triggers touching journal_entries or accounting_periods.
--   - Optimistic concurrency protection via row_version on every mutable table.
--   - Least-privilege RLS scoped to active Finance roles (admin/accounts write,
--     auditor_ca read-only, anon and non-finance roles denied).
--   - Immutable append-only audit log capturing actor_id, action, before/after JSON.
--   - Idempotent duplicate prevention via unique natural keys.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.finance_fixed_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_code text NOT NULL UNIQUE,
  asset_name text NOT NULL,
  in_service_month text NOT NULL CHECK (in_service_month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  cost_idr numeric(18,2) NOT NULL CHECK (cost_idr > 0),
  residual_idr numeric(18,2) NOT NULL DEFAULT 0 CHECK (residual_idr >= 0 AND residual_idr <= cost_idr),
  useful_life_months integer NOT NULL CHECK (useful_life_months BETWEEN 1 AND 600),
  depreciation_method text NOT NULL DEFAULT 'straight_line' CHECK (depreciation_method IN ('straight_line')),
  asset_account_code text NOT NULL,
  depreciation_expense_account_code text NOT NULL,
  accumulated_depreciation_account_code text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'disposed', 'cancelled')),
  disposal_date date,
  disposal_proceeds_idr numeric(18,2) CHECK (disposal_proceeds_idr IS NULL OR disposal_proceeds_idr >= 0),
  notes text,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (asset_account_code NOT LIKE '1310%' AND asset_account_code NOT LIKE '111%')
);

CREATE TABLE IF NOT EXISTS public.finance_prepaid_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference_code text NOT NULL UNIQUE,
  description text NOT NULL,
  start_month text NOT NULL CHECK (start_month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  total_amount_idr numeric(18,2) NOT NULL CHECK (total_amount_idr > 0),
  amortization_months integer NOT NULL CHECK (amortization_months BETWEEN 1 AND 600),
  expense_account_code text NOT NULL,
  prepaid_account_code text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'completed', 'cancelled')),
  notes text,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expense_account_code <> prepaid_account_code)
);

CREATE TABLE IF NOT EXISTS public.finance_accrual_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference_code text NOT NULL,
  period_month text NOT NULL CHECK (period_month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  description text NOT NULL,
  accrued_amount_idr numeric(18,2) NOT NULL CHECK (accrued_amount_idr > 0),
  expense_account_code text NOT NULL,
  accrual_liability_account_code text NOT NULL,
  matched_purchase_invoice_id uuid,
  actual_amount_idr numeric(18,2),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'reviewed', 'matched', 'cancelled')),
  notes text,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reference_code, period_month),
  CHECK (expense_account_code <> accrual_liability_account_code)
);

CREATE TABLE IF NOT EXISTS public.finance_budget_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fiscal_year integer NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2099),
  period_month text NOT NULL CHECK (period_month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  line_reference text NOT NULL,
  account_code text,
  budget_amount_idr numeric(18,2) NOT NULL,
  notes text,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (period_month, line_reference)
);

CREATE TABLE IF NOT EXISTS public.finance_cash_forecast_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  forecast_horizon text NOT NULL CHECK (forecast_horizon IN ('13_weeks', '12_months')),
  period_key text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('opening', 'inflow', 'outflow')),
  category text NOT NULL DEFAULT 'other' CHECK (category IN ('opening', 'ar_collection', 'ap_supplier', 'imports_duty', 'expenses', 'payroll_bpjs', 'tax', 'other')),
  reference_code text NOT NULL,
  amount_idr numeric(18,2) NOT NULL CHECK (direction = 'opening' OR amount_idr >= 0),
  notes text,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (forecast_horizon, period_key, direction, reference_code)
);

CREATE TABLE IF NOT EXISTS public.finance_month_end_close_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_month text NOT NULL CHECK (period_month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  step_order integer NOT NULL CHECK (step_order > 0),
  category text NOT NULL CHECK (category IN ('reconciliation', 'subledger', 'accruals', 'tax', 'review')),
  title text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'signed_off', 'invalidated')),
  evidence_ref text,
  source_version integer NOT NULL DEFAULT 1,
  signed_off_source_version integer,
  signed_off_source_signature text,
  reviewer_id uuid REFERENCES auth.users(id),
  reviewer_name text,
  signed_off_at timestamptz,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES auth.users(id),
  updated_by uuid REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (period_month, step_order)
);

CREATE TABLE IF NOT EXISTS public.finance_planning_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_name text NOT NULL,
  record_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  actor_id uuid REFERENCES auth.users(id),
  before_data jsonb,
  after_data jsonb,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.tg_finance_planning_version_and_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := COALESCE(NEW.created_at, now());
    NEW.updated_at := now();
    NEW.created_by := COALESCE(NEW.created_by, auth.uid());
    NEW.updated_by := COALESCE(auth.uid(), NEW.updated_by);
    NEW.row_version := 1;
    INSERT INTO public.finance_planning_audit_log (table_name, record_id, action, actor_id, before_data, after_data)
    VALUES (TG_TABLE_NAME, NEW.id, 'INSERT', auth.uid(), NULL, to_jsonb(NEW));
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.updated_at := now();
    NEW.updated_by := COALESCE(auth.uid(), NEW.updated_by);
    NEW.row_version := OLD.row_version + 1;
    INSERT INTO public.finance_planning_audit_log (table_name, record_id, action, actor_id, before_data, after_data)
    VALUES (TG_TABLE_NAME, NEW.id, 'UPDATE', auth.uid(), to_jsonb(OLD), to_jsonb(NEW));
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO public.finance_planning_audit_log (table_name, record_id, action, actor_id, before_data, after_data)
    VALUES (TG_TABLE_NAME, OLD.id, 'DELETE', auth.uid(), to_jsonb(OLD), NULL);
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

ALTER TABLE public.finance_fixed_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_prepaid_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_accrual_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_budget_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_cash_forecast_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_month_end_close_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_planning_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.finance_fixed_assets, public.finance_prepaid_schedules,
  public.finance_accrual_schedules, public.finance_budget_lines,
  public.finance_cash_forecast_items, public.finance_month_end_close_items,
  public.finance_planning_audit_log FROM anon;

REVOKE UPDATE, DELETE ON public.finance_planning_audit_log FROM authenticated;

CREATE POLICY finance_planning_audit_log_select ON public.finance_planning_audit_log
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = auth.uid() AND up.is_active = true
        AND up.role IN ('admin', 'accounts', 'auditor_ca')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.user_permission_overrides upo
      WHERE upo.user_id = auth.uid()
        AND upo.permission_key = 'finance.planning'
        AND upo.effect = 'deny'
    )
  );

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'finance_fixed_assets',
    'finance_prepaid_schedules',
    'finance_accrual_schedules',
    'finance_budget_lines',
    'finance_cash_forecast_items',
    'finance_month_end_close_items'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_version_audit ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE TRIGGER trg_%s_version_audit BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.tg_finance_planning_version_and_audit()',
      tbl, tbl
    );

    EXECUTE format('
      CREATE POLICY %I ON public.%I FOR SELECT TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.user_profiles up
          WHERE up.id = auth.uid() AND up.is_active = true
            AND up.role IN (''admin'', ''accounts'', ''auditor_ca'')
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.user_permission_overrides upo
          WHERE upo.user_id = auth.uid()
            AND upo.permission_key = ''finance.planning''
            AND upo.effect = ''deny''
        )
      )', tbl || '_finance_select', tbl);

    EXECUTE format('
      CREATE POLICY %I ON public.%I FOR INSERT TO authenticated
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.user_profiles up
          WHERE up.id = auth.uid() AND up.is_active = true
            AND up.role IN (''admin'', ''accounts'')
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.user_permission_overrides upo
          WHERE upo.user_id = auth.uid()
            AND upo.permission_key = ''finance.planning''
            AND upo.effect = ''deny''
        )
      )', tbl || '_finance_insert', tbl);

    EXECUTE format('
      CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.user_profiles up
          WHERE up.id = auth.uid() AND up.is_active = true
            AND up.role IN (''admin'', ''accounts'')
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.user_permission_overrides upo
          WHERE upo.user_id = auth.uid()
            AND upo.permission_key = ''finance.planning''
            AND upo.effect = ''deny''
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.user_profiles up
          WHERE up.id = auth.uid() AND up.is_active = true
            AND up.role IN (''admin'', ''accounts'')
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.user_permission_overrides upo
          WHERE upo.user_id = auth.uid()
            AND upo.permission_key = ''finance.planning''
            AND upo.effect = ''deny''
        )
      )', tbl || '_finance_update', tbl);

    EXECUTE format('
      CREATE POLICY %I ON public.%I FOR DELETE TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.user_profiles up
          WHERE up.id = auth.uid() AND up.is_active = true
            AND up.role IN (''admin'', ''accounts'')
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.user_permission_overrides upo
          WHERE upo.user_id = auth.uid()
            AND upo.permission_key = ''finance.planning''
            AND upo.effect = ''deny''
        )
      )', tbl || '_finance_delete', tbl);
  END LOOP;
END $$;


REVOKE TRUNCATE ON public.finance_fixed_assets,public.finance_prepaid_schedules,public.finance_accrual_schedules,public.finance_budget_lines,public.finance_cash_forecast_items,public.finance_month_end_close_items,public.finance_planning_audit_log FROM authenticated;
REVOKE INSERT ON public.finance_planning_audit_log FROM authenticated;