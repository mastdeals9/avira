// =============================================================================
// Real PDF Text Extraction (pdfjs-dist primary for embedded fonts, complex
// layouts & compressed streams; FlateDecode stream parser fallback) +
// Gemini Vision OCR/AI extraction with safe failure/retry tracking.
// Strictly preserves human regulatory approval: ALWAYS returns 'pending_review'.
// =============================================================================

import { classifyAndExtractDocument, type ExtractedDocFields } from './gapClosureCore.ts';

export interface ContentExtractionResult extends ExtractedDocFields {
  manufacturer_name: string | null;
  mfg_date: string | null;
  expiry_date: string | null;
  page_count: number;
  pages_processed: number;
  truncated: boolean;
  raw_text_excerpt: string;
  extraction_method: 'pdfjs_dist' | 'pdf_stream_fallback' | 'gemini_ocr_ai' | 'pending_ocr_no_key';
  extraction_status: 'pending_review';
  retry_eligible: boolean;
  extraction_error: string | null;
}

function unescapePdfString(s: string): string {
  return s
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\');
}

async function inflateFlateStream(raw: Uint8Array): Promise<string> {
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    void writer.write(copy);
    void writer.close();
    const chunks: Uint8Array[] = [];
    const reader = ds.readable.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
    return new TextDecoder('latin1').decode(merged);
  } catch {
    return '';
  }
}

function extractTextOperators(streamText: string): string {
  const parts: string[] = [];
  for (const m of streamText.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)) {
    parts.push(unescapePdfString(m[1]));
  }
  for (const m of streamText.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
    for (const sm of m[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
      parts.push(unescapePdfString(sm[1]));
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Primary PDF extractor using `pdfjs-dist` (supports embedded fonts, complex
 * layouts, CMap encodings, multi-page PDFs > 25 pages & compressed streams).
 */
async function extractWithPdfJs(
  pdfBytes: Uint8Array,
  maxPages = 200,
): Promise<{ text: string; pageCount: number; pagesProcessed: number; truncated: boolean } | null> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(pdfBytes),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    const limit = Math.min(doc.numPages, Math.max(1, maxPages));
    const pages: string[] = [];
    for (let i = 1; i <= limit; i += 1) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const line = (content.items as Array<{ str?: string }>).map((it) => it.str || '').join(' ');
      if (line.trim()) pages.push(line.replace(/\s+/g, ' ').trim());
      page.cleanup();
    }
    return {
      text: pages.join('\n'),
      pageCount: doc.numPages,
      pagesProcessed: limit,
      truncated: doc.numPages > limit,
    };
  } catch {
    return null;
  }
}

/**
 * Fallback stream-level PDF text extractor for constrained Edge runtimes where
 * `pdfjs-dist` bundle is unavailable.
 */
export async function extractPdfTextFromBytes(pdfBytes: Uint8Array): Promise<string> {
  const latin = new TextDecoder('latin1').decode(pdfBytes);
  const texts: string[] = [];
  const streamMarker = 'stream';
  let idx = 0;
  while (idx < latin.length) {
    const start = latin.indexOf(streamMarker, idx);
    if (start < 0) break;
    const header = latin.slice(Math.max(0, start - 200), start);
    let dataStart = start + streamMarker.length;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
    else if (latin[dataStart] === '\n') dataStart += 1;

    const end = latin.indexOf('endstream', dataStart);
    if (end < 0) break;
    let dataEnd = end;
    if (latin[dataEnd - 1] === '\n') dataEnd -= 1;
    if (latin[dataEnd - 1] === '\r') dataEnd -= 1;

    const chunk = /\/FlateDecode\b/.test(header)
      ? await inflateFlateStream(pdfBytes.subarray(dataStart, dataEnd))
      : latin.slice(dataStart, dataEnd);
    const extracted = extractTextOperators(chunk);
    if (extracted) texts.push(extracted);
    idx = end + 9;
  }
  return texts.join('\n').trim();
}

function extractDatesAndManufacturer(text: string) {
  return {
    manufacturer_name: text.match(/\bmanufacturer\s*[:=-]\s*([^\n,;]+?)(?=\s+(?:batch|mfg|mfd|exp|expiry|hs|pfi|invoice|bl|product)\b|\n|,|;|$)/i)?.[1]?.trim() || null,
    mfg_date: text.match(/\b(?:mfg|manufacturing|mfd)\s*(?:date)?\s*[:=-]?\s*(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/i)?.[1] || null,
    expiry_date: text.match(/\b(?:exp|expiry|valid\s+until)\s*(?:date)?\s*[:=-]?\s*(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/i)?.[1] || null,
  };
}

export async function extractAndAnalyzeDocumentBytes(params: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  geminiApiKey?: string;
  fetchFn?: typeof fetch;
}): Promise<ContentExtractionResult> {
  const fetchFn = params.fetchFn || fetch;
  let finalText = '';
  let pageCount = 1;
  let pagesProcessed = 1;
  let truncated = false;
  let method: ContentExtractionResult['extraction_method'] = 'pdfjs_dist';
  let retryEligible = false;
  let extractionError: string | null = null;

  if (params.mimeType === 'application/pdf' || params.filename.toLowerCase().endsWith('.pdf')) {
    const pdfJsRes = await extractWithPdfJs(params.bytes);
    if (pdfJsRes) {
      finalText = pdfJsRes.text;
      pageCount = pdfJsRes.pageCount;
      pagesProcessed = pdfJsRes.pagesProcessed;
      truncated = pdfJsRes.truncated;
      method = 'pdfjs_dist';
    } else {
      finalText = await extractPdfTextFromBytes(params.bytes);
      method = 'pdf_stream_fallback';
    }
  } else if (params.mimeType === 'text/plain' || params.mimeType === 'text/csv') {
    finalText = new TextDecoder('utf-8', { fatal: false }).decode(params.bytes).slice(0, 12_000);
  }

  // Fallback to Gemini Vision OCR for scanned PDFs / images when key is configured
  if (finalText.trim().length < 20 && params.geminiApiKey) {
    try {
      let bin = '';
      for (let i = 0; i < params.bytes.byteLength; i += 1) bin += String.fromCharCode(params.bytes[i]);
      const b64 = btoa(bin);
      const res = await fetchFn(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(params.geminiApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: 'Extract all visible text from this pharmaceutical import document accurately. Return plain text only.' },
                { inline_data: { mime_type: params.mimeType || 'application/pdf', data: b64 } },
              ],
            }],
          }),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        const ocrText = json.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim() || '';
        if (ocrText) {
          finalText = ocrText;
          method = 'gemini_ocr_ai';
        }
      } else {
        extractionError = `Gemini OCR HTTP ${res.status}`;
        retryEligible = res.status === 429 || res.status >= 500;
      }
    } catch (err: unknown) {
      extractionError = err instanceof Error ? err.message : 'Gemini OCR request failed';
      retryEligible = true;
    }
  }

  if (finalText.trim().length < 20) {
    method = 'pending_ocr_no_key';
  }

  // Classify strictly from ACTUAL extracted contents (never filename-only verification)
  const fields = classifyAndExtractDocument('', finalText, params.mimeType);
  const extra = extractDatesAndManufacturer(finalText);

  return {
    ...fields,
    manufacturer_name: extra.manufacturer_name,
    mfg_date: extra.mfg_date,
    expiry_date: extra.expiry_date,
    page_count: pageCount,
    pages_processed: pagesProcessed,
    truncated,
    raw_text_excerpt: finalText.slice(0, 600),
    extraction_method: method,
    extraction_status: 'pending_review',
    retry_eligible: retryEligible,
    extraction_error: extractionError,
  };
}
