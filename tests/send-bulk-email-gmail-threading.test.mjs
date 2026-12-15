import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';

function decodeBase64Url(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  return Buffer.from(b64, 'base64').toString('utf8');
}

test('send-bulk-email Edge Function sends { raw, threadId } with RFC 2822 In-Reply-To/References to Gmail API and links inquiryId', async () => {
  const srcPath = path.resolve('supabase/functions/send-bulk-email/index.ts');
  let source = fs.readFileSync(srcPath, 'utf8');

  // Replace Deno/JSR/relative imports with test doubles so we execute the exact Edge Function handler
  source = source
    .replace('import "jsr:@supabase/functions-js/edge-runtime.d.ts";', '')
    .replace('import { createClient } from "npm:@supabase/supabase-js@2.57.4";', 'const { createClient } = globalThis.__testDeps;')
    .replace('import { getGmailConnectionSecret } from "../_shared/gmailSecrets.ts";', 'const { getGmailConnectionSecret } = globalThis.__testDeps;')
    .replace('import { mirrorOutboundEmail, runOutboundReconciliationSweep } from "../_shared/enquiryIngestion.ts";', 'const { mirrorOutboundEmail, runOutboundReconciliationSweep } = globalThis.__testDeps;')
    .replace('import { buildSenderDisplayNameMapFromRows, resolveMailboxDisplayName } from "../_shared/senderIdentity.ts";', 'const { buildSenderDisplayNameMapFromRows, resolveMailboxDisplayName } = globalThis.__testDeps;');

  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  let capturedHandler = null;
  const insertedActivities = [];
  const mirroredCalls = [];
  const gmailApiRequests = [];

  const mockSupabase = {
    auth: {
      getUser: async () => ({ data: { user: { id: '1075a773-bb55-4296-bc71-af2eab9a0780' } }, error: null }),
    },
    from(table) {
      const chain = {
        _table: table,
        _eq: {},
        select() { return chain; },
        eq(col, val) { chain._eq[col] = val; return chain; },
        ilike() { return chain; },
        gte() { return chain; },
        lte() { return chain; },
        not() { return chain; },
        is() { return chain; },
        neq() { return chain; },
        in() { return chain; },
        order() { return chain; },
        limit() { return chain; },
        then(resolve) { return resolve({ data: [], error: null }); },
        maybeSingle: async () => {
          if (table === 'user_profiles') {
            return { data: { id: '1075a773-bb55-4296-bc71-af2eab9a0780', role: 'admin', is_active: true }, error: null };
          }
          if (table === 'gmail_connections') {
            return {
              data: {
                id: 'conn-sales-1',
                user_id: '1075a773-bb55-4296-bc71-af2eab9a0780',
                email_address: 'sales@avira.co.id',
                access_token: 'mock-access-token',
                refresh_token: 'mock-refresh-token',
                access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
              },
              error: null,
            };
          }
          return { data: { id: 'act-999' }, error: null };
        },
        insert(payload) {
          if (table === 'crm_email_activities') {
            insertedActivities.push(payload);
          }
          return chain;
        },
      };
      return chain;
    },
  };

  globalThis.__testDeps = {
    createClient: () => mockSupabase,
    getGmailConnectionSecret: async () => ({
      id: 'conn-sales-1',
      user_id: '1075a773-bb55-4296-bc71-af2eab9a0780',
      email_address: 'sales@avira.co.id',
      access_token: 'mock-gmail-token',
      refresh_token: 'mock-refresh-token',
      access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
    }),
    mirrorOutboundEmail: async (_sb, payload) => {
      mirroredCalls.push(payload);
      return { success: true, conversationId: 'conv-1' };
    },
    runOutboundReconciliationSweep: async () => ({}),
    buildSenderDisplayNameMapFromRows: () => ({}),
    resolveMailboxDisplayName: () => 'PT. Avira Parama Farma',
  };

  globalThis.Deno = {
    env: {
      get: (k) => ({
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-key',
        SUPABASE_ANON_KEY: 'anon-key',
      }[k]),
    },
    serve: (handler) => {
      capturedHandler = handler;
    },
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
      const parsedBody = JSON.parse(init.body);
      gmailApiRequests.push({ url: String(url), headers: init.headers, body: parsedBody });
      return new Response(JSON.stringify({ id: 'gmail-sent-msg-123', threadId: 'orig-thread-abc' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  };

  try {
    await import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`);
    assert.ok(typeof capturedHandler === 'function', 'Deno.serve handler must be registered');

    const req = new Request('https://example.supabase.co/functions/v1/send-bulk-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-jwt-token',
      },
      body: JSON.stringify({
        workflowType: 'customer_quote',
        requiredSenderEmail: 'sales@avira.co.id',
        senderEmail: 'sales@avira.co.id',
        toEmails: ['buyer@kalbe.co.id'],
        cc: ['qa@kalbe.co.id'],
        subject: 'Re: RFQ Oxomemazine 25 kg',
        body: '<p>Quotation attached</p>',
        isHtml: true,
        inquiryId: 'inq-uuid-1',
        threadId: 'orig-thread-abc',
        inReplyTo: '<orig-msg-1@mail.gmail.com>',
        references: '<prev-ref@mail.gmail.com> <orig-msg-1@mail.gmail.com>',
      }),
    });

    const resp = await capturedHandler(req);
    const json = await resp.json();

    assert.equal(resp.status, 200);
    assert.equal(json.success, true);
    assert.equal(json.messageId, 'gmail-sent-msg-123');
    assert.equal(json.threadId, 'orig-thread-abc');
    assert.equal(json.senderEmail, 'sales@avira.co.id');

    // Verify actual Gmail API request payload
    assert.equal(gmailApiRequests.length, 1);
    assert.equal(gmailApiRequests[0].headers.Authorization, 'Bearer mock-gmail-token');
    assert.equal(gmailApiRequests[0].body.threadId, 'orig-thread-abc');
    assert.ok(typeof gmailApiRequests[0].body.raw === 'string' && gmailApiRequests[0].body.raw.length > 0);

    const decodedMime = decodeBase64Url(gmailApiRequests[0].body.raw);
    assert.match(decodedMime, /^From: .*sales@avira\.co\.id/m);
    assert.match(decodedMime, /^To: buyer@kalbe\.co\.id/m);
    assert.match(decodedMime, /^Cc: qa@kalbe\.co\.id/m);
    assert.match(decodedMime, /^In-Reply-To: <orig-msg-1@mail\.gmail\.com>/m);
    assert.match(decodedMime, /^References: <prev-ref@mail\.gmail\.com> <orig-msg-1@mail\.gmail\.com>/m);
    const expectedEncodedSubject = `=?utf-8?B?${Buffer.from('Re: RFQ Oxomemazine 25 kg').toString('base64')}?=`;
    assert.ok(decodedMime.includes(`Subject: ${expectedEncodedSubject}`), 'Subject header must contain Base64-encoded UTF-8 subject');

    // Verify inquiry linking in both crm_email_activities and mirrorOutboundEmail
    assert.equal(insertedActivities.length, 1);
    assert.equal(insertedActivities[0].inquiry_id, 'inq-uuid-1');
    assert.equal(insertedActivities[0].gmail_message_id, 'gmail-sent-msg-123');
    assert.equal(insertedActivities[0].gmail_thread_id, 'orig-thread-abc');

    assert.equal(mirroredCalls.length, 1);
    assert.equal(mirroredCalls[0].inquiryId, 'inq-uuid-1');
    assert.equal(mirroredCalls[0].messageId, 'gmail-sent-msg-123');
    assert.equal(mirroredCalls[0].threadId, 'orig-thread-abc');
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.__testDeps;
    delete globalThis.Deno;
  }
});
