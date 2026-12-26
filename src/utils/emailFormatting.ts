/**
 * Shared email formatting utilities reused across CRM email composers
 * and internal workflow emails (Kunal Pricing replies, etc.).
 */

import { type CompanySnapshot, FALLBACK_COMPANY } from '../types/company';

export interface IndiaRfqRow {
  inquiry_number?: string | null;
  aceerp_no?: string | null;
  company_name?: string | null;
  product_name: string;
  specification?: string | null;
  supplier_name?: string | null;
  quantity: string;
  delivery_date?: string | null;
  delivery_date_expected?: string | null;
  created_at?: string | null;
  coa_required?: boolean | null;
  sample_required?: boolean | null;
  agency_letter_required?: boolean | null;
  others_required?: boolean | null;
  remarks?: string | null;
  email_subject?: string | null;
  mail_subject?: string | null;
}

export const DEFAULT_CUSTOMER_LEAD_TIME = '2–3 months';
export const CUSTOMER_LEAD_TIME_OPTIONS = [
  'Ready Stock',
  '1–2 weeks',
  '2–4 weeks',
  '1 month',
  '1–2 months',
  '2–3 months',
  '3–4 months',
  '4–6 months',
  'To be confirmed',
] as const;

function calcAgeing(createdAt?: string | null): string {
  if (!createdAt) return '-';
  const days = Math.floor((Date.now() - new Date(createdAt).getTime()) / 86400000);
  return days <= 0 ? '0d' : `${days}d`;
}

function extractMakeFromRemarks(remarks?: string | null): string {
  const text = remarks?.trim() || '';
  const match = text.match(/make\s*:\s*([^,;\n|]+)/i);
  return (match?.[1] || '').trim();
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildCompanySignature(userName: string, co?: CompanySnapshot | null): string {
  const c = co ?? FALLBACK_COMPANY;
  const safeUserName = escapeHtml(userName || '');
  const emailLine = c.company_email
    ? `<span style="color:#0b66c3;">📧</span> <a href="mailto:${escapeHtml(c.company_email)}" style="color:#0b66c3;text-decoration:underline;">${escapeHtml(c.company_email)}</a>`
    : '';
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;line-height:1.45;font-size:14px;margin-top:18px;">
    <p style="margin:0 0 6px 0;">Warm regards,</p>
    <p style="margin:0 0 6px 0;">${safeUserName}</p>
    <p style="margin:0 0 4px 0;color:#073763;font-size:20px;font-weight:700;">${escapeHtml(c.company_name)}</p>
    ${c.company_address ? `<p style="margin:0 0 6px 0;">${escapeHtml(c.company_address)}</p>` : ''}
    ${emailLine ? `<p style="margin:0 0 2px 0;">${emailLine}</p>` : ''}
    ${c.company_phone ? `<p style="margin:0 0 18px 0;color:#274e13;">📱 ${escapeHtml(c.company_phone)}</p>` : ''}
    <p style="margin:0;color:#073763;font-weight:700;font-style:italic;">APIs | Excipients | Formulations | Nutraceuticals | Herbal Extracts | Pharma Packaging Solutions | Technology Transfers</p>
  </div>`;
}

function normalizeValidAceRefs(rows: IndiaRfqRow[]): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const row of rows) {
    const raw = (row.aceerp_no ?? '').trim();
    if (!raw) continue;
    const lowered = raw.toLowerCase().replace(/\s+/g, '');
    if (lowered === 'na' || lowered === 'n/a' || lowered === 'n.a.' || lowered === 'n.a' || lowered === '-' || lowered === '--' || lowered === 'none' || lowered === 'null') {
      continue;
    }
    const key = raw.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(raw);
    }
  }
  return refs;
}

function buildSupplierPricingSubject(rows: IndiaRfqRow[]): string {
  if (!rows || rows.length === 0) {
    return 'Pricing Request';
  }

  const validRefs = normalizeValidAceRefs(rows);
  const refSuffix = validRefs.length > 0 ? ` – ACE Ref ${validRefs.join(', ')}` : '';

  const companyNames: string[] = [];
  const companyKeys = new Set<string>();
  for (const row of rows) {
    const name = (row.company_name ?? '').trim();
    if (name) {
      const key = name.toLowerCase();
      if (!companyKeys.has(key)) {
        companyKeys.add(key);
        companyNames.push(name);
      }
    }
  }

  // Case 3: Multiple customers
  if (companyNames.length > 1) {
    const inquiryCount = rows.length;
    return `Pricing Request – Multiple Customers – ${inquiryCount} ${inquiryCount === 1 ? 'Inquiry' : 'Inquiries'}${refSuffix}`;
  }

  const companyLabel = companyNames[0] || '';

  // Case 1: One inquiry, one product
  if (rows.length === 1) {
    const row = rows[0];
    const productName = (row.product_name ?? '').trim();
    const inquiryNumber = (row.inquiry_number ?? '').trim();
    const parts = ['Pricing Request', companyLabel, productName, inquiryNumber].filter(Boolean);
    return `${parts.join(' – ')}${refSuffix}`;
  }

  // Case 2: One customer, multiple products
  const inquiryNumbers: string[] = [];
  const inqSeen = new Set<string>();
  for (const row of rows) {
    const num = (row.inquiry_number ?? '').trim();
    if (num && !inqSeen.has(num)) {
      inqSeen.add(num);
      inquiryNumbers.push(num);
    }
  }
  const productCountLabel = `${rows.length} Products`;
  const inquiryNumbersLabel = inquiryNumbers.join(', ');
  const parts = ['Pricing Request', companyLabel, productCountLabel, inquiryNumbersLabel].filter(Boolean);
  return `${parts.join(' – ')}${refSuffix}`;
}

/**
 * Extracts the first non-empty original customer email subject from inquiry rows
 * (`mail_subject` takes precedence over `email_subject`, preserving exact original text).
 */
export function resolveOriginalInquirySubject(
  rows: Array<{ mail_subject?: string | null; email_subject?: string | null }>
): string | null {
  for (const row of rows || []) {
    const candidate = (row?.mail_subject || row?.email_subject || '').trim();
    if (candidate) return candidate;
  }
  return null;
}

/**
 * Selects the email subject according to standard priority:
 * 1. Manual override (when non-empty)
 * 2. Original customer email subject (when non-empty)
 * 3. Generated fallback subject (never empty)
 */
export function selectInquiryEmailSubject(params: {
  manualSubject?: string | null;
  originalSubject?: string | null;
  generatedFallback: string;
}): string {
  const manual = (params.manualSubject || '').trim();
  if (manual) return manual;

  const original = (params.originalSubject || '').trim();
  if (original) return original;

  const fallback = (params.generatedFallback || '').trim();
  return fallback || 'Pricing Request';
}

export interface CustomerQuoteInquiryInput {
  id: string;
  inquiry_number?: string | null;
  product_name?: string | null;
  specification?: string | null;
  quantity?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  price_ready?: boolean | null;
  remarks?: string | null;
  offered_make?: string | null;
  requested_make?: string | null;
  required_make?: string | null;
  accepted_pricing_option_id?: string | null;
  quote_status?: string | null;
  kunal_price_status?: string | null;
  source_email_id?: string | null;
  mail_subject?: string | null;
  email_subject?: string | null;
  company_name?: string | null;
  crm_contact_id?: string | null;
  customer_id?: string | null;
}

export interface CustomerQuoteOptionInput {
  id?: string;
  inquiry_id: string;
  offered_make?: string | null;
  manufacturer?: string | null;
  supplier?: string | null;
  selling_price: number | null;
  selling_currency?: string | null;
  include_in_customer_quote?: boolean | null;
  is_selected?: boolean | null;
  is_accepted?: boolean | null;
  specification?: string | null;
  moq?: string | null;
  packing?: string | null;
  lead_time?: string | null;
}

function extractUnitLabel(quantity?: string | null): string {
  const normalized = (quantity || '').toLowerCase();
  const match = normalized.match(/(?:^|\d|\s)(gm|gram|grams|kg|kilogram|kilograms|mt|t|ton|tons|pcs|pieces)\b/);
  const unit = match?.[1] || '';
  if (['gm', 'gram', 'grams'].includes(unit)) return 'gm';
  if (['kg', 'kilogram', 'kilograms'].includes(unit)) return 'kg';
  if (['mt', 't', 'ton', 'tons'].includes(unit)) return 'kg';
  if (['pcs', 'pieces'].includes(unit)) return 'pcs';
  return '';
}

function formatCustomerPriceCell(
  price: number | null | undefined,
  currency: string | null | undefined,
  quantity?: string | null
): string {
  if (price === null || price === undefined || Number(price) <= 0) return 'To be confirmed';
  const curr = (currency || 'USD').trim() || 'USD';
  const amount = Number(price).toLocaleString(undefined, { maximumFractionDigits: 4 });
  const unit = extractUnitLabel(quantity);
  return `${curr} ${amount}${unit ? `/${unit}` : ''}`;
}

/**
 * Resolves the customer-facing Manufacturer / Make for a quotation row:
 * 1. Explicitly selected/accepted pricing option's saved manufacturer/make.
 * 2. The inquiry's saved `offered_make` (when representing the selected option).
 * 3. The explicitly requested manufacturer/make (`requested_make`, `required_make`, or remarks).
 * 4. Clear dash `-` when genuinely missing. Never substitutes `supplier` company name.
 */
export function resolveCustomerQuoteMake(
  inquiry: CustomerQuoteInquiryInput,
  option?: CustomerQuoteOptionInput | null,
  allOptionsForInquiry?: CustomerQuoteOptionInput[]
): string {
  const fromOption = (opt?: CustomerQuoteOptionInput | null): string =>
    (opt?.offered_make || opt?.manufacturer || '').trim();

  if (option) {
    const optMake = fromOption(option);
    if (optMake) return optMake;
  } else if (allOptionsForInquiry && allOptionsForInquiry.length > 0) {
    const accepted = inquiry.accepted_pricing_option_id
      ? allOptionsForInquiry.find((o) => o.id === inquiry.accepted_pricing_option_id)
      : undefined;
    const isAcceptedOpt = allOptionsForInquiry.find((o) => o.is_accepted);
    const isSelectedOpt = allOptionsForInquiry.find((o) => o.is_selected);
    const preferred = accepted || isAcceptedOpt || isSelectedOpt || allOptionsForInquiry[0];
    const prefMake = fromOption(preferred);
    if (prefMake) return prefMake;
  }

  const inquiryOfferedMake = (inquiry.offered_make || '').trim();
  if (inquiryOfferedMake) return inquiryOfferedMake;

  const requested = (
    inquiry.requested_make ||
    inquiry.required_make ||
    extractMakeFromRemarks(inquiry.remarks) ||
    ''
  ).trim();
  if (requested) return requested;

  return '-';
}

export function getApprovedQuoteOptionsForInquiry(
  inquiry: CustomerQuoteInquiryInput,
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): CustomerQuoteOptionInput[] {
  const withPrice = (optionsByInquiryId[inquiry.id] || []).filter(
    (o) => o.selling_price !== null && Number(o.selling_price) > 0
  );
  const explicitlyIncluded = withPrice.filter((o) => o.include_in_customer_quote !== false);
  if (explicitlyIncluded.length > 0) return explicitlyIncluded;

  // Fallback for inquiries where price_ready is true and a selected/accepted option
  // exists with selling_price > 0, even if include_in_customer_quote was left false.
  if (inquiry.price_ready) {
    const selectedOrAccepted = withPrice.filter(
      (o) =>
        (inquiry.accepted_pricing_option_id && o.id === inquiry.accepted_pricing_option_id) ||
        o.is_accepted === true ||
        o.is_selected === true
    );
    if (selectedOrAccepted.length > 0) return selectedOrAccepted;
  }
  return [];
}

export interface CustomerDocAttachmentInput {
  id: string;
  inquiry_id?: string | null;
  document_type?: string | null;
  storage_bucket?: string | null;
  storage_path?: string | null;
}

/**
 * Deduplicates CRM documents by physical storage identity (`storage_bucket + storage_path`)
 * so shared certificates (e.g. HALAL, MSDS linked to 3 products) are represented once.
 */
export function deduplicateCustomerQuoteDocs<T extends CustomerDocAttachmentInput>(docs: T[]): T[] {
  const seenStorageKeys = new Set<string>();
  const unique: T[] = [];
  for (const doc of docs) {
    const path = (doc.storage_path || '').trim();
    if (!path) continue;
    const bucket = (doc.storage_bucket || 'crm-documents').trim() || 'crm-documents';
    const key = `${bucket}::${path}`;
    if (seenStorageKeys.has(key)) continue;
    seenStorageKeys.add(key);
    unique.push(doc);
  }
  return unique;
}

/**
 * Computes the default selected document IDs for a customer quotation email:
 * - Only includes documents for quoted inquiries (never pending/unquoted products)
 * - Deduplicates by physical storage identity (`storage_bucket + storage_path`)
 * - Excludes GMP certificates from auto-selection (available in bank for manual selection)
 */
export function selectDefaultCustomerQuoteDocIds<T extends CustomerDocAttachmentInput>(
  docs: T[],
  quotedInquiryIds?: Set<string> | null
): Set<string> {
  const hasQuotedFilter = Boolean(quotedInquiryIds && quotedInquiryIds.size > 0);
  const eligible = docs.filter((doc) => {
    const docType = String(doc.document_type || '').toUpperCase();
    if (docType === 'GMP') return false;
    if (hasQuotedFilter && doc.inquiry_id && !quotedInquiryIds!.has(doc.inquiry_id)) {
      return false;
    }
    return true;
  });
  return new Set(deduplicateCustomerQuoteDocs(eligible).map((d) => d.id));
}

export function isInquiryQuotationReady(
  inquiry: CustomerQuoteInquiryInput,
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): boolean {
  const approvedOpts = getApprovedQuoteOptionsForInquiry(inquiry, optionsByInquiryId);
  if (approvedOpts.length > 0) return true;
  if (inquiry.price_ready === true && inquiry.offered_price != null && Number(inquiry.offered_price) > 0) {
    return true;
  }
  if (inquiry.price_ready !== false && inquiry.offered_price != null && Number(inquiry.offered_price) > 0) {
    return true;
  }
  return false;
}

export function partitionConsolidatedInquiries<T extends CustomerQuoteInquiryInput>(
  items: T[],
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): { quotedItems: T[]; pendingItems: T[] } {
  const quotedItems: T[] = [];
  const pendingItems: T[] = [];
  for (const inq of items) {
    if (isInquiryQuotationReady(inq, optionsByInquiryId)) {
      quotedItems.push(inq);
    } else {
      pendingItems.push(inq);
    }
  }
  return { quotedItems, pendingItems };
}

const PLACEHOLDER_VALUE_RE = /^(?:-|–|—|--|n\/a|na|to be confirmed|tbc|blank|none|null)$/i;

export function hasGenuineOptionalValue(value?: string | null): boolean {
  const trimmed = (value || '').trim();
  if (!trimmed) return false;
  return !PLACEHOLDER_VALUE_RE.test(trimmed);
}

export function formatCustomerQuantity(quantity?: string | null): string {
  const trimmed = (quantity || '').trim();
  if (!hasGenuineOptionalValue(trimmed)) {
    return '';
  }
  return trimmed;
}

const MOQ_ONLY_TEXT_RE = /^\s*(?:moq\s*[:\-]?\s*)?\d+(?:[.,]\d+)?\s*(?:kg|kgs|g|gm|gms|mt|ton|tons|l|ltr|ml|pcs|drum|drums)?\s*moq\s*$|^\s*moq\b/i;

/**
 * Normalizes commercial terms for a customer quotation option:
 * - Never renders an MOQ-only string under Packing.
 * - If packing holds an explicit MOQ string (legacy misplaced entry) and moq is empty
 *   or equals the old hardcoded '500 kg' default, surfaces that explicit MOQ under `moq`.
 */
export function normalizeCustomerOptionCommercialTerms(opt: Pick<CustomerQuoteOptionInput, 'moq' | 'packing' | 'lead_time'>): {
  moq: string;
  packing: string;
  leadTime: string;
} {
  const rawMoq = (opt.moq || '').trim();
  const rawPacking = (opt.packing || '').trim();
  const rawLeadTime = (opt.lead_time || '').trim();

  const packingIsMoqOnly = Boolean(rawPacking && MOQ_ONLY_TEXT_RE.test(rawPacking));
  let resolvedMoq = hasGenuineOptionalValue(rawMoq) ? rawMoq : '';
  const resolvedPacking = packingIsMoqOnly ? '' : (hasGenuineOptionalValue(rawPacking) ? rawPacking : '');

  if (packingIsMoqOnly && (!resolvedMoq || resolvedMoq.toLowerCase() === '500 kg')) {
    resolvedMoq = rawPacking;
  }

  return {
    moq: resolvedMoq,
    packing: resolvedPacking,
    leadTime: hasGenuineOptionalValue(rawLeadTime) ? rawLeadTime : '',
  };
}

export function isPreloadedQuoteOptionsComplete(
  inquiryIds: string[],
  preloaded: Record<string, CustomerQuoteOptionInput[]> = {}
): boolean {
  if (inquiryIds.length === 0) return true;
  return inquiryIds.every((id) => {
    const arr = preloaded[id];
    if (!Array.isArray(arr) || arr.length === 0) return false;
    return arr.every(
      (opt) =>
        Object.prototype.hasOwnProperty.call(opt, 'moq') &&
        Object.prototype.hasOwnProperty.call(opt, 'packing') &&
        Object.prototype.hasOwnProperty.call(opt, 'lead_time')
    );
  });
}

export function mergePreloadedAndRpcQuoteOptions(
  preloaded: Record<string, CustomerQuoteOptionInput[]> = {},
  rpcRows: Array<CustomerQuoteOptionInput & { inquiry_id?: string | null }> = []
): Record<string, CustomerQuoteOptionInput[]> {
  const map: Record<string, CustomerQuoteOptionInput[]> = {};

  for (const [inqId, opts] of Object.entries(preloaded)) {
    if (Array.isArray(opts)) {
      map[inqId] = opts.map((o) => ({ ...o }));
    }
  }

  for (const row of rpcRows) {
    const inqId = row.inquiry_id;
    if (!inqId) continue;
    if (!map[inqId]) map[inqId] = [];
    const existingIdx = row.id
      ? map[inqId].findIndex((o) => o.id && o.id === row.id)
      : -1;
    if (existingIdx >= 0) {
      map[inqId][existingIdx] = {
        ...map[inqId][existingIdx],
        ...row,
        moq: row.moq ?? map[inqId][existingIdx].moq ?? null,
        packing: row.packing ?? map[inqId][existingIdx].packing ?? null,
        lead_time: row.lead_time ?? map[inqId][existingIdx].lead_time ?? null,
      };
    } else {
      map[inqId].push({ ...row });
    }
  }

  return map;
}

/**
 * Generates the customer-facing grouped HTML quotation table:
 * Inquiry No. | Product Name | Specification | Quantity | Make | MOQ | Packing | Lead Time | Price
 *
 * Strictly hides any optional column if ANY included row lacks a genuine value,
 * and never emits placeholder text in optional columns.
 *
 * Strictly excludes internal notes, supplier remarks, landed costs, and margins.
 * Groups visually by inquiry & product while rendering each approved manufacturer
 * option on its own row with its own approved customer price.
 */
export function buildCustomerQuotationTableHtml(
  items: CustomerQuoteInquiryInput[],
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): string {
  const headerStyle =
    'padding:10px 12px;border:1px solid #b7c9df;background:#073763;color:#ffffff;text-align:left;font-weight:700;font-size:13px;';
  const cellBase =
    'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;';

  const renderedRows: Array<{
    inquiryNumber: string;
    productName: string;
    specification: string;
    quantity: string;
    make: string;
    moq: string;
    packing: string;
    leadTime: string;
    priceLabel: string;
  }> = [];

  for (const inq of items) {
    const allOpts = optionsByInquiryId[inq.id] || [];
    const inqOptions = getApprovedQuoteOptionsForInquiry(inq, optionsByInquiryId);

    if (inqOptions.length > 0) {
      for (let optIdx = 0; optIdx < inqOptions.length; optIdx++) {
        const opt = inqOptions[optIdx];
        const makeLabel = resolveCustomerQuoteMake(inq, opt, allOpts);
        const priceLabel = formatCustomerPriceCell(
          opt.selling_price,
          opt.selling_currency || inq.offered_price_currency,
          inq.quantity
        );
        const specVal = (opt.specification || inq.specification || '').trim();
        const terms = normalizeCustomerOptionCommercialTerms(opt);
        renderedRows.push({
          inquiryNumber: inq.inquiry_number || '-',
          productName: inq.product_name || '-',
          specification: hasGenuineOptionalValue(specVal) ? specVal : '',
          quantity: formatCustomerQuantity(inq.quantity),
          make: makeLabel,
          moq: terms.moq,
          packing: terms.packing,
          leadTime: terms.leadTime,
          priceLabel,
        });
      }
    } else if (inq.price_ready || (inq.offered_price != null && Number(inq.offered_price) > 0)) {
      const makeLabel = resolveCustomerQuoteMake(inq, null, allOpts);
      const priceLabel = formatCustomerPriceCell(
        inq.offered_price,
        inq.offered_price_currency,
        inq.quantity
      );
      const specVal = (inq.specification || '').trim();
      renderedRows.push({
        inquiryNumber: inq.inquiry_number || '-',
        productName: inq.product_name || '-',
        specification: hasGenuineOptionalValue(specVal) ? specVal : '',
        quantity: formatCustomerQuantity(inq.quantity),
        make: makeLabel,
        moq: '',
        packing: '',
        leadTime: '',
        priceLabel,
      });
    }
  }

  // Strict hide-empty rule: if ANY included row lacks a genuine value for an optional column, hide that entire column.
  const showSpec = renderedRows.length > 0 && renderedRows.every((r) => hasGenuineOptionalValue(r.specification));
  const showQty = renderedRows.length > 0 && renderedRows.every((r) => hasGenuineOptionalValue(r.quantity));
  const showMoq = renderedRows.length > 0 && renderedRows.every((r) => hasGenuineOptionalValue(r.moq));
  const showPacking = renderedRows.length > 0 && renderedRows.every((r) => hasGenuineOptionalValue(r.packing));
  const showLeadTime = renderedRows.length > 0 && renderedRows.every((r) => hasGenuineOptionalValue(r.leadTime));

  const tableRows = renderedRows.map((row, rowIndex) => {
    const background = rowIndex % 2 === 0 ? '#ffffff' : '#f8fafc';
    return `<tr style="background:${background};">
      <td style="${cellBase}white-space:nowrap;font-weight:600;">${escapeHtml(row.inquiryNumber)}</td>
      <td style="${cellBase}font-weight:600;">${escapeHtml(row.productName)}</td>
      ${showSpec ? `<td style="${cellBase}">${escapeHtml(row.specification)}</td>` : ''}
      ${showQty ? `<td style="${cellBase}white-space:nowrap;">${escapeHtml(row.quantity)}</td>` : ''}
      <td style="${cellBase}">${escapeHtml(row.make)}</td>
      ${showMoq ? `<td style="${cellBase}white-space:nowrap;">${escapeHtml(row.moq)}</td>` : ''}
      ${showPacking ? `<td style="${cellBase}">${escapeHtml(row.packing)}</td>` : ''}
      ${showLeadTime ? `<td style="${cellBase}white-space:nowrap;">${escapeHtml(row.leadTime)}</td>` : ''}
      <td style="${cellBase}font-weight:600;white-space:nowrap;">${escapeHtml(row.priceLabel)}</td>
    </tr>`;
  });

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:960px;font-family:Arial,Helvetica,sans-serif;font-size:13px;mso-table-lspace:0pt;mso-table-rspace:0pt;">
    <thead><tr>
      <th style="${headerStyle}">Inquiry No.</th>
      <th style="${headerStyle}">Product Name</th>
      ${showSpec ? `<th style="${headerStyle}">Specification</th>` : ''}
      ${showQty ? `<th style="${headerStyle}">Quantity</th>` : ''}
      <th style="${headerStyle}">Make</th>
      ${showMoq ? `<th style="${headerStyle}">MOQ</th>` : ''}
      ${showPacking ? `<th style="${headerStyle}">Packing</th>` : ''}
      ${showLeadTime ? `<th style="${headerStyle}">Lead Time</th>` : ''}
      <th style="${headerStyle}">Price</th>
    </tr></thead>
    <tbody>${tableRows.join('')}</tbody>
  </table>`;
}

export const PENDING_ITEMS_CUSTOMER_NOTICE =
  'The remaining items are pending. We are working on them and will update you shortly.';

export function buildPendingItemsTableHtml(
  pendingItems: CustomerQuoteInquiryInput[],
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): string {
  if (pendingItems.length === 0) return '';

  const headerStyle =
    'padding:10px 12px;border:1px solid #d1d5db;background:#334155;color:#ffffff;text-align:left;font-weight:700;font-size:13px;';
  const cellBase =
    'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;';

  const showPendingSpec = pendingItems.every((inq) => hasGenuineOptionalValue(inq.specification));
  const showPendingQty = pendingItems.every((inq) => hasGenuineOptionalValue(inq.quantity));

  const tableRows = pendingItems.map((inq, idx) => {
    const background = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
    const allOpts = optionsByInquiryId[inq.id] || [];
    const makeLabel = resolveCustomerQuoteMake(inq, null, allOpts);
    return `<tr style="background:${background};">
      <td style="${cellBase}white-space:nowrap;font-weight:600;">${escapeHtml(inq.inquiry_number || '-')}</td>
      <td style="${cellBase}font-weight:600;">${escapeHtml(inq.product_name || '-')}</td>
      ${showPendingSpec ? `<td style="${cellBase}">${escapeHtml((inq.specification || '').trim())}</td>` : ''}
      ${showPendingQty ? `<td style="${cellBase}white-space:nowrap;">${escapeHtml(formatCustomerQuantity(inq.quantity))}</td>` : ''}
      <td style="${cellBase}">${escapeHtml(makeLabel)}</td>
      <td style="${cellBase}font-weight:600;color:#b45309;white-space:nowrap;">Pending</td>
    </tr>`;
  });

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:780px;font-family:Arial,Helvetica,sans-serif;font-size:13px;mso-table-lspace:0pt;mso-table-rspace:0pt;">
    <thead><tr>
      <th style="${headerStyle}">Inquiry No.</th>
      <th style="${headerStyle}">Product Name</th>
      ${showPendingSpec ? `<th style="${headerStyle}">Specification</th>` : ''}
      ${showPendingQty ? `<th style="${headerStyle}">Quantity</th>` : ''}
      <th style="${headerStyle}">Make</th>
      <th style="${headerStyle}">Status</th>
    </tr></thead>
    <tbody>${tableRows.join('')}</tbody>
  </table>`;
}

export function buildConsolidatedQuotationTablesHtml(
  items: CustomerQuoteInquiryInput[],
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): string {
  const { quotedItems, pendingItems } = partitionConsolidatedInquiries(items, optionsByInquiryId);
  if (quotedItems.length === 0) return '';

  let html = buildCustomerQuotationTableHtml(quotedItems, optionsByInquiryId);
  if (pendingItems.length > 0) {
    html += `<p style="margin:18px 0 8px 0;">${escapeHtml(PENDING_ITEMS_CUSTOMER_NOTICE)}</p>`;
    html += buildPendingItemsTableHtml(pendingItems, optionsByInquiryId);
  }
  return html;
}

export function buildIndiaRfqSubject(rows: IndiaRfqRow[]): string {
  return selectInquiryEmailSubject({
    originalSubject: resolveOriginalInquirySubject(rows),
    generatedFallback: buildSupplierPricingSubject(rows),
  });
}

export function buildIndiaRfqEmail(
  rows: IndiaRfqRow[],
  company?: CompanySnapshot | null,
  senderName = 'Kunal Lunkad'
): string {
  const headerStyle = 'padding:10px 12px;border:1px solid #b7c9df;background:#073763;color:#ffffff;text-align:left;font-weight:700;font-size:13px;';
  const cellBase = 'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;';
  const priceCell = 'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;background:#fafff5;min-width:80px;';
  const hasAnyRequestedDelivery = rows.some((r) => Boolean((r.delivery_date_expected || r.delivery_date || '').trim()));
  const body = rows.map((row, index) => {
    const background = index % 2 === 0 ? '#ffffff' : '#f8fafc';
    const documents: string[] = [];
    if (row.coa_required) documents.push('COA');
    if (row.sample_required) documents.push('Sample');
    if (row.agency_letter_required) documents.push('Agency Letter');
    if (row.others_required) documents.push('Others');
    const rawDelivery = (row.delivery_date_expected || row.delivery_date || '').trim();
    const deliveryDate = rawDelivery
      ? new Date(rawDelivery).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      : '';
    const ageing = calcAgeing(row.created_at);
    return `<tr style="background:${background};">
      <td style="${cellBase}font-weight:600;white-space:nowrap;">${escapeHtml(row.aceerp_no?.trim() || '-')}</td>
      <td style="${cellBase}">${escapeHtml(row.company_name?.trim() || '-')}</td>
      <td style="${cellBase}font-weight:600;">${escapeHtml(row.product_name?.trim() || '-')}</td>
      <td style="${cellBase}">${escapeHtml(row.specification?.trim() || '-')}</td>
      <td style="${cellBase}">${escapeHtml(extractMakeFromRemarks(row.remarks) || row.supplier_name?.trim() || '-')}</td>
      <td style="${cellBase}white-space:nowrap;">${escapeHtml(row.quantity?.trim() || '-')}</td>
      ${hasAnyRequestedDelivery ? `<td style="${cellBase}white-space:nowrap;">${escapeHtml(deliveryDate)}</td>` : ''}
      <td style="${cellBase}text-align:center;font-weight:600;color:${parseInt(ageing) > 30 ? '#b91c1c' : parseInt(ageing) > 14 ? '#d97706' : '#059669'};">${escapeHtml(ageing)}</td>
      <td style="${cellBase}">${escapeHtml(documents.length > 0 ? documents.join(', ') : '-')}</td>
      <td style="${priceCell}">&nbsp;</td>
      <td style="${cellBase}">${escapeHtml(row.remarks?.trim() || '-')}</td>
    </tr>`;
  }).join('');

  const table = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:1000px;font-family:Arial,Helvetica,sans-serif;font-size:13px;mso-table-lspace:0pt;mso-table-rspace:0pt;">
    <thead><tr>
      <th style="${headerStyle}">ACE ERP Ref</th><th style="${headerStyle}">Customer Name</th><th style="${headerStyle}">Product Name</th><th style="${headerStyle}">Specification</th><th style="${headerStyle}">Make</th><th style="${headerStyle}">Quantity</th>${hasAnyRequestedDelivery ? `<th style="${headerStyle}">Required Delivery Date</th>` : ''}<th style="${headerStyle}">Ageing (Days)</th><th style="${headerStyle}">Documents Required</th><th style="${headerStyle}">Price</th><th style="${headerStyle}">Remarks</th>
    </tr></thead><tbody>${body}</tbody>
  </table>`;
  const c = company ?? FALLBACK_COMPANY;
  const safeSender = escapeHtml(senderName || 'Kunal Lunkad');
  let html = '<p>Dear Team,</p><p>Please provide your best quotation for the following requirement.</p>';
  html += table;
  html += `<div style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;line-height:1.45;font-size:14px;margin-top:18px;"><p style="margin:0 0 6px 0;">Thank you.</p><p style="margin:0 0 6px 0;">Best Regards,</p><p style="margin:0 0 6px 0;">${safeSender}</p><p style="margin:0 0 4px 0;color:#073763;font-size:20px;font-weight:700;">${escapeHtml(c.company_name)}</p>${c.company_address ? `<p style="margin:0 0 6px 0;">${escapeHtml(c.company_address)}</p>` : ''}${c.company_email ? `<p style="margin:0 0 2px 0;"><span style="color:#0b66c3;">📧</span> <a href="mailto:${escapeHtml(c.company_email)}" style="color:#0b66c3;text-decoration:underline;">${escapeHtml(c.company_email)}</a></p>` : ''}${c.company_phone ? `<p style="margin:0 0 18px 0;color:#274e13;">📱 ${escapeHtml(c.company_phone)}</p>` : ''}<p style="margin:0;color:#073763;font-weight:700;font-style:italic;">APIs | Excipients | Formulations | Nutraceuticals | Herbal Extracts | Pharma Packaging Solutions | Technology Transfers</p></div>`;
  return html;
}

export interface InternalPriceRow {
  inquiryNumber: string;
  aceerpNo: string | null;
  product: string;
  requiredMake: string | null;
  offeredMake: string | null;
  qty: string;
  inrSourcePrice: string;
  usdLandedCost: string;
  quotePrice: string;
  remarks: string | null;
}

/**
 * Build a Gmail/Outlook-compatible HTML table for internal pricing replies.
 * Same styling as the CRM customer quote table (blue header, alternating rows).
 */
export function buildInternalPriceTable(items: InternalPriceRow[]): string {
  const headerStyle =
    'padding:10px 12px;border:1px solid #b7c9df;background:#073763;color:#ffffff;text-align:left;font-weight:700;font-size:13px;';
  const cellBase =
    'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;';

  const rows = items
    .map((row, idx) => {
      const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      return `<tr style="background:${bg};">
      <td style="${cellBase}font-weight:600;">${escapeHtml(row.inquiryNumber)}</td>
      <td style="${cellBase}">${escapeHtml(row.aceerpNo || '-')}</td>
      <td style="${cellBase}font-weight:600;">${escapeHtml(row.product)}</td>
      <td style="${cellBase}">${escapeHtml(row.requiredMake || '-')}</td>
      <td style="${cellBase}">${escapeHtml(row.offeredMake || '-')}</td>
      <td style="${cellBase}">${escapeHtml(row.qty)}</td>
      <td style="${cellBase}white-space:nowrap;">${escapeHtml(row.inrSourcePrice)}</td>
      <td style="${cellBase}white-space:nowrap;">${escapeHtml(row.usdLandedCost)}</td>
      <td style="${cellBase}font-weight:600;white-space:nowrap;">${escapeHtml(row.quotePrice)}</td>
      <td style="${cellBase}">${escapeHtml(row.remarks || '-')}</td>
    </tr>`;
    })
    .join('');

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:760px;font-family:Arial,Helvetica,sans-serif;font-size:13px;mso-table-lspace:0pt;mso-table-rspace:0pt;">
    <thead><tr>
      <th style="${headerStyle}">Inquiry No</th>
      <th style="${headerStyle}">AC ERP#</th>
      <th style="${headerStyle}">Product</th>
      <th style="${headerStyle}">Required Make</th>
      <th style="${headerStyle}">Offered Make</th>
      <th style="${headerStyle}">Qty</th>
      <th style="${headerStyle}">INR Source Price</th>
      <th style="${headerStyle}">USD Landed Cost</th>
      <th style="${headerStyle}">Quote Price</th>
      <th style="${headerStyle}">Remarks</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

export interface CustomerQuoteRow {
  product: string;
  make: string | null;
  origin: string | null;
  specification: string | null;
  moq: string | null;
  packing: string | null;
  leadTime: string | null;
  qty: string | null;
  quotePrice: string;
  remarks: string | null;
}

/**
 * Build a CUSTOMER-FACING quote table. Deliberately customer-safe: it exposes
 * only the selling price and commercial terms — never the INR source price or
 * USD landed cost that appear in the internal table above.
 */
export function buildCustomerQuoteTable(items: CustomerQuoteRow[]): string {
  const headerStyle =
    'padding:10px 12px;border:1px solid #b7c9df;background:#073763;color:#ffffff;text-align:left;font-weight:700;font-size:13px;';
  const cellBase =
    'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;';

  const hasAnyPacking = items.some((r) => Boolean((r.packing || '').trim()));
  const hasAnyLeadTime = items.some((r) => Boolean((r.leadTime || '').trim()));

  const rows = items
    .map((row, idx) => {
      const bg = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      const packing = (row.packing || '').trim();
      const leadTime = (row.leadTime || '').trim();
      return `<tr style="background:${bg};">
      <td style="${cellBase}font-weight:600;">${escapeHtml(row.product)}</td>
      <td style="${cellBase}">${escapeHtml(row.make || '-')}</td>
      <td style="${cellBase}">${escapeHtml(row.specification || '-')}</td>
      <td style="${cellBase}">${escapeHtml(row.qty || '-')}</td>
      ${hasAnyPacking ? `<td style="${cellBase}">${escapeHtml(packing)}</td>` : ''}
      ${hasAnyLeadTime ? `<td style="${cellBase}white-space:nowrap;">${escapeHtml(leadTime)}</td>` : ''}
      <td style="${cellBase}font-weight:600;white-space:nowrap;">${escapeHtml(row.quotePrice)}</td>
    </tr>`;
    })
    .join('');

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:820px;font-family:Arial,Helvetica,sans-serif;font-size:13px;mso-table-lspace:0pt;mso-table-rspace:0pt;">
    <thead><tr>
      <th style="${headerStyle}">Product</th>
      <th style="${headerStyle}">Make</th>
      <th style="${headerStyle}">Specification</th>
      <th style="${headerStyle}">Qty</th>
      ${hasAnyPacking ? `<th style="${headerStyle}">Packing</th>` : ''}
      ${hasAnyLeadTime ? `<th style="${headerStyle}">Lead Time</th>` : ''}
      <th style="${headerStyle}">Price</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

export function buildChinaRfqSubject(items: IndiaRfqRow[]): string {
  return selectInquiryEmailSubject({
    originalSubject: resolveOriginalInquirySubject(items),
    generatedFallback: buildSupplierPricingSubject(items),
  });
}

export function buildChinaRfqEmail(
  items: IndiaRfqRow[],
  company?: CompanySnapshot | null,
  senderName = 'Kunal Lunkad'
): string {
  return buildIndiaRfqEmail(items, company, senderName);
}

export interface ConsolidatedReminderRow {
  inquiry_number: string;
  aceerp_no?: string | null;
  company_name?: string | null;
  product_name: string;
  specification?: string | null;
  quantity?: string | null;
  preferred_make?: string | null;
  date_sent?: string | null;
  aging_days: number;
  status_label: string;
}

export const REMINDER_DISCLAIMER_TEXT =
  'This is a system-generated email. Please ignore if you have already quoted for one or two products which we have missed updating yet.';

export function buildConsolidatedReminderSubject(route: 'india' | 'china', dateStr?: string): string {
  const d = dateStr || new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const routePrefix = route === 'china' ? 'China Team – ' : '';
  return `Daily Pending Price & COA Follow-up – ${routePrefix}${d}`;
}

export function buildConsolidatedReminderEmail(
  route: 'india' | 'china',
  items: ConsolidatedReminderRow[],
  company?: CompanySnapshot | null,
  senderName = 'Kunal Lunkad'
): string {
  const headerStyle =
    'padding:10px 12px;border:1px solid #b7c9df;background:#073763;color:#ffffff;text-align:left;font-weight:700;font-size:12px;';
  const cellBase =
    'padding:8px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:12px;vertical-align:top;';

  const rows = items.map((item, index) => {
    const bg = index % 2 === 0 ? '#ffffff' : '#f8fafc';
    const agingColor = item.aging_days > 14 ? '#b91c1c' : item.aging_days > 7 ? '#d97706' : '#059669';
    return `<tr style="background:${bg};">
      <td style="${cellBase}font-weight:600;white-space:nowrap;">${escapeHtml(item.inquiry_number)}</td>
      <td style="${cellBase}white-space:nowrap;">${escapeHtml(item.aceerp_no || '-')}</td>
      <td style="${cellBase}">${escapeHtml(item.company_name || '-')}</td>
      <td style="${cellBase}font-weight:600;">${escapeHtml(item.product_name)}</td>
      <td style="${cellBase}">${escapeHtml(item.specification || '-')}</td>
      <td style="${cellBase}white-space:nowrap;">${escapeHtml(item.quantity || '-')}</td>
      <td style="${cellBase}">${escapeHtml(item.preferred_make || '-')}</td>
      <td style="${cellBase}white-space:nowrap;">${escapeHtml(item.date_sent || '-')}</td>
      <td style="${cellBase}text-align:center;font-weight:700;color:${agingColor};white-space:nowrap;">${item.aging_days}d</td>
      <td style="${cellBase}font-weight:600;color:#073763;">${escapeHtml(item.status_label)}</td>
    </tr>`;
  }).join('');

  const table = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:1050px;font-family:Arial,Helvetica,sans-serif;font-size:12px;mso-table-lspace:0pt;mso-table-rspace:0pt;">
    <thead><tr>
      <th style="${headerStyle}">Inquiry No</th>
      <th style="${headerStyle}">AC ERP Ref</th>
      <th style="${headerStyle}">Customer</th>
      <th style="${headerStyle}">Product</th>
      <th style="${headerStyle}">Specification</th>
      <th style="${headerStyle}">Quantity</th>
      <th style="${headerStyle}">Preferred Make</th>
      <th style="${headerStyle}">Date Sent</th>
      <th style="${headerStyle}">Aging</th>
      <th style="${headerStyle}">Status / Pending Item</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;

  const c = company ?? FALLBACK_COMPANY;
  const safeSender = escapeHtml(senderName || 'Kunal Lunkad');
  let html = `<p>Dear Team,</p>`;
  html += `<p>Please find below the consolidated list of outstanding sourcing items requiring price or document updates as of today:</p>`;
  html += table;
  html += `<div style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;line-height:1.45;font-size:14px;margin-top:18px;">
    <p style="margin:0 0 6px 0;">Warm regards,</p>
    <p style="margin:0 0 6px 0;">${safeSender}</p>
    <p style="margin:0 0 4px 0;color:#073763;font-size:18px;font-weight:700;">${escapeHtml(c.company_name)}</p>
  </div>`;
  html += `<div style="margin-top:24px;padding:12px 14px;background:#f1f5f9;border-left:4px solid #64748b;font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#475569;font-style:italic;">${REMINDER_DISCLAIMER_TEXT}</div>`;

  return html;
}

export interface PurchaseOrderEmailItemRow {
  productName: string;
  makeName?: string | null;
  specification?: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  lineTotal: number;
  expectedDeliveryDate?: string | null;
}

/**
 * Builds the supplier-facing Purchase Order HTML email using the exact CRM
 * Arial/Helvetica typography, #073763 table styling, and `buildCompanySignature`.
 * Never includes internal CRM source pricing or FX calculations.
 */
export function buildPurchaseOrderEmailHtml(params: {
  poNumber: string;
  supplierName?: string | null;
  contactPerson?: string | null;
  currency: string;
  expectedDeliveryDate?: string | null;
  items: PurchaseOrderEmailItemRow[];
  company?: CompanySnapshot | null;
  senderName?: string;
}): string {
  const headerStyle =
    'padding:10px 12px;border:1px solid #b7c9df;background:#073763;color:#ffffff;text-align:left;font-weight:700;font-size:13px;';
  const cellBase =
    'padding:9px 12px;border:1px solid #d1d5db;color:#1f2937;font-size:13px;vertical-align:top;';

  const curr = (params.currency || 'USD').trim().toUpperCase() || 'USD';
  const formatAmount = (val: number) =>
    `${curr} ${Number(val || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

  const formatDelivery = (raw?: string | null) => {
    const val = (raw || '').trim();
    if (!val) return '-';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return val;
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  };

  const rowsHtml = params.items
    .map((item, idx) => {
      const background = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
      const delivery = formatDelivery(item.expectedDeliveryDate || params.expectedDeliveryDate);
      return `<tr style="background:${background};">
        <td style="${cellBase}font-weight:600;">${escapeHtml(item.productName || '-')}</td>
        <td style="${cellBase}">${escapeHtml(item.makeName?.trim() || '-')}</td>
        <td style="${cellBase}">${escapeHtml(item.specification?.trim() || '-')}</td>
        <td style="${cellBase}text-align:right;white-space:nowrap;">${escapeHtml(Number(item.quantity || 0).toLocaleString())}</td>
        <td style="${cellBase}white-space:nowrap;">${escapeHtml(item.unit || '-')}</td>
        <td style="${cellBase}text-align:right;white-space:nowrap;">${escapeHtml(formatAmount(item.unitPrice))}</td>
        <td style="${cellBase}text-align:right;font-weight:600;white-space:nowrap;">${escapeHtml(formatAmount(item.lineTotal))}</td>
        <td style="${cellBase}white-space:nowrap;">${escapeHtml(delivery)}</td>
      </tr>`;
    })
    .join('');

  const table = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;max-width:980px;font-family:Arial,Helvetica,sans-serif;font-size:13px;mso-table-lspace:0pt;mso-table-rspace:0pt;margin:12px 0 16px 0;">
    <thead><tr>
      <th style="${headerStyle}">Product</th>
      <th style="${headerStyle}">Make / Manufacturer</th>
      <th style="${headerStyle}">Specification</th>
      <th style="${headerStyle};text-align:right;">Quantity</th>
      <th style="${headerStyle}">Unit</th>
      <th style="${headerStyle};text-align:right;">Unit Price</th>
      <th style="${headerStyle};text-align:right;">Line Total</th>
      <th style="${headerStyle}">Expected Delivery</th>
    </tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>`;

  const contact = (params.contactPerson || '').trim();
  const greeting = contact ? `Dear ${escapeHtml(contact)} / Team,` : 'Dear Team,';
  const supplierLabel = (params.supplierName || '').trim();
  const intro = supplierLabel
    ? `We are pleased to place our purchase order with <strong>${escapeHtml(supplierLabel)}</strong> for the material(s) listed below.`
    : 'We are pleased to place our purchase order for the material(s) listed below.';

  const signature = buildCompanySignature(params.senderName || 'Kunal Lunkad', params.company);

  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;font-size:14px;line-height:1.5;">
    <p style="margin:0 0 12px 0;">${greeting}</p>
    <p style="margin:0 0 12px 0;">${intro}</p>
    <p style="margin:0 0 12px 0;">Please find the attached Purchase Order for your reference.</p>
    ${table}
    <p style="margin:0 0 12px 0;">Kindly confirm acceptance of the order and advise the expected dispatch date and estimated delivery timeline so that we can plan our procurement and inventory accordingly.</p>
    <p style="margin:0 0 12px 0;">Please let us know if you require any clarification.</p>
    ${signature}
  </div>`;
}

