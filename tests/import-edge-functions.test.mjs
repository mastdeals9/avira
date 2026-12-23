import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

test('import-gmail-sync-worker reuses gmail_connections, isolates CRM, gates by enabled, and protects tokens', () => {
  const src = readFileSync('supabase/functions/import-gmail-sync-worker/index.ts', 'utf8');
  assert.match(src, /from\('gmail_connections'\)/);
  assert.match(src, /import_gmail_sync_state\.enabled = false/);
  assert.match(src, /sanitizeText/);
  assert.match(src, /normalizeRfcId/);
  assert.match(src, /dead_letter/);
  assert.match(src, /locked_by/);
  // Never writes into CRM tables
  assert.doesNotMatch(src, /from\('crm_email_activities'\)\.(insert|update|upsert|delete)/);
  assert.doesNotMatch(src, /from\('kunal_ai_email_reviews'\)\.(insert|update|upsert|delete)/);
  // Never logs access tokens
  assert.doesNotMatch(src, /console\.log.*access_token/);
});

test('import-partner-portal-api enforces hashed secrets, OTP limits, scoped session, and strict DTO allowlist', () => {
  const src = readFileSync('supabase/functions/import-partner-portal-api/index.ts', 'utf8');
  assert.match(src, /sha256Hex/);
  assert.match(src, /token_hash/);
  assert.match(src, /otp_hash/);
  assert.match(src, /session_token_hash/);
  assert.match(src, /max_attempts/);
  assert.match(src, /import_external_document_shares/);
  assert.match(src, /createSignedUrl\(ver\.storage_path, 60\)/);
  assert.match(src, /quarantine_status: 'pending_scan'/);
  assert.match(src, /status: 'draft'/); // OTP email stays draft until activated
  const codeOnly = src.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(codeOnly, /internal_notes|purchase_cost|margin|bank_account/i);
  assert.doesNotMatch(src, /console\.log.*(otp|sessionToken|invitationToken)/i);
});
