import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UndoRedoStack,
  computeBulkPastePatches,
  computeVirtualWindow,
  formatTsvClipboard,
  groupPatchesByRowId,
  isFieldEditable,
  orderRowsByStableIds,
  parseTsvClipboard,
  resolveSafeCutPastePlan,
} from '../src/utils/customerExcelGrid.ts';

test('TSV clipboard preserves leading zeros, +62 phone numbers, emails, and quotes', () => {
  const input = 'PT Alpha\t+6281234567890\t0215551234\t"buyer@alpha.co.id"\r\nPT Beta\t08111222333\t\t"a\tb@beta.id"\r\n';
  const matrix = parseTsvClipboard(input);
  assert.equal(matrix.length, 2);
  assert.deepEqual(matrix[0], ['PT Alpha', '+6281234567890', '0215551234', 'buyer@alpha.co.id']);
  assert.deepEqual(matrix[1], ['PT Beta', '08111222333', '', 'a\tb@beta.id']);

  const roundTrip = parseTsvClipboard(formatTsvClipboard(matrix));
  assert.deepEqual(roundTrip, matrix);
});

test('internal cut from Contact Person to Mobile groups atomically per customer ID', () => {
  const patches = [
    { rowId: 'cust-1', field: 'contact_person', prevValue: '+6281200001111', nextValue: null },
    { rowId: 'cust-1', field: 'mobile', prevValue: null, nextValue: '+6281200001111' },
  ];
  const grouped = groupPatchesByRowId(patches);
  assert.equal(grouped.size, 1);
  assert.deepEqual(grouped.get('cust-1'), {
    contact_person: null,
    mobile: '+6281200001111',
  });

  const stack = new UndoRedoStack();
  stack.push({ label: 'Cut+Paste', patches });
  const undone = stack.undo();
  assert.equal(undone?.patches.length, 2);
  assert.deepEqual(groupPatchesByRowId(undone.patches).get('cust-1'), {
    contact_person: '+6281200001111',
    mobile: null,
  });
  const redone = stack.redo();
  assert.deepEqual(groupPatchesByRowId(redone.patches).get('cust-1'), {
    contact_person: null,
    mobile: '+6281200001111',
  });
});

test('bulk paste skips protected columns and counts destructive overwrites', () => {
  const rows = [
    { id: 'c1', company_name: 'PT One', updated_at: '2026-01-01', mobile: '+62811' },
    { id: 'c2', company_name: 'PT Two', updated_at: '2026-01-02', mobile: null },
  ];
  const res = computeBulkPastePatches({
    rows,
    colKeys: ['company_name', 'updated_at', 'mobile'],
    anchor: { rowIndex: 0, colIndex: 0 },
    matrix: [
      ['PT One Updated', '2099-01-01', '+62822'],
      ['PT Two', '2099-01-02', '+62833'],
    ],
    getValue: (r, f) => r[f] ?? null,
  });
  assert.equal(isFieldEditable('updated_at'), false);
  assert.equal(res.skippedProtectedCount, 2);
  assert.equal(res.overwrittenCount, 2); // PT One + +62811
  assert.equal(res.patches.length, 3);
});

test('stable row ordering preserves IDs during edits and never jumps updated rows', () => {
  const initialOrder = ['c1', 'c2', 'c3'];
  const editedRows = [
    { id: 'c3', updated_at: '2027-01-01' },
    { id: 'c1', updated_at: '2026-01-01' },
    { id: 'c2', updated_at: '2026-01-02' },
  ];
  const ordered = orderRowsByStableIds(editedRows, initialOrder);
  assert.deepEqual(ordered.map((r) => r.id), ['c1', 'c2', 'c3']);
});

test('virtualizer scales cleanly for 500, 2,000, and 10,000 rows including expanded rows', () => {
  for (const n of [500, 2000, 10000]) {
    const t0 = performance.now();
    const win = computeVirtualWindow({
      rowCount: n,
      scrollTop: (n * 32) / 2,
      viewportHeight: 640,
      overscan: 10,
      getRowHeight: (i) => (i % 25 === 0 ? 152 : 32),
    });
    const elapsed = performance.now() - t0;
    assert.ok(win.endIndex - win.startIndex <= 45, `rendered too many rows for ${n}: ${win.endIndex - win.startIndex}`);
    assert.ok(elapsed < 10, `virtual window too slow for ${n}: ${elapsed}ms`);
    assert.ok(win.topPadding > 0 && win.bottomPadding > 0);
  }
});

test('100-row TSV paste generates accurate patches quickly', () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    id: `c-${i}`,
    company_name: `Company ${i}`,
    city: 'Jakarta',
    mobile: null,
  }));
  const matrix = Array.from({ length: 100 }, (_, i) => [`Jakarta ${i}`, `+62812${String(i).padStart(7, '0')}`]);
  const t0 = performance.now();
  const res = computeBulkPastePatches({
    rows,
    colKeys: ['company_name', 'city', 'mobile'],
    anchor: { rowIndex: 10, colIndex: 1 },
    matrix,
    getValue: (r, f) => r[f] ?? null,
  });
  const elapsed = performance.now() - t0;
  assert.equal(res.patches.length, 200);
  assert.equal(res.overwrittenCount, 100);
  assert.ok(elapsed < 25, `100-row paste calc too slow: ${elapsed}ms`);
});

test('safe cut/paste NEVER clears source on clipboard replacement, protected dest, out-of-bounds, or same-cell', () => {
  const rows = [
    { id: 'r1', company_name: 'PT One', contact_person: '+6281200001111', mobile: null, updated_at: '2026-01-01' },
    { id: 'r2', company_name: 'PT Two', contact_person: 'Buyer', mobile: null, updated_at: '2026-01-02' },
  ];
  const colKeys = ['company_name', 'contact_person', 'mobile', 'updated_at'];
  const getValue = (r, f) => r[f] ?? null;

  const pendingCut = {
    tsv: '+6281200001111',
    cells: [{ rOff: 0, cOff: 0, rowId: 'r1', field: 'contact_person', prevValue: '+6281200001111' }],
  };

  // 1. Clipboard replaced externally -> do NOT clear source
  const replaced = resolveSafeCutPastePlan({
    rows, colKeys, anchor: { rowIndex: 0, colIndex: 2 },
    pastedText: 'OTHER_VALUE', pendingCut, getValue,
  });
  assert.equal(replaced.cutConsumed, false);
  assert.equal(replaced.sourceClearPatches.length, 0);
  assert.equal(replaced.destinationPatches[0].nextValue, 'OTHER_VALUE');

  // 2. Destination is protected column (updated_at) -> do NOT clear source
  const prot = resolveSafeCutPastePlan({
    rows, colKeys, anchor: { rowIndex: 0, colIndex: 3 },
    pastedText: '+6281200001111', pendingCut, getValue,
  });
  assert.equal(prot.skippedProtectedCount, 1);
  assert.equal(prot.destinationPatches.length, 0);
  assert.equal(prot.sourceClearPatches.length, 0);

  // 3. Destination is out-of-bounds -> do NOT clear source
  const oob = resolveSafeCutPastePlan({
    rows, colKeys, anchor: { rowIndex: 5, colIndex: 2 },
    pastedText: '+6281200001111', pendingCut, getValue,
  });
  assert.equal(oob.outOfBoundsCount, 1);
  assert.equal(oob.sourceClearPatches.length, 0);

  // 4. Same-cell paste -> no-op, never clear itself
  const same = resolveSafeCutPastePlan({
    rows, colKeys, anchor: { rowIndex: 0, colIndex: 1 },
    pastedText: '+6281200001111', pendingCut, getValue,
  });
  assert.equal(same.destinationPatches.length, 0);
  assert.equal(same.sourceClearPatches.length, 0);

  // 5. Same-row move (Contact Person -> Mobile) -> atomic, crossRowMove = false
  const sameRow = resolveSafeCutPastePlan({
    rows, colKeys, anchor: { rowIndex: 0, colIndex: 2 },
    pastedText: '+6281200001111', pendingCut, getValue,
  });
  assert.equal(sameRow.cutConsumed, true);
  assert.equal(sameRow.crossRowMove, false);
  assert.equal(sameRow.destinationPatches.length, 1);
  assert.equal(sameRow.sourceClearPatches.length, 1);

  // 6. Cross-row move (r1 Contact Person -> r2 Mobile) -> crossRowMove = true (two-phase save)
  const crossRow = resolveSafeCutPastePlan({
    rows, colKeys, anchor: { rowIndex: 1, colIndex: 2 },
    pastedText: '+6281200001111', pendingCut, getValue,
  });
  assert.equal(crossRow.cutConsumed, true);
  assert.equal(crossRow.crossRowMove, true);
  assert.equal(crossRow.destinationPatches[0].rowId, 'r2');
  assert.equal(crossRow.sourceClearPatches[0].rowId, 'r1');
});
