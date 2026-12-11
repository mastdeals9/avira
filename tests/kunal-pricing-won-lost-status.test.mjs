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
  fn(require, mod, mod.exports);
  return mod.exports;
}

const {
  resolvePricingRowStatus,
  isCompletedOrTerminalPricingStatus,
  isTerminalPricingStatus,
} = loadTsModule('src/utils/pricingWorksheetStatus.ts');

function computeCounts(rows) {
  const c = { needsAction: 0, priceReceived: 0, readyToQuote: 0, waitingSupplier: 0, completed: 0, total: rows.length };
  for (const r of rows) {
    if (isCompletedOrTerminalPricingStatus(r.status)) c.completed++;
    else if (r.status === 'Waiting Supplier') c.waitingSupplier++;
    else if (r.status === 'Price Received') { c.priceReceived++; c.needsAction++; }
    else if (r.status === 'Ready to Quote') { c.readyToQuote++; c.needsAction++; }
    else if (r.status === 'Needs Review') c.needsAction++;
  }
  return c;
}

function filterRows(rows, statusFilter) {
  return rows.filter((r) => {
    if (statusFilter === 'Needs Action') {
      if (r.rowClassification === 'no_action' || r.status === 'Archived') return false;
      return r.status === 'Needs Review' || r.status === 'Price Received' || r.status === 'Ready to Quote';
    }
    if (statusFilter === 'Completed') {
      return isCompletedOrTerminalPricingStatus(r.status);
    }
    if (statusFilter !== 'all') return r.status === statusFilter;
    return true;
  });
}

test('1. INQ-26-0151: pipeline_status=won + quote_status=sent + kunal_price_status=pending -> Won, not Needs Review', () => {
  const res = resolvePricingRowStatus({
    pipeline_status: 'won',
    status: 'price_quoted',
    quote_status: 'sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: 56,
    sourcePrice: 40,
  });
  assert.equal(res.status, 'Won');
  assert.equal(res.actionReason, null);
});

test('2. Pipeline lost -> Lost, not Needs Review', () => {
  const res = resolvePricingRowStatus({
    pipeline_status: 'lost',
    status: 'lost',
    quote_status: 'sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: 56,
    sourcePrice: 40,
  });
  assert.equal(res.status, 'Lost');
  assert.equal(res.actionReason, null);
});

test('3 & 4. Won/Lost excluded from Need Action Now, Waiting Supplier, Ready to Quote; included in Completed and All', () => {
  const rows = [
    { id: 'won-1', status: 'Won', rowClassification: 'standard_inquiry' },
    { id: 'lost-1', status: 'Lost', rowClassification: 'standard_inquiry' },
    { id: 'comp-1', status: 'Completed', rowClassification: 'standard_inquiry' },
    { id: 'rev-1', status: 'Needs Review', rowClassification: 'standard_inquiry' },
    { id: 'ready-1', status: 'Ready to Quote', rowClassification: 'standard_inquiry' },
    { id: 'wait-1', status: 'Waiting Supplier', rowClassification: 'standard_inquiry' },
  ];

  const counts = computeCounts(rows);
  assert.equal(counts.completed, 3);
  assert.equal(counts.needsAction, 2);
  assert.equal(counts.waitingSupplier, 1);
  assert.equal(counts.readyToQuote, 1);
  assert.equal(counts.total, 6);

  assert.deepEqual(filterRows(rows, 'Needs Action').map((r) => r.id), ['rev-1', 'ready-1']);
  assert.deepEqual(filterRows(rows, 'Waiting Supplier').map((r) => r.id), ['wait-1']);
  assert.deepEqual(filterRows(rows, 'Ready to Quote').map((r) => r.id), ['ready-1']);
  assert.deepEqual(filterRows(rows, 'Completed').map((r) => r.id), ['won-1', 'lost-1', 'comp-1']);
  assert.deepEqual(filterRows(rows, 'all').map((r) => r.id), ['won-1', 'lost-1', 'comp-1', 'rev-1', 'ready-1', 'wait-1']);
});

test('5 & 6. Open inquiry with uncommitted draft shows Needs Review; Ready to Quote and Waiting Supplier unchanged', () => {
  const draftRes = resolvePricingRowStatus({
    pipeline_status: 'new',
    status: 'new',
    quote_status: 'not_sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: 56,
    sourcePrice: 40,
  });
  assert.equal(draftRes.status, 'Needs Review');

  const readyRes = resolvePricingRowStatus({
    pipeline_status: 'new',
    status: 'new',
    quote_status: 'not_sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: null,
    sourcePrice: 40,
  });
  assert.equal(readyRes.status, 'Ready to Quote');

  const waitRes = resolvePricingRowStatus({
    pipeline_status: 'new',
    status: 'new',
    quote_status: 'not_sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: null,
    sourcePrice: null,
  });
  assert.equal(waitRes.status, 'Waiting Supplier');
});

test('7. Multi-product sibling items retain individual Won/Lost/open states and PricingWorksheet guards transitions', () => {
  const wonProduct = resolvePricingRowStatus({
    pipeline_status: 'won',
    status: 'price_quoted',
    quote_status: 'sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: 56,
    sourcePrice: 40,
  });
  const openSibling = resolvePricingRowStatus({
    pipeline_status: 'new',
    status: 'new',
    quote_status: 'not_sent',
    kunal_price_status: 'pending',
    isParentQuoteCommitted: false,
    actualQuotedPrice: null,
    sourcePrice: 25,
  });
  assert.equal(wonProduct.status, 'Won');
  assert.equal(openSibling.status, 'Ready to Quote');

  const src = fs.readFileSync('src/pages/PricingWorksheet.tsx', 'utf8');
  assert.equal(src.includes('pipeline_status, status, price_quoted, quote_sent_at, price_ready'), true);
  assert.equal(src.includes('resolvePricingRowStatus'), true);
  assert.equal(src.includes('isCompletedOrTerminalPricingStatus(targetRow.status)'), true);
  assert.equal(src.includes('isTerminalPricingStatus(row.status)'), true);
  assert.equal(isTerminalPricingStatus('Won'), true);
  assert.equal(isTerminalPricingStatus('Lost'), true);
  assert.equal(isTerminalPricingStatus('Completed'), false);
});
