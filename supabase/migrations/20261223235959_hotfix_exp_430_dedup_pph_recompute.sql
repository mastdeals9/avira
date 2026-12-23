-- =============================================================================
-- P0 HOTFIX (Revised): Defer & Deduplicate PPh Period Recomputes Until End of
-- Transaction (`DEFERRABLE INITIALLY DEFERRED` Constraint Trigger)
--
-- Guarantees BOTH:
--   1. ZERO stale tax totals — recomputation runs AFTER all payment, journal,
--      and bank-allocation mutations in the transaction (not only on the 1st call).
--   2. ZERO redundant full-period scans — each affected `YYYY-MM` month is
--      recomputed AT MOST ONCE per transaction instead of up to 15-30 times.
--   3. Direct calls to `recompute_pph_periods_for_date(date)` ALWAYS run fresh.
--   4. Does NOT raise statement_timeout or disable any tax trigger.
-- =============================================================================

-- 1. Direct helper remains always-fresh (never skips subsequent mutations!)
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
BEGIN
  IF p_date IS NULL THEN
    RETURN;
  END IF;

  v_year := EXTRACT(YEAR FROM p_date)::int;
  v_month := EXTRACT(MONTH FROM p_date)::int;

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

-- 2. Enqueue a YYYY-MM month into the transaction-local deferred queue
CREATE OR REPLACE FUNCTION public.enqueue_pph_period_recompute(p_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_key text;
  v_pending text;
BEGIN
  IF p_date IS NULL THEN
    RETURN;
  END IF;
  v_key := to_char(p_date, 'YYYY-MM');
  v_pending := COALESCE(current_setting('app.pending_pph_months', true), '');
  IF strpos(',' || v_pending || ',', ',' || v_key || ',') = 0 THEN
    PERFORM set_config(
      'app.pending_pph_months',
      CASE WHEN v_pending = '' THEN v_key ELSE v_pending || ',' || v_key END,
      true
    );
  END IF;
END;
$function$;

-- 3. Deferred flush trigger — runs ONCE per affected month AFTER ALL mutations
CREATE OR REPLACE FUNCTION public.flush_pending_pph_period_recomputes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_pending text;
  v_month text;
BEGIN
  v_pending := COALESCE(current_setting('app.pending_pph_months', true), '');
  IF v_pending = '' THEN
    RETURN NULL;
  END IF;

  -- Clear BEFORE recomputing so each queued month runs exactly once at commit
  -- (and any subsequent deferred event starts cleanly).
  PERFORM set_config('app.pending_pph_months', '', true);

  FOREACH v_month IN ARRAY string_to_array(v_pending, ',')
  LOOP
    IF v_month ~ '^\d{4}-\d{2}$' THEN
      PERFORM public.recompute_pph_periods_for_date(to_date(v_month || '-01', 'YYYY-MM-DD'));
    END IF;
  END LOOP;

  RETURN NULL;
END;
$function$;

-- 4. Update sync_expense_from_bank_allocation() to ENQUEUE affected months
--    instead of executing full recomputes eagerly on every row mutation.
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
      PERFORM public.enqueue_pph_period_recompute(v_old_date);
      v_exp_date := public.get_expense_pph_period_date(v_old_expense);
      PERFORM public.enqueue_pph_period_recompute(v_exp_date);
      SELECT COALESCE(due_date, expense_date) INTO v_fallback FROM public.finance_expenses WHERE id = v_old_expense;
      PERFORM public.enqueue_pph_period_recompute(v_fallback);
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
      PERFORM public.enqueue_pph_period_recompute(v_new_date);
      v_exp_date := public.get_expense_pph_period_date(v_new_expense);
      PERFORM public.enqueue_pph_period_recompute(v_exp_date);
      SELECT COALESCE(due_date, expense_date) INTO v_fallback FROM public.finance_expenses WHERE id = v_new_expense;
      PERFORM public.enqueue_pph_period_recompute(v_fallback);
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

DROP TRIGGER IF EXISTS trg_bsa_flush_pph_periods_deferred ON public.bank_statement_allocations;
CREATE CONSTRAINT TRIGGER trg_bsa_flush_pph_periods_deferred
  AFTER INSERT OR UPDATE OR DELETE ON public.bank_statement_allocations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.flush_pending_pph_period_recomputes();

-- 5. Update trg_recompute_pph_from_bank_line() to ENQUEUE affected months
--    instead of running up to 6 eager full-period recomputes per bank-line update.
CREATE OR REPLACE FUNCTION public.trg_recompute_pph_from_bank_line()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expense_id uuid;
  v_date date;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.matched_expense_id IS NOT DISTINCT FROM NEW.matched_expense_id
       AND OLD.transaction_date IS NOT DISTINCT FROM NEW.transaction_date
       AND OLD.payment_kind IS NOT DISTINCT FROM NEW.payment_kind THEN
      RETURN NULL;
    END IF;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.matched_expense_id IS NOT NULL THEN
    v_expense_id := OLD.matched_expense_id;
    PERFORM 1 FROM public.finance_expenses fe
    WHERE fe.id = v_expense_id
      AND (COALESCE(fe.pph_amount, 0) > 0 OR COALESCE(fe.pib_pph_amount, 0) > 0 OR fe.expense_category = 'pph_import');
    IF NOT FOUND THEN
      v_expense_id := NULL;
    END IF;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND v_expense_id IS NOT NULL THEN
    PERFORM public.enqueue_pph_period_recompute(OLD.transaction_date);
    PERFORM public.enqueue_pph_period_recompute(public.get_expense_pph_period_date(v_expense_id));
    SELECT COALESCE(due_date, expense_date) INTO v_date FROM public.finance_expenses WHERE id = v_expense_id;
    PERFORM public.enqueue_pph_period_recompute(v_date);
  END IF;

  v_expense_id := NULL;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.matched_expense_id IS NOT NULL THEN
    v_expense_id := NEW.matched_expense_id;
    PERFORM 1 FROM public.finance_expenses fe
    WHERE fe.id = v_expense_id
      AND (COALESCE(fe.pph_amount, 0) > 0 OR COALESCE(fe.pib_pph_amount, 0) > 0 OR fe.expense_category = 'pph_import');
    IF NOT FOUND THEN
      v_expense_id := NULL;
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND v_expense_id IS NOT NULL THEN
    PERFORM public.enqueue_pph_period_recompute(NEW.transaction_date);
    PERFORM public.enqueue_pph_period_recompute(public.get_expense_pph_period_date(v_expense_id));
    SELECT COALESCE(due_date, expense_date) INTO v_date FROM public.finance_expenses WHERE id = v_expense_id;
    PERFORM public.enqueue_pph_period_recompute(v_date);
  END IF;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS trg_bsl_flush_pph_periods_deferred ON public.bank_statement_lines;
CREATE CONSTRAINT TRIGGER trg_bsl_flush_pph_periods_deferred
  AFTER INSERT OR UPDATE OR DELETE ON public.bank_statement_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.flush_pending_pph_period_recomputes();

-- 6. Update trg_recompute_from_expense() to ENQUEUE PPh period months
--    instead of calling recompute_pph_periods_for_date() eagerly multiple times.
CREATE OR REPLACE FUNCTION public.trg_recompute_from_expense()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF COALESCE(OLD.pph_amount, 0) > 0
       OR COALESCE(OLD.pib_pph_amount, 0) > 0
       OR OLD.expense_category = 'pph_import' THEN
      PERFORM public.enqueue_pph_period_recompute(COALESCE(OLD.due_date, OLD.expense_date));
      IF OLD.expense_date IS NOT NULL THEN
        PERFORM public.enqueue_pph_period_recompute(OLD.expense_date);
      END IF;
    END IF;
    IF OLD.tax_period_id IS NOT NULL THEN
      PERFORM public.compute_period_ppn(OLD.tax_period_id);
    END IF;

  ELSIF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.pph_amount, 0) > 0
       OR COALESCE(NEW.pib_pph_amount, 0) > 0
       OR NEW.expense_category = 'pph_import' THEN
      PERFORM public.enqueue_pph_period_recompute(public.get_expense_pph_period_date(NEW.id));
    END IF;
    IF NEW.tax_period_id IS NOT NULL THEN
      PERFORM public.compute_period_ppn(NEW.tax_period_id);
    END IF;

  ELSIF TG_OP = 'UPDATE' THEN
    IF (
      NEW.pph_amount IS DISTINCT FROM OLD.pph_amount OR
      NEW.pib_pph_amount IS DISTINCT FROM OLD.pib_pph_amount OR
      NEW.ppn_amount IS DISTINCT FROM OLD.ppn_amount OR
      NEW.pib_ppn_amount IS DISTINCT FROM OLD.pib_ppn_amount OR
      NEW.expense_date IS DISTINCT FROM OLD.expense_date OR
      NEW.due_date IS DISTINCT FROM OLD.due_date OR
      NEW.expense_category IS DISTINCT FROM OLD.expense_category OR
      NEW.approval_status IS DISTINCT FROM OLD.approval_status OR
      NEW.pph_code_id IS DISTINCT FROM OLD.pph_code_id OR
      NEW.pph_tax_period_id IS DISTINCT FROM OLD.pph_tax_period_id OR
      NEW.tax_period_id IS DISTINCT FROM OLD.tax_period_id
    ) THEN
      IF NEW.tax_period_id IS NOT NULL THEN
        PERFORM public.compute_period_ppn(NEW.tax_period_id);
      END IF;
      IF OLD.tax_period_id IS NOT NULL AND OLD.tax_period_id IS DISTINCT FROM NEW.tax_period_id THEN
        PERFORM public.compute_period_ppn(OLD.tax_period_id);
      END IF;

      IF COALESCE(NEW.pph_amount, 0) > 0
         OR COALESCE(NEW.pib_pph_amount, 0) > 0
         OR NEW.expense_category = 'pph_import' THEN
        PERFORM public.enqueue_pph_period_recompute(public.get_expense_pph_period_date(NEW.id));
      END IF;
      IF COALESCE(OLD.pph_amount, 0) > 0
         OR COALESCE(OLD.pib_pph_amount, 0) > 0
         OR OLD.expense_category = 'pph_import' THEN
        PERFORM public.enqueue_pph_period_recompute(COALESCE(OLD.due_date, OLD.expense_date));
        IF OLD.expense_date IS DISTINCT FROM NEW.expense_date THEN
          PERFORM public.enqueue_pph_period_recompute(OLD.expense_date);
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS trg_fe_flush_pph_periods_deferred ON public.finance_expenses;
CREATE CONSTRAINT TRIGGER trg_fe_flush_pph_periods_deferred
  AFTER INSERT OR UPDATE OR DELETE ON public.finance_expenses
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.flush_pending_pph_period_recomputes();
