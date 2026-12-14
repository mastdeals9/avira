-- Dedicated secure RPC for reassigning a single payment-level PPh allocation
-- (finance_expense_pph_allocations) to a different open tax period of the same PPh tax type.
-- Preserves expense_id, payment_event_id, payment_source, payment_date, payment_amount,
-- and recognized_pph_amount, respects trg_lock_finance_expense_pph_allocations, and
-- recalculates both old and new period totals via public.compute_period_ppn().

CREATE OR REPLACE FUNCTION public.reassign_tax_allocation_period(
  p_allocation_id uuid,
  p_tax_period_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target public.tax_periods%ROWTYPE;
  v_alloc public.finance_expense_pph_allocations%ROWTYPE;
  v_old_period_id uuid;
  v_tax_type text;
BEGIN
  PERFORM public._sec_check_admin_accounts_role();

  IF auth.uid() IS NULL AND auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT * INTO v_target
    FROM public.tax_periods
   WHERE id = p_tax_period_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Tax period % not found', p_tax_period_id;
  END IF;

  IF v_target.status IN ('closed', 'filed') OR v_target.filing_status = 'filed' OR v_target.filed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Tax period % is filed or closed and cannot be selected', p_tax_period_id;
  END IF;

  SELECT * INTO v_alloc
    FROM public.finance_expense_pph_allocations
   WHERE id = p_allocation_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PPh allocation % not found', p_allocation_id;
  END IF;

  IF COALESCE(v_alloc.is_reversed, false) THEN
    RAISE EXCEPTION 'Reversed PPh allocation % cannot be reassigned', p_allocation_id;
  END IF;

  v_old_period_id := v_alloc.tax_period_id;

  SELECT tc.tax_type INTO v_tax_type
    FROM public.finance_expenses fe
    LEFT JOIN public.tax_codes tc ON tc.id = fe.pph_code_id
   WHERE fe.id = v_alloc.expense_id;

  IF NOT FOUND OR v_tax_type IS NULL THEN
    RAISE EXCEPTION 'Expense % has no PPh tax code', v_alloc.expense_id;
  END IF;

  IF v_target.tax_type <> v_tax_type THEN
    RAISE EXCEPTION 'Target tax period % (%) does not match expense PPh type %',
      p_tax_period_id, v_target.tax_type, v_tax_type;
  END IF;

  IF v_old_period_id IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.tax_periods
     WHERE id = v_old_period_id
       AND (status IN ('closed', 'filed') OR filing_status = 'filed' OR filed_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'The current tax period is filed or closed; reopen it before changing this allocation';
  END IF;

  -- Update ONLY tax_period_id; trg_lock_finance_expense_pph_allocations remains active.
  UPDATE public.finance_expense_pph_allocations
     SET tax_period_id = p_tax_period_id,
         updated_at = now()
   WHERE id = p_allocation_id;

  IF v_old_period_id IS NOT NULL AND v_old_period_id <> p_tax_period_id THEN
    PERFORM public.compute_period_ppn(v_old_period_id);
  END IF;
  PERFORM public.compute_period_ppn(p_tax_period_id);
END;
$$;

REVOKE ALL ON FUNCTION public.reassign_tax_allocation_period(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reassign_tax_allocation_period(uuid, uuid) TO authenticated, service_role;
