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

const {
  buildCustomerQuotationTableHtml,
  formatCustomerQuantity,
  isPreloadedQuoteOptionsComplete,
  mergePreloadedAndRpcQuoteOptions,
} = loadTsModule('src/utils/emailFormatting.ts');

test('1. Incomplete initialOptionsMap is detected and enriched from RPC without duplicate option IDs', () => {
  const inqId = '426bd874-b545-44a0-9170-28cfa988ae17';
  const incompletePreload = {
    [inqId]: [
      {
        id: 'opt-arjun-1',
        offered_make: 'Arjun (VN Pharma)',
        selling_price: 2.41,
        selling_currency: 'USD',
        include_in_customer_quote: true,
        is_selected: true,
      },
    ],
  };

  assert.equal(isPreloadedQuoteOptionsComplete([inqId], incompletePreload), false);

  const enriched = mergePreloadedAndRpcQuoteOptions(incompletePreload, [
    {
      id: 'opt-arjun-1',
      inquiry_id: inqId,
      offered_make: 'Arjun (VN Pharma)',
      selling_price: 2.41,
      selling_currency: 'USD',
      packing: '220KG MOQ',
      lead_time: '2–3 months',
      include_in_customer_quote: true,
      is_selected: true,
    },
  ]);

  assert.equal(enriched[inqId].length, 1);
  assert.equal(enriched[inqId][0].packing, '220KG MOQ');
  assert.equal(enriched[inqId][0].lead_time, '2–3 months');
  assert.equal(isPreloadedQuoteOptionsComplete([inqId], enriched), true);

  // InquiryTableExcel preload query must also include packing and lead_time
  const tableSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/InquiryTableExcel.tsx'), 'utf8');
  assert.match(
    tableSrc,
    /\.select\('id, inquiry_id, offered_make, supplier, selling_price, selling_currency, packing, lead_time, include_in_customer_quote/
  );
});

test('2 & 4 & 5. INQ-26-0159 email includes 220KG MOQ, 2–3 months, Quantity "To be confirmed", and "Price" heading', () => {
  const inq0159 = {
    id: '426bd874-b545-44a0-9170-28cfa988ae17',
    inquiry_number: 'INQ-26-0159',
    product_name: 'Non GMO Soy Lecithin',
    specification: 'USP/NF',
    quantity: '-',
    offered_price: 2.41,
    offered_price_currency: 'USD',
    price_ready: true,
  };
  const opts = {
    [inq0159.id]: [
      {
        id: 'opt-arjun-1',
        offered_make: 'Arjun (VN Pharma)',
        selling_price: 2.41,
        selling_currency: 'USD',
        packing: '220KG MOQ',
        lead_time: '2–3 months',
        include_in_customer_quote: true,
        is_selected: true,
      },
    ],
  };

  assert.equal(formatCustomerQuantity('-'), 'To be confirmed');
  assert.equal(formatCustomerQuantity(''), 'To be confirmed');
  assert.equal(formatCustomerQuantity(null), 'To be confirmed');
  assert.equal(formatCustomerQuantity('500 kg'), '500 kg');

  const html = buildCustomerQuotationTableHtml([inq0159], opts);
  assert.ok(html.includes('Arjun (VN Pharma)'));
  assert.ok(html.includes('USD 2.41'));
  assert.ok(html.includes('220KG MOQ'));
  assert.ok(html.includes('2–3 months'));
  assert.ok(html.includes('To be confirmed'));
  assert.ok(html.includes('>Price</th>'));
  assert.ok(!html.includes('Quoted Price'));
});

test('3. Multi-option quotation (INQ-26-0156.1) displays both included makes with their respective packing and lead times', () => {
  const inq0156_1 = {
    id: 'inq-0156-1',
    inquiry_number: 'INQ-26-0156.1',
    product_name: 'Polysorbate 80 Pharma Gr',
    specification: 'USP',
    quantity: '200 kg',
    price_ready: true,
  };
  const opts = {
    'inq-0156-1': [
      {
        id: 'opt-1',
        offered_make: 'Croda',
        selling_price: 5.2,
        selling_currency: 'USD',
        packing: '200 kg drum',
        lead_time: '1–2 months',
        include_in_customer_quote: true,
      },
      {
        id: 'opt-2',
        offered_make: 'Mohini Organics',
        selling_price: 3.85,
        selling_currency: 'USD',
        packing: '50 kg HDPE drum',
        lead_time: '2–3 months',
        include_in_customer_quote: true,
      },
    ],
  };

  const html = buildCustomerQuotationTableHtml([inq0156_1], opts);
  assert.ok(html.includes('Croda'));
  assert.ok(html.includes('USD 5.2'));
  assert.ok(html.includes('200 kg drum'));
  assert.ok(html.includes('1–2 months'));

  assert.ok(html.includes('Mohini Organics'));
  assert.ok(html.includes('USD 3.85'));
  assert.ok(html.includes('50 kg HDPE drum'));
  assert.ok(html.includes('2–3 months'));
});

test('6 & 7. Verified original Gmail thread replaces generated subject after lookup; manual edits & unthreaded gate remain intact', () => {
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/GmailLikeComposer.tsx'), 'utf8');

  assert.match(composerSrc, /generatedFallbackSubjectRef\.current = s;/);
  assert.match(composerSrc, /if \(resolvedReply\.subject && !subjectManuallyEditedRef\.current\) \{\s*setSubject\(resolvedReply\.subject\);/);
  assert.match(composerSrc, /subject === generatedFallbackSubjectRef\.current &&/);
  assert.match(composerSrc, /normalizeReplySubject\(conversationSubject\) \|\| subject/);
  assert.match(composerSrc, /!confirmUnthreadedSend/);
});
