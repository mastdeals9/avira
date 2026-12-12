import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function loadTsModule(relPath, mocks = {}) {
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
    if (Object.prototype.hasOwnProperty.call(mocks, id)) {
      return mocks[id];
    }
    if (id.startsWith('.')) {
      const resolved = path.resolve(path.dirname(fullPath), id);
      const relTs = path.relative(process.cwd(), resolved + '.ts');
      if (Object.prototype.hasOwnProperty.call(mocks, relTs)) {
        return mocks[relTs];
      }
      if (fs.existsSync(resolved + '.ts')) return loadTsModule(relTs, mocks);
      const relTsx = path.relative(process.cwd(), resolved + '.tsx');
      if (fs.existsSync(resolved + '.tsx')) return loadTsModule(relTsx, mocks);
    }
    return require(id);
  }, mod, mod.exports);
  return mod.exports;
}

const { isInquiryPriceReady, getQuoteStatus } = loadTsModule('src/utils/sourcingWorkflowStatus.ts');

// Confirmed production examples
const INQ_26_0156_1 = {
  id: 'inq-0156-1',
  inquiry_number: 'INQ-26-0156.1',
  product_name: 'Polysorbate 80 Pharma Gr',
  price_ready: true,
  kunal_price_status: 'entered',
  purchase_price: 2.1,
  offered_price: 3.25,
  quote_status: 'not_sent',
  quote_sent_at: null,
  price_sent_at: null,
  price_quoted: false,
  status: 'pending',
  pipeline_status: 'new',
  coa_required: true,
  coa_sent: false,
  coa_sent_at: null,
  is_archived: false,
  canonical_inquiry_id: null,
};

const INQ_26_0159 = {
  id: 'inq-0159',
  inquiry_number: 'INQ-26-0159',
  product_name: 'Non GMO Soy Lecithin',
  price_ready: true,
  kunal_price_status: 'entered',
  purchase_price: 1.8,
  offered_price: 2.95,
  quote_status: 'not_sent',
  quote_sent_at: null,
  price_sent_at: null,
  price_quoted: false,
  status: 'pending',
  pipeline_status: 'new',
  coa_required: true,
  coa_sent: false,
  coa_sent_at: null,
  sample_required: true,
  sample_sent: false,
  sample_sent_at: null,
  is_archived: false,
  canonical_inquiry_id: null,
};

test('1. Kunal price entered + documents pending = Price Ready (INQ-26-0156.1 & INQ-26-0159)', () => {
  assert.equal(isInquiryPriceReady(INQ_26_0156_1), true);
  assert.equal(isInquiryPriceReady(INQ_26_0159), true);

  // Document-readiness / quotation-send readiness must remain separate
  assert.notEqual(getQuoteStatus(INQ_26_0156_1).key, 'ready_to_quote');
  assert.notEqual(getQuoteStatus(INQ_26_0159).key, 'ready_to_quote');
});

test('2. Kunal price entered + documents complete = Price Ready', () => {
  const docsComplete = {
    ...INQ_26_0156_1,
    coa_sent: true,
    coa_sent_at: '2026-12-10T10:00:00Z',
  };
  assert.equal(isInquiryPriceReady(docsComplete), true);
  assert.equal(getQuoteStatus(docsComplete).key, 'ready_to_quote');
});

test('3. Customer quotation sent = NOT Price Ready', () => {
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0156_1,
      quote_status: 'sent',
      quote_sent_at: '2026-12-11T08:00:00Z',
      price_quoted: true,
    }),
    false
  );
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0159,
      price_sent_at: '2026-12-11T08:00:00Z',
    }),
    false
  );
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0159,
      status: 'price_quoted',
    }),
    false
  );
});

test('4. Closed Won / Closed Lost = NOT Price Ready', () => {
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0156_1,
      pipeline_status: 'won',
    }),
    false
  );
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0159,
      pipeline_status: 'lost',
    }),
    false
  );
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0159,
      status: 'won',
    }),
    false
  );
});

test('5. Archived or linked duplicate = NOT Price Ready', () => {
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0156_1,
      is_archived: true,
    }),
    false
  );
  assert.equal(
    isInquiryPriceReady({
      ...INQ_26_0159,
      canonical_inquiry_id: 'parent-inq-id',
    }),
    false
  );
});

function createSupabaseMock(dataset, { delayForSearch } = {}) {
  function runFilters(rows, ops) {
    return rows.filter((row) => {
      for (const op of ops) {
        if (op.type === 'eq' && row[op.col] !== op.val) return false;
        if (op.type === 'neq' && row[op.col] === op.val) return false;
        if (op.type === 'is') {
          const v = row[op.col] ?? null;
          if (v !== op.val) return false;
        }
        if (op.type === 'not' && op.op === 'in') {
          const allowed = op.val.replace(/^\(|\)$/g, '').split(',').map((s) => s.trim());
          if (allowed.includes(String(row[op.col] ?? ''))) return false;
        }
        if (op.type === 'in') {
          if (!op.val.includes(row[op.col])) return false;
        }
        if (op.type === 'or') {
          const clauses = op.expr.split(',').map((c) => c.trim());
          const matched = clauses.some((clause) => {
            if (clause.includes('ilike.')) {
              const [col, , pat] = clause.split('.');
              const needle = pat.replace(/%/g, '').toLowerCase();
              return String(row[col] ?? '').toLowerCase().includes(needle);
            }
            if (clause.endsWith('.is.null')) {
              const col = clause.slice(0, -'.is.null'.length);
              return (row[col] ?? null) === null;
            }
            if (clause.includes('.eq.')) {
              const [col, val] = clause.split('.eq.');
              const parsed = val === 'false' ? false : val === 'true' ? true : val;
              return row[col] === parsed;
            }
            if (clause.includes('.not.in.')) {
              const [col, raw] = clause.split('.not.in.');
              const excluded = raw.replace(/^\(|\)$/g, '').split(',').map((s) => s.trim());
              return !excluded.includes(String(row[col] ?? ''));
            }
            return true;
          });
          if (!matched) return false;
        }
      }
      return true;
    });
  }

  return {
    from(table) {
      assert.equal(table, 'crm_inquiries');
      const ops = [];
      let searchHint = '';
      const builder = {
        select() { return builder; },
        eq(col, val) { ops.push({ type: 'eq', col, val }); return builder; },
        neq(col, val) { ops.push({ type: 'neq', col, val }); return builder; },
        is(col, val) { ops.push({ type: 'is', col, val }); return builder; },
        not(col, op, val) { ops.push({ type: 'not', col, op, val }); return builder; },
        in(col, val) { ops.push({ type: 'in', col, val }); return builder; },
        gte() { return builder; },
        lte() { return builder; },
        or(expr) {
          ops.push({ type: 'or', expr });
          if (expr.includes('ilike.')) {
            const m = expr.match(/ilike\.%([^%]+)%/);
            if (m) searchHint = m[1];
          }
          return builder;
        },
        order() { return builder; },
        range() { return builder; },
        then(resolve, reject) {
          const delay = delayForSearch ? delayForSearch(searchHint, ops) : 0;
          const finish = () => {
            const filtered = runFilters(dataset, ops);
            resolve({ data: filtered, count: filtered.length, error: null });
          };
          if (delay > 0) {
            return new Promise((r) => setTimeout(() => { finish(); r(); }, delay)).then(undefined, reject);
          }
          return Promise.resolve().then(finish).then(undefined, reject);
        },
      };
      return builder;
    },
  };
}

test('6. Search & clearing behavior + server-side price_ready filter + in-flight race protection', async () => {
  const dataset = [
    INQ_26_0156_1,
    INQ_26_0159,
    {
      ...INQ_26_0156_1,
      id: 'inq-sent',
      inquiry_number: 'INQ-26-0160',
      quote_status: 'sent',
      quote_sent_at: '2026-12-11T09:00:00Z',
    },
    {
      ...INQ_26_0156_1,
      id: 'inq-won',
      inquiry_number: 'INQ-26-0161',
      pipeline_status: 'won',
    },
    {
      ...INQ_26_0156_1,
      id: 'inq-archived',
      inquiry_number: 'INQ-26-0162',
      is_archived: true,
    },
    {
      ...INQ_26_0156_1,
      id: 'inq-dup',
      inquiry_number: 'INQ-26-0163',
      canonical_inquiry_id: 'inq-0156-1',
    },
  ];

  // Slow unscoped fetch (50ms) vs fast scoped search (5ms) to test in-flight reuse & stale-response protection
  const mockSupabase = createSupabaseMock(dataset, {
    delayForSearch(searchHint) {
      return searchHint ? 5 : 50;
    },
  });

  const hookMod = loadTsModule('src/components/crm/inquiries/useCrmInquiries.ts', {
    '../../../lib/supabase': { supabase: mockSupabase },
  });

  // Search INQ-26-0159 -> Price Ready = 1
  await hookMod.fetchInquiries({ datePreset: 'all', search: 'INQ-26-0159', statusFilter: 'all', force: true });
  assert.equal(hookMod.getCachedKpiCounts().priceReady, 1);

  // Search INQ-26-0156.1 -> Price Ready = 1
  await hookMod.fetchInquiries({ datePreset: 'all', search: 'INQ-26-0156.1', statusFilter: 'all', force: true });
  assert.equal(hookMod.getCachedKpiCounts().priceReady, 1);

  // Clear search -> Price Ready = 2
  await hookMod.fetchInquiries({ datePreset: 'all', search: '', statusFilter: 'all', force: true });
  assert.equal(hookMod.getCachedKpiCounts().priceReady, 2);

  // Server-side Price Ready filter returns both INQ-26-0156.1 & INQ-26-0159 and excludes sent/won/archived/duplicate
  const priceReadyRows = await hookMod.fetchInquiries({
    datePreset: 'all',
    search: '',
    statusFilter: 'price_ready',
    force: true,
  });
  assert.deepEqual(
    priceReadyRows.map((r) => r.inquiry_number).sort(),
    ['INQ-26-0156.1', 'INQ-26-0159']
  );

  // Race test: unscoped fetch in-flight -> search -> clear search (reuses in-flight unscoped request)
  const pFull = hookMod.fetchInquiries({ datePreset: 'all', search: '', statusFilter: 'all', force: true });
  const pSearch = hookMod.fetchInquiries({ datePreset: 'all', search: 'INQ-26-0159', statusFilter: 'all', force: true });
  await pSearch;
  assert.equal(hookMod.getCachedKpiCounts().priceReady, 1);

  // User clears search while pFull is still in flight; pFull finishes later and must update KPI back to 2
  await hookMod.fetchInquiries({ datePreset: 'all', search: '', statusFilter: 'all', force: true });
  await pFull;
  assert.equal(hookMod.getCachedKpiCounts().priceReady, 2);
});

test('7. Workspace client filter and InquiryTableExcel row badge both use isInquiryPriceReady', () => {
  const workspaceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/crm/inquiries/CrmInquiriesWorkspace.tsx'),
    'utf8'
  );
  const tableSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/crm/InquiryTableExcel.tsx'),
    'utf8'
  );

  assert.match(workspaceSrc, /case 'price_ready':\s*list = list\.filter\(\(i\) => isInquiryPriceReady\(i as any\)\);/);
  assert.doesNotMatch(workspaceSrc, /case 'price_ready':[\s\S]*ready_to_quote/);

  assert.match(tableSrc, /isInquiryPriceReady\(inquiry as any\) && \(/);
  assert.doesNotMatch(tableSrc, /inquiry\.price_ready && !isQuotationSent\(inquiry\) && \(/);
});
