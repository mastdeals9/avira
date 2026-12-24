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
  structured_fields: Record<string, string | null>;
  ocr_model_used: string | null;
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

function extractStructuredFieldsByType(docType: string, text: string): Record<string, string | null> {
  const pick = (rx: RegExp) => text.match(rx)?.[1]?.trim() || null;
  const base: Record<string, string | null> = {
    product_name: pick(/\bproduct\s*(?:name)?\s*[:=-]\s*([^\n|;]{2,80})/i),
    manufacturer: pick(/\bmanufacturer\s*[:=-]\s*([^\n,;]{2,80}?)(?=\s+(?:batch|mfg|mfd|exp|expiry|hs|pfi|invoice|bl|product)\b|\n|,|;|$)/i),
    batch_number: pick(/\bbatch\s*(?:no\.?|#|:)?\s*([A-Z0-9][A-Z0-9/_-]{2,24})/i),
    hs_code: pick(/\b(\d{4}\.\d{2}(?:\.\d{2})?|\d{8})\b/),
    quantity: pick(/\bquantity\s*[:=-]?\s*([\d,]+(?:\.\d+)?\s*(?:kg|kgs|mt|g|bags?|drums?)?)/i),
  };

  if (docType === 'COMMERCIAL INVOICE') {
    return {
      ...base,
      invoice_number: pick(/\b(?:invoice|pfi)\s*(?:no\.?|#|:)?\s*([A-Z0-9][A-Z0-9/_-]{3,24})/i),
      invoice_date: pick(/\b(?:invoice\s+)?date\s*[:=-]?\s*(\d{2}[/-]\d{2}[/-]\d{4}|\d{4}-\d{2}-\d{2})/i),
      seller: pick(/\b(?:seller|exporter|shipper)\s*[:=-]\s*([^\n]{2,80})/i),
      buyer: pick(/\b(?:buyer|consignee|importer)\s*[:=-]\s*([^\n]{2,80})/i),
      incoterm: pick(/\b(CIF|FOB|CFR|CNF|EXW|DAP|DDP)\b/i),
      currency: pick(/\b(USD|EUR|IDR|INR|GBP)\b/),
      total_value: pick(/\b(?:total|grand\s+total|amount)\s*[:=-]?\s*(?:USD|EUR|IDR|INR)?\s*([\d,]+(?:\.\d{2})?)/i),
    };
  }
  if (docType === 'PACKING LIST') {
    return {
      ...base,
      packages: pick(/\b(\d{1,3}(?:,\d{3})*\s*(?:bags?|drums?|boxes?|cartons?|pallets?))/i),
      packing_size: pick(/\b(\d+(?:\.\d+)?\s*kg\s*\/\s*(?:bag|drum)|[x×]\s*\d+(?:\.\d+)?\s*kg)/i),
      net_weight: pick(/\bnet\s*(?:wt\.?|weight)\s*[:=-]?\s*([\d,]+(?:\.\d+)?\s*(?:kg|kgs|mt)?)/i),
      gross_weight: pick(/\bgross\s*(?:wt\.?|weight)\s*[:=-]?\s*([\d,]+(?:\.\d+)?\s*(?:kg|kgs|mt)?)/i),
    };
  }
  if (docType === 'FINAL BL' || docType === 'DRAFT BL') {
    return {
      ...base,
      bl_number: pick(/\b(?:b\/l|bl|bill\s+of\s+lading)\s*(?:no\.?|#|:)?\s*([A-Z0-9]{6,20})/i),
      vessel: pick(/\bvessel\s*[:=-]?\s*([^\n,]{2,60})/i),
      voyage: pick(/\bvoyage\s*(?:no\.?)?\s*[:=-]?\s*([A-Z0-9-]{2,20})/i),
      container_number: pick(/\b([A-Z]{4}\d{7})\b/),
      seal_number: pick(/\bseal\s*(?:no\.?|#|:)?\s*([A-Z0-9-]{4,20})/i),
      port_of_loading: pick(/\b(?:pol|port\s+of\s+loading)\s*[:=-]?\s*([^\n,]{2,50})/i),
      port_of_discharge: pick(/\b(?:pod|port\s+of\s+discharge)\s*[:=-]?\s*([^\n,]{2,50})/i),
      gross_weight: pick(/\bgross\s*(?:wt\.?|weight)\s*[:=-]?\s*([\d,]+(?:\.\d+)?\s*(?:kg|kgs|mt)?)/i),
    };
  }
  if (docType === 'COA') {
    return {
      ...base,
      mfg_date: pick(/\b(?:mfg|manufacturing|mfd)\s*(?:date)?\s*[:=-]?\s*(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/i),
      expiry_date: pick(/\b(?:exp|expiry|valid\s+until)\s*(?:date)?\s*[:=-]?\s*(\d{4}-\d{2}-\d{2}|\d{2}[/-]\d{2}[/-]\d{4})/i),
      specification: pick(/\bspecification\s*[:=-]?\s*([^\n]{2,60})/i),
    };
  }
  if (docType === 'FORM A1' || docType === 'FORM E' || docType === 'COO') {
    return {
      ...base,
      certificate_number: pick(/\b(?:cert(?:ificate)?|ref(?:erence)?)\s*(?:no\.?|#|:)?\s*([A-Z0-9/_-]{4,24})/i),
      invoice_reference: pick(/\b(?:invoice|inv)\s*(?:no\.?|#|:)?\s*([A-Z0-9/_-]{4,24})/i),
      bl_reference: pick(/\b(?:b\/l|bl)\s*(?:no\.?|#|:)?\s*([A-Z0-9]{6,20})/i),
      origin: pick(/\b(?:origin|country\s+of\s+origin)\s*[:=-]?\s*([A-Za-z ]{2,40})/i),
    };
  }
  if (docType === 'SKI APPROVAL') {
    return {
      ...base,
      approval_number: pick(/\b(?:ski|nomor|approval)\s*(?:no\.?|number|:)?\s*([A-Z0-9./_-]{5,32})/i),
      approval_date: pick(/\b(?:date|tanggal)\s*[:=-]?\s*(\d{2}[/-]\d{2}[/-]\d{4}|\d{4}-\d{2}-\d{2})/i),
      importing_entity: pick(/\b(PT\s+[A-Za-z .]{3,60})/i),
    };
  }
  return base;
}

export async function extractAndAnalyzeDocumentBytes(params: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  geminiApiKey?: string;
  geminiModel?: string;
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
  let ocrModelUsed: string | null = null;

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

  // Fallback to Gemini Vision OCR for scanned PDFs / images when key is configured.
  // Uses configurable GEMINI_MODEL (default gemini-2.5-flash) and only falls back on HTTP 404.
  if (finalText.trim().length < 20 && params.geminiApiKey) {
    const configured = (params.geminiModel || '').trim();
    const candidateModels = [...new Set([
      ...(configured ? [configured] : []),
      'gemini-2.5-flash',
      'gemini-1.5-flash',
    ])];

    let bin = '';
    for (let i = 0; i < params.bytes.byteLength; i += 1) bin += String.fromCharCode(params.bytes[i]);
    const b64 = btoa(bin);

    for (const model of candidateModels) {
      try {
        const res = await fetchFn(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(params.geminiApiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: 'Extract all visible text accurately from this pharmaceutical import document. Preserve labels, numbers, dates, HS codes, batch numbers, weights, container numbers, and line items. Return plain text only.' },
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
            ocrModelUsed = model;
            extractionError = null;
            retryEligible = false;
            break;
          }
          extractionError = `Gemini OCR (${model}) returned empty text`;
          retryEligible = true;
          break;
        }
        extractionError = `Gemini OCR (${model}) HTTP ${res.status}`;
        retryEligible = res.status === 429 || res.status >= 500 || res.status === 404;
        if (res.status !== 404) break;
      } catch (err: unknown) {
        extractionError = err instanceof Error ? err.message : 'Gemini OCR request failed';
        retryEligible = true;
        break;
      }
    }
  }

  if (finalText.trim().length < 20) {
    method = 'pending_ocr_no_key';
  }

  // Classify strictly from ACTUAL extracted contents (never filename-only verification)
  const fields = classifyAndExtractDocument('', finalText, params.mimeType);
  const extra = extractDatesAndManufacturer(finalText);
  const structured = extractStructuredFieldsByType(fields.document_type, finalText);

  return {
    ...fields,
    manufacturer_name: extra.manufacturer_name,
    mfg_date: extra.mfg_date,
    expiry_date: extra.expiry_date,
    structured_fields: structured,
    ocr_model_used: ocrModelUsed,
    page_count: pageCount,
    pages_processed: pagesProcessed,
    truncated,
    raw_text_excerpt: finalText.slice(0, 1200),
    extraction_method: method,
    extraction_status: 'pending_review',
    retry_eligible: retryEligible,
    extraction_error: extractionError,
  };
}
