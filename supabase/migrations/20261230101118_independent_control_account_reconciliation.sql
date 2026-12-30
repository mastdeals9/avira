CREATE OR REPLACE FUNCTION private.get_control_account_reconciliation_impl_170074(p_as_of_date date DEFAULT CURRENT_DATE)
 RETURNS TABLE(control_code text, control_name text, gl_balance numeric, subledger_balance numeric, difference numeric, status text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_ar_gl numeric := 0;
  v_ar_sub numeric := 0;
  v_ap_gl_total numeric := 0;
  v_ap_gl_supplier numeric := 0;
  v_ap_sub_supplier numeric := 0;
  v_ap_payee numeric := 0;
  v_ap_statutory numeric := 0;
  v_ap_other numeric := 0;
  v_inv_gl numeric := 0;
  v_inv_sub numeric := 0;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM private.assert_active_user_roles(ARRAY['admin','accounts']::text[],false);
  -- ── 1. Accounts Receivable (1120): GL vs Independent Operational AR ────────
  SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
    INTO v_ar_gl
  FROM public.journal_entry_lines jel
  JOIN public.journal_entries je ON je.id = jel.journal_entry_id
  JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
  WHERE coa.code = '1120'
    AND je.is_posted = true
    AND COALESCE(je.is_reversed, false) = false
    AND COALESCE(je.is_cancelled, false) = false
    AND je.entry_date <= p_as_of_date;

  SELECT COALESCE(SUM(h.historical_balance), 0)
    INTO v_ar_sub
  FROM public.get_historical_ar_balances(p_as_of_date) h;

  -- ── 2. Accounts Payable (2110): GL Breakdown + Independent Supplier AP ─────
  WITH ap_lines AS (
    SELECT
      jel.supplier_id,
      COALESCE(je.source_module, '') AS source_module,
      COALESCE(jel.description, '') AS line_description,
      COALESCE(je.description, '') AS je_description,
      (COALESCE(jel.credit, 0) - COALESCE(jel.debit, 0)) AS net_idr
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '2110'
      AND je.is_posted = true
      AND COALESCE(je.is_reversed, false) = false
      AND COALESCE(je.is_cancelled, false) = false
      AND je.entry_date <= p_as_of_date
  ), categorized AS (
    SELECT
      CASE
        WHEN supplier_id IS NOT NULL THEN 'supplier'
        WHEN source_module = 'customs_duty_adjustment'
          OR line_description ILIKE '%customs%'
          OR line_description ILIKE '%PIB%'
          OR je_description ILIKE '%customs%'
          OR je_description ILIKE '%PIB%' THEN 'statutory'
        WHEN source_module IN ('expenses', 'expense_payment', 'salary_advance_settlement', 'historical_repair') THEN 'payee'
        ELSE 'other'
      END AS category,
      net_idr
    FROM ap_lines
  )
  SELECT
    COALESCE(SUM(net_idr), 0),
    COALESCE(SUM(net_idr) FILTER (WHERE category = 'supplier'), 0),
    COALESCE(SUM(net_idr) FILTER (WHERE category = 'payee'), 0),
    COALESCE(SUM(net_idr) FILTER (WHERE category = 'statutory'), 0),
    COALESCE(SUM(net_idr) FILTER (WHERE category = 'other'), 0)
  INTO v_ap_gl_total, v_ap_gl_supplier, v_ap_payee, v_ap_statutory, v_ap_other
  FROM categorized;

  -- Independent supplier subledger from operational purchase invoices & dated allocations
  -- (converts native-currency balances using each invoice's historical exchange_rate — never today's rate)
  SELECT CASE WHEN count(*) FILTER (WHERE h.currency IS NULL OR btrim(h.currency)='' OR h.supplier_id IS NULL OR (upper(h.currency)<>'IDR' AND COALESCE(pi.exchange_rate,0)<=0))>0 THEN NULL
    ELSE COALESCE(SUM(h.historical_balance * CASE WHEN upper(h.currency)='IDR' THEN 1 ELSE pi.exchange_rate END),0) END
    INTO v_ap_sub_supplier
  FROM public.get_historical_ap_balances(p_as_of_date) h
  LEFT JOIN public.purchase_invoices pi ON pi.id = h.purchase_invoice_id;

  -- ── 3. Inventory (1130): GL vs Physical/In-Transit Valuation ───────────────
  -- inventory_gl_valuation_reconciliation is a CURRENT-STATE view (no date param).
  -- Never compare historical GL 1130 against current physical stock for past cutoffs.
  IF p_as_of_date = CURRENT_DATE THEN
    SELECT
      inventory_gl,
      total_supported_valuation
    INTO STRICT v_inv_gl, v_inv_sub
    FROM public.inventory_gl_valuation_reconciliation
    ;
    IF v_inv_gl IS NULL OR v_inv_sub IS NULL THEN RAISE EXCEPTION 'Incomplete inventory valuation'; END IF;
  ELSE
    SELECT COALESCE(SUM(jel.debit - jel.credit), 0)
      INTO v_inv_gl
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
    WHERE coa.code = '1130'
      AND je.is_posted = true
      AND COALESCE(je.is_reversed, false) = false
      AND COALESCE(je.is_cancelled, false) = false
      AND je.entry_date <= p_as_of_date;
    v_inv_sub := NULL;
  END IF;

  RETURN QUERY VALUES
    (
      '1120'::text,
      'Accounts Receivable (Independent Subledger)'::text,
      ROUND(v_ar_gl, 2),
      ROUND(v_ar_sub, 2),
      ROUND(v_ar_gl - v_ar_sub, 2),
      CASE WHEN ABS(v_ar_gl - v_ar_sub) <= 1.00 THEN 'reconciled' ELSE 'difference' END
    ),
    (
      '2110-SUPPLIER'::text,
      'AP — Supplier GL vs purchase invoices only (excludes expense bills from invoice total)'::text,
      ROUND(v_ap_gl_supplier, 2),
      ROUND(v_ap_sub_supplier, 2),
      ROUND(v_ap_gl_supplier - v_ap_sub_supplier, 2),
      CASE WHEN v_ap_sub_supplier IS NULL THEN 'incomplete_invoice_data' WHEN ABS(v_ap_gl_supplier-v_ap_sub_supplier)<=1 THEN 'invoice_total_matches' ELSE 'scope_difference' END
    ),
    (
      '2110'::text,
      'AP — Total Control GL (Includes Non-Supplier)'::text,
      ROUND(v_ap_gl_total, 2),
      NULL::numeric, NULL::numeric, 'breakdown_only'::text
    ),
    (
      '2110-PAYEE'::text,
      'AP — Payee Liabilities (GL Classification Only)'::text,
      ROUND(v_ap_payee, 2),
      NULL::numeric,
      NULL::numeric,
      'breakdown_only'::text
    ),
    (
      '2110-STATUTORY'::text,
      'AP — Statutory & Customs (GL Classification Only)'::text,
      ROUND(v_ap_statutory, 2),
      NULL::numeric,
      NULL::numeric,
      'breakdown_only'::text
    ),
    (
      '2110-OTHER'::text,
      'AP — Other Non-Supplier (GL Classification Only)'::text,
      ROUND(v_ap_other, 2),
      NULL::numeric,
      NULL::numeric,
      'breakdown_only'::text
    ),
    (
      '1130'::text,
      CASE
        WHEN v_inv_sub IS NULL THEN 'Inventory (Historical GL Only — Current View N/A)'::text
        ELSE 'Inventory (Physical + In-Transit + Pending Arrival)'::text
      END,
      ROUND(v_inv_gl, 2),
      CASE WHEN v_inv_sub IS NULL THEN NULL::numeric ELSE ROUND(v_inv_sub, 2) END,
      CASE WHEN v_inv_sub IS NULL THEN NULL::numeric ELSE ROUND(v_inv_gl - v_inv_sub, 2) END,
      CASE
        WHEN v_inv_sub IS NULL THEN 'historical_gl_only'::text
        WHEN ABS(v_inv_gl - v_inv_sub) <= 1.00 THEN 'reconciled'
        ELSE 'timing_or_open_work'
      END
    );
END;
$function$;
