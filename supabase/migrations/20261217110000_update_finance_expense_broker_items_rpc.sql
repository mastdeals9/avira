-- Narrow RPC for editing approved import_broker child broker_items (e.g. DPP, PPN rate/amount, tax invoice ref)
-- without modifying protected PPh, transaction basis, or payment fields enforced by enforce_tax_period_lock().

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

  UPDATE public.finance_expenses
     SET broker_items = NULLIF(p_broker_items, 'null'::jsonb),
         description = CASE
           WHEN p_description IS NOT NULL THEN NULLIF(p_description, '')
           ELSE description
         END,
         document_urls = COALESCE(p_document_urls, document_urls)
   WHERE id = p_expense_id;

  RETURN p_expense_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_finance_expense_broker_items(
  p_expense_id uuid,
  p_broker_items jsonb,
  p_description text DEFAULT NULL::text,
  p_document_urls text[] DEFAULT NULL::text[]
)
 RETURNS uuid
 LANGUAGE sql
 SET search_path TO 'public, pg_temp'
AS $function$
  SELECT private.update_finance_expense_broker_items_impl_20261217(
    $1::uuid,
    $2::jsonb,
    $3::text,
    $4::text[]
  );
$function$;

REVOKE ALL ON FUNCTION private.update_finance_expense_broker_items_impl_20261217(uuid, jsonb, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.update_finance_expense_broker_items_impl_20261217(uuid, jsonb, text, text[]) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_finance_expense_broker_items(uuid, jsonb, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_finance_expense_broker_items(uuid, jsonb, text, text[]) TO authenticated, service_role;
