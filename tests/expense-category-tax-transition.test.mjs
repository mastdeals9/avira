import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

function loadTsModule(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`);
}

const { getExpenseCategoryTaxSupport, buildCategorySwitchTaxReset } = await loadTsModule(
  new URL('../src/utils/expenseCategoryTaxTransition.ts', import.meta.url),
);

// All 49 active posting expense categories grouped by live tax_behavior
const CATEGORIES_BY_BEHAVIOR = {
  advance: ['staff_advance'],
  advance_income_tax: ['pph_import'],
  asset_purchase: ['fixed_asset'],
  broker_invoice: ['import_broker'],
  import_duty: ['duty_customs'],
  input_vat: ['ppn_import'],
  landed_cost: [
    'bpom_ski_fees',
    'clearing_forwarding',
    'container_handling',
    'freight_import',
    'loading_import',
    'other_import',
    'port_charges',
    'transport_import',
  ],
  pib_import: ['pib_import'],
  salary: ['salary', 'staff_overtime'],
  standard: [
    'bank_charges',
    'delivery_sales',
    'donations',
    'electricity',
    'employee_benefits',
    'facility_maintenance',
    'fuel',
    'internet_phone',
    'loading_sales',
    'marketing_advertising',
    'new_warehouse_cleaning',
    'new_warehouse_electricity',
    'new_warehouse_insurance',
    'new_warehouse_other',
    'new_warehouse_renovation',
    'new_warehouse_rent',
    'new_warehouse_repairs',
    'new_warehouse_security',
    'new_warehouse_water',
    'office_admin',
    'office_rent',
    'office_shifting_renovation',
    'office_supplies',
    'other',
    'other_sales',
    'professional_services',
    'staff_welfare',
    'travel_conveyance',
    'vehicle_maintenance',
    'warehouse_rent',
    'water',
  ],
  withholding: ['non_permanent_employee_fee'],
};

const DIRTY_TAX_STATE = {
  ppn_amount: 110000,
  ppn_manual_override: true,
  ppn_calc_mode: 'dpp_nilai_lain',
  dpp_amount: 1000000,
  ppn_rate: 12,
  pph_amount: 20000,
  pph_code_id: 'code-pph23',
  pph_treatment: 'add',
  pph_calculation_regime: 'gross_up',
  pph_dpp_ratio: 0.5,
  pph_dpp_amount: 500000,
  pph_rate: 2,
  is_tax_manual_override: true,
  stamp_duty_amount: 10000,
  pib_bm_amount: 5000000,
  pib_ppn_amount: 1100000,
  pib_pph_amount: 250000,
};

test('covers all 49 active posting expense categories without throwing', () => {
  let count = 0;
  for (const [behavior, keys] of Object.entries(CATEGORIES_BY_BEHAVIOR)) {
    for (const key of keys) {
      count++;
      const support = getExpenseCategoryTaxSupport(behavior);
      const reset = buildCategorySwitchTaxReset(behavior, key, 'code-pph21');
      if (behavior === 'pib_import') {
        assert.equal(support.isPib, true);
        assert.equal(support.supportsPpn, false);
        assert.equal(support.supportsPph, false);
        assert.equal(support.supportsStamp, false);
        assert.equal(reset.ppn_amount, 0);
        assert.equal(reset.pph_amount, 0);
        assert.equal(reset.pph_code_id, '');
        assert.equal(reset.stamp_duty_amount, 0);
        assert.equal('pib_bm_amount' in reset, false);
      } else if (behavior === 'advance') {
        assert.equal(support.supportsPpn, false);
        assert.equal(support.supportsPph, false);
        assert.equal(support.supportsStamp, false);
        assert.equal(reset.ppn_amount, 0);
        assert.equal(reset.pph_code_id, '');
        assert.equal(reset.stamp_duty_amount, 0);
        assert.equal(reset.pib_bm_amount, 0);
      } else if (behavior === 'salary') {
        assert.equal(support.supportsPpn, false);
        assert.equal(support.supportsPph, true);
        assert.equal(support.supportsStamp, false);
        assert.equal(reset.ppn_amount, 0);
        assert.equal(reset.stamp_duty_amount, 0);
        assert.equal('pph_amount' in reset, false);
        assert.equal(reset.pib_bm_amount, 0);
      } else {
        assert.equal(support.isPib, false);
        assert.equal(support.supportsPpn, true);
        assert.equal(support.supportsPph, true);
        assert.equal(support.supportsStamp, true);
        assert.equal(reset.pib_bm_amount, 0);
        assert.equal(reset.pib_ppn_amount, 0);
        assert.equal(reset.pib_pph_amount, 0);
        if (key === 'non_permanent_employee_fee') {
          assert.equal(reset.pph_code_id, 'code-pph21');
        }
      }
    }
  }
  assert.equal(count, 49);
});

test('repeated category switching clears incompatible taxes cleanly', () => {
  let state = { ...DIRTY_TAX_STATE };

  // Switch to salary -> clears PPN, stamp duty, PIB; keeps PPh
  state = { ...state, ...buildCategorySwitchTaxReset('salary', 'salary', 'code-pph21') };
  assert.equal(state.ppn_amount, 0);
  assert.equal(state.ppn_calc_mode, 'standard');
  assert.equal(state.stamp_duty_amount, 0);
  assert.equal(state.pib_bm_amount, 0);
  assert.equal(state.pph_amount, 20000);

  // Switch to staff_advance -> clears PPh as well
  state = { ...state, ...buildCategorySwitchTaxReset('advance', 'staff_advance', 'code-pph21') };
  assert.equal(state.pph_amount, 0);
  assert.equal(state.pph_code_id, '');
  assert.equal(state.pph_treatment, 'deduct');

  // Switch to non_permanent_employee_fee -> auto-selects PPH21
  state = {
    ...state,
    ...buildCategorySwitchTaxReset('withholding', 'non_permanent_employee_fee', 'code-pph21'),
  };
  assert.equal(state.pph_code_id, 'code-pph21');

  // Switch to pib_import -> clears header PPN/PPh/stamp duty
  state = {
    ...state,
    ...DIRTY_TAX_STATE,
    ...buildCategorySwitchTaxReset('pib_import', 'pib_import', 'code-pph21'),
  };
  assert.equal(state.ppn_amount, 0);
  assert.equal(state.pph_code_id, '');
  assert.equal(state.stamp_duty_amount, 0);
  assert.equal(state.pib_bm_amount, 5000000);

  // Switch back to standard -> clears PIB amounts
  state = { ...state, ...buildCategorySwitchTaxReset('standard', 'office_admin', 'code-pph21') };
  assert.equal(state.pib_bm_amount, 0);
  assert.equal(state.pib_ppn_amount, 0);
  assert.equal(state.pib_pph_amount, 0);
});
