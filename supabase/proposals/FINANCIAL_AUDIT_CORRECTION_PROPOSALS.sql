-- =============================================================================
-- EXECUTABLE, TRANSACTION-SAFE, REVERSIBLE FINANCIAL AUDIT CORRECTION SCRIPTS
-- Default: ends with ROLLBACK. Change to COMMIT only after explicit sign-off!
-- Verified live against Avira ERP (dkrtsqienlhpouohmfki) on 2026-12-23.
-- =============================================================================

-- =============================================================================
-- SCRIPT 1 (F1.1): Reverse confirmed duplicate payment journal JE2609-0023
--   Economic debit: bank_statement_lines.id = e35daf3b-a0f8-4967-9a6a-84e1830c47ff
--   Legitimate split allocations preserved:
--     - JE2612-0154 (EXP/26/177): DR 2110 / CR 111101 IDR 13,773,502.00
--     - JE2612-0155 (EXP/26/178): DR 2110 / CR 111101 IDR  1,500,000.00
--   Duplicate reversed (never deleted): JE2609-0023 (IDR 15,273,502.00)
-- =============================================================================
BEGIN;
DO $$
DECLARE
  v_je RECORD;
  v_rev_id uuid;
  v_bank_acct uuid;
  v_ap_acct uuid;
  v_cnt integer;
BEGIN
  SELECT * INTO v_je
  FROM public.journal_entries
  WHERE id = 'bda0b304-5978-4579-9faa-2cfeff77792f'::uuid
    AND entry_number = 'JE2609-0023'
    AND is_posted = true
    AND COALESCE(is_reversed, false) = false
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Guard failed: JE2609-0023 not found in expected posted/unreversed state.';
  END IF;

  SELECT id INTO v_bank_acct FROM public.chart_of_accounts WHERE code = '111101' LIMIT 1;
  SELECT id INTO v_ap_acct   FROM public.chart_of_accounts WHERE code = '2110'   LIMIT 1;

  INSERT INTO public.journal_entries (
    entry_number, entry_date, source_module, reference_id,
    description, is_posted, is_reversed, is_cancelled
  ) VALUES (
    'JE2609-0023-REV',
    v_je.entry_date,
    'journal_reversal',
    v_je.reference_id,
    'Audited reversal of duplicate historical_repair payment JE2609-0023 (split allocations already posted in JE2612-0154 + JE2612-0155 on bank line e35daf3b)',
    true, false, false
  ) RETURNING id INTO v_rev_id;

  INSERT INTO public.journal_entry_lines (journal_entry_id, line_number, account_id, debit, credit, description)
  VALUES
    (v_rev_id, 1, v_bank_acct, 15273502.00, 0.00, 'Reversal of duplicate CR 111101 from JE2609-0023'),
    (v_rev_id, 2, v_ap_acct,   0.00, 15273502.00, 'Reversal of duplicate DR 2110 from JE2609-0023');

  UPDATE public.journal_entries
  SET is_reversed = true
  WHERE id = v_je.id;
  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  IF v_cnt <> 1 THEN RAISE EXCEPTION 'Expected 1 updated journal row, got %', v_cnt; END IF;
END $$;
ROLLBACK; -- Change to COMMIT ONLY after explicit sign-off

-- =============================================================================
-- SCRIPT 2 (F1.5): Correct year-0026 bank_statement_uploads metadata
--   Row ID: b86bc680-1015-4fc8-b233-16bae66a6c31 (June 2026)
-- =============================================================================
BEGIN;
DO $$
DECLARE
  v_cnt integer;
BEGIN
  UPDATE public.bank_statement_uploads
  SET statement_start_date = DATE '2026-05-28'
  WHERE id = 'b86bc680-1015-4fc8-b233-16bae66a6c31'::uuid
    AND statement_start_date = DATE '0026-05-28';
  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'Guard failed: expected 1 updated bank_statement_uploads row, got %', v_cnt;
  END IF;
END $$;
ROLLBACK; -- Change to COMMIT ONLY after confirming original PDF statement start date

-- =============================================================================
-- SCRIPT 3 (F1.2): Synchronize bank_accounts.current_balance to canonical book balance
--   BCA IDR current_balance (512,159,605.61) -> calculate_bank_account_book_balance() (451,075,873.61)
-- =============================================================================
BEGIN;
SELECT * FROM public.sync_all_bank_account_balances_atomic();
ROLLBACK; -- Change to COMMIT ONLY after explicit sign-off (run AFTER Script 1!)

-- =============================================================================
-- SCRIPT 4 (F2.1 & F2.2): Verification-Gated Manual Proposals (NO auto-execution)
--   - EXP/26/251 (PT DINAMIKA SURYAINTI, IDR 205,350,000.00): confirm original lease
--     invoice APF/001/2026 before propagating supplier_id to JE2609-0452 AP line.
--   - Global Chemindo PV/26-26/044 (IDR 35,381,250.00) vs PI 4257504 (IDR 53,071,875.00):
--     confirm with Accounts & supplier remittance advice before creating a
--     standard payment allocation (remaining payable = IDR 17,690,625.00).
-- =============================================================================
