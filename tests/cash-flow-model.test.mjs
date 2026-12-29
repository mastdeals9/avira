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

const { buildCashFlowModel, classifyCashFlowCounterpart, isCashAccountCode } = await loadTsModule(
  new URL('../src/utils/cashFlowModel.ts', import.meta.url),
);

test('classifies verified COA codes into PSAK 207 activities and keeps unknowns unclassified', () => {
  assert.equal(isCashAccountCode('111101'), true);
  assert.equal(isCashAccountCode('111102'), true);
  assert.equal(isCashAccountCode('1120'), false);

  assert.equal(classifyCashFlowCounterpart('1120'), 'operating');
  assert.equal(classifyCashFlowCounterpart('2110'), 'operating');
  assert.equal(classifyCashFlowCounterpart('6200'), 'operating');
  assert.equal(classifyCashFlowCounterpart('1201'), 'investing');
  assert.equal(classifyCashFlowCounterpart('1310'), 'investing');
  assert.equal(classifyCashFlowCounterpart('2105'), 'financing');
  assert.equal(classifyCashFlowCounterpart('2210'), 'financing');
  assert.equal(classifyCashFlowCounterpart('3100'), 'financing');
  assert.equal(classifyCashFlowCounterpart('7300'), 'fx_effect');
  assert.equal(classifyCashFlowCounterpart('9999'), 'unclassified');
});

test('excludes internal bank transfers and reconciles opening + net movement = closing cash', () => {
  const model = buildCashFlowModel({
    openingCash: 1_000_000,
    closingCash: 1_450_000,
    periodJournalLines: [
      // Customer receipt: +600,000 operating
      { journal_entry_id: 'j1', entry_date: '2026-12-01', source_module: 'receipt', account_code: '111101', account_name: 'BCA IDR', debit: 600_000, credit: 0 },
      { journal_entry_id: 'j1', entry_date: '2026-12-01', source_module: 'receipt', account_code: '1120', account_name: 'AR', debit: 0, credit: 600_000 },
      // Equipment purchase: -200,000 investing
      { journal_entry_id: 'j2', entry_date: '2026-12-02', source_module: 'expense', account_code: '1201', account_name: 'Equipment', debit: 200_000, credit: 0 },
      { journal_entry_id: 'j2', entry_date: '2026-12-02', source_module: 'expense', account_code: '111101', account_name: 'BCA IDR', debit: 0, credit: 200_000 },
      // Director loan inflow: +100,000 financing
      { journal_entry_id: 'j3', entry_date: '2026-12-03', source_module: 'journal', account_code: '111101', account_name: 'BCA IDR', debit: 100_000, credit: 0 },
      { journal_entry_id: 'j3', entry_date: '2026-12-03', source_module: 'journal', account_code: '2105', account_name: 'Director Loan', debit: 0, credit: 100_000 },
      // FX loss cash adjustment: -50,000 FX
      { journal_entry_id: 'j4', entry_date: '2026-12-04', source_module: 'fx_reval', account_code: '7300', account_name: 'FX Loss', debit: 50_000, credit: 0 },
      { journal_entry_id: 'j4', entry_date: '2026-12-04', source_module: 'fx_reval', account_code: '111102', account_name: 'BCA USD', debit: 0, credit: 50_000 },
      // Internal transfer BCA IDR -> BCA USD: MUST BE EXCLUDED
      { journal_entry_id: 'j5', entry_date: '2026-12-05', source_module: 'fund_transfer', account_code: '111102', account_name: 'BCA USD', debit: 300_000, credit: 0 },
      { journal_entry_id: 'j5', entry_date: '2026-12-05', source_module: 'fund_transfer', account_code: '111101', account_name: 'BCA IDR', debit: 0, credit: 300_000 },
    ],
  });

  assert.equal(model.excludedTransferCount, 1);
  assert.equal(model.excludedTransferGrossVolume, 300_000);
  assert.equal(model.sections.operating.netCashFlow, 600_000);
  assert.equal(model.sections.investing.netCashFlow, -200_000);
  assert.equal(model.sections.financing.netCashFlow, 100_000);
  assert.equal(model.sections.fx_effect.netCashFlow, -50_000);
  assert.equal(model.netCashMovement, 450_000);
  assert.equal(model.expectedClosingCash, 1_450_000);
  assert.equal(model.isReconciled, true);
});

test('unknown account code lands in unclassified section without guessing', () => {
  const model = buildCashFlowModel({
    openingCash: 0,
    closingCash: 25_000,
    periodJournalLines: [
      { journal_entry_id: 'jx', entry_date: '2026-12-10', source_module: 'manual', account_code: '111101', account_name: 'BCA IDR', debit: 25_000, credit: 0 },
      { journal_entry_id: 'jx', entry_date: '2026-12-10', source_module: 'manual', account_code: '8999', account_name: 'Suspense', debit: 0, credit: 25_000 },
    ],
  });
  assert.equal(model.sections.unclassified.netCashFlow, 25_000);
  assert.equal(model.isReconciled, true);
});
