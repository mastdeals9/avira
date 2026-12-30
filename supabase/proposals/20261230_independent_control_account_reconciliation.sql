-- =============================================================================
-- PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20261230_independent_control_account_reconciliation.sql
--
-- Purpose:
--   Eliminate the circular self-comparison in
--   private.get_control_account_reconciliation_impl_170074 where:
--     - GL 2110 (AP) summed 4 categories derived from GL 2110 itself
--     - 2110-SUPPLIER / PAYEE / STATUTORY / OTHER returned (x, x, 0, 'reconciled')
--
-- Replacement Methodology (strictly read-only, zero posting changes):
--   1. 1120 AR: active posted GL 1120 vs independent get_historical_ar_balances(p_as_of_date)
--   2. 2110-SUPPLIER AP: active posted GL 2110 (supplier_id IS NOT NULL) vs
--      independent get_historical_ap_balances(p_as_of_date) converted to functional IDR
--      at each invoice's historical transaction rate (never today's rate).
--   3. 2110-PAYEE / STATUTORY / OTHER: reported honestly as 'breakdown_only'
--      (subledger balance = NULL, difference = NULL) — never hardcoded 'reconciled'.
--   4. 1130 Inventory: active posted GL 1130 vs physical batch + in-transit +
--      pending arrival valuation from inventory_gl_valuation_reconciliation.
--   5. Preserves exact return signature for backward compatibility with callers.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION private.get_control_account_reconciliation_impl_170074(
  p_as_of_date date DEFAULT CURRENT_DATE
)
RETURNS TABLE(
  control_code text,
  control_name text,
  gl_balance numeric,
  subledger_balance numeric,
  difference numeric,
  status text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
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
  SELECT COALESCE(
    SUM(
      CASE
        WHEN UPPER(COALESCE(h.currency, 'IDR')) = 'IDR' THEN h.historical_balance
        ELSE h.historical_balance * COALESCE(NULLIF(pi.exchange_rate, 0), 0)
      END
    ),
    0
  )
    INTO v_ap_sub_supplier
  FROM public.get_historical_ap_balances(p_as_of_date) h
  LEFT JOIN public.purchase_invoices pi ON pi.id = h.purchase_invoice_id;

  -- ── 3. Inventory (1130): GL vs Physical/In-Transit Valuation ───────────────
  -- inventory_gl_valuation_reconciliation is a CURRENT-STATE view (no date param).
  -- Never compare historical GL 1130 against current physical stock for past cutoffs.
  IF p_as_of_date = CURRENT_DATE THEN
    SELECT
      COALESCE(inventory_gl, 0),
      COALESCE(total_supported_valuation, 0)
    INTO v_inv_gl, v_inv_sub
    FROM public.inventory_gl_valuation_reconciliation
    LIMIT 1;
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
      'AP — Supplier Liabilities (Independent Subledger)'::text,
      ROUND(v_ap_gl_supplier, 2),
      ROUND(v_ap_sub_supplier, 2),
      ROUND(v_ap_gl_supplier - v_ap_sub_supplier, 2),
      CASE WHEN ABS(v_ap_gl_supplier - v_ap_sub_supplier) <= 1.00 THEN 'reconciled' ELSE 'difference' END
    ),
    (
      '2110'::text,
      'AP — Total Control GL (Includes Non-Supplier)'::text,
      ROUND(v_ap_gl_total, 2),
      ROUND(v_ap_sub_supplier + v_ap_payee + v_ap_statutory + v_ap_other, 2),
      ROUND(v_ap_gl_total - (v_ap_sub_supplier + v_ap_payee + v_ap_statutory + v_ap_other), 2),
      CASE
        WHEN ABS(v_ap_gl_total - (v_ap_sub_supplier + v_ap_payee + v_ap_statutory + v_ap_other)) <= 1.00
          THEN 'reconciled'
        ELSE 'difference'
      END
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

COMMIT;
