import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('process_crm_email_delivery_outbox handles india, china, partial quotes, and non-downgrade', () => {
  const sql = read('supabase/migrations/20261211120000_reconcile_crm_email_outbox_india_china_and_partial_quotes.sql');
  assert.match(sql, /ELSIF v_row\.mode = 'india' THEN/);
  assert.match(sql, /sent_to_india = true/);
  assert.match(sql, /ELSIF v_row\.mode = 'china' THEN/);
  assert.match(sql, /WHEN source_status IN \('received', 'partial_received', 'unavailable'\) THEN source_status/);
  assert.match(sql, /v_has_quoted_list := COALESCE\(array_length\(v_row\.quoted_inquiry_ids, 1\), 0\) > 0;/);
  assert.match(sql, /IF v_row\.is_customer_directed AND v_is_quoted THEN/);
  // Historical backfill updates crm_inquiries without inserting duplicate activities
  assert.match(sql, /FROM public\.crm_email_delivery_outbox\s+WHERE mode IN \('india', 'china'\)/);
});

test('KunalCustomerQuoteModal relies on backend outbox RPC + cache invalidation without non-awaited frontend DB writes', () => {
  const src = read('src/components/crm/KunalCustomerQuoteModal.tsx');
  assert.match(src, /process_crm_email_delivery_outbox/);
  assert.match(src, /invalidateCrmInquiriesCache\('kunal-customer-quote'\)/);
  assert.match(src, /Quotation delivered \(CRM sync pending\)/);
  assert.doesNotMatch(src, /supabase\.from\('crm_inquiries'\)\.update/);
  assert.doesNotMatch(src, /supabase\.from\('email_inquiry_links'\)\.insert/);
});

test('pricingEmail forwards outbox fields and returns outbox sync status', () => {
  const src = read('src/services/pricingEmail.ts');
  assert.match(src, /quotedInquiryIds\?: string\[\]/);
  assert.match(src, /sendAttemptId\?: string/);
  assert.match(src, /outboxId: result\.outboxId \|\| null/);
  assert.match(src, /deliveredButSyncPending: Boolean\(result\.deliveredButSyncPending\)/);
});

test('GmailLikeComposer does not write non-existent sent_to_china columns', () => {
  const src = read('src/components/crm/GmailLikeComposer.tsx');
  assert.doesNotMatch(src, /updateData\.sent_to_china/);
});
