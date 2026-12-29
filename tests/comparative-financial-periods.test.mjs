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

const { resolveComparativeRange, computeVariance, formatVariancePct } = await loadTsModule(
  new URL('../src/utils/comparativeFinancialPeriods.ts', import.meta.url),
);

test('none mode returns null', () => {
  assert.equal(resolveComparativeRange('2026-03-01', '2026-03-31', 'none'), null);
});

test('prev_period returns equal preceding day span without UTC shift', () => {
  const res = resolveComparativeRange('2026-03-01', '2026-03-31', 'prev_period');
  assert.equal(res.startDate, '2026-01-29');
  assert.equal(res.endDate, '2026-02-28');
});

test('prev_year shifts both dates back one year', () => {
  const res = resolveComparativeRange('2026-01-01', '2026-12-31', 'prev_year');
  assert.equal(res.startDate, '2025-01-01');
  assert.equal(res.endDate, '2025-12-31');
});

test('ytd starts on Jan 1 of endDate year', () => {
  const res = resolveComparativeRange('2026-10-01', '2026-12-31', 'ytd');
  assert.equal(res.startDate, '2026-01-01');
  assert.equal(res.endDate, '2026-12-31');
});

test('computeVariance handles positive, negative, and zero comparative base safely', () => {
  const up = computeVariance(1200, 1000);
  assert.equal(up.abs, 200);
  assert.equal(formatVariancePct(up.pct), '+20.0%');

  const down = computeVariance(800, 1000);
  assert.equal(down.abs, -200);
  assert.equal(formatVariancePct(down.pct), '-20.0%');

  const zero = computeVariance(500, 0);
  assert.equal(zero.abs, 500);
  assert.equal(zero.pct, null);
  assert.equal(formatVariancePct(zero.pct), '—');
});
