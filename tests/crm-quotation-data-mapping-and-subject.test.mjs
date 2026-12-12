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
      moq: '220KG MOQ',
      packing: null,
      lead_time: '2–3 months',
      include_in_customer_quote: true,
      is_selected: true,
    },
  ]);

  assert.equal(enriched[inqId].length, 1);
  assert.equal(enriched[inqId][0].moq, '220KG MOQ');
  assert.equal(enriched[inqId][0].lead_time, '2–3 months');
  assert.equal(isPreloadedQuoteOptionsComplete([inqId], enriched), true);

  // InquiryTableExcel preload query must include moq, packing, and lead_time
  const tableSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/InquiryTableExcel.tsx'), 'utf8');
  assert.match(
    tableSrc,
    /\.select\('id, inquiry_id, offered_make, supplier, selling_price, selling_currency, moq, packing, lead_time, include_in_customer_quote/
  );
});

test('2. INQ-26-0159: MOQ appears under MOQ (not Packing), missing Quantity/Spec/Packing columns are hidden, no placeholders, header is Price', () => {
  const inq0159 = {
    id: '426bd874-b545-44a0-9170-28cfa988ae17',
    inquiry_number: 'INQ-26-0159',
    product_name: 'Non GMO Soy Lecithin',
    specification: null,
    quantity: '-',
    offered_price: 2.41,
    offered_price_currency: 'USD',
    price_ready: true,
  };
  const opts = {
    [inq0159.id]: [
      {
        id: '72f4f588-a062-438a-8ac5-76e2a2d730ce',
        offered_make: 'Arjun (VN Pharma)',
        selling_price: 2.41,
        selling_currency: 'USD',
        moq: '500 kg',
        packing: '220KG MOQ',
        lead_time: '2–3 months',
        include_in_customer_quote: true,
        is_selected: true,
      },
    ],
  };

  const html = buildCustomerQuotationTableHtml([inq0159], opts);
  assert.ok(html.includes('Arjun (VN Pharma)'));
  assert.ok(html.includes('USD 2.41'));
  assert.ok(html.includes('>MOQ</th>'));
  assert.ok(html.includes('220KG MOQ'));
  assert.ok(html.includes('>Lead Time</th>'));
  assert.ok(html.includes('2–3 months'));
  assert.ok(html.includes('>Price</th>'));

  // Hidden empty columns & no placeholders
  assert.ok(!html.includes('>Packing</th>'), 'Packing column must be hidden when no genuine packing exists');
  assert.ok(!html.includes('>Quantity</th>'), 'Quantity column must be hidden when quantity is "-"');
  assert.ok(!html.includes('>Specification</th>'), 'Specification column must be hidden when specification is missing');
  assert.ok(!html.includes('To be confirmed'), 'Must not render placeholder text in optional columns');
  assert.ok(!html.includes('Quoted Price'), 'Header must say Price, not Quoted Price');
});

test('3. INQ-26-0156.1: Pharcos and Viswaat retain their own separate MOQ, lead time, and price', () => {
  const inq0156_1 = {
    id: 'inq-0156-1',
    inquiry_number: 'INQ-26-0156.1',
    product_name: 'Polysorbate 80 Pharma Gr',
    specification: null,
    quantity: '-',
    price_ready: true,
  };
  const opts = {
    'inq-0156-1': [
      {
        id: '8da6e366-45e3-4dc8-ab08-10b0fd9887f9',
        offered_make: 'Pharcos Speciality Ltd',
        selling_price: 3.35,
        selling_currency: 'USD',
        moq: '500 kg',
        packing: '50 Kg MOQ',
        lead_time: '2–3 months',
        include_in_customer_quote: true,
      },
      {
        id: '07c8c77d-754b-4b89-86df-58ee3a10c3c4',
        offered_make: 'Viswaat Chemical Ltd',
        selling_price: 3.3,
        selling_currency: 'USD',
        moq: '500 kg',
        packing: '200KG MOQ',
        lead_time: '2–3 months',
        include_in_customer_quote: true,
      },
    ],
  };

  const html = buildCustomerQuotationTableHtml([inq0156_1], opts);
  assert.ok(html.includes('Pharcos Speciality Ltd'));
  assert.ok(html.includes('USD 3.35'));
  assert.ok(html.includes('50 Kg MOQ'));

  assert.ok(html.includes('Viswaat Chemical Ltd'));
  assert.ok(html.includes('USD 3.3'));
  assert.ok(html.includes('200KG MOQ'));

  assert.ok(html.includes('>MOQ</th>'));
  assert.ok(html.includes('>Lead Time</th>'));
  assert.ok(!html.includes('>Packing</th>'), 'MOQ values must never render under Packing');
  assert.ok(!html.includes('>Quantity</th>'));
  assert.ok(!html.includes('>Specification</th>'));
});

test('4. Strict hide-empty rule: if ANY row lacks specification, quantity, or packing, hide that entire column', () => {
  const rowWithAll = {
    id: 'inq-full',
    inquiry_number: 'INQ-26-0200',
    product_name: 'Product A',
    specification: 'USP',
    quantity: '500 kg',
    price_ready: true,
  };
  const rowMissingSpecAndQty = {
    id: 'inq-partial',
    inquiry_number: 'INQ-26-0201',
    product_name: 'Product B',
    specification: '-',
    quantity: '',
    price_ready: true,
  };
  const opts = {
    'inq-full': [
      {
        id: 'opt-full',
        offered_make: 'Make A',
        selling_price: 10,
        selling_currency: 'USD',
        moq: '100 kg',
        packing: '25 kg drum',
        lead_time: '1 month',
        include_in_customer_quote: true,
      },
    ],
    'inq-partial': [
      {
        id: 'opt-partial',
        offered_make: 'Make B',
        selling_price: 12,
        selling_currency: 'USD',
        moq: '200 kg',
        packing: null,
        lead_time: '2 months',
        include_in_customer_quote: true,
      },
    ],
  };

  const html = buildCustomerQuotationTableHtml([rowWithAll, rowMissingSpecAndQty], opts);
  assert.ok(!html.includes('>Specification</th>'), 'Specification must hide when any row lacks it');
  assert.ok(!html.includes('>Quantity</th>'), 'Quantity must hide when any row lacks it');
  assert.ok(!html.includes('>Packing</th>'), 'Packing must hide when any row lacks it');
  assert.ok(html.includes('>MOQ</th>'), 'MOQ is present on all rows so it is shown');
  assert.ok(html.includes('>Lead Time</th>'), 'Lead Time is present on all rows so it is shown');
  assert.ok(html.includes('>Price</th>'));

  // Required columns remain
  assert.ok(html.includes('Product A'));
  assert.ok(html.includes('Product B'));
  assert.ok(html.includes('Make A'));
  assert.ok(html.includes('Make B'));
});

test('5. Verified original Gmail thread replaces generated subject after lookup; manual edits & unthreaded gate remain intact', () => {
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/GmailLikeComposer.tsx'), 'utf8');

  assert.match(composerSrc, /generatedFallbackSubjectRef\.current = s;/);
  assert.match(composerSrc, /if \(resolvedReply\.subject && !subjectManuallyEditedRef\.current\) \{\s*setSubject\(resolvedReply\.subject\);/);
  assert.match(composerSrc, /subject === generatedFallbackSubjectRef\.current &&/);
  assert.match(composerSrc, /normalizeReplySubject\(conversationSubject\) \|\| subject/);
  assert.match(composerSrc, /!confirmUnthreadedSend/);
});
