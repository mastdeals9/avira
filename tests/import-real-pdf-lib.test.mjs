import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { extractAndAnalyzeDocumentBytes, discoverSupportedGeminiModels, resetGeminiModelDiscoveryCache } from '../supabase/functions/import-gmail-sync-worker/documentContentExtractor.ts';

async function makeRealPdf(lines) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  lines.forEach((line, idx) => {
    page.drawText(line, { x: 40, y: 740 - idx * 24, size: 12, font });
  });
  return doc.save({ useObjectStreams: true });
}

test('pdfjs-dist extracts all 6 representative real pdf-lib import documents (compressed streams + embedded fonts)', async () => {
  const cases = [
    {
      expectedType: 'COA',
      lines: [
        'CERTIFICATE OF ANALYSIS',
        'Manufacturer: Everest Starch',
        'Product: Corn Starch BP',
        'Batch: EV/2026/01 Mfg Date: 2026-08-01 Exp Date: 2028-07-31',
        'Invoice: PFI240 HS 1108.12',
      ],
    },
    {
      expectedType: 'GMP',
      lines: [
        'GOOD MANUFACTURING PRACTICE CERTIFICATE',
        'Manufacturer: Universal Pharma',
        'Valid Until: 2028-12-31',
      ],
    },
    {
      expectedType: 'HEALTH CERTIFICATE',
      lines: [
        'HEALTH CERTIFICATE',
        'Manufacturer: Anadolu Lactose',
        'Batch: LAC-992 Exp Date: 2027-11-30',
      ],
    },
    {
      expectedType: 'FINAL BL',
      lines: [
        'FINAL BL - OCEAN SHIPPING',
        'BL Number: MSCU9876543',
        'Invoice: PFI246',
      ],
    },
    {
      expectedType: 'COMMERCIAL INVOICE',
      lines: [
        'COMMERCIAL INVOICE',
        'Invoice: PFI246',
        'HS 2924.29',
      ],
    },
    {
      expectedType: 'PACKING LIST',
      lines: [
        'PACKING LIST',
        'Invoice: PFI240',
        'Batch: PK-1122',
      ],
    },
  ];

  for (const tc of cases) {
    const bytes = await makeRealPdf(tc.lines);
    const res = await extractAndAnalyzeDocumentBytes({
      filename: 'misleading_filename.pdf',
      mimeType: 'application/pdf',
      bytes,
    });
    assert.equal(res.extraction_method, 'pdfjs_dist', `Expected pdfjs_dist for ${tc.expectedType}`);
    assert.equal(res.document_type, tc.expectedType, `Failed classifying ${tc.expectedType}`);
    assert.equal(res.extraction_status, 'pending_review', 'Never auto-approve regulatory documents');
    assert.equal(res.page_count, 1);
  }
});

test('Gemini OCR HTTP 429 failure sets retry_eligible=true and uses dynamic model discovery', async () => {
  resetGeminiModelDiscoveryCache();
  const mockFetch = async (url) => {
    if (String(url).includes('/v1beta/models?key=')) {
      return new Response(
        JSON.stringify({
          models: [
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('Rate limit exceeded', { status: 429 });
  };
  const emptyScan = await makeRealPdf([]);
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'scanned_gmp.pdf',
    mimeType: 'application/pdf',
    bytes: emptyScan,
    geminiApiKey: 'mock-key',
    fetchFn: mockFetch,
  });
  assert.equal(res.retry_eligible, true);
  assert.match(res.extraction_error || '', /Gemini OCR .*HTTP 429/);
  assert.equal(res.extraction_status, 'pending_review');

  const discovered = await discoverSupportedGeminiModels('mock-key', mockFetch);
  assert.deepEqual(discovered, ['gemini-2.5-flash']);
});

test('30-page PDF processes completely past page 25 without silent truncation', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 30; i += 1) {
    const page = doc.addPage([600, 800]);
    if (i === 1) page.drawText('CERTIFICATE OF ANALYSIS', { x: 40, y: 740, size: 12, font });
    else if (i === 29) page.drawText('Batch: LATE-PAGE-29 Exp Date: 2029-03-15 Invoice: PFI299', { x: 40, y: 740, size: 12, font });
    else page.drawText(`Page ${i} analytical filler data`, { x: 40, y: 740, size: 10, font });
  }
  const bytes = await doc.save({ useObjectStreams: true });
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'combined_30_pages.pdf',
    mimeType: 'application/pdf',
    bytes,
  });
  assert.equal(res.page_count, 30);
  assert.equal(res.pages_processed, 30);
  assert.equal(res.truncated, false);
  assert.equal(res.document_type, 'COA');
  assert.equal(res.batch_number, 'LATE-PAGE-29');
  assert.equal(res.expiry_date, '2029-03-15');
  assert.equal(res.invoice_number, 'PFI299');
  assert.equal(res.extraction_status, 'pending_review');
});
