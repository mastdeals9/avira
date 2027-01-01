-- =============================================================================
-- OPTIONAL PROPOSAL ONLY — DO NOT APPLY TO PRODUCTION WITHOUT OWNER APPROVAL
-- File: supabase/proposals/20270101_add_finance_expenses_ppn_inclusive.sql
--
-- Note: Existing accounting, GL journals, tax reports, PPh, profitability, and
--       settlement calculations already work natively with zero migration because
--       `amount` stores the base (e.g. 365,000) and `ppn_amount` stores positive
--       PPN (e.g. 40,150). This optional additive column strictly persists the UI
--       toggle state across reopen/devices. All historical rows default to FALSE
--       (exclusive / + Add) with zero retrospective changes.
-- =============================================================================

BEGIN;

ALTER TABLE public.finance_expenses
  ADD COLUMN IF NOT EXISTS ppn_inclusive boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.finance_expenses.ppn_inclusive IS
  'UI entry mode: false = exclusive (+ Add, default for historical rows), true = inclusive (- Included; amount stores extracted base, ppn_amount stores positive extracted PPN).';

COMMIT;
