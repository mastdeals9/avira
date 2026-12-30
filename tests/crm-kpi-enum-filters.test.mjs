import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const VALID_PIPELINE_STATUS = new Set(['new', 'in_progress', 'follow_up', 'won', 'lost', 'on_hold']);
const VALID_INQUIRY_STATUS = new Set(['new', 'price_quoted', 'coa_pending', 'sample_sent', 'negotiation', 'po_received', 'won', 'lost', 'on_hold']);

test('useCrmInquiries applyStatusFilter uses only canonical DB enum values', () => {
  const src = fs.readFileSync(path.resolve('src/components/crm/inquiries/useCrmInquiries.ts'), 'utf8');
  const start = src.indexOf('function applyStatusFilter(');
  const end = src.indexOf('interface QueryCacheEntry', start);
  assert.ok(start > 0 && end > start, 'applyStatusFilter block must exist');
  const body = src.slice(start, end);

  // Check pipeline_status filters
  for (const m of body.matchAll(/pipeline_status[^)]*\(([^)]+)\)/g)) {
    const vals = m[1].replace(/['"\s]/g, '').split(',').filter(Boolean);
    for (const v of vals) {
      assert.ok(VALID_PIPELINE_STATUS.has(v), `Invalid pipeline_status_enum value in filter: "${v}"`);
    }
  }

  // Check status filters
  for (const m of body.matchAll(/status\.not\.in\.\(([^)]+)\)/g)) {
    const vals = m[1].replace(/['"\s]/g, '').split(',').filter(Boolean);
    for (const v of vals) {
      assert.ok(VALID_INQUIRY_STATUS.has(v), `Invalid inquiry_status enum value in filter: "${v}"`);
    }
  }

  // Explicit guards against removed invalid enum strings
  assert.doesNotMatch(body, /deal_won|deal_lost|price_submitted/);
  assert.match(body, /case 'price_ready':[\s\S]*?\.is\('canonical_inquiry_id',\s*null\)/);
  assert.match(body, /case 'waiting_customer':[\s\S]*?\.is\('canonical_inquiry_id',\s*null\)/);
  assert.match(body, /case 'waiting_india':[\s\S]*?\.is\('canonical_inquiry_id',\s*null\)/);
});
