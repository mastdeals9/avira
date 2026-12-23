-- =============================================================================
-- Financial Audit Remediation — Permanent Read-Only Integrity Safeguards
-- Branch: fix/financial-audit-phases-1-2-3 (DO NOT APPLY TO PRODUCTION WITHOUT APPROVAL)
--
-- Does NOT modify historical financial records, posted journals, batch costs,
-- or tax periods. Adds read-only exception visibility and forward-only date validation.
-- =============================================================================

-- 1. Forward-only guard rejecting impossible bank statement upload years (e.g. 0026)
--    NOT VALID preserves historical rows until explicit correction approval.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_bsu_valid_statement_dates'
  ) THEN
    ALTER TABLE public.bank_statement_uploads
      ADD CONSTRAINT chk_bsu_valid_statement_dates
      CHECK (
        (statement_start_date IS NULL OR statement_start_date >= DATE '2000-01-01')
        AND (statement_end_date IS NULL OR statement_end_date >= DATE '2000-01-01')
        AND (statement_start_date IS NULL OR statement_end_date IS NULL OR statement_start_date <= statement_end_date)
      ) NOT VALID;
  END IF;
END $$;

-- 2. Read-Only Unified Financial Integrity Exceptions View
CREATE OR REPLACE VIEW public.vw_financial_integrity_exceptions
WITH (security_invoker = true) AS
-- A. Bank balance cache divergence vs canonical book balance
SELECT
  'bank_balance_divergence'::text AS exception_type,
  'high'::text AS severity,
  ba.id::text AS entity_id,
  (ba.bank_name || ' ' || ba.currency)::text AS reference,
  ba.current_balance AS amount,
  ('Stored current_balance (' || ba.current_balance || ') diverges from canonical book balance (' || public.calculate_bank_account_book_balance(ba.id) || ')')::text AS detail,
  'bank_reconciliation'::text AS module
FROM public.bank_accounts ba
WHERE ba.is_active = true
  AND abs(COALESCE(ba.current_balance, 0) - COALESCE(public.calculate_bank_account_book_balance(ba.id), 0)) > 0.01

UNION ALL

-- B. Invalid bank statement upload dates (e.g. year 0026)
SELECT
  'invalid_statement_date'::text AS exception_type,
  'medium'::text AS severity,
  bsu.id::text AS entity_id,
  COALESCE(bsu.statement_period, bsu.id::text) AS reference,
  bsu.closing_balance AS amount,
  ('Invalid statement date range: ' || COALESCE(bsu.statement_start_date::text, 'NULL') || ' to ' || COALESCE(bsu.statement_end_date::text, 'NULL'))::text AS detail,
  'bank_statement_uploads'::text AS module
FROM public.bank_statement_uploads bsu
WHERE bsu.statement_start_date < DATE '2000-01-01'
   OR bsu.statement_end_date < DATE '2000-01-01'
   OR (bsu.statement_start_date IS NOT NULL AND bsu.statement_end_date IS NOT NULL AND bsu.statement_start_date > bsu.statement_end_date)

UNION ALL

-- C. Duplicate posted payment journals sharing reference_id between historical_repair and expense_payment
SELECT
  'duplicate_expense_payment_journal'::text AS exception_type,
  'critical'::text AS severity,
  je_rep.id::text AS entity_id,
  je_rep.entry_number AS reference,
  (SELECT COALESCE(sum(jel.debit), 0) FROM public.journal_entry_lines jel WHERE jel.journal_entry_id = je_rep.id) AS amount,
  ('Historical repair journal overlaps active expense_payment journal(s) for same expense reference_id ' || je_rep.reference_id::text)::text AS detail,
  'expense_payment'::text AS module
FROM public.journal_entries je_rep
WHERE je_rep.source_module = 'historical_repair'
  AND je_rep.is_posted = true
  AND COALESCE(je_rep.is_reversed, false) = false
  AND COALESCE(je_rep.is_cancelled, false) = false
  AND je_rep.reference_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.journal_entries je_pay
    WHERE je_pay.source_module = 'expense_payment'
      AND je_pay.reference_id = je_rep.reference_id
      AND je_pay.entry_date = je_rep.entry_date
      AND je_pay.is_posted = true
      AND COALESCE(je_pay.is_reversed, false) = false
      AND COALESCE(je_pay.is_cancelled, false) = false
  )

UNION ALL

-- D. Unbalanced posted journals
SELECT
  'unbalanced_journal'::text AS exception_type,
  'critical'::text AS severity,
  je.id::text AS entity_id,
  je.entry_number AS reference,
  (sum(jel.debit) - sum(jel.credit)) AS amount,
  ('Posted journal DR (' || sum(jel.debit) || ') != CR (' || sum(jel.credit) || ')')::text AS detail,
  COALESCE(je.source_module, 'journal') AS module
FROM public.journal_entries je
JOIN public.journal_entry_lines jel ON jel.journal_entry_id = je.id
WHERE je.is_posted = true
  AND COALESCE(je.is_cancelled, false) = false
GROUP BY je.id, je.entry_number, je.source_module
HAVING abs(sum(jel.debit) - sum(jel.credit)) > 0.01

UNION ALL

-- E. Negative inventory batches
SELECT
  'negative_batch_stock'::text AS exception_type,
  'critical'::text AS severity,
  b.id::text AS entity_id,
  COALESCE(b.batch_number, b.id::text) AS reference,
  b.current_stock AS amount,
  ('Batch has negative current_stock: ' || b.current_stock::text)::text AS detail,
  'inventory'::text AS module
FROM public.batches b
WHERE b.current_stock < 0;

REVOKE ALL ON public.vw_financial_integrity_exceptions FROM PUBLIC, anon;
GRANT SELECT ON public.vw_financial_integrity_exceptions TO authenticated, service_role;
