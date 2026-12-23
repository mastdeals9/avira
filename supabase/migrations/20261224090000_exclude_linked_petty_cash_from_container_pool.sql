-- =============================================================================
-- AVIRA ERP — Align Linked Petty Cash Exclusion in Container Cost Pool
-- Branch: main (verify in ROLLBACK before production deployment)
--
-- Fixes 4b petty cash linking mismatch:
--   Ensures any petty_cash_transactions row with finance_expense_id IS NOT NULL
--   is excluded from calculate_container_landed_cost_pool(), matching
--   private.reconcile_petty_cash_gl_internal() so linked petty cash is counted
--   strictly once through its corresponding finance_expense in BOTH the
--   container cost pool AND GL 1130 / 5100.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.calculate_container_landed_cost_pool(p_container_id uuid)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_expenses numeric := 0;
  v_petty    numeric := 0;
  v_legacy   numeric := 0;
BEGIN
  -- Shared expenses linked to this container (excluding pib_import, which is allocated
  -- directly to duty-bearing batches).
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      fe.expense_category,
      fe.amount,
      fe.ppn_amount,
      fe.stamp_duty_amount,
      fe.broker_items,
      fe.pib_bm_amount,
      fe.include_in_landed_cost,
      fe.approval_status,
      COALESCE(fe.expense_date, fe.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_expenses
  FROM public.finance_expenses fe
  WHERE fe.import_container_id = p_container_id
    AND fe.expense_category <> 'pib_import'
    AND fe.include_in_landed_cost = true
    AND fe.approval_status = 'approved';

  -- Standalone petty-cash expense transactions only. Linked petty cash rows
  -- (finance_expense_id IS NOT NULL) are accounted for exclusively through
  -- their corresponding finance_expense in both the container pool and GL.
  SELECT COALESCE(SUM(
    public.calculate_expense_landed_cost_amount(
      COALESCE(pct.expense_category, pct.transaction_type),
      pct.amount,
      0,
      0,
      NULL,
      0,
      pct.include_in_landed_cost,
      pct.approval_status,
      COALESCE(pct.transaction_date, pct.created_at::date, CURRENT_DATE)
    )
  ), 0)
  INTO v_petty
  FROM public.petty_cash_transactions pct
  WHERE pct.import_container_id = p_container_id
    AND pct.transaction_type = 'expense'
    AND pct.include_in_landed_cost = true
    AND pct.approval_status = 'approved'
    AND pct.finance_expense_id IS NULL;

  -- Legacy other_import_costs: only for pre-cutover containers (< 2026-11-27)
  SELECT CASE
           WHEN COALESCE(ic.import_date, ic.created_at::date, CURRENT_DATE) < DATE '2026-11-27'
           THEN COALESCE(ic.other_import_costs, 0)
           ELSE 0
         END
  INTO v_legacy
  FROM public.import_containers ic
  WHERE ic.id = p_container_id;

  RETURN COALESCE(v_expenses, 0) + COALESCE(v_petty, 0) + COALESCE(v_legacy, 0);
END;
$function$;
