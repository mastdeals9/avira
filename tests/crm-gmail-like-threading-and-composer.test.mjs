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

const gmailReplyAll = loadTsModule('src/utils/gmailReplyAll.ts');
const convUtils = loadTsModule('src/utils/crmConversationUtils.ts');

function makeSupabaseMock({
  inboxRows = [],
  emailLinks = [],
  supplierReviews = [],
  gmailListMessages = [],
  gmailThreadsById = {},
} = {}) {
  return {
    from(table) {
      const filters = [];
      const builder = {
        select() { return builder; },
        eq(col, val) { filters.push({ type: 'eq', col, val }); return builder; },
        in(col, val) { filters.push({ type: 'in', col, val }); return builder; },
        ilike(col, val) { filters.push({ type: 'ilike', col, val }); return builder; },
        order() { return builder; },
        limit() { return builder; },
        maybeSingle() {
          return builder.then(({ data }) => ({ data: data[0] ?? null, error: null }));
        },
        then(resolve) {
          let rows = [];
          if (table === 'crm_email_inbox') rows = inboxRows;
          else if (table === 'email_inquiry_links') rows = emailLinks;
          else if (table === 'kunal_ai_email_reviews') rows = supplierReviews;
          const filtered = rows.filter((r) =>
            filters.every((f) => {
              if (f.type === 'eq') return r[f.col] === f.val;
              if (f.type === 'in') return f.val.includes(r[f.col]);
              if (f.type === 'ilike') return String(r[f.col] || '').toLowerCase() === String(f.val).toLowerCase();
              return true;
            })
          );
          return Promise.resolve({ data: filtered, error: null }).then(resolve);
        },
      };
      return builder;
    },
    functions: {
      async invoke(fnName, { body }) {
        if (fnName === 'gmail-inbox-list') {
          return { data: { success: true, messages: gmailListMessages }, error: null };
        }
        if (fnName === 'gmail-inbox-message') {
          const tId = body.threadId || body.messageId;
          const msgs = gmailThreadsById[tId] || [];
          if (msgs.length === 0) {
            return { data: { success: false }, error: null };
          }
          return {
            data: {
              success: true,
              message: msgs[msgs.length - 1],
              thread_messages: msgs,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    },
  };
}

const INQ_0159_CRITERIA = {
  inquiryId: '426bd874-b545-44a0-9170-28cfa988ae17',
  inquiryNumber: 'INQ-26-0159',
  companyName: 'PT. Mahakam Beta Farma',
  productName: 'Non GMO Soy Lecithin',
  contactEmail: 'adam.setiono@mbf.co.id, shely.pransischa@mbf.co.id',
  subjectHint: 'Re: Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )',
  fallbackSubject: 'Quotation – PT. Mahakam Beta Farma – Non GMO Soy Lecithin – INQ-26-0159',
  senderEmail: 'sales@avira.co.id',
  conversationScope: 'customer',
};

test('1. Same customer, unrelated recent email (Jakarta catch-up): contact match alone cannot select a thread', async () => {
  const jakartaThreadId = '1a25f6bf562b84b2';
  const jakartaMsg = {
    messageId: '1a262b35287b63e6',
    threadId: jakartaThreadId,
    subject: 'Re: Silaturahmi & Brief Catch-Up in Jakarta (Dec 16–17) – PT Avira Parama Farma',
    from: 'Adam Setiono <adam.setiono@mbf.co.id>',
    to: 'sales@avira.co.id, someone.else@mbf.co.id',
    cc: 'extra@mbf.co.id',
    date: new Date().toISOString(),
    snippet: 'Sure, let us meet in Jakarta on Dec 16-17 for a brief catch-up.',
  };

  const mockSupabase = makeSupabaseMock({
    gmailListMessages: [jakartaMsg],
    gmailThreadsById: { [jakartaThreadId]: [jakartaMsg] },
  });
  const resolver = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: mockSupabase },
  });

  const scored = resolver.scoreCustomerConversationCandidate(jakartaMsg, INQ_0159_CRITERIA);
  assert.equal(scored.hasStrongEvidence, false);

  const res = await resolver.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(res.found, false);
  assert.equal(res.reason, 'not_found');
  assert.equal(res.threadId, undefined);
  assert.equal(res.subject, INQ_0159_CRITERIA.fallbackSubject);
});

test('2. Same customer, multiple plausible conversations: ambiguous matches require user confirmation', async () => {
  const cand1 = {
    messageId: 'msg-soy-1',
    threadId: 'thread-soy-1',
    subject: 'Inquiry: Non GMO Soy Lecithin - Batch 1',
    from: 'Adam Setiono <adam.setiono@mbf.co.id>',
    to: 'sales@avira.co.id',
    date: new Date().toISOString(),
    snippet: 'Please quote Non GMO Soy Lecithin 500 kg',
    body: 'Please quote Non GMO Soy Lecithin 500 kg',
  };
  const cand2 = {
    messageId: 'msg-soy-2',
    threadId: 'thread-soy-2',
    subject: 'Inquiry: Non GMO Soy Lecithin - Batch 2',
    from: 'Shely <shely.pransischa@mbf.co.id>',
    to: 'sales@avira.co.id',
    date: new Date().toISOString(),
    snippet: 'Updated volume for Non GMO Soy Lecithin',
    body: 'Updated volume for Non GMO Soy Lecithin',
  };

  const mockSupabase = makeSupabaseMock({
    gmailListMessages: [cand1, cand2],
    gmailThreadsById: {
      'thread-soy-1': [cand1],
      'thread-soy-2': [cand2],
    },
  });
  const resolver = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: mockSupabase },
  });

  const res = await resolver.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(res.found, false);
  assert.equal(res.reason, 'ambiguous');
  assert.equal(res.matchConfidence, 'suggested');
  assert.equal(res.candidates?.length, 2);
  assert.equal(res.candidates[0].threadMessages?.length, 1);
});

test('3. Exact authoritative Gmail link: correct thread is selected with oldest-to-newest messages', async () => {
  const m1 = {
    messageId: 'msg-auth-1',
    threadId: 'thread-auth-1',
    rfcMessageId: '<orig-1@mbf.co.id>',
    subject: 'RFQ Non GMO Soy Lecithin',
    from: 'adam.setiono@mbf.co.id',
    to: 'sales@avira.co.id',
    date: '2026-12-04T08:00:00Z',
    body: 'First customer message',
  };
  const m2 = {
    messageId: 'msg-auth-2',
    threadId: 'thread-auth-1',
    rfcMessageId: '<reply-2@avira.co.id>',
    references: '<orig-1@mbf.co.id>',
    subject: 'Re: RFQ Non GMO Soy Lecithin',
    from: 'sales@avira.co.id',
    to: 'adam.setiono@mbf.co.id',
    date: '2026-12-05T09:00:00Z',
    body: 'Sales acknowledgement',
  };

  const mockSupabase = makeSupabaseMock({
    emailLinks: [
      {
        inquiry_id: INQ_0159_CRITERIA.inquiryId,
        gmail_message_id: 'msg-auth-1',
        gmail_thread_id: 'thread-auth-1',
        link_type: 'customer_inquiry',
      },
    ],
    gmailThreadsById: {
      'thread-auth-1': [m1, m2],
    },
  });
  const resolver = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: mockSupabase },
  });

  const res = await resolver.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(res.found, true);
  assert.equal(res.reason, 'found');
  assert.equal(res.matchConfidence, 'verified');
  assert.equal(res.threadId, 'thread-auth-1');
  assert.equal(res.mailbox, 'sales@avira.co.id');
  assert.equal(res.subject, 'Re: RFQ Non GMO Soy Lecithin');
  assert.deepEqual(res.to, ['adam.setiono@mbf.co.id']);
  assert.equal(res.threadMessages?.length, 2);
  assert.equal(res.threadMessages[0].messageId, 'msg-auth-1');
  assert.equal(res.threadMessages[1].messageId, 'msg-auth-2');
});

test('4 & 5 & 6. Composer protects To/CC/BCC/Subject from async overwrites, cancels stale lookups, and never auto-inserts guessed links', () => {
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/GmailLikeComposer.tsx'), 'utf8');

  // Manual-edit refs for all four fields
  assert.match(composerSrc, /toManuallyEditedRef/);
  assert.match(composerSrc, /ccManuallyEditedRef/);
  assert.match(composerSrc, /bccManuallyEditedRef/);
  assert.match(composerSrc, /subjectManuallyEditedRef/);

  // Effect-level cancellation + generation counter (cleanup returned directly from useEffect, NOT inside async fn)
  assert.match(composerSrc, /const gen = \+\+initGenRef\.current;/);
  assert.match(composerSrc, /if \(cancelled \|\| gen !== initGenRef\.current\) return;/);
  assert.match(composerSrc, /initialiseComposer\(\);\s*return \(\) => \{ cancelled = true; \};/);

  // No auto-insert of matchedViaSearch into email_inquiry_links
  assert.doesNotMatch(composerSrc, /resolvedReply\.matchedViaSearch/);
});

test('7. Supplier email threads cannot be selected for customer quotations', async () => {
  const supplierMsg = {
    messageId: 'msg-sup-1',
    threadId: 'thread-sup-1',
    subject: 'Pricing Request – PT. Mahakam Beta Farma – Non GMO Soy Lecithin – INQ-26-0159',
    from: 'kunal@avira.co.id',
    to: 'sonal@shubham.co.in',
    date: new Date().toISOString(),
    body: 'Please quote Non GMO Soy Lecithin',
  };

  const mockSupabase = makeSupabaseMock({
    emailLinks: [
      {
        inquiry_id: INQ_0159_CRITERIA.inquiryId,
        gmail_message_id: 'msg-sup-1',
        gmail_thread_id: 'thread-sup-1',
        link_type: 'india_rfq',
      },
    ],
    gmailListMessages: [supplierMsg],
    gmailThreadsById: { 'thread-sup-1': [supplierMsg] },
  });
  const resolver = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: mockSupabase },
  });

  const res = await resolver.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(res.found, false);
  assert.equal(res.threadId, undefined);
});

test('8. Repeated Re: prefixes are normalized cleanly', () => {
  assert.equal(
    gmailReplyAll.normalizeReplySubject('Re: Re: Sourcing - Project Percepatan Diversifikasi BB API'),
    'Re: Sourcing - Project Percepatan Diversifikasi BB API'
  );
  assert.equal(
    gmailReplyAll.buildReplySubject('RE: re[2]:   RFQ Soy Lecithin', 'Fallback'),
    'Re: RFQ Soy Lecithin'
  );
  assert.equal(
    gmailReplyAll.buildReplySubject('', 'Quotation – PT. Mahakam Beta Farma – Non GMO Soy Lecithin – INQ-26-0159'),
    'Quotation – PT. Mahakam Beta Farma – Non GMO Soy Lecithin – INQ-26-0159'
  );
});

test('9 & 10. Composer renders Gmail-like conversation panel, candidate confirmation controls, and Thread ID delivery status', () => {
  const composerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/GmailLikeComposer.tsx'), 'utf8');

  assert.match(composerSrc, /Verified Gmail conversation/);
  assert.match(composerSrc, /Suggested conversation — confirmation required/);
  assert.match(composerSrc, /New unthreaded email/);
  assert.match(composerSrc, /Gmail lookup failed/);
  assert.match(composerSrc, /Use This Conversation/);
  assert.match(composerSrc, /Send as New Email/);
  assert.match(composerSrc, /conversationMessages\.map\(/);
  assert.match(composerSrc, /Accepted by Gmail/);
  assert.match(composerSrc, /Thread ID: \{lastDelivery\.threadId\}/);
  assert.match(composerSrc, /Open in Gmail/);
});

test('11. Inquiry Context Timeline & Drawer retrieve verified Gmail threads separately for customer vs supplier and deduplicate', () => {
  const targets = convUtils.buildVerifiedThreadTargets({
    links: [
      { gmail_message_id: 'c1', gmail_thread_id: 'tc1', link_type: 'customer_inquiry' },
      { gmail_message_id: 'c2', gmail_thread_id: 'tc1', link_type: 'customer_quote' },
      { gmail_message_id: 's1', gmail_thread_id: 'ts1', link_type: 'india_rfq' },
      { gmail_message_id: 's2', gmail_thread_id: 'ts1', link_type: 'source_reply' },
    ],
  });

  assert.equal(targets.length, 2);
  assert.deepEqual(
    targets.map((t) => ({ threadId: t.threadId, cls: t.correspondenceClass, mailbox: t.mailbox })),
    [
      { threadId: 'tc1', cls: 'customer', mailbox: 'sales@avira.co.id' },
      { threadId: 'ts1', cls: 'supplier', mailbox: 'kunal@avira.co.id' },
    ]
  );

  const tableSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/InquiryTableExcel.tsx'), 'utf8');
  const drawerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/crm/inquiries/CrmInquiryDrawer.tsx'), 'utf8');
  assert.match(tableSrc, /buildVerifiedThreadTargets\(/);
  assert.match(tableSrc, /deduplicateConversationEvents\(/);
  assert.match(drawerSrc, /buildVerifiedThreadTargets\(/);
  assert.match(drawerSrc, /deduplicateConversationEvents\(/);
});

test('12. Legacy unverified customer_inquiry link (created_by=null) with unrelated subject is rejected; user-confirmed link works', async () => {
  const jakartaThreadId = '1a25f6bf562b84b2';
  const jakartaMsg = {
    messageId: '1a262b35287b63e6',
    threadId: jakartaThreadId,
    subject: 'Re: Silaturahmi & Brief Catch-Up in Jakarta (Dec 16–17) – PT Avira Parama Farma',
    from: 'Adam Setiono <adam.setiono@mbf.co.id>',
    to: 'sales@avira.co.id',
    date: '2026-12-10T10:07:20Z',
    snippet: 'Brief catch-up in Jakarta Dec 16-17',
    body: 'Brief catch-up in Jakarta Dec 16-17',
  };

  const unverifiedSupabase = makeSupabaseMock({
    emailLinks: [
      {
        inquiry_id: INQ_0159_CRITERIA.inquiryId,
        gmail_message_id: '1a262b35287b63e6',
        gmail_thread_id: jakartaThreadId,
        link_type: 'customer_inquiry',
        created_by: null,
      },
    ],
    gmailThreadsById: { [jakartaThreadId]: [jakartaMsg] },
  });
  const resolver1 = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: unverifiedSupabase },
  });

  const rejectedRes = await resolver1.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(rejectedRes.found, false);
  assert.equal(rejectedRes.threadId, undefined);

  // buildVerifiedThreadTargets flags unverified legacy links for validation and excludes them when requested
  const flaggedTargets = convUtils.buildVerifiedThreadTargets({
    links: [
      {
        gmail_message_id: '1a262b35287b63e6',
        gmail_thread_id: jakartaThreadId,
        link_type: 'customer_inquiry',
        created_by: null,
      },
    ],
  });
  assert.equal(flaggedTargets.length, 1);
  assert.equal(flaggedTargets[0].requiresValidation, true);

  const excludedTargets = convUtils.buildVerifiedThreadTargets({
    links: [
      {
        gmail_message_id: '1a262b35287b63e6',
        gmail_thread_id: jakartaThreadId,
        link_type: 'customer_inquiry',
        created_by: null,
      },
    ],
    excludeUnverifiedLegacyLinks: true,
  });
  assert.equal(excludedTargets.length, 0);

  // Explicitly user-confirmed link (created_by != null) still resolves as verified
  const confirmedSupabase = makeSupabaseMock({
    emailLinks: [
      {
        inquiry_id: INQ_0159_CRITERIA.inquiryId,
        gmail_message_id: '1a262b35287b63e6',
        gmail_thread_id: jakartaThreadId,
        link_type: 'customer_inquiry',
        created_by: '1075a773-bb55-4296-bc71-af2eab9a0780',
      },
    ],
    gmailThreadsById: { [jakartaThreadId]: [jakartaMsg] },
  });
  const resolver2 = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: confirmedSupabase },
  });
  const confirmedRes = await resolver2.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(confirmedRes.found, true);
  assert.equal(confirmedRes.threadId, jakartaThreadId);
  assert.equal(confirmedRes.matchConfidence, 'verified');
});

test('13. INQ-26-0159 full-history saved mail_subject search finds older Sales thread, preserves Re: subject & headers, and ignores Jakarta catch-up', async () => {
  const queriesSeen = [];
  const origThreadId = 'thread-orig-0159';
  const origMsg = {
    messageId: 'msg-orig-0159',
    threadId: origThreadId,
    rfcMessageId: '<orig-0159@mbf.co.id>',
    references: '<root-0159@mbf.co.id>',
    subject: 'Re: Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )',
    from: 'Adam Setiono <adam.setiono@mbf.co.id>',
    to: 'sales@avira.co.id',
    cc: 'shely.pransischa@mbf.co.id',
    date: '2026-12-04T06:30:00Z', // Older than 7 days
    snippet: 'Dear Avira team, please share quotation for our diversification project.',
    body: 'Dear Avira team, please share quotation for our diversification project.',
  };
  const jakartaMsg = {
    messageId: '1a262b35287b63e6',
    threadId: '1a25f6bf562b84b2',
    subject: 'Re: Silaturahmi & Brief Catch-Up in Jakarta (Dec 16–17) – PT Avira Parama Farma',
    from: 'Adam Setiono <adam.setiono@mbf.co.id>',
    to: 'sales@avira.co.id',
    date: new Date().toISOString(),
    snippet: 'Brief catch-up in Jakarta Dec 16-17',
    body: 'Brief catch-up in Jakarta Dec 16-17',
  };

  const mockSupabase = {
    from(table) {
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        in() { return builder; },
        ilike() { return builder; },
        order() { return builder; },
        limit() { return builder; },
        maybeSingle() { return Promise.resolve({ data: null, error: null }); },
        then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); },
      };
      return builder;
    },
    functions: {
      async invoke(fnName, { body }) {
        if (fnName === 'gmail-inbox-list') {
          queriesSeen.push(body.query);
          // Older 2026-12-04 thread is only matched when NOT restricted to newer_than:7d
          if (body.query.includes('subject:"Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )"') && !body.query.includes('newer_than:7d')) {
            return { data: { success: true, messages: [origMsg] }, error: null };
          }
          if (body.query.includes('newer_than:7d')) {
            return { data: { success: true, messages: [jakartaMsg] }, error: null };
          }
          return { data: { success: true, messages: [] }, error: null };
        }
        if (fnName === 'gmail-inbox-message') {
          const tId = body.threadId || body.messageId;
          if (tId === origThreadId || tId === 'msg-orig-0159') {
            return { data: { success: true, message: origMsg, thread_messages: [origMsg] }, error: null };
          }
          if (tId === jakartaMsg.threadId || tId === jakartaMsg.messageId) {
            return { data: { success: true, message: jakartaMsg, thread_messages: [jakartaMsg] }, error: null };
          }
        }
        return { data: { success: false }, error: null };
      },
    },
  };

  const resolver = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: mockSupabase },
  });

  const res = await resolver.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.ok(
    queriesSeen.some(
      (q) =>
        q.includes('subject:"Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )"') &&
        !q.includes('newer_than:7d')
    ),
    'Must search full Sales mailbox history using saved subject without newer_than:7d'
  );
  assert.equal(res.found, true);
  assert.equal(res.reason, 'found');
  assert.equal(res.matchConfidence, 'verified');
  assert.equal(res.threadId, origThreadId);
  assert.equal(
    res.subject,
    'Re: Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )'
  );
  assert.equal(res.inReplyTo, '<orig-0159@mbf.co.id>');
  assert.equal(res.references, '<root-0159@mbf.co.id> <orig-0159@mbf.co.id>');
  assert.deepEqual(res.to, ['adam.setiono@mbf.co.id']);
  assert.deepEqual(res.cc, ['shely.pransischa@mbf.co.id']);
  assert.equal(res.threadMessages?.length, 1);
  assert.equal(res.matchedViaSearch, undefined);
});

test('14. Multiple strongly verified threads with same subject require explicit user selection', async () => {
  const m1 = {
    messageId: 'msg-dup-1',
    threadId: 'thread-dup-1',
    subject: 'Re: Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )',
    from: 'adam.setiono@mbf.co.id',
    to: 'sales@avira.co.id',
    date: '2026-12-04T06:30:00Z',
    snippet: 'Thread 1',
    body: 'Thread 1',
  };
  const m2 = {
    messageId: 'msg-dup-2',
    threadId: 'thread-dup-2',
    subject: 'Re: Sourcing - Project Percepatan Diversifikasi BB API ( Relaksasi Regulasi BPOM )',
    from: 'shely.pransischa@mbf.co.id',
    to: 'sales@avira.co.id',
    date: '2026-12-04T07:30:00Z',
    snippet: 'Thread 2',
    body: 'Thread 2',
  };

  const mockSupabase = makeSupabaseMock({
    gmailListMessages: [m1, m2],
    gmailThreadsById: {
      'thread-dup-1': [m1],
      'thread-dup-2': [m2],
    },
  });

  const resolver = loadTsModule('src/utils/resolveInquiryReplyContext.ts', {
    '../lib/supabase': { supabase: mockSupabase },
  });

  const res = await resolver.resolveInquiryReplyContext(INQ_0159_CRITERIA);
  assert.equal(res.found, false);
  assert.equal(res.reason, 'ambiguous');
  assert.equal(res.candidates?.length, 2);
});
