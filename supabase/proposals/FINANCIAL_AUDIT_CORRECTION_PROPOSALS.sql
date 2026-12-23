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

-- =============================================================================
-- SCRIPT 4 (F2.1): Backfill missing supplier_id on JE2609-0452 (EXP/26/251 rent)
--   Eliminates the exact +/-205,350,000.00 mirror variance between Unassigned
--   and PT DINAMIKA SURYAINTI. Net GL 2110 impact: IDR 0.00.
-- =============================================================================
BEGIN;
DO $$
DECLARE
  v_cnt integer;
  v_gl_before numeric;
  v_gl_after numeric;
BEGIN
  SELECT ROUND(SUM(jel.credit - jel.debit)::numeric, 2)
    INTO v_gl_before
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
   WHERE coa.code = '2110'
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);

  UPDATE public.journal_entry_lines jel
     SET supplier_id = '2365e09f-0d4b-4396-b06b-7dde9ab13423'::uuid
    FROM public.journal_entries je,
         public.chart_of_accounts coa
   WHERE jel.journal_entry_id = je.id
     AND jel.account_id = coa.id
     AND je.id = 'bd4fb832-48c4-4458-9697-150b92989bb3'::uuid
     AND je.entry_number = 'JE2609-0452'
     AND coa.code = '2110'
     AND jel.debit = 205350000.00
     AND jel.supplier_id IS NULL;

  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'Guard failed: expected 1 JE2609-0452 DR 2110 line updated, got %', v_cnt;
  END IF;

  SELECT ROUND(SUM(jel.credit - jel.debit)::numeric, 2)
    INTO v_gl_after
    FROM public.journal_entry_lines jel
    JOIN public.journal_entries je ON je.id = jel.journal_entry_id
    JOIN public.chart_of_accounts coa ON coa.id = jel.account_id
   WHERE coa.code = '2110'
     AND je.is_posted = true
     AND NOT COALESCE(je.is_reversed, false)
     AND NOT COALESCE(je.is_cancelled, false);

  IF v_gl_after <> v_gl_before THEN
    RAISE EXCEPTION 'GL assertion failed: expected 0.00 delta on 2110, got %', (v_gl_after - v_gl_before);
  END IF;
END $$;
ROLLBACK; -- Change to COMMIT ONLY after explicit sign-off

-- =============================================================================
-- SCRIPT 5 (F2.2 — BUSINESS CONFIRMATION REQUIRED):
--   PV/26-26/044 (IDR 35,381,250.00, Global Chemindo Megatrading) is genuinely
--   unallocated. PI 4257504 is unpaid at IDR 53,071,875.00 (same supplier_id
--   45b7cbe2-7dec-488e-96af-e162535752ff; net remaining IDR 17,690,625.00).
--   DO NOT execute until finance confirms PV/26-26/044 settles PI 4257504 via
--   the standard Payment Voucher allocation workflow.
-- =============================================================================
