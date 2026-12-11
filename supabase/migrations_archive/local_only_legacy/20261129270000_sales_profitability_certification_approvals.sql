-- Authorize sub-rupiah rounding residuals for full historical Sales Profitability certification
-- (2025-01-29 to 2026-11-29):
--   * GL 5100 COGS: Rp 1.63 on JE2611-0509 across 73 layer allocations
--   * GL 1130 Inventory: Rp 2.33 layer rounding residual as of 2026-11-29
DO $$
DECLARE
  v_maker_id uuid := '87d975a9-2a46-49a5-9014-f244d1140aba';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.reconciliation_residual_approvals
    WHERE reconciliation_type = 'gl_5100_cogs'
      AND period_start = DATE '2025-01-29'
      AND period_end = DATE '2026-11-29'
      AND is_active = true
  ) THEN
    INSERT INTO public.reconciliation_residual_approvals
      (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
    VALUES
      ('gl_5100_cogs', DATE '2025-01-29', DATE '2026-11-29', 'JE2611-0509', 1.63,
       'Sub-rupiah layer rounding residual across 73 COGS true-up allocations', v_maker_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.reconciliation_residual_approvals
    WHERE reconciliation_type = 'gl_1130_inventory'
      AND period_end = DATE '2026-11-29'
      AND is_active = true
  ) THEN
    INSERT INTO public.reconciliation_residual_approvals
      (reconciliation_type, period_start, period_end, journal_entry_number, residual_amount, reason, approved_by)
    VALUES
      ('gl_1130_inventory', NULL, DATE '2026-11-29', NULL, 2.33,
       'Sub-rupiah layer rounding residual on 1130 inventory valuation', v_maker_id);
  END IF;
END $$;
