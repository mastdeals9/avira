/**
 * Pure Excel-grade grid helpers for CustomerDatabaseExcel.
 *
 * Guarantees:
 * - Zero database side effects.
 * - Preserves leading zeros, +62 phone numbers, and email strings verbatim.
 * - Never permits overwriting protected/computed columns.
 * - Provides atomic undo/redo batches (so internal cut+paste reverts as 1 step).
 * - Maintains stable row order by customer ID across edits.
 */

export const EDITABLE_CUSTOMER_FIELDS = new Set<string>([
  'company_name',
  'customer_type',
  'city',
  'contact_person',
  'designation',
  'email',
  'mobile',
  'landline',
  'phone',
  'notes',
  'country',
  'address',
  'website',
]);

export const PROTECTED_CUSTOMER_FIELDS = new Set<string>([
  'id',
  'status',
  'is_active',
  'assigned_sales',
  'assigned_sales_ids',
  'created_at',
  'created_by',
  'created_by_name',
  'updated_at',
  'updated_by',
  'updated_by_name',
  'actions',
]);

export interface CellCoord {
  rowIndex: number;
  colIndex: number;
}

export interface CellRange {
  start: CellCoord;
  end: CellCoord;
}

export interface CellPatch {
  rowId: string;
  field: string;
  prevValue: string | null;
  nextValue: string | null;
}

export interface UndoEntry {
  label: string;
  patches: CellPatch[];
}

export function isFieldEditable(field: string): boolean {
  return EDITABLE_CUSTOMER_FIELDS.has(field) && !PROTECTED_CUSTOMER_FIELDS.has(field);
}

export function normalizeCellRange(range: CellRange): {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
} {
  return {
    minRow: Math.min(range.start.rowIndex, range.end.rowIndex),
    maxRow: Math.max(range.start.rowIndex, range.end.rowIndex),
    minCol: Math.min(range.start.colIndex, range.end.colIndex),
    maxCol: Math.max(range.start.colIndex, range.end.colIndex),
  };
}

/**
 * Parses Excel/Google Sheets TSV clipboard text into a 2D matrix of strings.
 * Preserves leading zeros, "+62..." phone numbers, and quoted multiline values.
 */
export function parseTsvClipboard(text: string): string[][] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === '\t') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  // Strip a single trailing empty row produced by Excel trailing newline
  if (rows.length > 1 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop();
  }
  return rows;
}

/**
 * Serializes a 2D matrix of strings into Excel-compatible TSV.
 */
export function formatTsvClipboard(matrix: Array<Array<string | null | undefined>>): string {
  return matrix
    .map((row) =>
      row
        .map((val) => {
          const s = val == null ? '' : String(val);
          if (s.includes('\t') || s.includes('\n') || s.includes('"')) {
            return `"${s.replace(/"/g, '""')}"`;
          }
          return s;
        })
        .join('\t'),
    )
    .join('\n');
}

/**
 * Computes atomic cell patches for a multi-cell TSV paste starting at `anchor`.
 * Skips protected columns and counts destructive overwrites (replacing non-empty values).
 */
export function computeBulkPastePatches<T extends { id: string }>(params: {
  rows: T[];
  colKeys: string[];
  anchor: CellCoord;
  matrix: string[][];
  getValue: (row: T, field: string) => string | null;
}): {
  patches: CellPatch[];
  overwrittenCount: number;
  skippedProtectedCount: number;
} {
  const { rows, colKeys, anchor, matrix, getValue } = params;
  const patches: CellPatch[] = [];
  let overwrittenCount = 0;
  let skippedProtectedCount = 0;

  for (let rOff = 0; rOff < matrix.length; rOff++) {
    const targetRowIdx = anchor.rowIndex + rOff;
    if (targetRowIdx < 0 || targetRowIdx >= rows.length) continue;
    const row = rows[targetRowIdx];
    const srcRow = matrix[rOff];

    for (let cOff = 0; cOff < srcRow.length; cOff++) {
      const targetColIdx = anchor.colIndex + cOff;
      if (targetColIdx < 0 || targetColIdx >= colKeys.length) continue;
      const field = colKeys[targetColIdx];
      if (!isFieldEditable(field)) {
        skippedProtectedCount++;
        continue;
      }
      const rawNext = srcRow[cOff];
      const nextValue = rawNext === '' ? null : rawNext;
      const prevValue = getValue(row, field);
      if ((prevValue ?? null) === (nextValue ?? null)) continue;
      if (prevValue !== null && prevValue !== '' && prevValue !== nextValue) {
        overwrittenCount++;
      }
      patches.push({
        rowId: row.id,
        field,
        prevValue: prevValue ?? null,
        nextValue,
      });
    }
  }

  return { patches, overwrittenCount, skippedProtectedCount };
}

/**
 * Groups cell patches by customer rowId so conflicting updates (like internal
 * cut from contact_person + paste into mobile on the same customer) execute
 * as ONE atomic database update payload.
 */
export function groupPatchesByRowId(patches: CellPatch[]): Map<string, Record<string, string | null>> {
  const grouped = new Map<string, Record<string, string | null>>();
  for (const p of patches) {
    if (!isFieldEditable(p.field)) continue;
    let obj = grouped.get(p.rowId);
    if (!obj) {
      obj = {};
      grouped.set(p.rowId, obj);
    }
    obj[p.field] = p.nextValue;
  }
  return grouped;
}

/**
 * Bounded undo/redo stack for atomic grid edits.
 */
export class UndoRedoStack {
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 100) {
    this.maxSize = maxSize;
  }

  push(entry: UndoEntry): void {
    if (!entry.patches.length) return;
    this.undoStack.push(entry);
    if (this.undoStack.length > this.maxSize) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo(): UndoEntry | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push(entry);
    return {
      label: entry.label,
      patches: entry.patches.map((p) => ({
        rowId: p.rowId,
        field: p.field,
        prevValue: p.nextValue,
        nextValue: p.prevValue,
      })),
    };
  }

  redo(): UndoEntry | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push(entry);
    return entry;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}

/**
 * Computes visible slice indices for variable-row-height virtualization.
 */
export function computeVirtualWindow(params: {
  rowCount: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  getRowHeight: (index: number) => number;
}): {
  startIndex: number;
  endIndex: number;
  topPadding: number;
  bottomPadding: number;
  totalHeight: number;
} {
  const { rowCount, scrollTop, viewportHeight, overscan = 10, getRowHeight } = params;
  if (rowCount === 0) {
    return { startIndex: 0, endIndex: -1, topPadding: 0, bottomPadding: 0, totalHeight: 0 };
  }

  const offsets = new Float64Array(rowCount + 1);
  for (let i = 0; i < rowCount; i++) {
    offsets[i + 1] = offsets[i] + getRowHeight(i);
  }
  const totalHeight = offsets[rowCount];

  // Binary search first row overlapping scrollTop
  let lo = 0;
  let hi = rowCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= scrollTop) lo = mid + 1;
    else hi = mid;
  }
  const rawStart = lo;

  const endEdge = scrollTop + Math.max(viewportHeight, 100);
  let rawEnd = rawStart;
  while (rawEnd < rowCount - 1 && offsets[rawEnd + 1] < endEdge) {
    rawEnd++;
  }

  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(rowCount - 1, rawEnd + overscan);
  const topPadding = offsets[startIndex];
  const bottomPadding = Math.max(0, totalHeight - offsets[endIndex + 1]);

  return { startIndex, endIndex, topPadding, bottomPadding, totalHeight };
}

export interface PendingCutSnapshot {
  tsv: string;
  cells: Array<{
    rOff: number;
    cOff: number;
    rowId: string;
    field: string;
    prevValue: string;
  }>;
}

/**
 * Resolves a safe internal cut+paste plan.
 *
 * Guarantees:
 * - Only consumes pendingCut when `pastedText` matches `pendingCut.tsv` verbatim
 *   (external clipboard replacement cancels cut and never clears sources).
 * - Never clears a source cell if its corresponding destination is protected,
 *   out-of-bounds, or skipped.
 * - Same-cell paste is a no-op (never clears or overwrites itself).
 * - Separates same-row atomic moves from cross-row moves so callers can persist
 *   all destination writes BEFORE clearing any cross-row source cells.
 */
export function resolveSafeCutPastePlan<T extends { id: string }>(params: {
  rows: T[];
  colKeys: string[];
  anchor: CellCoord;
  pastedText: string;
  pendingCut: PendingCutSnapshot | null;
  getValue: (row: T, field: string) => string | null;
}): {
  cutConsumed: boolean;
  destinationPatches: CellPatch[];
  sourceClearPatches: CellPatch[];
  crossRowMove: boolean;
  overwrittenCount: number;
  skippedProtectedCount: number;
  outOfBoundsCount: number;
} {
  const { rows, colKeys, anchor, pastedText, pendingCut, getValue } = params;
  const matrix = parseTsvClipboard(pastedText);
  if (!matrix.length) {
    return {
      cutConsumed: false,
      destinationPatches: [],
      sourceClearPatches: [],
      crossRowMove: false,
      overwrittenCount: 0,
      skippedProtectedCount: 0,
      outOfBoundsCount: 0,
    };
  }

  const normalizeNl = (s: string) => s.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n$/, '');
  const cutMatchesClipboard =
    pendingCut !== null && normalizeNl(pendingCut.tsv) === normalizeNl(pastedText);

  const destinationPatches: CellPatch[] = [];
  const sourceClearPatches: CellPatch[] = [];
  const destinationKeys = new Set<string>();
  const destinationRowIds = new Set<string>();
  let overwrittenCount = 0;
  let skippedProtectedCount = 0;
  let outOfBoundsCount = 0;

  // Map validated destinations by (rOff, cOff)
  const validDestByOffset = new Map<string, { rowId: string; field: string }>();

  for (let rOff = 0; rOff < matrix.length; rOff++) {
    const targetRowIdx = anchor.rowIndex + rOff;
    if (targetRowIdx < 0 || targetRowIdx >= rows.length) {
      outOfBoundsCount += matrix[rOff].length;
      continue;
    }
    const row = rows[targetRowIdx];
    const srcRow = matrix[rOff];

    for (let cOff = 0; cOff < srcRow.length; cOff++) {
      const targetColIdx = anchor.colIndex + cOff;
      if (targetColIdx < 0 || targetColIdx >= colKeys.length) {
        outOfBoundsCount++;
        continue;
      }
      const field = colKeys[targetColIdx];
      if (!isFieldEditable(field)) {
        skippedProtectedCount++;
        continue;
      }
      const rawNext = srcRow[cOff];
      const nextValue = rawNext === '' ? null : rawNext;
      const prevValue = getValue(row, field);
      const cellKey = `${row.id}::${field}`;
      validDestByOffset.set(`${rOff}::${cOff}`, { rowId: row.id, field });
      destinationKeys.add(cellKey);
      destinationRowIds.add(row.id);

      if ((prevValue ?? null) === (nextValue ?? null)) continue;
      if (prevValue !== null && prevValue !== '' && prevValue !== nextValue) {
        overwrittenCount++;
      }
      destinationPatches.push({
        rowId: row.id,
        field,
        prevValue: prevValue ?? null,
        nextValue,
      });
    }
  }

  let crossRowMove = false;
  if (cutMatchesClipboard && pendingCut) {
    for (const src of pendingCut.cells) {
      const dest = validDestByOffset.get(`${src.rOff}::${src.cOff}`);
      // NEVER clear source if destination was protected, skipped, or out-of-bounds
      if (!dest) continue;
      // Same-cell paste: never clear itself!
      if (dest.rowId === src.rowId && dest.field === src.field) continue;
      // Skip if another destination write already targets this exact cell
      if (destinationKeys.has(`${src.rowId}::${src.field}`)) continue;
      if (dest.rowId !== src.rowId) crossRowMove = true;
      sourceClearPatches.push({
        rowId: src.rowId,
        field: src.field,
        prevValue: src.prevValue,
        nextValue: null,
      });
    }
  }

  return {
    cutConsumed: cutMatchesClipboard,
    destinationPatches,
    sourceClearPatches,
    crossRowMove,
    overwrittenCount,
    skippedProtectedCount,
    outOfBoundsCount,
  };
}

/**
 * Preserves stable row order by customer ID across ordinary edits.
 * Rows not yet in `orderIds` (newly added rows) are placed at the start (or end).
 */
export function orderRowsByStableIds<T extends { id: string }>(
  rows: T[],
  orderIds: string[],
): T[] {
  if (!orderIds.length) return rows;
  const byId = new Map<string, T>();
  for (const r of rows) byId.set(r.id, r);
  const seen = new Set<string>();
  const ordered: T[] = [];

  for (const id of orderIds) {
    const r = byId.get(id);
    if (r) {
      ordered.push(r);
      seen.add(id);
    }
  }
  // Prepend/append any newly added rows not in snapshot
  const extras: T[] = [];
  for (const r of rows) {
    if (!seen.has(r.id)) extras.push(r);
  }
  return extras.length ? [...extras, ...ordered] : ordered;
}
