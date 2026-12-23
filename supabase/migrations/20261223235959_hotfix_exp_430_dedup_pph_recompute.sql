-- =============================================================================
-- P0 HOTFIX: Eliminate PostgreSQL 57014 statement timeout when linking bank
-- transactions to expenses (e.g. EXP/26/430, 89fc3afe-30a8-40c6-8ae2-aefb1f576b8a)
--
-- Root Cause:
--   1. `sync_expense_from_bank_allocation()` compared exact dates instead of
--      billing months (`YYYY-MM`), calling `recompute_pph_periods_for_date()`
--      up to 3 times for the same tax month inside one transaction.
--   2. `recompute_pph_periods_for_date()` had no transaction-local deduplication,
--      re-running full `compute_period_ppn()` scans across all 4 PPh types +
--      `PPh_Unifikasi` repeatedly during a single bank link / expense edit.
--
-- Fix:
--   - Transaction-local deduplication keyed by `YYYY-MM` in
--     `recompute_pph_periods_for_date()` (`set_config(..., true)` — automatically
--     cleared at transaction end; never skips a period in a new transaction).
--   - Month-level deduplication in `sync_expense_from_bank_allocation()`.
--   - Preserves ALL tax triggers, atomic posting, PPh totals, and audit history.
--   - Does NOT raise statement_timeout or disable any trigger.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.recompute_pph_periods_for_date(p_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_tax_type text;
  v_period_id uuid;
  v_year int;
  v_month int;
  v_key text;
  v_seen text;
BEGIN
  IF p_date IS NULL THEN
    RETURN;
  END IF;

  v_year := EXTRACT(YEAR FROM p_date)::int;
  v_month := EXTRACT(MONTH FROM p_date)::int;
  v_key := format('%04s-%02s', v_year, v_month);

  -- Deduplicate by (year, month) within the current transaction only.
  v_seen := COALESCE(current_setting('app.recomputed_pph_months', true), '');
  IF strpos(',' || v_seen || ',', ',' || v_key || ',') > 0 THEN
    RETURN;
  END IF;
  PERFORM set_config(
    'app.recomputed_pph_months',
    CASE WHEN v_seen = '' THEN v_key ELSE v_seen || ',' || v_key END,
    true
  );

  FOREACH v_tax_type IN ARRAY ARRAY['PPh21', 'PPh22', 'PPh23', 'PPh4(2)']::text[]
  LOOP
    v_period_id := public.upsert_tax_period(v_year, v_month, v_tax_type);
    PERFORM public.compute_period_ppn(v_period_id);
  END LOOP;

  -- Keep a legacy stored consolidated period synchronized when one exists.
  FOR v_period_id IN
    SELECT id
    FROM public.tax_periods
    WHERE fiscal_year = v_year
      AND period_month = v_month
      AND tax_type = 'PPh_Unifikasi'
  LOOP
    PERFORM public.compute_period_ppn(v_period_id);
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sync_expense_from_bank_allocation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_old_expense uuid;
  v_new_expense uuid;
  v_old_date date;
  v_new_date date;
  v_fallback date;
  v_exp_date date;
  v_done_months text := '';
  v_m text;
BEGIN
  IF public.historical_repair_context_active() THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.document_type = 'expense' THEN
    v_old_expense := OLD.document_id;
    SELECT transaction_date INTO v_old_date FROM public.bank_statement_lines WHERE id = OLD.bank_statement_line_id;
    PERFORM public.recalculate_expense_payment_state(v_old_expense);
    IF EXISTS (
      SELECT 1 FROM public.finance_expenses
      WHERE id = v_old_expense
        AND (COALESCE(pph_amount, 0) > 0 OR COALESCE(pib_pph_amount, 0) > 0 OR expense_category = 'pph_import')
    ) THEN
      v_exp_date := public.get_expense_pph_period_date(v_old_expense);
      SELECT COALESCE(due_date, expense_date) INTO v_fallback FROM public.finance_expenses WHERE id = v_old_expense;
      FOREACH v_m IN ARRAY ARRAY[
        to_char(v_old_date, 'YYYY-MM'),
        to_char(v_exp_date, 'YYYY-MM'),
        to_char(v_fallback, 'YYYY-MM')
      ] LOOP
        IF v_m IS NOT NULL AND strpos(',' || v_done_months || ',', ',' || v_m || ',') = 0 THEN
          v_done_months := CASE WHEN v_done_months = '' THEN v_m ELSE v_done_months || ',' || v_m END;
          PERFORM public.recompute_pph_periods_for_date(to_date(v_m || '-01', 'YYYY-MM-DD'));
        END IF;
      END LOOP;
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.document_type = 'expense' THEN
    v_new_expense := NEW.document_id;
    SELECT transaction_date INTO v_new_date FROM public.bank_statement_lines WHERE id = NEW.bank_statement_line_id;
    PERFORM public.recalculate_expense_payment_state(v_new_expense);
    IF EXISTS (
      SELECT 1 FROM public.finance_expenses
      WHERE id = v_new_expense
        AND (COALESCE(pph_amount, 0) > 0 OR COALESCE(pib_pph_amount, 0) > 0 OR expense_category = 'pph_import')
    ) THEN
      v_exp_date := public.get_expense_pph_period_date(v_new_expense);
      SELECT COALESCE(due_date, expense_date) INTO v_fallback FROM public.finance_expenses WHERE id = v_new_expense;
      FOREACH v_m IN ARRAY ARRAY[
        to_char(v_new_date, 'YYYY-MM'),
        to_char(v_exp_date, 'YYYY-MM'),
        to_char(v_fallback, 'YYYY-MM')
      ] LOOP
        IF v_m IS NOT NULL AND strpos(',' || v_done_months || ',', ',' || v_m || ',') = 0 THEN
          v_done_months := CASE WHEN v_done_months = '' THEN v_m ELSE v_done_months || ',' || v_m END;
          PERFORM public.recompute_pph_periods_for_date(to_date(v_m || '-01', 'YYYY-MM-DD'));
        END IF;
      END LOOP;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;
