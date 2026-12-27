export type ExpenseTaxSupport = {
  isPib: boolean;
  supportsPpn: boolean;
  supportsPph: boolean;
  supportsStamp: boolean;
};

export interface ExpenseCategoryTaxFields {
  ppn_amount: number;
  ppn_manual_override: boolean;
  ppn_calc_mode: 'standard' | 'dpp_nilai_lain' | 'manual';
  dpp_amount: number;
  ppn_rate: number;
  pph_amount: number;
  pph_code_id: string;
  pph_treatment: 'deduct' | 'add';
  pph_calculation_regime: string;
  pph_dpp_ratio: number;
  pph_dpp_amount: number;
  pph_rate: number;
  is_tax_manual_override: boolean;
  stamp_duty_amount: number;
  pib_bm_amount: number;
  pib_ppn_amount: number;
  pib_pph_amount: number;
}

/**
 * Single source of truth for which tax fields an expense category supports.
 * Mirrors the exact UI and save eligibility rules in ExpenseManager.tsx.
 */
export function getExpenseCategoryTaxSupport(
  taxBehavior: string | null | undefined,
): ExpenseTaxSupport {
  const behavior = (taxBehavior ?? '').trim();
  const isPib = behavior === 'pib_import';
  const supportsPpn =
    Boolean(behavior) && !isPib && behavior !== 'advance' && behavior !== 'salary';
  const supportsPph = Boolean(behavior) && !isPib && behavior !== 'advance';
  const supportsStamp =
    Boolean(behavior) && !isPib && behavior !== 'advance' && behavior !== 'salary';

  return { isPib, supportsPpn, supportsPph, supportsStamp };
}

/**
 * Compute only the incompatible tax field resets when switching expense_category.
 * Compatible user-entered values are preserved untouched.
 */
export function buildCategorySwitchTaxReset(
  nextTaxBehavior: string | null | undefined,
  nextCategoryKey: string | null | undefined,
  pph21CodeId?: string | null,
): Partial<ExpenseCategoryTaxFields> {
  const { isPib, supportsPpn, supportsPph, supportsStamp } =
    getExpenseCategoryTaxSupport(nextTaxBehavior);

  const updates: Partial<ExpenseCategoryTaxFields> = {};

  if (!supportsPpn) {
    updates.ppn_amount = 0;
    updates.ppn_manual_override = false;
    updates.ppn_calc_mode = 'standard';
    updates.dpp_amount = 0;
    updates.ppn_rate = 11;
  }

  if (!supportsPph) {
    updates.pph_code_id = '';
    updates.pph_amount = 0;
    updates.pph_treatment = 'deduct';
    updates.pph_calculation_regime = '';
    updates.pph_dpp_ratio = 1.0;
    updates.pph_dpp_amount = 0;
    updates.pph_rate = 0;
    updates.is_tax_manual_override = false;
  } else if (nextCategoryKey === 'non_permanent_employee_fee' && pph21CodeId) {
    updates.pph_code_id = pph21CodeId;
  }

  if (!supportsStamp) {
    updates.stamp_duty_amount = 0;
  }

  if (!isPib) {
    updates.pib_bm_amount = 0;
    updates.pib_ppn_amount = 0;
    updates.pib_pph_amount = 0;
  }

  return updates;
}
