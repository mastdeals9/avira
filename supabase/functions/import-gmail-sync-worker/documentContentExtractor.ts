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
  ocr_provider: 'native_pdf' | 'gemini' | 'openai' | 'none';
  ocr_model_used: string | null;
  page_count: number;
  pages_processed: number;
  truncated: boolean;
  has_more_pages?: boolean;
  next_start_page?: number | null;
  page_range_processed?: { start: number; end: number };
  raw_text_excerpt: string;
  extraction_method: 'pdfjs_dist' | 'pdfjs_dist_chunked' | 'pdf_stream_fallback' | 'gemini_ocr_ai' | 'openai_ocr_ai' | 'pending_ocr_no_key' | 'queued_for_extraction' | 'manual_review_required';
  extraction_status: 'pending_review';
  retry_eligible: boolean;
  extraction_error: string | null;
}

let cachedDiscoveredModels: { apiKeyHash: string; models: string[]; fetchedAt: number } | null = null;

async function simpleKeyFingerprint(key: string): Promise<string> {
  return `${key.length}:${key.slice(-6)}`;
}

/**
 * Discovers Gemini models that actually support `generateContent` for the
 * configured API key, instead of hardcoding/guessing model names.
 */
export async function discoverSupportedGeminiModels(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  preferredModel?: string,
): Promise<string[]> {
  const fp = await simpleKeyFingerprint(apiKey);
  if (
    cachedDiscoveredModels &&
    cachedDiscoveredModels.apiKeyHash === fp &&
    Date.now() - cachedDiscoveredModels.fetchedAt < 10 * 60_000
  ) {
    return orderCandidateModels(cachedDiscoveredModels.models, preferredModel);
  }
  const res = await fetchFn(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
  );
  if (!res.ok) {
    throw new Error(`Gemini model discovery HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
  };
  const discovered = (json.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => (m.name || '').replace(/^models\//, '').trim())
    .filter((name) => name.toLowerCase().includes('gemini') && !/embedding|aqa|tts|imagen|veo/i.test(name));

  if (discovered.length === 0) {
    throw new Error('Gemini model discovery returned no generateContent-capable Gemini models');
  }
  cachedDiscoveredModels = { apiKeyHash: fp, models: discovered, fetchedAt: Date.now() };
  return orderCandidateModels(discovered, preferredModel);
}

function orderCandidateModels(models: string[], preferredModel?: string): string[] {
  const cleanPref = (preferredModel || '').replace(/^models\//, '').trim();
  const score = (m: string) => {
    if (cleanPref && m === cleanPref) return 0;
    if (/gemini-2\.5-flash$/i.test(m)) return 1;
    if (/gemini-2\.5-flash/i.test(m) && !/lite|preview/i.test(m)) return 2;
    if (/gemini-2\.0-flash/i.test(m) && !/lite/i.test(m)) return 3;
    if (/flash/i.test(m) && !/lite|thinking/i.test(m)) return 4;
    if (/pro/i.test(m)) return 5;
    return 6;
  };
  return [...new Set(models)].sort((a, b) => score(a) - score(b));
}

export function resetGeminiModelDiscoveryCache(): void {
  cachedDiscoveredModels = null;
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
  startPage = 1,
  maxPages = 200,
): Promise<{
  text: string;
  pageCount: number;
  pagesProcessed: number;
  startPage: number;
  endPage: number;
  nextStartPage: number | null;
  hasMore: boolean;
  truncated: boolean;
} | null> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(pdfBytes),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    const safeStart = Math.max(1, Math.min(startPage, doc.numPages));
    const endPage = Math.min(doc.numPages, safeStart + Math.max(1, maxPages) - 1);
    const pages: string[] = [];
    for (let i = safeStart; i <= endPage; i += 1) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const line = (content.items as Array<{ str?: string }>).map((it) => it.str || '').join(' ');
      if (line.trim()) pages.push(line.replace(/\s+/g, ' ').trim());
      page.cleanup();
    }
    const hasMore = endPage < doc.numPages;
    await doc.destroy().catch(() => {});
    return {
      text: pages.join('\n'),
      pageCount: doc.numPages,
      pagesProcessed: endPage - safeStart + 1,
      startPage: safeStart,
      endPage,
      nextStartPage: hasMore ? endPage + 1 : null,
      hasMore,
      truncated: false,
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
  let streamsScanned = 0;
  const MAX_STREAMS_TO_SCAN = 200;
  while (idx < latin.length && streamsScanned < MAX_STREAMS_TO_SCAN) {
    const start = latin.indexOf(streamMarker, idx);
    if (start < 0) break;
    const header = latin.slice(Math.max(0, start - 240), start);
    let dataStart = start + streamMarker.length;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
    else if (latin[dataStart] === '\n') dataStart += 1;

    const end = latin.indexOf('endstream', dataStart);
    if (end < 0) break;
    streamsScanned += 1;

    // Skip embedded raster image streams (/DCTDecode, /JPXDecode, /CCITTFaxDecode, /JBIG2Decode)
    // and oversized streams (> 512 KB) to prevent Edge isolate memory spikes (HTTP 546).
    const isBinaryImageStream = /\/(?:DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode)\b/.test(header);
    const isOversizedStream = (end - dataStart) > 512 * 1024;
    if (isBinaryImageStream || isOversizedStream) {
      idx = end + 9;
      continue;
    }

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

const OCR_FETCH_TIMEOUT_MS = 25_000;
const DEFAULT_PDFJS_MAX_PAGES_PER_CHUNK = 5;

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init?: RequestInit,
  timeoutMs = OCR_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`OCR request timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  // Zero-spread chunked encoding avoids call-stack overflow and huge temporary
  // argument arrays inside memory-constrained Supabase Edge Functions (HTTP 546).
  const CHUNK_SIZE = 0x4000; // 16 KB
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const end = Math.min(i + CHUNK_SIZE, bytes.byteLength);
    let chunk = '';
    for (let j = i; j < end; j += 1) {
      chunk += String.fromCharCode(bytes[j]);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

async function runOpenAiOcrFallback(params: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  base64Data?: string;
  openaiApiKey: string;
  fetchFn: typeof fetch;
}): Promise<{ text: string; model: string | null; error: string | null; retryEligible: boolean }> {
  const b64 = params.base64Data || bytesToBase64(params.bytes);
  const mime = params.mimeType || (params.filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
  const isImage = mime.startsWith('image/');
  const promptText =
    'Extract all visible text accurately from this pharmaceutical import document. Preserve labels, numbers, dates, HS codes, batch numbers, weights, container numbers, and line items. Return plain text only.';
  const models = ['gpt-4.1-mini', 'gpt-4o-mini'];

  let lastError = 'OpenAI OCR failed';
  let retryEligible = true;

  for (const model of models) {
    try {
      const contentPart = isImage
        ? { type: 'input_image', image_url: `data:${mime};base64,${b64}` }
        : { type: 'input_file', filename: params.filename || 'document.pdf', file_data: `data:${mime};base64,${b64}` };

      const res = await fetchWithTimeout(params.fetchFn, 'https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.openaiApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          input: [{
            role: 'user',
            content: [
              { type: 'input_text', text: promptText },
              contentPart,
            ],
          }],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          output_text?: string;
          output?: Array<{ content?: Array<{ text?: string }> }>;
        };
        const text =
          (json.output_text || '').trim() ||
          (json.output || [])
            .flatMap((o) => o.content || [])
            .map((c) => c.text || '')
            .join('\n')
            .trim();
        if (text) return { text, model, error: null, retryEligible: false };
        lastError = `OpenAI OCR (${model}) returned empty text`;
        retryEligible = true;
        break;
      }
      lastError = `OpenAI OCR (${model}) HTTP ${res.status}`;
      // Stop immediately on auth/key errors to avoid wasted retries
      if (res.status === 401 || res.status === 403) {
        return { text: '', model: null, error: lastError, retryEligible: false };
      }
      retryEligible = res.status === 429 || res.status >= 500 || res.status === 404;
      if (res.status !== 404 && res.status !== 400) break;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : 'OpenAI OCR request failed';
      retryEligible = true;
      break;
    }
  }
  return { text: '', model: null, error: lastError, retryEligible };
}

const MAX_INLINE_OCR_BYTES = 4 * 1024 * 1024; // 4 MB cap for inline Base64 Vision OCR in Edge Functions

export async function extractAndAnalyzeDocumentBytes(params: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  geminiApiKey?: string;
  openaiApiKey?: string;
  fetchFn?: typeof fetch;
  startPage?: number;
  maxPagesPerChunk?: number;
  previousText?: string;
  /**
   * Opt-in only: importing `pdfjs-dist` inside Supabase Edge isolates is the
   * primary cause of HTTP 546 WORKER_RESOURCE_LIMIT even on ~643 KB scanned PDFs.
   * Defaults to `false` inside Deno Edge runtimes.
   */
  usePdfJs?: boolean;
}): Promise<ContentExtractionResult> {
  const fetchFn = params.fetchFn || fetch;
  const startPage = Math.max(1, params.startPage || 1);
  const maxPagesPerChunk = params.maxPagesPerChunk ? Math.max(1, params.maxPagesPerChunk) : 200;
  let finalText = '';
  let pageCount = 1;
  let pagesProcessed = 1;
  let truncated = false;
  let hasMorePages = false;
  let nextStartPage: number | null = null;
  let pageRangeProcessed: { start: number; end: number } | undefined;
  let method: ContentExtractionResult['extraction_method'] = 'pdfjs_dist';
  let ocrProvider: ContentExtractionResult['ocr_provider'] = 'native_pdf';
  let retryEligible = false;
  let extractionError: string | null = null;
  let ocrModelUsed: string | null = null;
  let cachedBase64: string | undefined;

  const lowerName = (params.filename || '').toLowerCase();
  const isPdf = params.mimeType === 'application/pdf' || lowerName.endsWith('.pdf');
  const isSpreadsheet =
    /\.(xlsx|xls|ods)$/.test(lowerName) ||
    params.mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    params.mimeType === 'application/vnd.ms-excel' ||
    params.mimeType === 'application/vnd.oasis.opendocument.spreadsheet';
  const effectiveMaxPages = params.maxPagesPerChunk
    ? Math.max(1, Math.min(params.maxPagesPerChunk, 15))
    : DEFAULT_PDFJS_MAX_PAGES_PER_CHUNK;

  const isEdgeRuntime = typeof (globalThis as { Deno?: unknown }).Deno !== 'undefined';
  const allowPdfJs = params.usePdfJs ?? !isEdgeRuntime;
  const exceedsInlineOcrCap = params.bytes.byteLength > MAX_INLINE_OCR_BYTES;

  if (isSpreadsheet) {
    // Do not waste Edge memory or OCR tokens feeding binary spreadsheet archives to Vision AI.
    method = 'queued_for_extraction';
    ocrProvider = 'none';
    extractionError = 'Binary spreadsheet requires structured parser or manual review (skipped Vision OCR).';
    retryEligible = false;
  } else if (isPdf) {
    // Lightweight-first: run pure streaming FlateDecode text extraction skipping
    // raster image streams (/DCTDecode, /JPXDecode, etc.).
    const streamText = await extractPdfTextFromBytes(params.bytes);
    if (streamText.trim().length >= 20 && startPage === 1 && !params.previousText) {
      finalText = streamText;
      method = 'pdf_stream_fallback';
      ocrProvider = 'native_pdf';
    } else if (allowPdfJs && !exceedsInlineOcrCap) {
      const pdfJsRes = await extractWithPdfJs(params.bytes, startPage, effectiveMaxPages);
      if (pdfJsRes) {
        const merged = [params.previousText?.trim(), pdfJsRes.text.trim()].filter(Boolean).join('\n');
        finalText = merged;
        pageCount = pdfJsRes.pageCount;
        pagesProcessed = pdfJsRes.pagesProcessed;
        truncated = pdfJsRes.truncated;
        hasMorePages = pdfJsRes.hasMore;
        nextStartPage = pdfJsRes.nextStartPage;
        pageRangeProcessed = { start: pdfJsRes.startPage, end: pdfJsRes.endPage };
        method = hasMorePages ? 'pdfjs_dist_chunked' : 'pdfjs_dist';
      } else {
        finalText = streamText;
        method = 'pdf_stream_fallback';
      }
    } else {
      finalText = streamText;
      method = 'pdf_stream_fallback';
      if (exceedsInlineOcrCap) {
        extractionError = `PDF size (${Math.round(params.bytes.byteLength / 1024)} KB) exceeds ${Math.round(MAX_INLINE_OCR_BYTES / (1024 * 1024))} MB Edge inline OCR limit; split or process externally.`;
        retryEligible = false;
      }
    }
  } else if (params.mimeType === 'text/plain' || params.mimeType === 'text/csv') {
    finalText = new TextDecoder('utf-8', { fatal: false }).decode(params.bytes).slice(0, 12_000);
  }

  // Fallback 1: Gemini Vision OCR using automatic model discovery.
  // Skip AI fallback for spreadsheets, oversized files, or pending PDF text chunks.
  const errors: string[] = [];
  if (!isSpreadsheet && !exceedsInlineOcrCap && !hasMorePages && finalText.trim().length < 20 && params.geminiApiKey) {
    let candidateModels: string[] = [];
    try {
      candidateModels = await discoverSupportedGeminiModels(params.geminiApiKey, fetchFn);
    } catch (discErr: unknown) {
      const msg = discErr instanceof Error ? discErr.message : 'Gemini model discovery failed';
      errors.push(msg);
      retryEligible = true;
    }

    if (candidateModels.length > 0) {
      cachedBase64 = bytesToBase64(params.bytes);
      const b64 = cachedBase64;
      for (const model of candidateModels.slice(0, 2)) {
        try {
          const res = await fetchWithTimeout(
            fetchFn,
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
              ocrProvider = 'gemini';
              ocrModelUsed = model;
              extractionError = null;
              retryEligible = false;
              break;
            }
            errors.push(`Gemini OCR (${model}) returned empty text`);
            retryEligible = true;
            break;
          }
          errors.push(`Gemini OCR (${model}) HTTP ${res.status}`);
          retryEligible = res.status === 429 || res.status >= 500 || res.status === 404;
          if (res.status !== 404) break;
        } catch (err: unknown) {
          errors.push(err instanceof Error ? err.message : 'Gemini OCR request failed');
          retryEligible = true;
          break;
        }
      }
    }
  }

  // Fallback 2: Automatic OpenAI OCR when Gemini fails or is unavailable
  if (!isSpreadsheet && !exceedsInlineOcrCap && !hasMorePages && finalText.trim().length < 20 && params.openaiApiKey) {
    if (!cachedBase64) cachedBase64 = bytesToBase64(params.bytes);
    const oai = await runOpenAiOcrFallback({
      filename: params.filename,
      mimeType: params.mimeType,
      bytes: params.bytes,
      base64Data: cachedBase64,
      openaiApiKey: params.openaiApiKey,
      fetchFn,
    });
    if (oai.text) {
      finalText = oai.text;
      method = 'openai_ocr_ai';
      ocrProvider = 'openai';
      ocrModelUsed = oai.model;
      extractionError = null;
      retryEligible = false;
    } else if (oai.error) {
      errors.push(oai.error);
      retryEligible = retryEligible || oai.retryEligible;
    }
  }
  // Free Base64 buffer reference promptly to lower peak Edge isolate heap usage
  cachedBase64 = undefined;

  if (!isSpreadsheet && finalText.trim().length < 20) {
    method = 'pending_ocr_no_key';
    ocrProvider = 'none';
    if (errors.length > 0) extractionError = errors.join(' | ');
  }

  // Postgres jsonb rejects unpaired UTF-16 surrogates ("unsupported Unicode
  // escape sequence"). AI OCR output can contain them; drop lone surrogates
  // while keeping valid surrogate pairs intact.
  finalText = finalText.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    ''
  );
  // Postgres also rejects the escaped NUL byte (\u0000) in jsonb.
  finalText = finalText.replace(/\u0000/g, '');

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
    ocr_provider: ocrProvider,
    ocr_model_used: ocrModelUsed,
    page_count: pageCount,
    pages_processed: pagesProcessed,
    truncated,
    has_more_pages: hasMorePages,
    next_start_page: nextStartPage,
    ...(pageRangeProcessed ? { page_range_processed: pageRangeProcessed } : {}),
    raw_text_excerpt: finalText.slice(0, 1200),
    extraction_method: method,
    extraction_status: 'pending_review',
    retry_eligible: retryEligible,
    extraction_error: extractionError,
  };
}
