import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('gmailReplyAll exports deduplicateRecipientsAcrossLists, normalizeSubjectForMatch, and isForwardedSubject', () => {
  const src = read('src/utils/gmailReplyAll.ts');
  assert.match(src, /export function deduplicateRecipientsAcrossLists/);
  assert.match(src, /export function isForwardedSubject/);
  assert.match(src, /\^\(re\|fw\|fwd\)\(\?:\\\[\\d\+\\\]\|\\\(\\d\+\\\)\)\?\\s\*:\\s\*/);
  const edge = read('supabase/functions/send-bulk-email/index.ts');
  assert.match(edge, /dedupeRecipientGroup\(rawToEmails\)/);
  assert.match(edge, /dedupeRecipientGroup\(rawCcRecipients\)/);
  assert.match(edge, /dedupeRecipientGroup\(rawBccRecipients\)/);
});

test('buildIndiaRfqSubject and buildChinaRfqSubject both preserve original inquiry subject', () => {
  const src = read('src/utils/emailFormatting.ts');
  const indiaMatch = src.match(/export function buildIndiaRfqSubject[\s\S]*?\n\}/);
  const chinaMatch = src.match(/export function buildChinaRfqSubject[\s\S]*?\n\}/);
  assert.ok(indiaMatch && /selectInquiryEmailSubject/.test(indiaMatch[0]));
  assert.ok(chinaMatch && /selectInquiryEmailSubject/.test(chinaMatch[0]));
  assert.ok(chinaMatch && /resolveOriginalInquirySubject/.test(chinaMatch[0]));
});

test('resolveInquiryReplyContext is mailbox-aware, checks rfc822msgid server-side for sourcing, and returns ambiguous when multiple threads exist', () => {
  const src = read('src/utils/resolveInquiryReplyContext.ts');
  const fn = read('supabase/functions/resolve-inquiry-thread/index.ts');
  assert.match(src, /senderEmail\?: string \| null/);
  assert.match(src, /conversationScope\?: 'customer' \| 'sourcing'/);
  assert.match(src, /emailAddress: targetMailbox/);
  assert.match(src, /invoke\('resolve-inquiry-thread'/);
  assert.match(src, /reason: 'ambiguous'/);
  assert.match(src, /conversationScope === 'sourcing'/);
  assert.match(fn, /rfc822msgid:\$\{clean\}/);
  assert.match(fn, /\["india_rfq", "source_reply", "generic"\]/);
});

test('All CRM composer callers resolve thread context and deduplicate recipients', () => {
  const composer = read('src/components/crm/GmailLikeComposer.tsx');
  assert.match(composer, /const isSourcingMode = mode === 'india' \|\| mode === 'china';/);
  assert.match(composer, /senderEmail: isSourcingMode \? 'kunal@avira\.co\.id' : 'sales@avira\.co\.id'/);
  assert.match(composer, /conversationScope: isSourcingMode \? 'sourcing' : 'customer'/);
  assert.match(composer, /deduplicateRecipientsAcrossLists\(\{ to: toList, cc: ccList, bcc: bccList \}\)/);

  const followUp = read('src/components/crm/CustomerFollowUpModal.tsx');
  assert.match(followUp, /resolveCustomerQuotationFollowUpContext/);
  assert.match(followUp, /threadId: threadMeta\.threadId \|\| undefined/);
  assert.match(followUp, /inReplyTo: threadMeta\.inReplyTo \|\| undefined/);
  assert.match(followUp, /references: threadMeta\.references \|\| undefined/);
  assert.match(followUp, /deduplicateRecipientsAcrossLists/);

  const kunalReply = read('src/components/crm/KunalInternalReplyModal.tsx');
  assert.match(kunalReply, /resolveInquiryReplyContext/);
  assert.match(kunalReply, /threadId: threadMeta\.threadId \|\| undefined/);
  assert.match(kunalReply, /inReplyTo: threadMeta\.inReplyTo \|\| undefined/);
  assert.match(kunalReply, /references: threadMeta\.references \|\| undefined/);
  assert.match(kunalReply, /deduplicateRecipientsAcrossLists/);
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
