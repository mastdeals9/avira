import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readSrc = (rel) => fs.readFileSync(path.resolve(rel), 'utf8');

test('import-gmail-sync-worker: scanned-document OCR disabled gracefully without breaking sync', () => {
  const src = readSrc('supabase/functions/import-gmail-sync-worker/index.ts');

  assert.doesNotMatch(src, /extractAndAnalyzeDocumentBytes\(/, 'worker must not invoke heavy PDF/OCR extractor');
  assert.match(src, /ocr_disabled:\s*true/, 'reextract mode must report ocr_disabled: true');
  assert.match(src, /extraction_method:\s*'manual_review_required'/, 'new and retried attachments must mark manual_review_required');
  assert.match(src, /retry_eligible:\s*false/, 'must prevent endless OCR retries');
  assert.doesNotMatch(src, /queued_for_extraction/, 'must not enqueue new attachments for failing OCR');

  // Gmail sync & attachment storage remain intact
  assert.match(src, /import_gmail_message_attachments/, 'Gmail attachment linking must remain intact');
  assert.match(src, /universal_document_id/, 'Universal Document Bank registration must remain intact');
});

test('import UI: removes failing Re-extract triggers and shows Manual review state', () => {
  const drawer = readSrc('src/components/import-control/DocumentCellDrawer.tsx');
  const panel = readSrc('src/components/import-control/ImportShipmentsPanel.tsx');

  assert.doesNotMatch(drawer, /mode:\s*'reextract'/, 'DocumentCellDrawer must not invoke disabled OCR');
  assert.match(drawer, /Manual Review/, 'DocumentCellDrawer must show Manual Review state');
  assert.doesNotMatch(panel, /mode:\s*'reextract'/, 'ImportShipmentsPanel must not invoke disabled OCR');
  assert.match(panel, /Manual review/, 'ImportShipmentsPanel must show Manual review label');
});

test('Kunal Pricing AI extraction remains intact and untouched', () => {
  const inbox = readSrc('src/components/pricing/KunalPricingInbox.tsx');
  const extractor = readSrc('src/utils/supplierQuotationExtractor.ts');

  assert.match(inbox, /buildSupplierQuotationDrafts/, 'Kunal Pricing inbox extraction must remain intact');
  assert.match(extractor, /export function buildSupplierQuotationDrafts/, 'supplierQuotationExtractor must remain intact');
});
