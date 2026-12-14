-- Admin Manual Journal Edit (reopen-to-draft with reason) & Cancel/Delete RPCs.
-- Preserves existing posted-journal immutability for non-admin users, enforces
-- accounting_periods locks, protects system-generated journals (source_module <> 'manual'),
-- prevents duplicate cancellation, and records full audit_logs entries.

CREATE OR REPLACE FUNCTION public._assert_open_accounting_period(p_entry_date date)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_period RECORD;
BEGIN
  SELECT id, fiscal_year, period_month, status
    INTO v_period
    FROM public.accounting_periods
   WHERE p_entry_date BETWEEN start_date AND end_date
   LIMIT 1;

  IF FOUND AND v_period.status = 'closed' THEN
    RAISE EXCEPTION 'Accounting period %-% is closed and locked; journal modifications are not permitted.',
      v_period.fiscal_year, LPAD(v_period.period_month::text, 2, '0')
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- Harden save_finance_journal_impl_170852 to enforce open accounting periods,
-- prevent editing reversed/cancelled/posted journals directly, and log audit trail.
CREATE OR REPLACE FUNCTION private.save_finance_journal_impl_170852(
  p_entry_id uuid DEFAULT NULL::uuid,
  p_entry_date date DEFAULT CURRENT_DATE,
  p_description text DEFAULT NULL::text,
  p_lines jsonb DEFAULT '[]'::jsonb,
  p_transaction_currency text DEFAULT 'IDR'::text,
  p_exchange_rate numeric DEFAULT 1
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_id uuid;
  v_line jsonb;
  v_dr numeric := 0;
  v_cr numeric := 0;
  v_valid_lines int := 0;
  v_factor numeric;
  v_num text;
  v_i int := 0;
  v_existing public.journal_entries%ROWTYPE;
  v_actor_email text;
BEGIN
  PERFORM public._sec_check_finance_role();
  p_transaction_currency := upper(COALESCE(p_transaction_currency, 'IDR'));
  IF p_transaction_currency NOT IN ('IDR', 'USD') THEN
    RAISE EXCEPTION 'Unsupported journal currency';
  END IF;
  IF p_exchange_rate IS NULL OR p_exchange_rate <= 0 OR (p_transaction_currency = 'USD' AND p_exchange_rate <= 1) THEN
    RAISE EXCEPTION 'A valid exchange rate is required';
  END IF;

  PERFORM public._assert_open_accounting_period(p_entry_date);

  v_factor := CASE WHEN p_transaction_currency = 'IDR' THEN 1 ELSE p_exchange_rate END;
  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines) LOOP
    IF COALESCE((v_line->>'debit')::numeric, 0) > 0 OR COALESCE((v_line->>'credit')::numeric, 0) > 0 THEN
      v_valid_lines := v_valid_lines + 1;
    END IF;
    v_dr := v_dr + COALESCE((v_line->>'debit')::numeric, 0);
    v_cr := v_cr + COALESCE((v_line->>'credit')::numeric, 0);
  END LOOP;
  IF v_valid_lines < 2 THEN
    RAISE EXCEPTION 'At least two valid journal lines are required';
  END IF;
  IF v_dr <= 0 OR abs(v_dr - v_cr) > 0.01 THEN
    RAISE EXCEPTION 'Journal must be balanced and greater than zero';
  END IF;

  SELECT email INTO v_actor_email FROM auth.users WHERE id = auth.uid();

  IF p_entry_id IS NULL THEN
    v_num := public.generate_journal_entry_number();
    INSERT INTO public.journal_entries(
      entry_number, entry_date, description, source_module, total_debit, total_credit,
      is_posted, posted_by, posted_at, created_by, transaction_currency, functional_currency,
      exchange_rate, amounts_are_functional
    )
    VALUES(
      v_num, p_entry_date, NULLIF(p_description, ''), 'manual', round(v_dr * v_factor, 2), round(v_cr * v_factor, 2),
      true, auth.uid(), now(), auth.uid(), p_transaction_currency, 'IDR', v_factor, true
    )
    RETURNING id INTO v_id;
  ELSE
    SELECT * INTO v_existing FROM public.journal_entries WHERE id = p_entry_id FOR UPDATE;
    IF NOT FOUND OR v_existing.source_module <> 'manual' THEN
      RAISE EXCEPTION 'Only manual journals can be edited';
    END IF;
    IF COALESCE(v_existing.is_cancelled, false) OR COALESCE(v_existing.is_reversed, false) THEN
      RAISE EXCEPTION 'Cancelled or reversed journals cannot be edited';
    END IF;
    IF COALESCE(v_existing.is_posted, false) THEN
      RAISE EXCEPTION 'Posted journals must be reopened by an Admin with a correction reason before editing';
    END IF;

    PERFORM public._assert_open_accounting_period(v_existing.entry_date);

    v_id := p_entry_id;
    UPDATE public.journal_entries
       SET entry_date = p_entry_date,
           description = NULLIF(p_description, ''),
           total_debit = round(v_dr * v_factor, 2),
           total_credit = round(v_cr * v_factor, 2),
           is_posted = true,
           posted_by = COALESCE(auth.uid(), posted_by),
           posted_at = now(),
           transaction_currency = p_transaction_currency,
           functional_currency = 'IDR',
           exchange_rate = v_factor,
           amounts_are_functional = true
     WHERE id = v_id;
    DELETE FROM public.journal_entry_lines WHERE journal_entry_id = v_id;

    INSERT INTO public.audit_logs (user_id, user_email, table_name, action_type, record_id, old_values, new_values, changed_fields)
    VALUES (
      auth.uid(),
      v_actor_email,
      'journal_entries',
      'UPDATE',
      v_id,
      jsonb_build_object(
        'entry_number', v_existing.entry_number,
        'entry_date', v_existing.entry_date,
        'description', v_existing.description,
        'total_debit', v_existing.total_debit,
        'total_credit', v_existing.total_credit,
        'is_posted', v_existing.is_posted
      ),
      jsonb_build_object(
        'entry_number', v_existing.entry_number,
        'entry_date', p_entry_date,
        'description', NULLIF(p_description, ''),
        'total_debit', round(v_dr * v_factor, 2),
        'total_credit', round(v_cr * v_factor, 2),
        'is_posted', true
      ),
      ARRAY['entry_date', 'description', 'total_debit', 'total_credit', 'is_posted']
    );
  END IF;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines) LOOP
    IF COALESCE((v_line->>'debit')::numeric, 0) > 0 OR COALESCE((v_line->>'credit')::numeric, 0) > 0 THEN
      v_i := v_i + 1;
      INSERT INTO public.journal_entry_lines(
        journal_entry_id, line_number, account_id, description, debit, credit,
        transaction_currency, transaction_debit, transaction_credit, functional_currency, exchange_rate
      )
      VALUES(
        v_id, v_i, (v_line->>'account_id')::uuid, NULLIF(v_line->>'description', ''),
        round(COALESCE((v_line->>'debit')::numeric, 0) * v_factor, 2),
        round(COALESCE((v_line->>'credit')::numeric, 0) * v_factor, 2),
        p_transaction_currency,
        COALESCE((v_line->>'debit')::numeric, 0),
        COALESCE((v_line->>'credit')::numeric, 0),
        'IDR', v_factor
      );
    END IF;
  END LOOP;
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_reopen_manual_journal_for_edit(
  p_journal_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_je public.journal_entries%ROWTYPE;
  v_actor_email text;
BEGIN
  IF auth.role() <> 'service_role' THEN
    IF auth.uid() IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true AND up.role = 'admin'
    ) THEN
      RAISE EXCEPTION 'Forbidden: Admin privileges required to reopen a posted journal entry'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'A correction reason is required to edit a posted journal entry';
  END IF;

  SELECT * INTO v_je FROM public.journal_entries WHERE id = p_journal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Journal entry % not found', p_journal_id;
  END IF;

  IF v_je.source_module <> 'manual' THEN
    RAISE EXCEPTION 'System-generated journal (%) cannot be edited directly; modify it from its originating document.', v_je.source_module;
  END IF;
  IF COALESCE(v_je.is_cancelled, false) THEN
    RAISE EXCEPTION 'Cancelled journal entry cannot be reopened for edit';
  END IF;
  IF COALESCE(v_je.is_reversed, false) THEN
    RAISE EXCEPTION 'Reversed journal entry cannot be reopened for edit';
  END IF;
  IF NOT COALESCE(v_je.is_posted, false) THEN
    RETURN jsonb_build_object('id', v_je.id, 'entry_number', v_je.entry_number, 'already_draft', true);
  END IF;

  PERFORM public._assert_open_accounting_period(v_je.entry_date);

  IF EXISTS (SELECT 1 FROM public.bank_statement_lines WHERE matched_entry_id = p_journal_id)
     OR EXISTS (SELECT 1 FROM public.bank_statement_allocations WHERE journal_entry_id = p_journal_id) THEN
    RAISE EXCEPTION 'Journal % is reconciled with a bank statement; unlink the bank allocation first.', v_je.entry_number;
  END IF;

  UPDATE public.journal_entries
     SET is_posted = false,
         posted_by = NULL,
         posted_at = NULL
   WHERE id = p_journal_id;

  SELECT email INTO v_actor_email FROM auth.users WHERE id = auth.uid();

  INSERT INTO public.audit_logs (user_id, user_email, table_name, action_type, record_id, old_values, new_values, changed_fields)
  VALUES (
    auth.uid(),
    v_actor_email,
    'journal_entries',
    'ADMIN_REOPEN_FOR_EDIT',
    p_journal_id,
    jsonb_build_object(
      'entry_number', v_je.entry_number,
      'entry_date', v_je.entry_date,
      'total_debit', v_je.total_debit,
      'total_credit', v_je.total_credit,
      'is_posted', true
    ),
    jsonb_build_object(
      'entry_number', v_je.entry_number,
      'is_posted', false,
      'correction_reason', trim(p_reason)
    ),
    ARRAY['is_posted', 'posted_by', 'posted_at']
  );

  RETURN jsonb_build_object('id', v_je.id, 'entry_number', v_je.entry_number, 'reopened', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_cancel_manual_journal(
  p_journal_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_je public.journal_entries%ROWTYPE;
  v_group_id uuid;
  v_actor_email text;
BEGIN
  IF auth.role() <> 'service_role' THEN
    IF auth.uid() IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.user_profiles up
       WHERE up.id = auth.uid() AND up.is_active = true AND up.role = 'admin'
    ) THEN
      RAISE EXCEPTION 'Forbidden: Admin privileges required to cancel a posted journal entry'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RAISE EXCEPTION 'A cancellation reason is required';
  END IF;

  SELECT * INTO v_je FROM public.journal_entries WHERE id = p_journal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Journal entry % not found', p_journal_id;
  END IF;

  IF v_je.source_module <> 'manual' THEN
    RAISE EXCEPTION 'System-generated journal (%) cannot be cancelled directly; cancel from its originating document.', v_je.source_module;
  END IF;
  IF COALESCE(v_je.is_cancelled, false) THEN
    RAISE EXCEPTION 'Journal entry % is already cancelled', v_je.entry_number;
  END IF;
  IF COALESCE(v_je.is_reversed, false) THEN
    RAISE EXCEPTION 'Reversed journal entry % cannot be cancelled', v_je.entry_number;
  END IF;

  PERFORM public._assert_open_accounting_period(v_je.entry_date);

  IF EXISTS (SELECT 1 FROM public.bank_statement_lines WHERE matched_entry_id = p_journal_id)
     OR EXISTS (SELECT 1 FROM public.bank_statement_allocations WHERE journal_entry_id = p_journal_id) THEN
    RAISE EXCEPTION 'Journal % is reconciled with a bank statement; unlink the bank allocation first.', v_je.entry_number;
  END IF;

  v_group_id := gen_random_uuid();

  UPDATE public.journal_entries
     SET is_cancelled = true,
         is_posted = false,
         cancellation_group_id = v_group_id,
         cancelled_at = now(),
         cancelled_by = COALESCE(auth.uid(), created_by),
         cancellation_reason = trim(p_reason)
   WHERE id = p_journal_id;

  SELECT email INTO v_actor_email FROM auth.users WHERE id = auth.uid();

  INSERT INTO public.audit_logs (user_id, user_email, table_name, action_type, record_id, old_values, new_values, changed_fields)
  VALUES (
    auth.uid(),
    v_actor_email,
    'journal_entries',
    'ADMIN_CANCEL',
    p_journal_id,
    jsonb_build_object(
      'entry_number', v_je.entry_number,
      'entry_date', v_je.entry_date,
      'total_debit', v_je.total_debit,
      'total_credit', v_je.total_credit,
      'is_posted', v_je.is_posted,
      'is_cancelled', false
    ),
    jsonb_build_object(
      'entry_number', v_je.entry_number,
      'is_posted', false,
      'is_cancelled', true,
      'cancellation_group_id', v_group_id,
      'cancellation_reason', trim(p_reason)
    ),
    ARRAY['is_cancelled', 'is_posted', 'cancelled_at', 'cancelled_by', 'cancellation_reason']
  );

  RETURN v_group_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_draft_manual_journal(
  p_journal_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_je public.journal_entries%ROWTYPE;
  v_actor_email text;
BEGIN
  PERFORM public._sec_check_finance_role();

  SELECT * INTO v_je FROM public.journal_entries WHERE id = p_journal_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Journal entry % not found', p_journal_id;
  END IF;

  IF v_je.source_module <> 'manual' THEN
    RAISE EXCEPTION 'Only manual draft journals can be deleted';
  END IF;
  IF COALESCE(v_je.is_posted, false) THEN
    RAISE EXCEPTION 'Posted journal % cannot be deleted directly; use Admin cancellation instead', v_je.entry_number;
  END IF;
  IF COALESCE(v_je.is_cancelled, false) OR COALESCE(v_je.is_reversed, false) THEN
    RAISE EXCEPTION 'Cancelled or reversed journal % cannot be deleted', v_je.entry_number;
  END IF;

  PERFORM public._assert_open_accounting_period(v_je.entry_date);

  IF EXISTS (SELECT 1 FROM public.bank_statement_lines WHERE matched_entry_id = p_journal_id)
     OR EXISTS (SELECT 1 FROM public.bank_statement_allocations WHERE journal_entry_id = p_journal_id) THEN
    RAISE EXCEPTION 'Journal % is linked to a bank statement', v_je.entry_number;
  END IF;

  SELECT email INTO v_actor_email FROM auth.users WHERE id = auth.uid();

  INSERT INTO public.audit_logs (user_id, user_email, table_name, action_type, record_id, old_values, new_values, changed_fields)
  VALUES (
    auth.uid(),
    v_actor_email,
    'journal_entries',
    'DELETE_DRAFT',
    p_journal_id,
    jsonb_build_object(
      'entry_number', v_je.entry_number,
      'entry_date', v_je.entry_date,
      'description', v_je.description,
      'total_debit', v_je.total_debit,
      'total_credit', v_je.total_credit
    ),
    NULL,
    ARRAY['deleted']
  );

  DELETE FROM public.journal_entry_lines WHERE journal_entry_id = p_journal_id;
  DELETE FROM public.journal_entries WHERE id = p_journal_id;
END;
$$;

REVOKE ALL ON FUNCTION public._assert_open_accounting_period(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._assert_open_accounting_period(date) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_reopen_manual_journal_for_edit(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reopen_manual_journal_for_edit(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_cancel_manual_journal(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_cancel_manual_journal(uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_delete_draft_manual_journal(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_delete_draft_manual_journal(uuid) TO authenticated, service_role;
