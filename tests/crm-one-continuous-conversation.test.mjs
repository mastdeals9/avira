import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function loadResolverModule() {
  const src = read('supabase/functions/resolve-inquiry-thread/resolver.ts');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`;
  return await import(dataUrl);
}

test('resolve-inquiry-thread enforces auth, active role, mailbox allowlist, and sourceEmailId ownership', () => {
  const fn = read('supabase/functions/resolve-inquiry-thread/index.ts');

  assert.match(fn, /ALLOWED_ROLES\s*=\s*new Set\(\["admin",\s*"manager",\s*"sales",\s*"accounts"\]\)/);
  assert.match(fn, /isSupportedTargetMailbox\(targetMailbox\)/);
  assert.match(fn, /INVALID_TARGET_MAILBOX/);
  assert.match(fn, /SOURCE_EMAIL_MISMATCH/);
  assert.match(fn, /INQUIRY_NOT_FOUND/);
  assert.doesNotMatch(fn, /body\.query\b|params\.query\b/);
  assert.doesNotMatch(fn, /return json\(\{[^}]*(access_token|refresh_token)/);
});

test('Sanbe INQ-26-0173: prioritizes original inquiry RFC Message-ID and rejects disconnected sourcing link 1a277e67174e95fa', async () => {
  const { resolveSourcingConversation } = await loadResolverModule();

  const rootMeta = {
    messageId: '1a277dc83907b754',
    threadId: 'sales-thread-1a277dc8',
    subject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
    from: 'aanvi@anzen.co.in',
    to: 'sales@avira.co.id',
    cc: 'kunal@avira.co.id',
    date: '2026-12-15T04:08:22Z',
    snippet: 'Please quote Diphenhydramine HCL',
    rfcMessageId: '<orig-sanbe-msg@mail.gmail.com>',
    references: undefined,
  };

  const result = await resolveSourcingConversation({
    targetMailbox: 'kunal@avira.co.id',
    fallbackSubject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
    rootMeta,
    origInboxSubject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
    // Disconnected sourcing link present in DB
    candidateSourcingThreads: [{ messageId: '1a277e67174e95fa', threadId: '1a277e67174e95fa' }],
    deps: {
      findMessageByRfcId: async (rfcId) => {
        assert.equal(rfcId, '<orig-sanbe-msg@mail.gmail.com>');
        return {
          messageId: 'kunal-orig-msg-1',
          threadId: 'kunal-orig-thread-1',
          subject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
          from: 'aanvi@anzen.co.in',
          to: 'sales@avira.co.id',
          cc: 'kunal@avira.co.id',
          date: '2026-12-15T04:08:22Z',
          snippet: 'Please quote',
          rfcMessageId: '<orig-sanbe-msg@mail.gmail.com>',
        };
      },
      fetchThreadMeta: async (threadId) => {
        if (threadId === 'kunal-orig-thread-1') {
          return [
            {
              messageId: 'kunal-orig-msg-1',
              threadId: 'kunal-orig-thread-1',
              subject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
              from: 'aanvi@anzen.co.in',
              to: 'sales@avira.co.id',
              cc: 'kunal@avira.co.id',
              date: '2026-12-15T04:08:22Z',
              snippet: 'Please quote',
              rfcMessageId: '<orig-sanbe-msg@mail.gmail.com>',
            },
          ];
        }
        // Disconnected thread 1a277e67174e95fa has NO ancestry to <orig-sanbe-msg@mail.gmail.com>
        return [
          {
            messageId: '1a277e67174e95fa',
            threadId: '1a277e67174e95fa',
            subject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
            from: 'kunal@avira.co.id',
            to: 'sonal@shubham.co.in',
            cc: '',
            date: '2026-12-15T04:12:01Z',
            snippet: 'RFQ',
            rfcMessageId: '<disconnected-rfq@mail.gmail.com>',
          },
        ];
      },
      fetchMessageMeta: async () => null,
    },
  });

  assert.equal(result.found, true);
  assert.equal(result.threadId, 'kunal-orig-thread-1');
  assert.equal(result.inReplyTo, '<orig-sanbe-msg@mail.gmail.com>');
  assert.equal(result.references, '<orig-sanbe-msg@mail.gmail.com>');
  assert.deepEqual(result.rejectedDisconnectedThreadIds, ['1a277e67174e95fa']);
});

test('Resolver NEVER returns found: true without a target-mailbox threadId and never picks a disconnected DB link', async () => {
  const { resolveSourcingConversation } = await loadResolverModule();

  const rootMeta = {
    messageId: '1a277dc83907b754',
    threadId: 'sales-thread-1a277dc8',
    subject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
    from: 'aanvi@anzen.co.in',
    to: 'sales@avira.co.id',
    cc: '',
    date: '2026-12-15T04:08:22Z',
    snippet: 'Please quote',
    rfcMessageId: '<orig-sanbe-msg@mail.gmail.com>',
  };

  const result = await resolveSourcingConversation({
    targetMailbox: 'kunal@avira.co.id',
    fallbackSubject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
    rootMeta,
    origInboxSubject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
    candidateSourcingThreads: [{ messageId: '1a277e67174e95fa', threadId: '1a277e67174e95fa' }],
    deps: {
      findMessageByRfcId: async () => null,
      fetchThreadMeta: async () => [
        {
          messageId: '1a277e67174e95fa',
          threadId: '1a277e67174e95fa',
          subject: 'Re: Sanbe_diphenhydramine ex supriya 100kg',
          from: 'kunal@avira.co.id',
          to: 'sonal@shubham.co.in',
          cc: '',
          date: '2026-12-15T04:12:01Z',
          snippet: 'RFQ',
          rfcMessageId: '<disconnected-rfq@mail.gmail.com>',
        },
      ],
      fetchMessageMeta: async () => null,
    },
  });

  assert.equal(result.found, false);
  assert.equal(result.reason, 'missing_mailbox_thread');
  assert.equal(result.threadId, undefined);
  assert.deepEqual(result.rejectedDisconnectedThreadIds, ['1a277e67174e95fa']);
});

test('Omnichannel Inbox preserves rfcMessageId and references and never passes Gmail hex IDs as In-Reply-To', () => {
  const inbox = read('src/components/crm/inbox/CrmOmnichannelInbox.tsx');
  const sendFn = read('supabase/functions/send-bulk-email/index.ts');
  const composer = read('src/components/crm/GmailLikeComposer.tsx');

  assert.match(inbox, /rfcMessageId:\s*m\.rfcMessageId/);
  assert.match(inbox, /references:\s*m\.references/);
  assert.match(inbox, /inReplyTo:\s*validRfcId/);
  assert.match(inbox, /references:\s*resolvedReferences/);
  assert.doesNotMatch(inbox, /inReplyTo:\s*selectedConversation\.gmailMessageId/);

  assert.match(sendFn, /function sanitizeRfcMessageIdHeader/);
  assert.match(composer, /mode === 'india' \|\| mode === 'china'/);
  assert.match(composer, /replyLookupReason === 'missing_mailbox_thread'/);
});

test('enquiryIngestion has no .catch() calls directly on Supabase Postgrest builders', () => {
  const ingestion = read('supabase/functions/_shared/enquiryIngestion.ts');
  assert.doesNotMatch(ingestion, /\.(?:insert|upsert|update)\([\s\S]{0,400}?\)\s*\.catch\(/);
  assert.doesNotMatch(ingestion, /\.eq\([^)]+\)\s*\.catch\(/);
});
