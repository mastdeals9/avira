import {
  CANONICAL_FCL_DEFAULTS,
  calculateCanonicalFCLFromSource,
  type FCLPackingType,
  type PricingConfig,
} from '../services/pricingService';
import type { ParsedSourceRow } from '../services/sourceReplyParser';
import { DEFAULT_CUSTOMER_LEAD_TIME } from './emailFormatting';

export interface ExtractedSupplierOffer {
  id: string;
  offeredMake: string;
  alternateMake: string;
  supplierName: string;
  supplierContact: string;
  sourcePrice: number | null;
  sourceCurrency: 'INR' | 'USD';
  priceUnit: string;
  packing: string;
  leadTime: string;
  moq: string;
  availability: 'available' | 'partial' | 'na';
  rawExcerpt: string;
  remark: string;
}

export interface ExtractedSupplierProduct {
  id: string;
  productName: string;
  itemCode: string;
  inquiryNumber: string;
  aceerpNo: string;
  matchedInquiryId: string;
  matchStatus: 'auto_matched' | 'needs_manual_link';
  requestedMake: string;
  specification: string;
  quantity: string;
  unit: string;
  deliveryDate: string;
  quotationValidity: string;
  documentsRequired: string;
  offers: ExtractedSupplierOffer[];
}

export interface UnmappedPriceAmount {
  price: number;
  currency: 'INR' | 'USD';
  unit: string;
  rawLine: string;
}

export interface OfferCalculatorOverrides {
  containerType?: '20ft' | '40ft';
  packingType?: FCLPackingType;
  effectiveInrRate?: number;
  indiaMarginPct?: number;
  freightUsdPerKg?: number;
  dutyPct?: number;
  insurancePct?: number;
  clearanceUsd?: number;
  indonesiaMarginPct?: number;
  quotePriceOverride?: number | null;
}

export interface OfferCalculatorResult {
  purchasePriceUsdPerKg: number | null;
  landedCostUsd: number | null;
  suggestedQuoteUsd: number | null;
  quotePrice: number | null;
  totalQuoteAmount: number | null;
  needsReview: boolean;
  breakdown: Record<string, number> | null;
}

/**
 * Returns true if a string looks like a currency/price token (e.g. "INR 160/-", "Rs 175", "$12.50/kg")
 * rather than an actual pharmaceutical product name.
 */
export function isPriceLikeText(text: string | null | undefined): boolean {
  const s = (text || '').trim();
  if (!s) return true;
  if (/^(inr|rs\.?|usd|\$|eur|€)\s*[\d,]+(?:\.\d+)?\s*(?:\/-|\s*\/\s*(?:kg|g|gm|mt|t|ton|pc|pcs))?$/i.test(s)) {
    return true;
  }
  if (/^[\d,]+(?:\.\d+)?\s*\/-$/i.test(s)) {
    return true;
  }
  return false;
}

function normalizeProductKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(usp|bp|ep|ip|nf|ph\.?\s*eur|fcc|grade)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeSpecKey(spec: string | null | undefined): string {
  return (spec || '')
    .toLowerCase()
    .replace(/\b(grade)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function buildProductGroupKey(name: string, spec: string | null | undefined): string {
  const p = normalizeProductKey(name);
  if (!p) return '';
  const s = normalizeSpecKey(spec);
  return s ? `${p}::${s}` : p;
}

function parsePriceMatchesFromText(text: string): Array<{
  makeOrSupplier: string;
  price: number;
  currency: 'INR' | 'USD';
  unit: string;
  rawLine: string;
}> {
  const results: Array<{
    makeOrSupplier: string;
    price: number;
    currency: 'INR' | 'USD';
    unit: string;
    rawLine: string;
  }> = [];
  const lines = (text || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Match patterns like:
    // "S Kant - INR 175/-", "Offer 1: S Kant — INR 175/kg", "Prachin Pharmachem: Rs. 160", "USD 12.50/kg"
    const priceMatch = line.match(
      /(?:^|[:\-–—\s(])(INR|Rs\.?|USD|\$)\s*([\d,]+(?:\.\d+)?)\s*(?:\/-)?(?:\s*(?:per|\/)\s*(kg|kgs|g|gm|mt|t|ton|tons|pcs|pack))?/i
    );
    if (!priceMatch) continue;

    const rawCurr = priceMatch[1].toUpperCase();
    const currency: 'INR' | 'USD' = rawCurr === 'USD' || rawCurr === '$' ? 'USD' : 'INR';
    const price = parseFloat(priceMatch[2].replace(/,/g, ''));
    if (!Number.isFinite(price) || price <= 0) continue;

    const unit = (priceMatch[3] || 'kg').toUpperCase();
    // Extract make/supplier label from before the price match
    const beforePrice = line.slice(0, priceMatch.index ?? 0).trim();
    const cleanedLabel = beforePrice
      .replace(/^(?:offer\s*\d+|option\s*\d+|\d+[.)]|[-*•])\s*[:\-–—]?\s*/i, '')
      .replace(/^(?:make|brand|manufacturer|supplier|rate|price)\s*[:\-–—]\s*/i, '')
      .replace(/[:\-–—]+$/, '')
      .trim();

    if (cleanedLabel && !isPriceLikeText(cleanedLabel)) {
      results.push({
        makeOrSupplier: cleanedLabel,
        price,
        currency,
        unit,
        rawLine: line,
      });
    } else if (results.length === 0 || line.length < 80) {
      results.push({
        makeOrSupplier: '',
        price,
        currency,
        unit,
        rawLine: line,
      });
    }
  }

  return results;
}

function extractInlineHeaderField(text: string, labelPattern: RegExp): string {
  const lines = (text || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(labelPattern);
    if (m?.[1]) {
      const val = m[1].trim();
      if (val && !isPriceLikeText(val)) return val;
    }
  }
  return '';
}

/**
 * Normalizes AI-parsed supplier rows + raw email text into grouped products,
 * ensuring multiple makes/prices for one product become multiple offers under
 * that single product (and never treating "INR 160/-" as a product name).
 */
export function buildSupplierQuotationDrafts(params: {
  parsedRows: ParsedSourceRow[];
  emailSubject: string;
  emailBody: string;
  fromEmail: string;
  fromName: string;
}): {
  products: ExtractedSupplierProduct[];
  supplierName: string;
  supplierContact: string;
  unmappedAmounts: UnmappedPriceAmount[];
} {
  const { parsedRows, emailSubject, emailBody, fromEmail, fromName } = params;
  const combinedText = `${emailSubject || ''}\n${emailBody || ''}`;

  const fallbackSpec =
    extractInlineHeaderField(combinedText, /^(?:spec(?:ification)?|grade)\s*[:\-–—]\s*(.+)$/i) ||
    (combinedText.match(/\b(USP|BP|EP|IP|NF|FCC)\b/i)?.[1]?.toUpperCase() ?? '');
  const fallbackQty =
    extractInlineHeaderField(combinedText, /^(?:qty|quantity)\s*[:\-–—]\s*(.+)$/i) ||
    (combinedText.match(/\b(\d+(?:\.\d+)?\s*(?:MT|T|KG|KGS|GM|G|TON|TONS))\b/i)?.[1] ?? '');
  const fallbackDelivery = extractInlineHeaderField(
    combinedText,
    /^(?:delivery(?:\s*date)?|etd|lead\s*time)\s*[:\-–—]\s*(.+)$/i
  );
  const fallbackValidity = extractInlineHeaderField(
    combinedText,
    /^(?:validity|quote\s*validity|valid\s*(?:till|until))\s*[:\-–—]\s*(.+)$/i
  );
  const fallbackInqNum =
    (combinedText.match(/\b(INQ-\d{2,4}-\d+(?:\.\d+)?)\b/i)?.[1] || '').toUpperCase();
  const fallbackAceRef =
    (combinedText.match(/\b(ACE[-\s]?\d{2,4}[-\s]?\d+)\b/i)?.[1] || '').toUpperCase();

  const headerProduct =
    extractInlineHeaderField(combinedText, /^(?:product(?:\s*name)?|item|material)\s*[:\-–—]\s*(.+)$/i) ||
    parsedRows.find((r) => r.product_name && !isPriceLikeText(r.product_name))?.product_name?.trim() ||
    '';

  // Never derive manufacturer/supplier identity from the email sender (e.g. internal coordinator).
  // Keep sender strictly as email evidence via supplierContact.
  const supplierName = '';
  const supplierContact = (fromEmail || fromName || '').trim();

  const grouped = new Map<string, ExtractedSupplierProduct>();

  const ensureGroup = (rawName: string, row?: ParsedSourceRow): ExtractedSupplierProduct => {
    const cleanName = !isPriceLikeText(rawName) ? rawName.trim() : headerProduct;
    const rowSpec = (row?.specification || row?.grade || (parsedRows.length <= 1 ? fallbackSpec : '') || '').trim();
    const key = buildProductGroupKey(cleanName, rowSpec) || 'product-1';
    const existing = grouped.get(key);
    if (existing) {
      if (!existing.specification && rowSpec) {
        existing.specification = rowSpec;
      }
      if (!existing.quantity && row?.quantity) {
        existing.quantity = String(row.quantity).trim();
      }
      if (!existing.inquiryNumber && row?.inquiry_number) {
        existing.inquiryNumber = String(row.inquiry_number).trim();
      }
      if (!existing.aceerpNo && row?.aceerp_no) {
        existing.aceerpNo = String(row.aceerp_no).trim();
      }
      if (!existing.documentsRequired && row?.documents_required) {
        existing.documentsRequired = String(row.documents_required).trim();
      }
      return existing;
    }

    const created: ExtractedSupplierProduct = {
      id: `sp-${grouped.size + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      productName: cleanName,
      itemCode: '',
      inquiryNumber: (row?.inquiry_number || (parsedRows.length <= 1 ? fallbackInqNum : '') || '').trim(),
      aceerpNo: (row?.aceerp_no || (parsedRows.length <= 1 ? fallbackAceRef : '') || '').trim(),
      matchedInquiryId: '',
      matchStatus: 'needs_manual_link',
      requestedMake: (row?.preferred_manufacturer || '').trim(),
      specification: rowSpec,
      quantity: (row?.quantity || (parsedRows.length <= 1 ? fallbackQty : '') || '').trim(),
      unit: (row?.unit || 'KG').trim(),
      deliveryDate: (row?.delivery || row?.lead_time || (parsedRows.length <= 1 ? fallbackDelivery : '') || '').trim(),
      quotationValidity: fallbackValidity,
      documentsRequired: (row?.documents_required || '').trim(),
      offers: [],
    };
    grouped.set(key, created);
    return created;
  };

  for (const row of parsedRows) {
    const group = ensureGroup(row.product_name, row);
    const makeLabel = (row.offered_make || '').trim();
    const hasPositivePrice = row.source_price !== null && Number.isFinite(Number(row.source_price)) && Number(row.source_price) > 0;
    // Never create artificial zero-price or blank placeholder offers
    if (!hasPositivePrice) continue;

    const cleanPacking = (row.pack || '').trim();
    const cleanMoq = (row.moq || '').trim();
    const cleanRemark = (row.remark || '').trim();
    // Guard: never treat Documents Required ("Both", "COA", etc.) as remark or make
    const docsReqNorm = (row.documents_required || '').trim().toLowerCase();
    const finalRemark = cleanRemark && cleanRemark.toLowerCase() !== docsReqNorm ? cleanRemark : '';
    const finalMake = makeLabel.toLowerCase() !== docsReqNorm ? makeLabel : '';

    const dup = group.offers.some(
      (o) =>
        o.sourcePrice === Number(row.source_price) &&
        o.sourceCurrency === (row.source_currency === 'USD' ? 'USD' : 'INR') &&
        o.offeredMake.toLowerCase() === finalMake.toLowerCase() &&
        o.packing.toLowerCase() === cleanPacking.toLowerCase()
    );
    if (!dup) {
      group.offers.push({
        id: `offer-${group.offers.length + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        offeredMake: finalMake,
        alternateMake: '',
        supplierName,
        supplierContact,
        sourcePrice: Number(row.source_price),
        sourceCurrency: row.source_currency === 'USD' ? 'USD' : 'INR',
        priceUnit: (row.unit || 'KG').toUpperCase(),
        packing: cleanPacking,
        // Customer-facing lead time always defaults to 2–3 months; never copy supplier timeline
        leadTime: DEFAULT_CUSTOMER_LEAD_TIME,
        moq: cleanMoq,
        availability: row.availability || 'available',
        rawExcerpt: (row.raw_excerpt || '').trim(),
        remark: finalRemark,
      });
    }
  }

  // Raw-text fallback may ONLY enrich when:
  //  1) AI parsed 0 rows AND there is a single product header (legacy 1-product email), OR
  //  2) A raw line explicitly contains the exact normalized product name of ONE unique group.
  // It NEVER appends unscoped amounts onto the first product.
  const unmappedAmounts: UnmappedPriceAmount[] = [];
  const textOffers = parsePriceMatchesFromText(emailBody);
  if (textOffers.length > 0 && parsedRows.length === 0) {
    if (grouped.size === 0 && headerProduct) {
      ensureGroup(headerProduct);
    }
    const groupsList = Array.from(grouped.values());
    for (const to of textOffers) {
      const lineLower = to.rawLine.toLowerCase();
      const matchingGroups = groupsList.filter((g) => {
        const normName = normalizeProductKey(g.productName);
        return normName.length >= 3 && lineLower.includes(normName);
      });
      const targetGroup =
        matchingGroups.length === 1
          ? matchingGroups[0]
          : groupsList.length === 1
            ? groupsList[0]
            : null;

      if (!targetGroup) {
        unmappedAmounts.push({
          price: to.price,
          currency: to.currency,
          unit: to.unit,
          rawLine: to.rawLine,
        });
        continue;
      }

      const exists = targetGroup.offers.some(
        (o) =>
          o.sourcePrice === to.price &&
          o.sourceCurrency === to.currency &&
          (!to.makeOrSupplier ||
            o.offeredMake.toLowerCase().includes(to.makeOrSupplier.toLowerCase()) ||
            to.makeOrSupplier.toLowerCase().includes(o.offeredMake.toLowerCase()))
      );
      if (!exists) {
        targetGroup.offers.push({
          id: `offer-${targetGroup.offers.length + 1}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          offeredMake: to.makeOrSupplier,
          alternateMake: '',
          supplierName,
          supplierContact,
          sourcePrice: to.price,
          sourceCurrency: to.currency,
          priceUnit: to.unit,
          packing: '',
          leadTime: DEFAULT_CUSTOMER_LEAD_TIME,
          moq: '',
          availability: 'available',
          rawExcerpt: to.rawLine,
          remark: '',
        });
      }
    }
  }

  if (grouped.size === 0 && headerProduct) {
    ensureGroup(headerProduct);
  }

  // Never insert artificial zero-price / Any Make placeholder offers!
  const products = Array.from(grouped.values());

  return { products, supplierName, supplierContact, unmappedAmounts };
}

export interface CandidateInquiryForMatching {
  id: string;
  inquiry_number: string;
  ace_erp_no?: string | null;
  product_name: string | null;
  specification?: string | null;
  company_name?: string | null;
  requested_make?: string | null;
}

/**
 * Matches each extracted product independently to its OWN unambiguous CRM inquiry.
 * Prevents silently attaching one price row to multiple unrelated inquiries.
 */
export function matchProductsToInquiries(
  products: ExtractedSupplierProduct[],
  candidates: CandidateInquiryForMatching[],
  preferredThreadInquiryIds: string[] = []
): ExtractedSupplierProduct[] {
  const usedInquiryIds = new Set<string>();
  const preferredSet = new Set(preferredThreadInquiryIds);

  return products.map((prod) => {
    const prodKey = normalizeProductKey(prod.productName);
    const prodSpec = normalizeSpecKey(prod.specification);

    const scoreCandidate = (cand: CandidateInquiryForMatching): number => {
      if (prod.inquiryNumber && cand.inquiry_number?.toLowerCase() === prod.inquiryNumber.toLowerCase()) {
        return 100;
      }
      if (prod.aceerpNo && cand.ace_erp_no && cand.ace_erp_no.toLowerCase() === prod.aceerpNo.toLowerCase()) {
        return 95;
      }
      const candKey = normalizeProductKey(cand.product_name || '');
      if (!prodKey || !candKey) return 0;
      let score = 0;
      if (candKey === prodKey) {
        score = 80;
      } else if (candKey.includes(prodKey) || prodKey.includes(candKey)) {
        score = 55;
      }
      if (score === 0) return 0;
      const candSpec = normalizeSpecKey(cand.specification);
      if (prodSpec && candSpec && prodSpec === candSpec) score += 10;
      if (preferredSet.has(cand.id)) score += 5;
      return score;
    };

    const scored = candidates
      .filter((c) => !usedInquiryIds.has(c.id))
      .map((c) => ({ cand: c, score: scoreCandidate(c) }))
      .filter((x) => x.score >= 55)
      .sort((a, b) => b.score - a.score);

    const isUnambiguous =
      scored.length === 1 ||
      (scored.length > 1 && scored[0].score >= 80 && scored[0].score > scored[1].score);

    if (isUnambiguous) {
      const matched = scored[0].cand;
      usedInquiryIds.add(matched.id);
      return {
        ...prod,
        matchedInquiryId: matched.id,
        matchStatus: 'auto_matched',
        inquiryNumber: prod.inquiryNumber || matched.inquiry_number || '',
        aceerpNo: prod.aceerpNo || matched.ace_erp_no || '',
      };
    }

    return {
      ...prod,
      matchedInquiryId: '',
      matchStatus: 'needs_manual_link',
    };
  });
}

export type SuggestedDocType = 'COA' | 'MSDS' | 'HALAL' | 'GMP' | 'ISO' | 'DMF' | 'SPEC' | 'TDS' | 'MHD' | 'COC' | 'OTHER';
export type SuggestedDocScope = 'product' | 'manufacturer' | 'multi_product_confirm';

export interface AttachmentSuggestion {
  documentType: SuggestedDocType;
  scope: SuggestedDocScope;
  suggestedProductIds: string[];
  suggestedMake: string;
}

/**
 * Suggests certificate type, product(s), and manufacturer scope from attachment filename
 * and extracted products/offers (suggestions only — user confirms before saving).
 */
export function suggestAttachmentMapping(
  filename: string,
  products: ExtractedSupplierProduct[]
): AttachmentSuggestion {
  const lower = (filename || '').toLowerCase();
  const tokenized = lower.replace(/[^a-z0-9]+/g, ' ').trim();
  let documentType: SuggestedDocType = 'OTHER';
  if (/(?:^|\s)coa(?:\s|$)|certificate\s*of\s*analysis/.test(tokenized)) documentType = 'COA';
  else if (/(?:^|\s)(?:msds|sds)(?:\s|$)|material\s*safety/.test(tokenized)) documentType = 'MSDS';
  else if (/halal/.test(tokenized)) documentType = 'HALAL';
  else if (/(?:^|\s)gmp(?:\s|$)|gmpcertificate/.test(tokenized)) documentType = 'GMP';
  else if (/(?:^|\s)iso(?:\s|$)/.test(tokenized)) documentType = 'ISO';
  else if (/(?:^|\s)dmf(?:\s|$)/.test(tokenized)) documentType = 'DMF';
  else if (/(?:^|\s)spec(?:\s|$)|specification/.test(tokenized)) documentType = 'SPEC';
  else if (/(?:^|\s)tds(?:\s|$)/.test(tokenized)) documentType = 'TDS';

  const compactFilename = lower.replace(/[^a-z0-9]+/g, '');
  const matchedProducts = products.filter((p) => {
    const compactProd = (p.productName || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    return compactProd.length >= 3 && compactFilename.includes(compactProd);
  });

  const allMakes = Array.from(
    new Set(
      products
        .flatMap((p) => [p.requestedMake, ...p.offers.map((o) => o.offeredMake)])
        .map((m) => (m || '').trim())
        .filter(Boolean)
    )
  );
  const matchedMake =
    allMakes.find((m) => compactFilename.includes(m.toLowerCase().replace(/[^a-z0-9]+/g, ''))) ||
    allMakes[0] ||
    '';

  const isManufacturerWideType = documentType === 'HALAL' || documentType === 'GMP' || documentType === 'ISO' || documentType === 'DMF';
  if (isManufacturerWideType && matchedProducts.length === 0) {
    const sameMakeProducts = matchedMake
      ? products.filter((p) =>
          p.offers.some((o) => o.offeredMake.toLowerCase() === matchedMake.toLowerCase())
        )
      : [];
    return {
      documentType,
      scope: 'manufacturer',
      suggestedProductIds: sameMakeProducts.map((p) => p.id),
      suggestedMake: matchedMake,
    };
  }

  if (matchedProducts.length === 1) {
    return {
      documentType,
      scope: 'product',
      suggestedProductIds: [matchedProducts[0].id],
      suggestedMake: matchedProducts[0].offers[0]?.offeredMake || matchedMake,
    };
  }

  return {
    documentType,
    scope: 'multi_product_confirm',
    suggestedProductIds: matchedProducts.map((p) => p.id),
    suggestedMake: matchedMake,
  };
}

/**
 * Calculates Landed Cost, Suggested Quote, and Total Quote for a single supplier
 * offer using the canonical FCL pricing engine (`calculateFCL` in pricingService.ts).
 */
export function calculateSupplierOfferPricing(
  offer: Pick<ExtractedSupplierOffer, 'sourcePrice' | 'sourceCurrency'>,
  quantityStr: string,
  config: PricingConfig,
  overrides?: OfferCalculatorOverrides
): OfferCalculatorResult {
  if (offer.sourcePrice === null || offer.sourcePrice <= 0) {
    return {
      purchasePriceUsdPerKg: null,
      landedCostUsd: null,
      suggestedQuoteUsd: null,
      quotePrice: overrides?.quotePriceOverride ?? null,
      totalQuoteAmount: null,
      needsReview: true,
      breakdown: null,
    };
  }

  const containerType = overrides?.containerType || CANONICAL_FCL_DEFAULTS.container_type;
  const packingType = overrides?.packingType || CANONICAL_FCL_DEFAULTS.packing_type;
  const indiaMarginPct = overrides?.indiaMarginPct ?? CANONICAL_FCL_DEFAULTS.india_margin_percent;
  const freightUsdPerKg = overrides?.freightUsdPerKg ?? CANONICAL_FCL_DEFAULTS.freight_value;
  const dutyPct = overrides?.dutyPct ?? CANONICAL_FCL_DEFAULTS.duty_percent;
  const insurancePct = overrides?.insurancePct ?? CANONICAL_FCL_DEFAULTS.insurance_percent;
  const indonesiaMarginPct = overrides?.indonesiaMarginPct ?? CANONICAL_FCL_DEFAULTS.indonesia_margin_percent;
  const clearanceUsd = overrides?.clearanceUsd ?? (config.fcl[containerType]?.clearance || 1100);

  // Convert tonnage quantities (e.g. "26T" / "26 MT") into KG for FCL calculation
  const rawQty = String(quantityStr || '').trim();
  const numericQty = parseFloat(rawQty.replace(/[^0-9.]/g, ''));
  const isTons = /\b\d+(?:\.\d+)?\s*(?:t|mt|ton|tons)\b/i.test(rawQty);
  const sellingQtyKg =
    Number.isFinite(numericQty) && numericQty > 0
      ? isTons
        ? numericQty * 1000
        : numericQty
      : 12000;

  const res = calculateCanonicalFCLFromSource(offer.sourcePrice, offer.sourceCurrency, config, {
    containerType,
    packingType,
    effectiveInrRate: overrides?.effectiveInrRate,
    indiaMarginPct,
    freightUsdPerKg,
    dutyPct,
    insurancePct,
    clearanceUsd,
    indonesiaMarginPct,
    sellingQuantityKg: sellingQtyKg,
  });
  if (res.is_zero) {
    return {
      purchasePriceUsdPerKg: null,
      landedCostUsd: null,
      suggestedQuoteUsd: null,
      quotePrice: overrides?.quotePriceOverride ?? null,
      totalQuoteAmount: null,
      needsReview: true,
      breakdown: null,
    };
  }

  const finalQuote =
    overrides?.quotePriceOverride !== undefined &&
    overrides?.quotePriceOverride !== null &&
    overrides.quotePriceOverride > 0
      ? overrides.quotePriceOverride
      : null;

  return {
    purchasePriceUsdPerKg: Math.round(res.purchase_price_usd * 100) / 100,
    landedCostUsd: Math.round(res.landed_cost_per_kg_usd * 100) / 100,
    suggestedQuoteUsd: Math.round(res.final_price_per_kg_usd * 100) / 100,
    quotePrice: finalQuote,
    totalQuoteAmount: finalQuote ? Math.round(finalQuote * sellingQtyKg * 100) / 100 : null,
    needsReview: false,
    breakdown: res.breakdown,
  };
}
