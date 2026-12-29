import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToBase64,
  extractAndAnalyzeDocumentBytes,
  resetGeminiModelDiscoveryCache,
} from '../supabase/functions/import-gmail-sync-worker/documentContentExtractor.ts';

test('bytesToBase64 encodes 643 KB binary payload without call-stack spread overflow', () => {
  const size = 643 * 1024;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 256;

  const encoded = bytesToBase64(bytes);
  const expected = Buffer.from(bytes).toString('base64');
  assert.equal(encoded, expected);
});

test('lightweight stream text extraction succeeds without invoking AI OCR', async () => {
  const pdf = `%PDF-1.4
1 0 obj << /Length 120 >> stream
BT (Certificate of Analysis Product: Corn Starch BP Batch: CS-2026-01 Mfg Date: 2026-01-10) Tj ET
endstream endobj`;
  let fetchCalled = false;
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'coa.pdf',
    mimeType: 'application/pdf',
    bytes: new TextEncoder().encode(pdf),
    geminiApiKey: 'test-gemini',
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called for text PDF');
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(res.extraction_method, 'pdf_stream_fallback');
  assert.equal(res.ocr_provider, 'native_pdf');
  assert.equal(res.extraction_status, 'pending_review');
  assert.match(res.raw_text_excerpt, /Corn Starch BP/i);
});

test('binary Excel spreadsheet skips Vision OCR safely without wasting tokens', async () => {
  let fetchCalled = false;
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'packing-list.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    geminiApiKey: 'test-gemini',
    openaiApiKey: 'test-openai',
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('fetch should not be called for xlsx');
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(res.extraction_method, 'queued_for_extraction');
  assert.equal(res.ocr_provider, 'none');
  assert.equal(res.retry_eligible, false);
  assert.equal(res.extraction_status, 'pending_review');
});

test('image OCR sanitizes unpaired surrogates/NUL bytes and falls back to OpenAI on Gemini 429', async () => {
  resetGeminiModelDiscoveryCache();
  let callCount = 0;
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'halal-cert.jpg',
    mimeType: 'image/jpeg',
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    geminiApiKey: 'fake-gem-key',
    openaiApiKey: 'fake-oai-key',
    fetchFn: async (url) => {
      callCount += 1;
      const u = String(url);
      if (u.includes('/v1beta/models?')) {
        return new Response(JSON.stringify({
          models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }],
        }), { status: 200 });
      }
      if (u.includes(':generateContent')) {
        return new Response('rate limited', { status: 429 });
      }
      if (u.includes('api.openai.com')) {
        return new Response(JSON.stringify({
          output_text: 'HALAL CERTIFICATE\u0000 Product: Lactose Monohydrate \uD800 Valid Until: 2028-01-01',
        }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });
  assert.equal(callCount, 3);
  assert.equal(res.ocr_provider, 'openai');
  assert.equal(res.extraction_status, 'pending_review');
  assert.equal(res.raw_text_excerpt.includes('\u0000'), false);
  assert.equal(res.raw_text_excerpt.includes('\uD800'), false);
  assert.match(res.raw_text_excerpt, /Lactose Monohydrate/);
});
