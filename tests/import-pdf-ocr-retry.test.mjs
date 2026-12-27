import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  extractAndAnalyzeDocumentBytes,
  extractPdfTextFromBytes,
} from '../supabase/functions/import-gmail-sync-worker/documentContentExtractor.ts';

function buildUncompressedPdf(textLine) {
  const stream = `BT /F1 12 Tf 20 50 Td (${textLine}) Tj ET`;
  const pdf = `%PDF-1.4\n1 0 obj << /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

test('extractPdfTextFromBytes parses real uncompressed PDF content stream', async () => {
  const bytes = buildUncompressedPdf('Certificate of Analysis Manufacturer: Everest Starch Batch: EV/2026/09 Mfg Date: 2026-09-01 Exp Date: 2028-08-31 PFI240');
  const text = await extractPdfTextFromBytes(bytes);
  assert.match(text, /Certificate of Analysis/);
  assert.match(text, /Everest Starch/);
});

test('extractAndAnalyzeDocumentBytes classifies from actual PDF contents (ignores misleading filename) and preserves pending_review', async () => {
  const bytes = buildUncompressedPdf('Certificate of Analysis Manufacturer: Universal Pharma Batch: UNI-8899 Mfg Date: 2026-06-15 Exp Date: 2028-06-14 HS 1108.12 PFI246');
  // Deliberately misleading filename "random_scan.pdf" proves extraction uses REAL PDF bytes!
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'random_scan.pdf',
    mimeType: 'application/pdf',
    bytes,
  });
  assert.equal(res.document_type, 'COA');
  assert.equal(res.manufacturer_name, 'Universal Pharma');
  assert.equal(res.batch_number, 'UNI-8899');
  assert.equal(res.mfg_date, '2026-06-15');
  assert.equal(res.expiry_date, '2028-06-14');
  assert.equal(res.invoice_number, 'PFI246');
  assert.equal(res.hs_code, '1108.12');
  assert.equal(res.extraction_method, 'pdf_stream_fallback');
  assert.equal(res.extraction_status, 'pending_review');
});

test('extractAndAnalyzeDocumentBytes invokes Gemini Vision OCR for scanned PDF when key is provided', async () => {
  const emptyScanPdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'scan.pdf',
    mimeType: 'application/pdf',
    bytes: emptyScanPdf,
    geminiApiKey: 'test-key',
    fetchFn: async (url) => {
      if (String(url).includes('/v1beta/models?key=')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'GOOD MANUFACTURING PRACTICE CERTIFICATE Batch: GMP-777 Exp: 2027-12-31' }] } }],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(res.extraction_method, 'gemini_ocr_ai');
  assert.equal(res.ocr_provider, 'gemini');
  assert.equal(res.document_type, 'GMP');
  assert.equal(res.expiry_date, '2027-12-31');
  assert.equal(res.extraction_status, 'pending_review');
});

test('page-level resumable extraction checkpoints a 30-page PDF across 3 chunks', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 30; i += 1) {
    const p = doc.addPage([400, 200]);
    const text = i === 30
      ? 'FINAL CERTIFICATE OF ANALYSIS Page 30 Batch FINAL-30'
      : `Pharmaceutical Import Dossier Page ${i}`;
    p.drawText(text, { x: 20, y: 120, size: 12, font });
  }
  const bytes = new Uint8Array(await doc.save());

  const chunk1 = await extractAndAnalyzeDocumentBytes({
    filename: 'dossier-30p.pdf',
    mimeType: 'application/pdf',
    bytes,
    startPage: 1,
    maxPagesPerChunk: 10,
  });
  assert.equal(chunk1.page_count, 30);
  assert.equal(chunk1.has_more_pages, true);
  assert.equal(chunk1.next_start_page, 11);
  assert.equal(chunk1.extraction_method, 'pdfjs_dist_chunked');
  assert.deepEqual(chunk1.page_range_processed, { start: 1, end: 10 });

  const chunk2 = await extractAndAnalyzeDocumentBytes({
    filename: 'dossier-30p.pdf',
    mimeType: 'application/pdf',
    bytes,
    startPage: chunk1.next_start_page,
    maxPagesPerChunk: 10,
    previousText: chunk1.raw_text_excerpt,
  });
  assert.equal(chunk2.has_more_pages, true);
  assert.equal(chunk2.next_start_page, 21);
  assert.deepEqual(chunk2.page_range_processed, { start: 11, end: 20 });

  const chunk3 = await extractAndAnalyzeDocumentBytes({
    filename: 'dossier-30p.pdf',
    mimeType: 'application/pdf',
    bytes,
    startPage: chunk2.next_start_page,
    maxPagesPerChunk: 10,
    previousText: chunk2.raw_text_excerpt,
  });
  assert.equal(chunk3.has_more_pages, false);
  assert.equal(chunk3.next_start_page, null);
  assert.equal(chunk3.extraction_method, 'pdfjs_dist');
  assert.deepEqual(chunk3.page_range_processed, { start: 21, end: 30 });
  assert.match(chunk3.raw_text_excerpt, /FINAL-30/);
  assert.equal(chunk3.extraction_status, 'pending_review');
});

test('automatic OpenAI OCR fallback triggers when Gemini fails and records ocr_provider', async () => {
  const emptyScanPdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'scanned-invoice.pdf',
    mimeType: 'application/pdf',
    bytes: emptyScanPdf,
    geminiApiKey: 'gemini-test-key',
    openaiApiKey: 'openai-test-key',
    fetchFn: async (url) => {
      const u = String(url);
      if (u.includes('/v1beta/models?key=')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] }),
          { status: 200 },
        );
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        return new Response('Quota exceeded', { status: 429 });
      }
      if (u.includes('api.openai.com/v1/responses')) {
        return new Response(
          JSON.stringify({ output_text: 'COMMERCIAL INVOICE INV-9001 Batch: EX/2026/01 HS 20058000' }),
          { status: 200 },
        );
      }
      return new Response('Not found', { status: 404 });
    },
  });
  assert.equal(res.extraction_method, 'openai_ocr_ai');
  assert.equal(res.ocr_provider, 'openai');
  assert.equal(res.document_type, 'COMMERCIAL INVOICE');
  assert.equal(res.invoice_number, 'INV-9001');
  assert.equal(res.extraction_status, 'pending_review');
  assert.equal(res.retry_eligible, false);
});

test('OpenAI HTTP 401 stops retries immediately (retry_eligible=false)', async () => {
  const emptyScanPdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
  const res = await extractAndAnalyzeDocumentBytes({
    filename: 'scan-auth-fail.pdf',
    mimeType: 'application/pdf',
    bytes: emptyScanPdf,
    openaiApiKey: 'bad-key',
    fetchFn: async () => new Response('Unauthorized', { status: 401 }),
  });
  assert.equal(res.ocr_provider, 'none');
  assert.equal(res.retry_eligible, false);
  assert.match(res.extraction_error || '', /HTTP 401/);
});
