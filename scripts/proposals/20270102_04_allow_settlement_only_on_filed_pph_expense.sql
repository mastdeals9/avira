-- ============================================================================
-- PROPOSAL 20270102_04 (NOT EXECUTED ON PRODUCTION)
-- Target: dkrtsqienlhpouohmfki (requires explicit owner approval)
-- Purpose: Allow settlement-only updates (paid_amount, payment_method,
--   bank_account_id, payment_reference, paid_by) on approved finance_expenses
--   whose PPh tax period is filed/amended (e.g. EXP/26/103 Rp 5,753,597),
--   WITHOUT modifying filed PPh23 or reopening tax periods.
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION public.enforce_tax_period_lock()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_status text;
  v_filing_status text;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF current_setting('request.jwt.claim.role', true) = 'service_role' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.tax_period_id IS NOT NULL THEN
      SELECT status INTO v_status
      FROM public.tax_periods
      WHERE id = OLD.tax_period_id;

      IF v_status = 'closed' THEN
        RAISE EXCEPTION 'Tax period is closed; cannot modify % on %',
          TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    -- PPh-specific columns exist only on finance_expenses.
    -- Settlement-only updates (paid_amount, payment_method, bank_account_id,
    -- payment_reference, paid_by) are permitted as long as PPh and transaction
    -- basis fields remain strictly unchanged.
    IF TG_TABLE_NAME = 'finance_expenses' THEN
      IF OLD.pph_tax_period_id IS NOT NULL THEN
        SELECT filing_status INTO v_filing_status
        FROM public.tax_periods
        WHERE id = OLD.pph_tax_period_id;

        IF v_filing_status IN ('filed', 'amended') THEN
          IF TG_OP = 'DELETE' THEN
            RAISE EXCEPTION 'PPh tax period is filed; cannot delete % on %',
              TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
          END IF;

          IF ROW(
            NEW.expense_category, NEW.expense_type, NEW.amount, NEW.expense_date,
            NEW.supplier_id, NEW.invoice_number, NEW.due_date,
            NEW.pph_amount, NEW.pph_code_id, NEW.pph_tax_period_id,
            NEW.pph_treatment, NEW.pph_calculation_regime, NEW.pph_dpp_ratio,
            NEW.pph_dpp_amount, NEW.pph_rate, NEW.pph_paid_amount,
            NEW.pib_pph_amount, NEW.is_tax_manual_override,
            NEW.approval_status, NEW.bank_charges_amount, NEW.stamp_duty_amount
          ) IS DISTINCT FROM ROW(
            OLD.expense_category, OLD.expense_type, OLD.amount, OLD.expense_date,
            OLD.supplier_id, OLD.invoice_number, OLD.due_date,
            OLD.pph_amount, OLD.pph_code_id, OLD.pph_tax_period_id,
            OLD.pph_treatment, OLD.pph_calculation_regime, OLD.pph_dpp_ratio,
            OLD.pph_dpp_amount, OLD.pph_rate, OLD.pph_paid_amount,
            OLD.pib_pph_amount, OLD.is_tax_manual_override,
            OLD.approval_status, OLD.bank_charges_amount, OLD.stamp_duty_amount
          ) THEN
            RAISE EXCEPTION 'PPh tax period is filed; PPh and transaction basis fields cannot be modified on %',
              TG_TABLE_NAME USING ERRCODE = 'check_violation';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.tax_period_id IS NOT NULL THEN
      SELECT status INTO v_status
      FROM public.tax_periods
      WHERE id = NEW.tax_period_id;

      IF v_status = 'closed' THEN
        RAISE EXCEPTION 'Tax period is closed; cannot assign new rows to it'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF TG_TABLE_NAME = 'finance_expenses' THEN
      IF NEW.pph_tax_period_id IS NOT NULL THEN
        IF TG_OP = 'INSERT'
           OR NEW.pph_tax_period_id IS DISTINCT FROM OLD.pph_tax_period_id THEN
          SELECT filing_status INTO v_filing_status
          FROM public.tax_periods
          WHERE id = NEW.pph_tax_period_id;

          IF v_filing_status IN ('filed', 'amended') THEN
            RAISE EXCEPTION 'PPh tax period is filed; cannot assign new rows to it'
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;

COMMIT;

-- ============================================================================
-- COMPLETE EXECUTABLE ROLLBACK SQL:
-- ============================================================================
/*
BEGIN;
CREATE OR REPLACE FUNCTION public.enforce_tax_period_lock()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_status text;
  v_filing_status text;
BEGIN
  IF current_setting('app.finance_metadata_repair', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF current_setting('request.jwt.claim.role', true) = 'service_role' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF OLD.tax_period_id IS NOT NULL THEN
      SELECT status INTO v_status
      FROM public.tax_periods
      WHERE id = OLD.tax_period_id;

      IF v_status = 'closed' THEN
        RAISE EXCEPTION 'Tax period is closed; cannot modify % on %',
          TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF TG_TABLE_NAME = 'finance_expenses' THEN
      IF OLD.pph_tax_period_id IS NOT NULL THEN
        SELECT filing_status INTO v_filing_status
        FROM public.tax_periods
        WHERE id = OLD.pph_tax_period_id;

        IF v_filing_status IN ('filed', 'amended') THEN
          IF TG_OP = 'DELETE' THEN
            RAISE EXCEPTION 'PPh tax period is filed; cannot delete % on %',
              TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
          END IF;

          IF ROW(
            NEW.expense_category, NEW.expense_type, NEW.amount, NEW.expense_date,
            NEW.supplier_id, NEW.invoice_number, NEW.due_date,
            NEW.pph_amount, NEW.pph_code_id, NEW.pph_tax_period_id,
            NEW.pph_treatment, NEW.pph_calculation_regime, NEW.pph_dpp_ratio,
            NEW.pph_dpp_amount, NEW.pph_rate, NEW.pph_paid_amount,
            NEW.pib_pph_amount, NEW.is_tax_manual_override,
            NEW.approval_status, NEW.paid_amount, NEW.payment_method,
            NEW.bank_account_id, NEW.payment_reference, NEW.paid_by,
            NEW.bank_charges_amount, NEW.stamp_duty_amount
          ) IS DISTINCT FROM ROW(
            OLD.expense_category, OLD.expense_type, OLD.amount, OLD.expense_date,
            OLD.supplier_id, OLD.invoice_number, OLD.due_date,
            OLD.pph_amount, OLD.pph_code_id, OLD.pph_tax_period_id,
            OLD.pph_treatment, OLD.pph_calculation_regime, OLD.pph_dpp_ratio,
            OLD.pph_dpp_amount, OLD.pph_rate, OLD.pph_paid_amount,
            OLD.pib_pph_amount, OLD.is_tax_manual_override,
            OLD.approval_status, OLD.paid_amount, OLD.payment_method,
            OLD.bank_account_id, OLD.payment_reference, OLD.paid_by,
            OLD.bank_charges_amount, OLD.stamp_duty_amount
          ) THEN
            RAISE EXCEPTION 'PPh tax period is filed; PPh, transaction basis, and payment fields cannot be modified on %',
              TG_TABLE_NAME USING ERRCODE = 'check_violation';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.tax_period_id IS NOT NULL THEN
      SELECT status INTO v_status
      FROM public.tax_periods
      WHERE id = NEW.tax_period_id;

      IF v_status = 'closed' THEN
        RAISE EXCEPTION 'Tax period is closed; cannot assign new rows to it'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF TG_TABLE_NAME = 'finance_expenses' THEN
      IF NEW.pph_tax_period_id IS NOT NULL THEN
        IF TG_OP = 'INSERT'
           OR NEW.pph_tax_period_id IS DISTINCT FROM OLD.pph_tax_period_id THEN
          SELECT filing_status INTO v_filing_status
          FROM public.tax_periods
          WHERE id = NEW.pph_tax_period_id;

          IF v_filing_status IN ('filed', 'amended') THEN
            RAISE EXCEPTION 'PPh tax period is filed; cannot assign new rows to it'
              USING ERRCODE = 'check_violation';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$function$;
COMMIT;
*/
