import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('resolve-inquiry-thread enforces auth, active role, and inquiry scoping without exposing mailbox search', () => {
  const fn = read('supabase/functions/resolve-inquiry-thread/index.ts');

  assert.match(fn, /ALLOWED_ROLES\s*=\s*new Set\(\["admin",\s*"manager",\s*"sales",\s*"accounts"\]\)/);
  assert.match(fn, /if\s*\(!profile\?\.is_active\s*\|\|\s*!ALLOWED_ROLES\.has\(userRole\)\)/);
  assert.match(fn, /status\s*=\s*403|,\s*403\)/);
  assert.match(fn, /\.from\("crm_inquiries"\)/);
  assert.match(fn, /INQUIRY_NOT_FOUND/);
  assert.doesNotMatch(fn, /body\.query\b|params\.query\b/);
  assert.doesNotMatch(fn, /return json\(\{[^}]*(access_token|refresh_token)/);
});

test('sourcing reply context routes through resolve-inquiry-thread instead of direct gmail-inbox-list on kunal@avira.co.id', () => {
  const resolver = read('src/utils/resolveInquiryReplyContext.ts');

  assert.match(resolver, /if\s*\(conversationScope\s*===\s*'sourcing'\)\s*\{[\s\S]*?invoke\('resolve-inquiry-thread'/);
  assert.match(resolver, /targetMailbox/);
});

test('enquiryIngestion has no .catch() calls directly on Supabase Postgrest builders', () => {
  const ingestion = read('supabase/functions/_shared/enquiryIngestion.ts');

  // Ensure .insert(...).catch( or .upsert(...).catch( or .eq(...).catch( are eliminated
  assert.doesNotMatch(ingestion, /\.(?:insert|upsert|update)\([\s\S]{0,400}?\)\s*\.catch\(/);
  assert.doesNotMatch(ingestion, /\.eq\([^)]+\)\s*\.catch\(/);
});

test('send-bulk-email sanitizes RFC Message-ID headers and rejects raw Gmail hex IDs in In-Reply-To / References', () => {
  const sendFn = read('supabase/functions/send-bulk-email/index.ts');
  const inbox = read('src/components/crm/inbox/CrmOmnichannelInbox.tsx');
  const drawer = read('src/components/crm/inquiries/CrmInquiryDrawer.tsx');

  assert.match(sendFn, /function sanitizeRfcMessageIdHeader/);
  assert.match(sendFn, /function sanitizeRfcReferencesHeader/);
  assert.match(sendFn, /safeInReplyTo/);
  assert.match(sendFn, /safeReferences/);

  assert.doesNotMatch(inbox, /inReplyTo:\s*selectedConversation\.gmailMessageId/);
  assert.doesNotMatch(inbox, /references:\s*selectedConversation\.gmailMessageId/);

  assert.match(drawer, /resolveInquiryReplyContext\(/);
});
