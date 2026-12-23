// =============================================================================
// Real PDF Text Extraction (uncompressed + FlateDecode streams via Web
// DecompressionStream) + Optional Gemini/OpenAI OCR/AI Analysis.
// Strictly preserves human regulatory approval: never returns 'verified'.
// =============================================================================

import { classifyAndExtractDocument, type ExtractedDocFields } from './gapClosureCore.ts';

export interface ContentExtractionResult extends ExtractedDocFields {
  manufacturer_name: string | null;
  mfg_date: string | null;
  expiry_date: string | null;
  raw_text_excerpt: string;
  extraction_method: 'pdf_text_layer' | 'gemini_ocr_ai' | 'openai_ai' | 'pending_ocr_no_key';
  extraction_status: 'pending_review';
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
  // Match literal strings in `(...) Tj`
  for (const m of streamText.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g)) {
    parts.push(unescapePdfString(m[1]));
  }
  // Match arrays in `[...] TJ`
  for (const m of streamText.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
    for (const sm of m[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
      parts.push(unescapePdfString(sm[1]));
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Extracts real embedded text from PDF binary bytes (both uncompressed and
 * FlateDecode-compressed content streams).
 */
export async function extractPdfTextFromBytes(pdfBytes: Uint8Array): Promise<string> {
  const latin = new TextDecoder('latin1').decode(pdfBytes);
  const texts: string[] = [];

  const streamMarker = 'stream';
  let idx = 0;
  while (idx < latin.length) {
    const start = latin.indexOf(streamMarker, idx);
    if (start < 0) break;
    const dictStart = Math.max(0, start - 200);
    const header = latin.slice(dictStart, start);
    let dataStart = start + streamMarker.length;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
    else if (latin[dataStart] === '\n') dataStart += 1;

    const end = latin.indexOf('endstream', dataStart);
    if (end < 0) break;
    let dataEnd = end;
    if (latin[dataEnd - 1] === '\n') dataEnd -= 1;
    if (latin[dataEnd - 1] === '\r') dataEnd -= 1;

    const isFlate = /\/FlateDecode\b/.test(header);
    const chunk = isFlate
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
    manufacturer_name: text.match(/\bmanufacturer\s*[:=-]\s*([^\n,;]+?)(?=\s+(?:batch|mfg|mfd|exp|expiry|hs|pfi|invoice)\b|\n|,|;|$)/i)?.[1]?.trim() || null,
    mfg_date: text.match(/\b(?:mfg|manufacturing|mfd)\s*(?:date)?\s*[:=-]?\s*(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/i)?.[1] || null,
    expiry_date: text.match(/\b(?:exp|expiry|valid\s+until)\s*(?:date)?\s*[:=-]?\s*(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/i)?.[1] || null,
  };
}

/**
 * Performs real document content extraction:
 * 1. Parses PDF binary content streams (uncompressed + FlateDecode).
 * 2. If embedded text is insufficient (scanned PDF/image) and server AI key is
 *    configured (GEMINI_API_KEY / OPENAI_API_KEY), invokes Gemini Vision OCR.
 * 3. Always returns `extraction_status: 'pending_review'` to preserve human
 *    regulatory approval.
 */
export async function extractAndAnalyzeDocumentBytes(params: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  geminiApiKey?: string;
  fetchFn?: typeof fetch;
}): Promise<ContentExtractionResult> {
  const fetchFn = params.fetchFn || fetch;
  let embeddedText = '';
  if (params.mimeType === 'application/pdf' || params.filename.toLowerCase().endsWith('.pdf')) {
    embeddedText = await extractPdfTextFromBytes(params.bytes);
  } else if (params.mimeType === 'text/plain' || params.mimeType === 'text/csv') {
    embeddedText = new TextDecoder('utf-8', { fatal: false }).decode(params.bytes).slice(0, 12_000);
  }

  let method: ContentExtractionResult['extraction_method'] = 'pdf_text_layer';
  let finalText = embeddedText;

  // If scanned / image and Gemini API key is configured, invoke real OCR/AI extraction
  if (finalText.trim().length < 20 && params.geminiApiKey) {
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
    }
  }

  if (finalText.trim().length < 20) {
    method = 'pending_ocr_no_key';
  }

  // Classify strictly from ACTUAL extracted document contents (never filename-only verification)
  const fields = classifyAndExtractDocument('', finalText, params.mimeType);
  const extra = extractDatesAndManufacturer(finalText);

  return {
    ...fields,
    manufacturer_name: extra.manufacturer_name,
    mfg_date: extra.mfg_date,
    expiry_date: extra.expiry_date,
    raw_text_excerpt: finalText.slice(0, 600),
    extraction_method: method,
    extraction_status: 'pending_review',
  };
}
