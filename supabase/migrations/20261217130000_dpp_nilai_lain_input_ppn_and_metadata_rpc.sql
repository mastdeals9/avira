-- 1. Fix vw_input_ppn_report so expenses using dpp_nilai_lain with an explicit dpp_amount
-- report their stored dpp_amount instead of GREATEST(total_debit - ppn_amount, 0).
-- Standard, manual, import_broker, purchase_invoice, and PIB import branches remain unchanged.

CREATE OR REPLACE VIEW public.vw_input_ppn_report
WITH (security_invoker = true) AS
WITH tax_lines AS (
  SELECT
    je.id AS journal_id,
    je.entry_date,
    je.source_module,
    je.reference_id,
    je.reference_number,
    je.description,
    je.created_at,
    je.total_debit,
    sum(jel.debit - jel.credit) AS ppn_amount
  FROM journal_entries je
  JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
  JOIN chart_of_accounts coa ON coa.id = jel.account_id
  WHERE je.is_posted = true
    AND COALESCE(je.is_reversed, false) = false
    AND coa.code::text = '1150'::text
  GROUP BY je.id
  HAVING sum(jel.debit - jel.credit) > 0::numeric
)
SELECT
  date_trunc('month'::text, t.entry_date::timestamp with time zone) AS month,
  t.entry_date AS expense_date,
  CASE
    WHEN t.source_module::text = 'purchase_invoice'::text THEN 'Purchase Invoice'::text
    WHEN fe.expense_category = 'pib_import'::text THEN 'PIB Import'::text
    WHEN fe.expense_category = 'ppn_import'::text THEN 'PPN Import (Legacy)'::text
    ELSE 'Supplier Invoice'::text
  END AS document_type,
  COALESCE(
    pi.invoice_number,
    fe.invoice_number,
    fe.voucher_number::character varying,
    t.reference_number,
    t.journal_id::text::character varying
  ) AS reference,
  COALESCE(s.company_name, '-'::character varying) AS supplier,
  COALESCE(s.npwp, '-'::character varying) AS supplier_npwp,
  CASE
    WHEN fe.expense_category = 'import_broker'::text THEN
      COALESCE(fe.dpp_amount, 0::numeric) + COALESCE(
        (
          SELECT sum(COALESCE(NULLIF(item.value ->> 'dpp_amount'::text, ''::text)::numeric, 0::numeric))
          FROM jsonb_array_elements(COALESCE(fe.broker_items, '[]'::jsonb)) item(value)
        ),
        0::numeric
      )
    WHEN fe.ppn_calc_mode = 'dpp_nilai_lain'::text
      AND COALESCE(fe.dpp_amount, 0::numeric) > 0::numeric THEN
      fe.dpp_amount
    ELSE GREATEST(t.total_debit - t.ppn_amount, 0::numeric)
  END AS dpp_amount,
  t.ppn_amount,
  COALESCE(fe.description, pi.notes, t.description) AS description,
  t.created_at,
  COALESCE(fe.tax_period_id, pi.tax_period_id, date_period.id) AS tax_period_id
FROM tax_lines t
LEFT JOIN finance_expenses fe
  ON (t.source_module::text = ANY (ARRAY['expense'::character varying, 'expenses'::character varying]::text[]))
  AND fe.id = t.reference_id
LEFT JOIN purchase_invoices pi
  ON t.source_module::text = 'purchase_invoice'::text
  AND pi.id = t.reference_id
LEFT JOIN suppliers s
  ON s.id = COALESCE(fe.supplier_id, pi.supplier_id)
LEFT JOIN tax_periods date_period
  ON date_period.tax_type = 'PPN'::text
  AND t.entry_date >= date_period.period_start
  AND t.entry_date <= date_period.period_end
ORDER BY t.entry_date DESC;

-- 2. Dedicated, permission-checked, tax-metadata-only update RPC for approved expenses.
-- Updates ONLY whitelisted tax metadata columns (dpp_amount, ppn_rate, ppn_calc_mode, ppn_manual_override)
-- without triggering full payment-state recalculation or altering journals/bank allocations.

CREATE OR REPLACE FUNCTION private.update_finance_expense_tax_metadata_impl_20261217(
  p_expense_id uuid,
  p_dpp_amount numeric,
  p_ppn_rate numeric,
  p_ppn_calc_mode text,
  p_ppn_manual_override boolean DEFAULT false
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_exp public.finance_expenses%ROWTYPE;
  v_period_status text;
  v_tax_period_status text;
  v_journal_id uuid;
  v_journal_count integer;
  v_mode text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;

  PERFORM public._sec_check_finance_role();

  v_mode := COALESCE(NULLIF(trim(p_ppn_calc_mode), ''), 'standard');
  IF v_mode NOT IN ('standard', 'dpp_nilai_lain', 'manual') THEN
    RAISE EXCEPTION 'Invalid ppn_calc_mode: %', v_mode;
  END IF;

  IF v_mode = 'dpp_nilai_lain' THEN
    IF COALESCE(p_dpp_amount, 0) <= 0 THEN
      RAISE EXCEPTION 'DPP Nilai Lain must be greater than zero';
    END IF;
    IF COALESCE(p_ppn_rate, 0) <= 0 OR p_ppn_rate > 100 THEN
      RAISE EXCEPTION 'PPN rate must be greater than 0 and at most 100 for DPP Nilai Lain';
    END IF;
  END IF;

  SELECT * INTO v_exp
    FROM public.finance_expenses
   WHERE id = p_expense_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expense not found';
  END IF;

  IF v_exp.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'Tax metadata update RPC requires an approved expense';
  END IF;

  IF v_exp.expense_category IN ('pib_import', 'ppn_import', 'pph_import') THEN
    RAISE EXCEPTION 'Tax metadata update is not supported for PIB import categories';
  END IF;

  -- Check accounting period lock on active posted journal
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
      RAISE EXCEPTION 'Cannot update tax metadata in a closed accounting period';
    END IF;
  END IF;

  -- Check PPN tax period safeguard
  IF v_exp.tax_period_id IS NOT NULL THEN
    SELECT tp.status INTO v_tax_period_status
      FROM public.tax_periods tp
     WHERE tp.id = v_exp.tax_period_id;

    IF v_tax_period_status IS NOT NULL AND v_tax_period_status <> 'open' THEN
      RAISE EXCEPTION 'Cannot update tax metadata in a % PPN tax period', v_tax_period_status;
    END IF;
  END IF;

  -- Whitelisted tax metadata update ONLY (audit_finance_expenses trigger records audit_logs)
  UPDATE public.finance_expenses
     SET dpp_amount = CASE
           WHEN v_mode = 'dpp_nilai_lain' THEN p_dpp_amount
           WHEN p_dpp_amount IS NOT NULL AND p_dpp_amount > 0 THEN p_dpp_amount
           ELSE NULL
         END,
         ppn_rate = COALESCE(p_ppn_rate, 11),
         ppn_calc_mode = v_mode,
         ppn_manual_override = COALESCE(p_ppn_manual_override, false)
   WHERE id = p_expense_id;

  RETURN p_expense_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_finance_expense_tax_metadata(
  p_expense_id uuid,
  p_dpp_amount numeric,
  p_ppn_rate numeric,
  p_ppn_calc_mode text,
  p_ppn_manual_override boolean DEFAULT false
)
RETURNS uuid
LANGUAGE sql
SET search_path TO 'public, pg_temp'
AS $function$
  SELECT private.update_finance_expense_tax_metadata_impl_20261217(
    $1::uuid,
    $2::numeric,
    $3::numeric,
    $4::text,
    $5::boolean
  );
$function$;

REVOKE ALL ON FUNCTION public.update_finance_expense_tax_metadata(uuid, numeric, numeric, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_finance_expense_tax_metadata(uuid, numeric, numeric, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_finance_expense_tax_metadata(uuid, numeric, numeric, text, boolean) TO service_role;
