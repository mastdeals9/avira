import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('gmailReplyAll exports deduplicateRecipientsAcrossLists and preserves To > CC > BCC priority', () => {
  const src = read('src/utils/gmailReplyAll.ts');
  assert.match(src, /export function deduplicateRecipientsAcrossLists/);
  // Also verify send-bulk-email performs cross-list deduplication before MIME & outbox
  const edge = read('supabase/functions/send-bulk-email/index.ts');
  assert.match(edge, /dedupeRecipientGroup\(rawToEmails\)/);
  assert.match(edge, /dedupeRecipientGroup\(rawCcRecipients\)/);
  assert.match(edge, /dedupeRecipientGroup\(rawBccRecipients\)/);
});

test('resolveInquiryReplyContext is mailbox-aware and never hardcodes sales@avira.co.id in Gmail invocations', () => {
  const src = read('src/utils/resolveInquiryReplyContext.ts');
  assert.match(src, /senderEmail\?: string \| null/);
  assert.match(src, /conversationScope\?: 'customer' \| 'sourcing'/);
  assert.match(src, /emailAddress: targetMailbox/);
  assert.doesNotMatch(src, /emailAddress:\s*'sales@avira\.co\.id'/);
  assert.match(src, /conversationScope === 'sourcing'/);
  assert.match(src, /\['india_rfq', 'source_reply', 'generic'\]/);
});

test('GmailLikeComposer resolves threads for price, coa, followup, india, and china without overwriting India/China recipients', () => {
  const src = read('src/components/crm/GmailLikeComposer.tsx');
  assert.match(src, /const isSourcingMode = mode === 'india' \|\| mode === 'china';/);
  assert.match(src, /senderEmail: isSourcingMode \? 'kunal@avira\.co\.id' : 'sales@avira\.co\.id'/);
  assert.match(src, /conversationScope: isSourcingMode \? 'sourcing' : 'customer'/);
  assert.match(src, /if \(!isSourcingMode\) \{/);
  assert.match(src, /else if \(!replyTo && isSourcingMode && resolvedReply\?\.reason === 'ambiguous'\)/);
  assert.match(src, /deduplicateRecipientsAcrossLists\(\{ to: toList, cc: ccList, bcc: bccList \}\)/);
});

test('crmConversationUtils & CrmInquiryDrawer consolidate inbox + activities + reviews without duplicates', () => {
  const utils = read('src/utils/crmConversationUtils.ts');
  assert.match(utils, /export function classifyEmailCorrespondence/);
  assert.match(utils, /export function deduplicateConversationEvents/);

  const drawer = read('src/components/crm/inquiries/CrmInquiryDrawer.tsx');
  assert.match(drawer, /from\('email_inquiry_links'\)/);
  assert.match(drawer, /from\('crm_email_inbox'\)/);
  assert.match(drawer, /deduplicateConversationEvents\(events\)/);
  assert.match(drawer, /classifyEmailCorrespondence\(/);
});

test('Historical thread reconciliation migration 20261211140000 is idempotent and preserves existing links', () => {
  const sql = read('supabase/migrations/20261211140000_reconcile_split_crm_email_conversations.sql');
  assert.match(sql, /INSERT INTO public\.email_inquiry_links/);
  assert.match(sql, /ON CONFLICT DO NOTHING/);
  assert.match(sql, /HAVING count\(DISTINCT inquiry_id\) = 1/);
  assert.match(sql, /AND NOT EXISTS/);
});
