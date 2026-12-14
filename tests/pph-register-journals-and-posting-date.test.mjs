import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function loadTsModule(relPath) {
  const fullPath = path.resolve(process.cwd(), relPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', transpiled.outputText);
  fn((id) => require(id), mod, mod.exports);
  return mod.exports;
}

const { buildExpenseJournalLookupMap } = loadTsModule('src/utils/pphRegisterJournals.ts');

test('All 7 production vouchers resolve primary journal, actual posted_at date, and all payment journals without false warnings', () => {
  const exp179 = '34ef7c58-64a0-4072-9f27-8948ef312f41';
  const exp180 = '063afd7a-b9d9-41dd-bc3e-9c2f9a37b29f';
  const exp334 = 'f17f5206-bcbb-419f-ab84-b240ee1d662b';
  const exp335 = 'ceabef41-1642-47e0-9448-4a012b0b8b23';
  const exp393 = 'deb5499a-424a-4cec-b5b8-9422f3a2bb41';
  const exp405 = '96eecab4-14e0-4f48-b167-68336a09f30f';
  const exp408 = '9ea69ccc-3cfe-41c9-bc44-16d8b9f2ba7d';
  const expUnposted = '99999999-9999-9999-9999-999999999999';

  const journals = [
    { id: '1c2a373f-0eb3-4f0b-9b1c-74932307049b', reference_id: exp179, entry_number: 'JE2608-0166', source_module: 'expenses', entry_date: '2026-08-13', posted_at: '2026-08-27 01:59:45.666643+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '8153944b-8177-4f6c-a1d6-db2fc3992bb5', reference_id: exp180, entry_number: 'JE2608-0167', source_module: 'expenses', entry_date: '2026-08-13', posted_at: '2026-08-27 01:59:48.625406+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '6de4f99e-f753-4286-8d3d-d01f80308565', reference_id: exp334, entry_number: 'JE2609-0534', source_module: 'expenses', entry_date: '2026-09-18', posted_at: '2026-11-02 09:02:37.830625+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '63fd73b6-821a-4972-aa7f-3e3caf955c19', reference_id: exp334, entry_number: 'JE2611-0415', source_module: 'expense_payment', entry_date: '2026-11-03', posted_at: '2026-11-18 09:12:17.862345+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '08e1c5bc-f93d-44b8-9048-cdaa91c47cfa', reference_id: exp335, entry_number: 'JE2610-0243', source_module: 'expenses', entry_date: '2026-10-14', posted_at: '2026-11-02 09:02:31.271031+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '2cdb073f-b62e-4057-9d84-c589fcda2fe9', reference_id: exp335, entry_number: 'JE2611-0416', source_module: 'expense_payment', entry_date: '2026-11-03', posted_at: '2026-11-18 09:12:17.862345+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: 'e8bd1860-d8fe-4f79-8a98-0b2cb2eea84e', reference_id: exp393, entry_number: 'JE2611-0505', source_module: 'expenses', entry_date: '2026-11-26', posted_at: '2026-11-26 09:49:45.922306+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '3c9dc35f-9425-4bbf-aada-76407e30a9a8', reference_id: exp393, entry_number: 'JE2611-0540', source_module: 'expense_payment', entry_date: '2026-11-26', posted_at: '2026-11-29 15:13:07.425143+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '562fe376-8e23-4f80-95b6-db1bd0ac7c2c', reference_id: exp405, entry_number: 'JE2611-0559', source_module: 'expenses', entry_date: '2026-11-30', posted_at: '2026-11-30 13:51:10.557574+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '0295d93c-5357-49a5-8960-9e4a30a5af63', reference_id: exp405, entry_number: 'JE2612-0015', source_module: 'expense_payment', entry_date: '2026-12-01', posted_at: '2026-12-04 06:14:28.794548+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: 'b1b38047-4abd-415b-a746-2745df227a47', reference_id: exp405, entry_number: 'JE2612-0016', source_module: 'expense_payment', entry_date: '2026-12-01', posted_at: '2026-12-04 06:15:02.673917+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: 'd6c1d969-5baa-4bf7-80dd-a5c4a7cb2108', reference_id: exp408, entry_number: 'JE2611-0564', source_module: 'expenses', entry_date: '2026-11-30', posted_at: '2026-11-30 14:00:05.350385+00', is_posted: true, is_reversed: false, is_cancelled: false },
    { id: '77c3b2f6-93c0-405a-886a-c23959767805', reference_id: exp408, entry_number: 'JE2612-0013', source_module: 'expense_payment', entry_date: '2026-12-01', posted_at: '2026-12-04 05:00:38.501163+00', is_posted: true, is_reversed: false, is_cancelled: false },
    // Reversed journal must NOT satisfy primary journal check
    { id: 'rev-1', reference_id: expUnposted, entry_number: 'JE2612-9999', source_module: 'expenses', entry_date: '2026-12-01', posted_at: '2026-12-01 10:00:00+00', is_posted: true, is_reversed: true, is_cancelled: false },
  ];

  const map = buildExpenseJournalLookupMap(
    [exp179, exp180, exp334, exp335, exp393, exp405, exp408, expUnposted],
    journals
  );

  // EXP/26/179 & EXP/26/180: posting_date is 2026-08-27 (posted_at), NOT 2026-08-13 (entry_date)
  assert.equal(map.get(exp179).journal_reference, 'JE2608-0166');
  assert.equal(map.get(exp179).posting_date, '2026-08-27');
  assert.equal(map.get(exp179).journal_date, '2026-08-13');

  assert.equal(map.get(exp180).journal_reference, 'JE2608-0167');
  assert.equal(map.get(exp180).posting_date, '2026-08-27');
  assert.equal(map.get(exp180).journal_date, '2026-08-13');

  // EXP/26/334, 335, 393: primary + payment journals populated
  assert.equal(map.get(exp334).journal_reference, 'JE2609-0534');
  assert.equal(map.get(exp334).posting_date, '2026-11-02');
  assert.deepEqual(map.get(exp334).payment_journals.map((p) => p.entry_number), ['JE2611-0415']);

  assert.equal(map.get(exp335).journal_reference, 'JE2610-0243');
  assert.equal(map.get(exp335).posting_date, '2026-11-02');
  assert.deepEqual(map.get(exp335).payment_journals.map((p) => p.entry_number), ['JE2611-0416']);

  assert.equal(map.get(exp393).journal_reference, 'JE2611-0505');
  assert.equal(map.get(exp393).posting_date, '2026-11-26');
  assert.deepEqual(map.get(exp393).payment_journals.map((p) => p.entry_number), ['JE2611-0540']);

  // EXP/26/405 (Nia): primary JE2611-0559 + BOTH payment journals retained
  assert.equal(map.get(exp405).journal_reference, 'JE2611-0559');
  assert.equal(map.get(exp405).posting_date, '2026-11-30');
  assert.deepEqual(map.get(exp405).payment_journals.map((p) => p.entry_number), ['JE2612-0015', 'JE2612-0016']);

  // EXP/26/408 (Tiara): primary JE2611-0564 + payment JE2612-0013
  assert.equal(map.get(exp408).journal_reference, 'JE2611-0564');
  assert.equal(map.get(exp408).posting_date, '2026-11-30');
  assert.deepEqual(map.get(exp408).payment_journals.map((p) => p.entry_number), ['JE2612-0013']);

  // Genuine missing/reversed primary journal still flagged (journal_id = null, Not posted)
  assert.equal(map.get(expUnposted).journal_id, null);
  assert.equal(map.get(expUnposted).journal_status, 'Not posted');
});

test('PphRegisterPanel wires resolveAllExpenseJournals for allocationLines and renders payment_journals', () => {
  const panelSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/finance/tax/PphRegisterPanel.tsx'), 'utf8');
  assert.match(panelSrc, /resolveAllExpenseJournals\(/);
  assert.match(panelSrc, /\.\.\.journalFields\(r\.id\)/);
  assert.match(panelSrc, /l\.payment_journals && l\.payment_journals\.length > 0/);
});
