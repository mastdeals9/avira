-- =============================================================================
-- EXECUTABLE, TRANSACTION-SAFE, REVERSIBLE FINANCIAL AUDIT CORRECTION SCRIPTS
-- UPDATED after independent review caught the double-reversal bug!
-- Default: ends with ROLLBACK. Change to COMMIT only after explicit sign-off!
-- =============================================================================

-- =============================================================================
-- SCRIPT 1 (F1.1 — FIXED): Reverse duplicate journal JE2609-0023 using EXACT
--   existing Avira ERP reversal convention!
--
--   CRITICAL: `vw_bank_ledger_effective` EXCLUDES `is_reversed = true`.
--   Production has 238 journals with `is_reversed = true` and 0 separate
--   `source_module = 'journal_reversal'` counter-journals.
--   Therefore, marking `is_reversed = true` ALONE produces the exact intended
--   correction of +IDR 15,273,502.00 (NOT +IDR 30,547,004.00!).
-- =============================================================================
BEGIN;
DO $$
DECLARE
  v_before numeric;
  v_after numeric;
  v_cnt integer;
BEGIN
  v_before := public.calculate_bank_account_book_balance('bfe79829-07d1-48ed-8965-ff9d367d758e'::uuid);

  UPDATE public.journal_entries
  SET is_reversed = true,
      description = description || ' [REVERSED: duplicate of split allocations JE2612-0154 + JE2612-0155 on bank line e35daf3b]'
  WHERE id = 'bda0b304-5978-4579-9faa-2cfeff77792f'::uuid
    AND entry_number = 'JE2609-0023'
    AND is_posted = true
    AND NOT COALESCE(is_reversed, false);

  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'Guard failed: expected 1 row updated for JE2609-0023, got %', v_cnt;
  END IF;

  v_after := public.calculate_bank_account_book_balance('bfe79829-07d1-48ed-8965-ff9d367d758e'::uuid);
  IF round(v_after - v_before, 2) <> 15273502.00 THEN
    RAISE EXCEPTION 'MONETARY ASSERTION FAILED: expected exact delta +15273502.00, got %', (v_after - v_before);
  END IF;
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
--   Run AFTER Script 1 so canonical book balance already includes the +15,273,502.00 fix.
-- =============================================================================
BEGIN;
SELECT * FROM public.sync_all_bank_account_balances_atomic();
ROLLBACK; -- Change to COMMIT ONLY after explicit sign-off
