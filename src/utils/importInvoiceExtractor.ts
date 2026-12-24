import { extractAndAnalyzeDocumentBytes } from '../../supabase/functions/import-gmail-sync-worker/documentContentExtractor';

export interface ExtractedInvoiceLine {
  id: string;
  rawLine: string;
  productName: string;
  manufacturerName: string;
  grade: string;
  quantity: string;
  unit: string;
  batchNumber: string;
  invoiceRef: string;
  matchedProductId: string;
  matchedProductSourceId: string;
  matchConfidence: 'exact' | 'uncertain' | 'none';
  confirmed: boolean;
}

export interface InvoiceExtractionSummary {
  invoiceRef: string | null;
  extractionMethod: string;
  pageCount: number;
  ocrRequired: boolean;
  rawExcerpt: string;
  lines: ExtractedInvoiceLine[];
}

interface MasterProduct {
  id: string;
  product_name: string;
  product_code: string;
}

interface MasterSource {
  id: string;
  product_id: string;
  supplier_name: string | null;
  grade: string | null;
}

const UNIT_RX = /\b(kg|kgs|mt|g|gm|gms|gm|mg|l|ltr|ltrs|drum|drums|bag|bags|pcs|box|boxes|carton|cartons|bottle|bottles)\b/i;
const QTY_UNIT_RX = /\b(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*(kg|kgs|mt|g|gm|gms|mg|l|ltr|ltrs|drum|drums|bag|bags|pcs|box|boxes|carton|cartons)\b/i;
const GRADE_RX = /\b(BP|USP|EP|IP|JP|FCC|NF|AR|CP|FG|PHARMA|FOOD|TECHNICAL)\b/i;
const BATCH_RX = /\b(?:batch|lot)\s*(?:no\.?|#|:)?\s*([A-Z0-9][A-Z0-9/_-]{2,20})\b/i;

function normalizeUnit(raw: string): string {
  const u = raw.trim().toLowerCase();
  if (u === 'kgs') return 'kg';
  if (u === 'gms' || u === 'gm') return 'g';
  if (u === 'ltrs' || u === 'ltr') return 'L';
  if (u === 'drums') return 'drum';
  if (u === 'bags') return 'bag';
  if (u === 'boxes') return 'box';
  if (u === 'cartons') return 'carton';
  return u || 'kg';
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function matchExtractedLineToMasters(
  line: { productName: string; manufacturerName: string; grade: string },
  products: MasterProduct[],
  sources: MasterSource[],
): { matchedProductId: string; matchedProductSourceId: string; matchConfidence: 'exact' | 'uncertain' | 'none' } {
  const pNorm = normalize(line.productName);
  const mNorm = normalize(line.manufacturerName);
  const gNorm = normalize(line.grade);

  let matchedProduct: MasterProduct | null = null;
  let matchConfidence: 'exact' | 'uncertain' | 'none' = 'none';

  if (pNorm) {
    // Exact product name or code match only
    matchedProduct =
      products.find((p) => normalize(p.product_name) === pNorm || normalize(p.product_code) === pNorm) || null;
    if (matchedProduct) {
      matchConfidence = 'exact';
    } else {
      // Partial match is explicitly flagged 'uncertain' — never silently confirmed
      const partials = products.filter((p) => {
        const np = normalize(p.product_name);
        return np.length >= 4 && (pNorm.includes(np) || np.includes(pNorm));
      });
      if (partials.length === 1) {
        matchedProduct = partials[0];
        matchConfidence = 'uncertain';
      } else {
        matchedProduct = null;
        matchConfidence = 'none';
      }
    }
  }

  let matchedSourceId = '';
  if (matchedProduct) {
    const prodSources = sources.filter((s) => s.product_id === matchedProduct!.id);
    if (prodSources.length > 0 && (mNorm || gNorm)) {
      const exactSrc = prodSources.find((s) => {
        const sn = normalize(s.supplier_name || '');
        const sg = normalize(s.grade || '');
        const mOk = !mNorm || (sn && (sn === mNorm || sn.includes(mNorm) || mNorm.includes(sn)));
        const gOk = !gNorm || (sg && sg === gNorm);
        return mOk && gOk;
      });
      if (exactSrc) matchedSourceId = exactSrc.id;
      else if (matchConfidence === 'exact') matchConfidence = 'uncertain';
    }
  }

  return {
    matchedProductId: matchedProduct?.id || '',
    matchedProductSourceId: matchedSourceId,
    matchConfidence,
  };
}

/**
 * Pure parser for extracted invoice / PFI text into candidate product lines.
 * Safe to test directly in Node without browser File APIs.
 */
export function parseInvoiceLineItemsFromText(
  text: string,
  fallbackInvoiceRef: string | null,
  products: MasterProduct[],
  sources: MasterSource[],
): ExtractedInvoiceLine[] {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 6);

  const invoiceRef =
    fallbackInvoiceRef ||
    text.match(/\b((?:PFI|INV|PI|E|HM)[-/]?\d{2,10}(?:\/\d{2,4})?)\b/i)?.[1] ||
    '';

  const results: ExtractedInvoiceLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    // Skip header / total / bank / address noise lines
    if (/^(subtotal|total|grand total|tax|ppn|freight|insurance|bank|swift|iban|account|signature|terms|notes|description\s+qty)/i.test(line)) {
      continue;
    }
    const qm = line.match(QTY_UNIT_RX);
    if (!qm) continue;

    // Split structured pipe/tab/semicolon lines when available
    const qtyRaw = qm[1].replace(/,/g, '');
    const unit = normalizeUnit(qm[2]);
    const grade = line.match(GRADE_RX)?.[1]?.toUpperCase() || '';
    const batchNumber = line.match(BATCH_RX)?.[1] || '';
    const mfgMatch = line.match(/(?:mfg|make|manufacturer|by)\s*[:=-]\s*([^|;,]+?)(?=\s+(?:batch|lot|qty|grade|$)|[|;,]|\d)/i);
    const manufacturerName = mfgMatch?.[1]?.trim() || '';

    let productName = line
      .replace(QTY_UNIT_RX, '')
      .replace(BATCH_RX, '')
      .replace(/(?:mfg|make|manufacturer|by)\s*[:=-]\s*[^|;,]+/gi, '')
      .replace(/[|;]+/g, ' ')
      .replace(/^\d+[\.)]\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (productName.length > 80) productName = productName.slice(0, 80).trim();
    if (!productName || !UNIT_RX.test(qm[2])) continue;

    const match = matchExtractedLineToMasters({ productName, manufacturerName, grade }, products, sources);
    results.push({
      id: `ext-${i}-${Date.now()}`,
      rawLine: line,
      productName,
      manufacturerName,
      grade,
      quantity: qtyRaw,
      unit,
      batchNumber,
      invoiceRef,
      matchedProductId: match.matchedProductId,
      matchedProductSourceId: match.matchedProductSourceId,
      matchConfidence: match.matchConfidence,
      confirmed: match.matchConfidence === 'exact',
    });
  }
  return results;
}

/**
 * Reuses `documentContentExtractor.ts` (pdfjs-dist + FlateDecode fallback + optional Gemini OCR)
 * to extract actual line items from an uploaded invoice / PFI file.
 */
export async function extractInvoiceLinesFromFile(params: {
  file: File;
  products: MasterProduct[];
  sources: MasterSource[];
}): Promise<InvoiceExtractionSummary> {
  const buf = await params.file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const extracted = await extractAndAnalyzeDocumentBytes({
    filename: params.file.name,
    mimeType: params.file.type || 'application/pdf',
    bytes,
  });

  const lines = parseInvoiceLineItemsFromText(
    extracted.raw_text_excerpt || '',
    extracted.invoice_number,
    params.products,
    params.sources,
  );

  // If no multi-line rows were found in the excerpt but a manufacturer/batch/invoice was detected,
  // provide one unconfirmed editable starter row so the user sees the extracted metadata.
  if (lines.length === 0 && (extracted.invoice_number || extracted.manufacturer_name || extracted.batch_number)) {
    lines.push({
      id: `ext-fallback-${Date.now()}`,
      rawLine: extracted.raw_text_excerpt.slice(0, 120),
      productName: '',
      manufacturerName: extracted.manufacturer_name || '',
      grade: '',
      quantity: '',
      unit: 'kg',
      batchNumber: extracted.batch_number || '',
      invoiceRef: extracted.invoice_number || '',
      matchedProductId: '',
      matchedProductSourceId: '',
      matchConfidence: 'none',
      confirmed: false,
    });
  }

  return {
    invoiceRef: extracted.invoice_number,
    extractionMethod: extracted.extraction_method,
    pageCount: extracted.page_count,
    ocrRequired: extracted.ocr_required,
    rawExcerpt: extracted.raw_text_excerpt,
    lines,
  };
}
