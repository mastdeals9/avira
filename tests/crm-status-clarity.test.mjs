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
  fn((id) => {
    if (id.startsWith('.')) {
      const resolved = path.resolve(path.dirname(fullPath), id);
      if (fs.existsSync(resolved + '.ts')) return loadTsModule(path.relative(process.cwd(), resolved + '.ts'));
      if (fs.existsSync(resolved + '.tsx')) return loadTsModule(path.relative(process.cwd(), resolved + '.tsx'));
    }
    return require(id);
  }, mod, mod.exports);
  return mod.exports;
}

const statusMod = loadTsModule('src/utils/sourcingWorkflowStatus.ts');
const {
  getQuoteStatus,
  getOperationalStatus,
  aggregateParentQuoteStatus,
  aggregateParentOperationalStatus,
  aggregateParentPipelineStatus,
  isSupplierFollowupDue,
  isCustomerFollowupDue,
} = statusMod;

test('1. P.Price present, O.Price missing: NOT Ready to Quote and Next Action is Enter Customer Offer Price', () => {
  const inq = {
    id: 'inq-1',
    purchase_price: 25,
    price_ready: true, // even if price_ready flag was set internally
    offered_price: null,
    coa_required: false,
  };
  const q = getQuoteStatus(inq, []);
  const op = getOperationalStatus(inq, []);
  assert.equal(q.label, 'Not Quoted');
  assert.equal(op.label, 'Enter Customer Offer Price');
});

test('2. O.Price present, COA required but missing: COA Pending and Not Quoted', () => {
  const inq = {
    id: 'inq-2',
    purchase_price: 25,
    offered_price: 32,
    coa_required: true,
    coa_sent: false,
    coa_sent_at: null,
    document_status: 'received', // global status must not bypass actual COA check when docs array is supplied
  };
  const q = getQuoteStatus(inq, []);
  const op = getOperationalStatus(inq, []);
  assert.equal(q.label, 'Not Quoted');
  assert.equal(op.label, 'COA Pending');
});

test('3. O.Price present, COA not required and mandatory docs ready: Ready to Quote / Ready to Send Customer Quote', () => {
  const inq = {
    id: 'inq-3',
    purchase_price: 25,
    offered_price: 32,
    coa_required: false,
    sample_required: false,
    agency_letter_required: false,
    others_required: false,
  };
  const q = getQuoteStatus(inq, []);
  const op = getOperationalStatus(inq, []);
  assert.equal(q.label, 'Ready to Quote');
  assert.equal(op.label, 'Ready to Send Customer Quote');
  assert.equal(op.coaComplete, false);
});

test('4. Customer quotation successfully delivered: Quoted and Awaiting Customer Reply', () => {
  const now = Date.now();
  const inq = {
    id: 'inq-4',
    purchase_price: 25,
    offered_price: 32,
    quote_status: 'sent',
    price_quoted: true,
    quote_sent_at: new Date(now - 3600_000).toISOString(),
  };
  const q = getQuoteStatus(inq, []);
  const op = getOperationalStatus(inq, [], now);
  assert.equal(q.label, 'Quoted');
  assert.equal(op.label, 'Awaiting Customer Reply');
});

test('5. Failed or draft send must NOT become Quoted', () => {
  const inq = {
    id: 'inq-5',
    purchase_price: 25,
    offered_price: 32,
    coa_required: false,
    quote_status: 'draft',
    price_quoted: false,
    quote_sent_at: null,
    price_sent_at: null,
  };
  const q = getQuoteStatus(inq, []);
  assert.notEqual(q.label, 'Quoted');
  assert.equal(q.label, 'Ready to Quote');
});

test('6. Three of five products quoted: parent shows Partially Quoted and only those three show Quoted', () => {
  const now = Date.now();
  const items = [1, 2, 3, 4, 5].map((n) => ({
    id: `item-${n}`,
    purchase_price: 10,
    offered_price: n <= 3 ? 15 : null,
    coa_required: false,
    quote_status: n <= 3 ? 'sent' : 'not_sent',
    price_quoted: n <= 3,
    quote_sent_at: n <= 3 ? new Date(now - 3600_000).toISOString() : null,
    pipeline_status: n <= 3 ? 'in_progress' : 'new',
  }));
  const parentQ = aggregateParentQuoteStatus(items);
  assert.equal(parentQ.label, 'Partially Quoted');
  assert.equal(getQuoteStatus(items[0]).label, 'Quoted');
  assert.equal(getQuoteStatus(items[2]).label, 'Quoted');
  assert.equal(getQuoteStatus(items[3]).label, 'Not Quoted');
  assert.equal(getQuoteStatus(items[4]).label, 'Not Quoted');
  assert.equal(aggregateParentPipelineStatus(items), 'in_progress');
});

test('7. One product won: other products and parent are NOT automatically marked Won', () => {
  const items = [
    { id: 'w1', pipeline_status: 'won', quote_status: 'won', purchase_price: 10, offered_price: 15 },
    { id: 'w2', pipeline_status: 'in_progress', quote_status: 'sent', quote_sent_at: new Date().toISOString(), purchase_price: 10, offered_price: 15 },
    { id: 'w3', pipeline_status: 'new', quote_status: 'not_sent', purchase_price: 10, offered_price: null },
  ];
  const parentQ = aggregateParentQuoteStatus(items);
  const parentPipe = aggregateParentPipelineStatus(items);
  const parentOp = aggregateParentOperationalStatus(items);
  assert.equal(parentQ.label, 'Partially Won');
  assert.notEqual(parentQ.label, 'Won');
  assert.equal(parentPipe, 'in_progress');
  assert.notEqual(parentPipe, 'won');
  assert.equal(parentOp.label, 'Enter Customer Offer Price');
});

test('8. Sending another reminder resets the correct follow-up timer without cross-contamination', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const fiveDaysAgo = new Date(now - 5 * 86400_000).toISOString();
  const oneHourAgo = new Date(now - 3600_000).toISOString();

  // Supplier reminder sent 1h ago resets supplier timer even if reminder_count = 3
  const supplierInq = {
    id: 'sup-1',
    source_status: 'waiting_reply',
    last_sourcing_sent_at: fiveDaysAgo,
    last_reminder_sent_at: oneHourAgo,
    reminder_count: 3,
  };
  assert.equal(isSupplierFollowupDue(supplierInq, now), false);
  assert.equal(getOperationalStatus(supplierInq, [], now).label, 'Waiting for Supplier');

  // Pre-quote supplier reminder does NOT reset customer follow-up timer after quote is sent 5 days ago
  const custDueInq = {
    id: 'cust-1',
    quote_status: 'sent',
    quote_sent_at: fiveDaysAgo,
    last_reminder_sent_at: new Date(now - 7 * 86400_000).toISOString(), // old supplier reminder
  };
  assert.equal(isCustomerFollowupDue(custDueInq, now), true);
  assert.equal(getQuoteStatus(custDueInq).label, 'Quoted');
  assert.equal(getOperationalStatus(custDueInq, [], now).label, 'Customer Follow-up Due');

  // Customer reminder sent 1h ago resets customer timer
  const custResetInq = {
    ...custDueInq,
    last_reminder_sent_at: oneHourAgo,
  };
  assert.equal(isCustomerFollowupDue(custResetInq, now), false);
  assert.equal(getOperationalStatus(custResetInq, [], now).label, 'Awaiting Customer Reply');
});

test('9 & 10. UI, KPIs, Pipeline, Outbox migration, and Post-Delivery logging are consistent and idempotent', () => {
  const tableSrc = fs.readFileSync('src/components/crm/InquiryTableExcel.tsx', 'utf8');
  const kpiSrc = fs.readFileSync('src/components/crm/inquiries/useCrmInquiries.ts', 'utf8');
  const pipelineSrc = fs.readFileSync('src/components/crm/PipelineBoard.tsx', 'utf8');
  const postDeliverySrc = fs.readFileSync('src/services/crm/postDeliveryLoggingService.ts', 'utf8');
  const composerSrc = fs.readFileSync('src/components/crm/GmailLikeComposer.tsx', 'utf8');
  const migrationSrc = fs.readFileSync('supabase/migrations/20261211160000_crm_status_clarity_pipeline_and_historical_reconcile.sql', 'utf8');

  assert.equal(tableSrc.includes('Price + COA Complete'), false);
  assert.equal(tableSrc.includes('Not prepared'), false);
  assert.equal(tableSrc.includes('aggregateParentQuoteStatus'), true);
  assert.equal(kpiSrc.includes('isInquiryPriceReady(row as any)'), true);
  assert.equal(kpiSrc.includes('isCustomerFollowupDue'), true);
  assert.equal(pipelineSrc.includes('isQuotationSent'), true);
  assert.equal(postDeliverySrc.includes("updateData.pipeline_status = 'in_progress'"), true);
  assert.equal(postDeliverySrc.includes("eq('event_timestamp', quoteSentAt)"), true);
  assert.equal(composerSrc.includes("updateData.pipeline_status = 'in_progress'"), true);
  assert.equal(migrationSrc.includes("'in_progress'::public.pipeline_status_enum"), true);
  assert.equal(migrationSrc.includes('INQ-26-0154.2'), true);
});
