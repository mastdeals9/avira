-- Allow approved broker-item tax/metadata edits on locked import batches without
-- forcing a historical FIFO cost replay. Locked batches remain unchanged; unlocked
-- batches in the same container still follow the normal landed-cost recalculation.
-- The transaction-local flag is restored on both success and error paths.

CREATE OR REPLACE FUNCTION private.update_finance_expense_broker_items_impl_20261217(
  p_expense_id uuid,
  p_broker_items jsonb,
  p_description text DEFAULT NULL::text,
  p_document_urls text[] DEFAULT NULL::text[]
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%ROWTYPE;
  v_period_status text;
  v_journal_id uuid;
  v_journal_count integer;
  v_previous_locked_cost_skip text;
  v_skip_locked_costs boolean := false;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_exp
    FROM public.finance_expenses
   WHERE id = p_expense_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;

  IF v_exp.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'Broker items edit requires an approved expense';
  END IF;

  IF v_exp.expense_category <> 'import_broker' THEN
    RAISE EXCEPTION 'Broker items edit is only supported for import_broker expenses';
  END IF;

  SELECT count(*), (array_agg(id ORDER BY created_at DESC, id DESC))[1]
    INTO v_journal_count, v_journal_id
    FROM public.journal_entries
   WHERE source_module IN ('expense', 'expenses')
     AND (reference_id = p_expense_id OR reference_number = 'EXP-' || p_expense_id::text)
     AND is_posted = true
     AND NOT COALESCE(is_reversed, false);

  IF v_journal_count = 1 AND v_journal_id IS NOT NULL THEN
    SELECT ap.status INTO v_period_status
      FROM public.journal_entries je
      LEFT JOIN public.accounting_periods ap
        ON ap.start_date <= je.entry_date AND ap.end_date >= je.entry_date
     WHERE je.id = v_journal_id
     ORDER BY ap.start_date DESC
     LIMIT 1;

    IF v_period_status IS NOT NULL AND v_period_status <> 'open' THEN
      RAISE EXCEPTION 'Cannot edit approved expense in a closed accounting period';
    END IF;
  END IF;

  -- A change to broker_items fires the container landed-cost recalculation trigger.
  -- For a container with cost-locked batches, preserve those batches at their
  -- already approved cost. The recalculator skips locked batches only; it does not
  -- disable recalculation for any unlocked batches in the container.
  v_skip_locked_costs :=
    v_exp.import_container_id IS NOT NULL
    AND p_broker_items IS DISTINCT FROM v_exp.broker_items
    AND EXISTS (
      SELECT 1
        FROM public.batches b
       WHERE b.import_container_id = v_exp.import_container_id
         AND COALESCE(b.cost_locked, false) = true
    );

  v_previous_locked_cost_skip :=
    COALESCE(current_setting('app.allow_locked_cost_skip', true), 'off');

  IF v_skip_locked_costs THEN
    PERFORM set_config('app.allow_locked_cost_skip', 'on', true);
  END IF;

  BEGIN
    UPDATE public.finance_expenses
       SET broker_items = NULLIF(p_broker_items, 'null'::jsonb),
           description = CASE
             WHEN p_description IS NOT NULL THEN NULLIF(p_description, '')
             ELSE description
           END,
           document_urls = COALESCE(p_document_urls, document_urls)
     WHERE id = p_expense_id;
  EXCEPTION WHEN OTHERS THEN
    IF v_skip_locked_costs THEN
      PERFORM set_config('app.allow_locked_cost_skip', v_previous_locked_cost_skip, true);
    END IF;
    RAISE;
  END;

  IF v_skip_locked_costs THEN
    PERFORM set_config('app.allow_locked_cost_skip', v_previous_locked_cost_skip, true);
  END IF;

  RETURN p_expense_id;
END;
$function$;

