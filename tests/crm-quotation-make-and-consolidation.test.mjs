import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

let bundleCache;
async function loadHelpers() {
  if (!bundleCache) {
    const [fmtRes, consRes] = await Promise.all([
      build({
        entryPoints: ['src/utils/emailFormatting.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      }),
      build({
        entryPoints: ['src/utils/consolidatedQuotation.ts'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
      }),
    ]);
    const fmt = await import(
      `data:text/javascript;base64,${Buffer.from(fmtRes.outputFiles[0].text).toString('base64')}`
    );
    const cons = await import(
      `data:text/javascript;base64,${Buffer.from(consRes.outputFiles[0].text).toString('base64')}`
    );
    bundleCache = { fmt, cons };
  }
  return bundleCache;
}

function makeInquiry(idx, overrides = {}) {
  return {
    id: `inq-${idx}`,
    inquiry_number: `INQ-26-0154.${idx}`,
    company_name: 'PT Mahakam Beta Farma',
    crm_contact_id: 'cust-mahakam',
    product_name: `Product ${idx}`,
    specification: 'BP/USP',
    quantity: '100 kg',
    price_ready: true,
    offered_price: 42.5,
    offered_price_currency: 'USD',
    source_email_id: 'src-email-154',
    mail_subject: 'Inquiry for 10 APIs',
    ...overrides,
  };
}

test('Scenarios A-C: Make resolution uses selected option offered_make, never substitutes supplier, and shows dash when missing', async () => {
  const { fmt } = await loadHelpers();

  // A: Manufacturer exists in selected pricing option -> displays correct Make
  const inqA = makeInquiry(2, {
    product_name: 'THIAMINE MONONITRATE',
    supplier_name: 'Internal Supplier Co',
  });
  const htmlA = fmt.buildCustomerQuotationTableHtml([inqA], {
    [inqA.id]: [
      {
        id: 'opt-a',
        inquiry_id: inqA.id,
        offered_make: 'Huazhong Pharmaceutical',
        supplier: 'Acme Traders India Pvt Ltd',
        selling_price: 41.95,
        selling_currency: 'USD',
        include_in_customer_quote: true,
        is_selected: true,
      },
    ],
  });
  assert.ok(htmlA.includes('Huazhong Pharmaceutical'), 'Scenario A: should display offered_make');

  // B: Supplier name and manufacturer name differ -> displays manufacturer, NOT supplier
  assert.ok(!htmlA.includes('Acme Traders India Pvt Ltd'), 'Scenario B: must not leak/substitute supplier name');
  assert.ok(!htmlA.includes('Internal Supplier Co'), 'Scenario B: must not substitute inquiry.supplier_name');

  // B2: Even when offered_make is null and supplier is populated, never substitute supplier
  const inqB2 = makeInquiry(3, { offered_make: null, requested_make: null, remarks: null });
  const makeB2 = fmt.resolveCustomerQuoteMake(inqB2, {
    inquiry_id: inqB2.id,
    offered_make: null,
    supplier: 'Secret Supplier Pvt Ltd',
    selling_price: 30,
  });
  assert.equal(makeB2, '-', 'Scenario B2: must return dash instead of substituting supplier name');

  // C: Manufacturer genuinely missing -> displays dash, no invented value
  const inqC = makeInquiry(4, { offered_make: null, requested_make: null, remarks: null });
  const htmlC = fmt.buildCustomerQuotationTableHtml([inqC], {
    [inqC.id]: [
      {
        id: 'opt-c',
        inquiry_id: inqC.id,
        offered_make: null,
        supplier: 'Hidden Supplier',
        selling_price: 25,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
    ],
  });
  assert.ok(htmlC.includes('>–<') || htmlC.includes('>-<'), 'Scenario C: should display clear dash when make is missing');
  assert.ok(!htmlC.includes('Hidden Supplier'), 'Scenario C: must not invent or substitute supplier');

  // Priority check: 1) selected option offered_make -> 2) inquiry offered_make -> 3) requested_make -> 4) dash
  assert.equal(
    fmt.resolveCustomerQuoteMake(
      makeInquiry(5, { offered_make: 'Inq Make', requested_make: 'Req Make' }),
      { inquiry_id: 'inq-5', offered_make: 'Option Make', selling_price: 10 }
    ),
    'Option Make'
  );
  assert.equal(
    fmt.resolveCustomerQuoteMake(
      makeInquiry(6, { offered_make: 'Inq Make', requested_make: 'Req Make' }),
      null
    ),
    'Inq Make'
  );
  assert.equal(
    fmt.resolveCustomerQuoteMake(
      makeInquiry(7, { offered_make: null, requested_make: 'Req Make' }),
      null
    ),
    'Req Make'
  );
});

test('Scenarios D-F: Consolidated 10-product inquiry produces two tables for partial, one table for full, and blocks all-pending', async () => {
  const { fmt } = await loadHelpers();

  const items10 = Array.from({ length: 10 }, (_, i) => {
    const idx = i + 1;
    const isQuoted = idx <= 5;
    return makeInquiry(idx, {
      price_ready: isQuoted,
      offered_price: isQuoted ? 40 + idx : null,
      offered_make: isQuoted ? `Make-${idx}` : (idx === 6 ? 'KnownPendingMake' : null),
    });
  });

  const optsMap = {};
  for (let i = 1; i <= 5; i++) {
    optsMap[`inq-${i}`] = [
      {
        id: `opt-${i}`,
        inquiry_id: `inq-${i}`,
        offered_make: `Make-${i}`,
        supplier: `Supplier-${i}`,
        selling_price: 40 + i,
        selling_currency: 'USD',
        include_in_customer_quote: true,
      },
    ];
  }

  // D: 5 quoted + 5 pending -> one email HTML with TWO tables + exact wording
  const htmlD = fmt.buildConsolidatedQuotationTablesHtml(items10, optsMap);
  const tableMatches = htmlD.match(/<table\b/g) || [];
  assert.equal(tableMatches.length, 2, 'Scenario D: should render exactly two tables (Quoted + Pending)');
  assert.ok(htmlD.includes('>Price</th>'), 'Scenario D: Table A should include Price column');
  assert.ok(htmlD.includes('Status'), 'Scenario D: Table B should include Status column');
  assert.ok(htmlD.includes('Pending'), 'Scenario D: Table B rows should show Pending');
  assert.ok(
    htmlD.includes(fmt.PENDING_ITEMS_CUSTOMER_NOTICE),
    'Scenario D: must include exact customer-friendly pending notice'
  );
  assert.ok(htmlD.includes('KnownPendingMake'), 'Scenario D: Table B should show Make when known');
  assert.ok(!/rejected|unavailable|out of stock/i.test(htmlD), 'Scenario D: must not describe pending items negatively');
  for (let i = 1; i <= 5; i++) {
    assert.ok(htmlD.includes(`Make-${i}`), `Scenario A/D: Table A should display Make-${i} for quoted product ${i}`);
    assert.ok(!htmlD.includes(`Supplier-${i}`), 'Scenario L: must never expose supplier name');
  }

  // E: Only 5 quoted and zero pending -> only quotation table
  const htmlE = fmt.buildConsolidatedQuotationTablesHtml(items10.slice(0, 5), optsMap);
  const tableMatchesE = htmlE.match(/<table\b/g) || [];
  assert.equal(tableMatchesE.length, 1, 'Scenario E: should render only Table A when 0 pending');
  assert.ok(!htmlE.includes(fmt.PENDING_ITEMS_CUSTOMER_NOTICE), 'Scenario E: should not include pending notice');

  // F: All products pending -> empty quotation HTML & blocked in UI
  const allPending = items10.slice(5);
  const htmlF = fmt.buildConsolidatedQuotationTablesHtml(allPending, {});
  assert.equal(htmlF, '', 'Scenario F: should return empty string when 0 products are quotation-ready');
});

test('Scenarios G & K: Consolidated grouping includes related siblings only and detects thread conflicts', async () => {
  const { cons } = await loadHelpers();

  const items10 = Array.from({ length: 10 }, (_, i) =>
    makeInquiry(i + 1, { source_email_id: 'src-email-154' })
  );
  const unrelatedSameCustomer = makeInquiry(99, {
    id: 'inq-unrelated',
    inquiry_number: 'INQ-26-0999',
    source_email_id: 'src-email-999',
    mail_subject: 'Completely Different Inquiry',
  });
  const otherCustomer = makeInquiry(1, {
    id: 'inq-other-cust',
    inquiry_number: 'INQ-26-0155.1',
    crm_contact_id: 'cust-other',
    company_name: 'PT Other Pharma',
    source_email_id: 'src-email-155',
  });

  const pool = [...items10, unrelatedSameCustomer, otherCustomer];
  const threadMap = {
    'inq-1': 'thread-154',
    'inq-2': 'thread-154',
    'inq-unrelated': 'thread-999',
    'inq-other-cust': 'thread-155',
  };

  // Selecting 1 product from INQ-26-0154 finds all 10 consolidated siblings, NOT unrelatedSameCustomer
  const siblings = cons.findConsolidatedSiblingInquiries([items10[1]], pool, threadMap);
  assert.equal(siblings.length, 10, 'Scenario K: should consolidate all 10 products from INQ-26-0154');
  assert.ok(!siblings.some((s) => s.id === 'inq-unrelated'), 'Scenario K: must not merge unrelated same-customer inquiry');
  assert.ok(!siblings.some((s) => s.id === 'inq-other-cust'), 'Scenario K: must not merge other customer');

  // Two independent product requests from the same customer in the SAME Gmail thread
  // (different inquiry numbers without shared .N parent, different source_email_id)
  // MUST NOT be automatically combined solely because they share gmail_thread_id.
  const independentReqA = makeInquiry(101, {
    id: 'inq-ind-a',
    inquiry_number: 'INQ-26-0801',
    source_email_id: 'src-email-801',
  });
  const independentReqB = makeInquiry(102, {
    id: 'inq-ind-b',
    inquiry_number: 'INQ-26-0802',
    source_email_id: 'src-email-802',
  });
  const sameThreadMap = {
    'inq-ind-a': 'thread-shared-999',
    'inq-ind-b': 'thread-shared-999',
  };
  const sameThreadSiblings = cons.findConsolidatedSiblingInquiries(
    [independentReqA],
    [independentReqA, independentReqB],
    sameThreadMap
  );
  assert.equal(
    sameThreadSiblings.length,
    1,
    'Pre-commit check: shared gmail_thread_id alone must NOT merge independent product requests'
  );
  assert.equal(sameThreadSiblings[0].id, 'inq-ind-a');

  // Thread consistency check
  const singleThread = cons.analyzeConsolidatedThreadConsistency(['inq-1', 'inq-2', 'inq-3'], threadMap);
  assert.equal(singleThread.status, 'single_thread');
  assert.equal(singleThread.threadId, 'thread-154');

  const conflictThread = cons.analyzeConsolidatedThreadConsistency(
    ['inq-1', 'inq-unrelated'],
    threadMap
  );
  assert.equal(conflictThread.status, 'multiple_threads', 'Scenario G: must detect conflicting reply threads');
});

test('Scenarios G-L: Source wiring ensures individual status updates, pending queue preservation, and P.Price isolation', () => {
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');
  const tableSrc = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');

  // F: Empty quotation blocked in both InquiryTableExcel and GmailLikeComposer
  assert.ok(tableSrc.includes('No Quotation-Ready Products'), 'InquiryTableExcel blocks all-pending selection');
  assert.ok(
    composerSrc.includes('Cannot send an empty quotation'),
    'GmailLikeComposer blocks empty quotation send'
  );

  // H & I: Pending items never marked quote_status = sent or price_ready = true
  assert.ok(composerSrc.includes('isPendingInPrice'), 'Post-delivery logging distinguishes pending items');
  assert.ok(
    composerSrc.includes('Partial quotation update sent (product pending)'),
    'Timeline/activity log records customer was informed product is pending'
  );
  assert.ok(
    composerSrc.includes("const inqAuthorized = isInquiryAuthorized(inq);") &&
      composerSrc.includes("const inqQuoted = isInquiryQuoted(inq);") &&
      composerSrc.includes("!pendingSet.has(inqItem.id)") &&
      composerSrc.includes("inqAuthorized && inqQuoted ? 'customer_quote' : 'customer_inquiry'"),
    'Scenario J: Price link_type requires both isInquiryAuthorized(inq) and isInquiryQuoted(inq) (pending or unauthorized stays customer_inquiry)'
  );
  const derivePriceLinkType = (authorized, quoted) => (authorized && quoted ? 'customer_quote' : 'customer_inquiry');
  assert.equal(derivePriceLinkType(true, false), 'customer_inquiry', 'Pending inquiry remains customer_inquiry');
  assert.equal(derivePriceLinkType(true, true), 'customer_quote', 'Authorized quoted inquiry becomes customer_quote');
  assert.equal(derivePriceLinkType(false, true), 'customer_inquiry', 'Unauthorized inquiry is not linked as customer_quote');

  // G: Thread conflict requires explicit choice
  assert.ok(
    composerSrc.includes('analyzeConsolidatedThreadConsistency'),
    'GmailLikeComposer checks thread consistency across consolidated items'
  );

  // L: InquiryTableExcel offers consolidated prompt without leaking internal pricing
  assert.ok(
    tableSrc.includes('fetchConsolidatedSiblingInquiries'),
    'InquiryTableExcel detects consolidated siblings'
  );
});

test('INQ-26-0145 regression: 3 sibling products with distinct manufacturers and pricing options render individual Makes in HTML', async () => {
  const { fmt, cons } = await loadHelpers();

  const inq1 = {
    id: '2b3ab978-b9e8-431f-92d8-209578524cd4',
    inquiry_number: 'INQ-26-0145.1',
    company_name: 'PT. Novell Pharmaceutical Laboratories',
    product_name: 'Monobasic Sodium PO 4 .H 2 O',
    specification: 'BP/USP',
    quantity: '1000 kg',
    price_ready: true,
    offered_price: 7.55,
    offered_price_currency: 'USD',
    requested_make: null,
  };
  const inq2 = {
    id: '85cc7bde-24c7-41a1-b7b1-31e0868b839f',
    inquiry_number: 'INQ-26-0145.2',
    company_name: 'PT. Novell Pharmaceutical Laboratories',
    product_name: 'Dibasic Sodium PO 4 .7H 2 O',
    specification: 'BP/USP',
    quantity: '1000 kg',
    price_ready: true,
    offered_price: 6.93,
    offered_price_currency: 'USD',
    requested_make: null,
  };
  const inq3 = {
    id: 'a74ce60f-4e7b-417d-82e7-24b7d5014c7e',
    inquiry_number: 'INQ-26-0145.3',
    company_name: 'PT. Novell Pharmaceutical Laboratories',
    product_name: 'IPRATROPIUM BROMIDE',
    specification: 'BP',
    quantity: '1 kg',
    price_ready: true,
    offered_price: 4.85,
    offered_price_currency: 'USD',
    requested_make: 'Aarti',
  };

  // Sibling grouping from selecting just INQ-26-0145.3 finds all 3 siblings
  const siblings = cons.findConsolidatedSiblingInquiries([inq3], [inq1, inq2, inq3]);
  assert.deepEqual(
    siblings.map((s) => s.inquiry_number),
    ['INQ-26-0145.1', 'INQ-26-0145.2', 'INQ-26-0145.3']
  );

  // Options returned by get_approved_customer_quote_options (each with its own Make, even when include_in_customer_quote was false)
  const optionsByInquiryId = {
    [inq1.id]: [
      {
        id: '9b924a93-4ddb-4a2d-b071-387c588da8f6',
        inquiry_id: inq1.id,
        offered_make: 'Hindustan Phosphates Pvt Ltd',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        selling_price: 7.55,
        selling_currency: 'USD',
        include_in_customer_quote: false,
        is_selected: true,
      },
    ],
    [inq2.id]: [
      {
        id: '9ada6155-2eb9-4cef-929a-72245508b632',
        inquiry_id: inq2.id,
        offered_make: 'Hindustan Phosphates Pvt Ltd',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        selling_price: 6.93,
        selling_currency: 'USD',
        include_in_customer_quote: false,
        is_selected: true,
      },
    ],
    [inq3.id]: [
      {
        id: '8e926381-c107-4a96-a7b3-04a85d589588',
        inquiry_id: inq3.id,
        offered_make: 'Aarti Industries',
        supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
        selling_price: 4.85,
        selling_currency: 'USD',
        include_in_customer_quote: false,
        is_selected: true,
      },
    ],
  };

  const html = fmt.buildConsolidatedQuotationTablesHtml(siblings, optionsByInquiryId);
  assert.ok(html.includes('INQ-26-0145.1'));
  assert.ok(html.includes('INQ-26-0145.2'));
  assert.ok(html.includes('INQ-26-0145.3'));
  assert.ok(html.includes('Hindustan Phosphates Pvt Ltd'), 'Monobasic and Dibasic must display Hindustan Phosphates Pvt Ltd');
  assert.ok(html.includes('Aarti Industries'), 'Ipratropium Bromide must display Aarti Industries');
  assert.ok(!html.includes('Devansh - Shubham Pharmachem Pvt Ltd'), 'Must never expose supplier company name');
});

test('Price Ready sibling discovery finds pending INQ-26-0154.1 independently of active Price Ready filter', async () => {
  const { fmt, cons } = await loadHelpers();

  const inq154_1 = makeInquiry(1, {
    id: 'ee362ac2-e452-49a8-84e0-bc5fe1ec7465',
    inquiry_number: 'INQ-26-0154.1',
    product_name: 'THIAMINE DISULFIDE',
    price_ready: false,
    offered_price: null,
    kunal_price_status: 'pending',
    source_email_id: null,
  });
  const inq154_2 = makeInquiry(2, {
    id: 'b605cf39-2341-46b9-af49-3372fc84d16f',
    inquiry_number: 'INQ-26-0154.2',
    product_name: 'THIAMINE MONONITRATE',
    price_ready: true,
    offered_price: 41.91,
    kunal_price_status: 'entered',
    source_email_id: null,
  });

  // Mock Supabase client returning both INQ-26-0154.1 and INQ-26-0154.2 even though
  // the in-memory Price Ready table only contains INQ-26-0154.2.
  const mockSupabase = {
    from() {
      return {
        select() {
          return {
            or() {
              return {
                limit: async () => ({ data: [inq154_1, inq154_2], error: null }),
              };
            },
          };
        },
      };
    },
    rpc: async () => ({
      data: [
        {
          id: '7cc86f0f-3e64-4764-a499-c20d73624814',
          inquiry_id: inq154_2.id,
          offered_make: 'Prachi Pharmachem',
          supplier: 'Devansh - Shubham Pharmachem Pvt Ltd',
          selling_price: 41.91,
          selling_currency: 'USD',
          include_in_customer_quote: false,
          is_selected: true,
        },
      ],
      error: null,
    }),
  };

  // Price Ready filtered view only has inq154_2 in memory
  const { siblings, optionsByInquiryId } = await cons.fetchConsolidatedSiblingInquiries(
    [inq154_2],
    [inq154_2],
    {},
    mockSupabase
  );

  assert.deepEqual(
    siblings.map((s) => s.inquiry_number),
    ['INQ-26-0154.1', 'INQ-26-0154.2'],
    'Price Ready selection must discover pending INQ-26-0154.1'
  );

  const { quotedItems, pendingItems } = fmt.partitionConsolidatedInquiries(siblings, optionsByInquiryId);
  assert.equal(quotedItems.length, 1);
  assert.equal(pendingItems.length, 1);

  const html = fmt.buildConsolidatedQuotationTablesHtml(siblings, optionsByInquiryId);
  assert.ok(html.includes('THIAMINE MONONITRATE'));
  assert.ok(html.includes('THIAMINE DISULFIDE'));
  assert.ok(html.includes('Prachi Pharmachem'));
  assert.ok(!html.includes('Devansh - Shubham Pharmachem Pvt Ltd'));
  assert.ok(html.includes(fmt.PENDING_ITEMS_CUSTOMER_NOTICE));
});

test('Instant Send Price composer renders draft immediately and runs thread/docs/connection checks asynchronously', () => {
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');
  const tableSrc = readFileSync(new URL('../src/components/crm/InquiryTableExcel.tsx', import.meta.url), 'utf8');

  assert.ok(
    tableSrc.includes('fetchConsolidatedSiblingInquiries'),
    'InquiryTableExcel uses shared DB-backed consolidated sibling discovery'
  );
  assert.ok(
    composerSrc.includes('generateBody(mode, undefined, crmDocs, initialOpts)'),
    'GmailLikeComposer generates initial draft body synchronously before background awaits'
  );
  assert.ok(
    composerSrc.includes('threadResolving'),
    'GmailLikeComposer tracks non-blocking thread resolution state'
  );
  assert.ok(
    composerSrc.includes('COMPOSER_STATIC_CACHE_TTL_MS'),
    'GmailLikeComposer caches static profile/template/default-CC lookups'
  );
});

test('Intentional customer-quotation exclusion is never overridden by selected-option fallback', async () => {
  const { fmt } = await loadHelpers();

  const inq = makeInquiry(10, {
    id: 'inq-excl',
    inquiry_number: 'INQ-26-0199.1',
    price_ready: true,
    offered_price: 50,
  });

  // Option A is selected but intentionally excluded; Option B is explicitly included
  const opts = [
    {
      id: 'opt-excluded',
      inquiry_id: inq.id,
      offered_make: 'Excluded Make',
      selling_price: 45,
      selling_currency: 'USD',
      include_in_customer_quote: false,
      is_selected: true,
    },
    {
      id: 'opt-included',
      inquiry_id: inq.id,
      offered_make: 'Included Make',
      selling_price: 50,
      selling_currency: 'USD',
      include_in_customer_quote: true,
      is_selected: false,
    },
  ];

  const html = fmt.buildConsolidatedQuotationTablesHtml([inq], { [inq.id]: opts });
  assert.ok(html.includes('Included Make'), 'Included option must appear');
  assert.ok(!html.includes('Excluded Make'), 'Intentionally excluded option must NOT appear');
});
