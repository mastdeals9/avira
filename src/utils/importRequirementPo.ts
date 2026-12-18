import type { EmailRecipientRoute, RouteRecipients } from '../services/sourcingRecipients';
import type { InrRateMetadata } from '../services/pricingService';

function normalizeUniqueEmails(list: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of list) {
    const email = String(raw || '').trim();
    if (!email || !email.includes('@')) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(email);
  }
  return result;
}

export interface ImportReqPoLink {
  allocation_id: string;
  import_requirement_id: string;
  sales_order_id: string;
  product_id: string;
  po_id: string;
  po_item_id: string;
  allocated_qty: number;
  po_number: string;
  po_date: string;
  po_status: string;
  supplier_email_status: string;
  supplier_id: string;
  supplier_name: string | null;
  po_item_quantity: number;
  po_item_quantity_received: number;
  additional_stock_qty: number;
  po_item_unit: string | null;
}

export interface KunalCrmPricingInfo {
  import_requirement_id: string;
  sales_order_id: string;
  product_id: string;
  crm_inquiry_id: string | null;
  crm_inquiry_number: string | null;
  crm_pricing_option_id: string | null;
  offered_make: string | null;
  crm_supplier_name: string | null;
  specification: string | null;
  source_price: number | null;
  source_currency: string | null;
  margin_pct: number;
  calculated_price: number | null;
  price_available: boolean;
}

export interface ImportRequirementPrefillItem {
  import_requirement_id: string;
  sales_order_id: string;
  so_number: string;
  product_id: string;
  product_name: string;
  product_code: string;
  unit: string;
  required_quantity: number;
  remaining_quantity: number;
  required_delivery_date?: string;
  make_id?: string | null;
  specification?: string | null;
  crm_inquiry_id?: string | null;
  crm_pricing_option_id?: string | null;
}

export function isKunalEmail(email?: string | null): boolean {
  const normalized = (email || '').trim().toLowerCase();
  return normalized === 'kunal@avira.co.id' || normalized === 'kunal@avira.com';
}

export interface KunalPoFxBreakdown {
  sourcePrice: number;
  sourceCurrency: string;
  unit: string;
  isInrSource: boolean;
  fxMode: 'auto' | 'manual';
  fxSource: 'manual' | 'live' | 'cache' | 'stale_cache';
  effectiveInrRate: number | null;
  cachedInrRate: number | null;
  inrBuffer: number;
  cachedAt: number | null;
  isStale: boolean;
  convertedSourceUsd: number;
  marginPct: number;
  marginAmountUsd: number;
  referencePriceUsd: number;
  narration: string;
  calculatedAt: string;
}

export function calculateKunalMarginPrice(
  sourcePrice: number | null | undefined,
  marginPct = 4
): number | null {
  const num = Number(sourcePrice);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * (1 + marginPct / 100) * 10000) / 10000;
}

export function computeKunalPoPricingBreakdown(params: {
  sourcePrice: number | null | undefined;
  sourceCurrency: string | null | undefined;
  marginPct?: number;
  unit?: string;
  fxMeta?: InrRateMetadata | null;
  calculatedAt?: string;
}): KunalPoFxBreakdown | null {
  const rawPrice = Number(params.sourcePrice);
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;

  const currency = (params.sourceCurrency || 'USD').trim().toUpperCase();
  const unit = (params.unit || 'kg').trim() || 'kg';
  const marginPct = Number.isFinite(Number(params.marginPct)) ? Number(params.marginPct) : 4;
  const isInrSource = currency === 'INR';
  const calculatedAt = params.calculatedAt || new Date().toISOString();

  if (isInrSource) {
    const effectiveRate = Number(params.fxMeta?.effectiveRate);
    if (!Number.isFinite(effectiveRate) || effectiveRate <= 0) {
      return null;
    }
    const rawConvertedUsd = rawPrice / effectiveRate;
    const convertedSourceUsd = Math.round(rawConvertedUsd * 10000) / 10000;
    const marginAmountUsd = Math.round(rawConvertedUsd * (marginPct / 100) * 10000) / 10000;
    const referencePriceUsd = Math.round(rawConvertedUsd * (1 + marginPct / 100) * 10000) / 10000;
    const sourcePriceLabel = Number.isInteger(rawPrice) ? String(rawPrice) : rawPrice.toFixed(2);
    const narration = `CRM Source: INR ${sourcePriceLabel}/${unit} | FX Rate: 1 USD = INR ${effectiveRate.toFixed(2)} | Converted Source Price: USD ${convertedSourceUsd.toFixed(4)}/${unit} | India Margin: ${marginPct}% | Reference Price: USD ${referencePriceUsd.toFixed(4)}/${unit}`;

    return {
      sourcePrice: rawPrice,
      sourceCurrency: 'INR',
      unit,
      isInrSource: true,
      fxMode: params.fxMeta?.mode || 'auto',
      fxSource: params.fxMeta?.source || 'cache',
      effectiveInrRate: effectiveRate,
      cachedInrRate: params.fxMeta?.cachedRate ?? null,
      inrBuffer: params.fxMeta?.buffer ?? 0,
      cachedAt: params.fxMeta?.cachedAt ?? null,
      isStale: Boolean(params.fxMeta?.isStale),
      convertedSourceUsd,
      marginPct,
      marginAmountUsd,
      referencePriceUsd,
      narration,
      calculatedAt,
    };
  }

  const convertedSourceUsd = Math.round(rawPrice * 10000) / 10000;
  const marginAmountUsd = Math.round(rawPrice * (marginPct / 100) * 10000) / 10000;
  const referencePriceUsd = Math.round(rawPrice * (1 + marginPct / 100) * 10000) / 10000;
  const sourcePriceLabel = Number.isInteger(rawPrice) ? String(rawPrice) : rawPrice.toFixed(4);
  const narration = `CRM Source: ${currency} ${sourcePriceLabel}/${unit} | India Margin: ${marginPct}% | Reference Price: USD ${referencePriceUsd.toFixed(4)}/${unit}`;

  return {
    sourcePrice: rawPrice,
    sourceCurrency: currency,
    unit,
    isInrSource: false,
    fxMode: params.fxMeta?.mode || 'auto',
    fxSource: params.fxMeta?.source || 'cache',
    effectiveInrRate: params.fxMeta?.effectiveRate ?? null,
    cachedInrRate: params.fxMeta?.cachedRate ?? null,
    inrBuffer: params.fxMeta?.buffer ?? 0,
    cachedAt: params.fxMeta?.cachedAt ?? null,
    isStale: false,
    convertedSourceUsd,
    marginPct,
    marginAmountUsd,
    referencePriceUsd,
    narration,
    calculatedAt,
  };
}

export function computePoLineRequirementSplit(params: {
  totalPoQty: number;
  requirements: Array<{ import_requirement_id: string; remaining_qty: number }>;
}): {
  allocations: Array<{ import_requirement_id: string; allocated_qty: number }>;
  totalCoveredQty: number;
  additionalStockQty: number;
} {
  let remainingPoQty = Math.max(0, Math.round((Number(params.totalPoQty) || 0) * 1000) / 1000);
  const allocations: Array<{ import_requirement_id: string; allocated_qty: number }> = [];
  let totalCoveredQty = 0;

  for (const req of params.requirements) {
    if (remainingPoQty <= 0) break;
    const cap = Math.max(0, Math.round((Number(req.remaining_qty) || 0) * 1000) / 1000);
    if (cap <= 0) continue;
    const take = Math.min(remainingPoQty, cap);
    if (take > 0) {
      allocations.push({ import_requirement_id: req.import_requirement_id, allocated_qty: take });
      totalCoveredQty = Math.round((totalCoveredQty + take) * 1000) / 1000;
      remainingPoQty = Math.round((remainingPoQty - take) * 1000) / 1000;
    }
  }

  return {
    allocations,
    totalCoveredQty,
    additionalStockQty: remainingPoQty,
  };
}

export function formatPoStatusLabel(status: string, emailStatus?: string | null): string {
  switch (status) {
    case 'draft':
      return emailStatus === 'sent' ? 'Sent' : 'Draft';
    case 'pending_approval':
      return 'Pending Approval';
    case 'approved':
      return emailStatus === 'sent' ? 'Sent' : 'Approved';
    case 'partially_received':
      return 'Partially Received';
    case 'received':
      return 'Received';
    case 'cancelled':
      return 'Cancelled';
    default:
      return status;
  }
}

export function resolvePoSupplierEmailRoute(params: {
  supplierCountry?: string | null;
  supplierEmail?: string | null;
  routeRecipients: Record<EmailRecipientRoute, RouteRecipients>;
}): {
  route: 'india' | 'china' | 'other';
  to: string[];
  cc: string[];
  bcc: string[];
} {
  const country = (params.supplierCountry || '').trim().toLowerCase();
  const supEmail = (params.supplierEmail || '').trim();

  if (country === 'india') {
    const cfg = params.routeRecipients.india;
    return {
      route: 'india',
      to: normalizeUniqueEmails([...(supEmail ? [supEmail] : []), ...(cfg?.to || [])]),
      cc: normalizeUniqueEmails(cfg?.cc || []),
      bcc: normalizeUniqueEmails(cfg?.bcc || []),
    };
  }
  if (country === 'china') {
    const cfg = params.routeRecipients.china;
    return {
      route: 'china',
      to: normalizeUniqueEmails([...(supEmail ? [supEmail] : []), ...(cfg?.to || [])]),
      cc: normalizeUniqueEmails(cfg?.cc || []),
      bcc: normalizeUniqueEmails(cfg?.bcc || []),
    };
  }
  return {
    route: 'other',
    to: normalizeUniqueEmails(supEmail ? [supEmail] : []),
    cc: [],
    bcc: [],
  };
}

export function buildSupplierPoEmailDraft(params: {
  poNumber: string;
  supplierName: string;
  productNames: string[];
}): { subject: string; body: string } {
  const uniqueNames = Array.from(new Set(params.productNames.map((n) => n.trim()).filter(Boolean)));
  const productLabel =
    uniqueNames.length === 0
      ? 'Materials'
      : uniqueNames.length === 1
        ? uniqueNames[0]
        : 'Multiple Products';

  const subject = `Purchase Order ${params.poNumber} – ${productLabel}`;
  const greetingName = (params.supplierName || '').trim() || 'Team';
  const body = `Dear ${greetingName},\n\nWe would like to confirm our order for the following material(s).\n\nKindly find the attached Purchase Order for your reference.\n\nPlease confirm the order acceptance and advise the expected dispatch date and delivery timeline so that we can plan accordingly.\n\nPlease let us know if you require any clarification.\n\nBest regards,\nKunal\nPT. Avira Parama Farma`;

  return { subject, body };
}
