/**
 * AVIRA ERP — Simple Document-First Import Container Tracker Model
 *
 * Defines the authoritative 12-document requirement list:
 *   - 8 Product-level requirements (repeated per product, grouped by product)
 *   - 4 Shipment-level requirements (shown ONCE per shipment — never duplicated)
 *
 * Plus unified document status badges and the 7-step shipping timeline.
 */

export type DocScope = 'product' | 'shipment';

export type SimpleDocStatus =
  | 'not_received'
  | 'draft'
  | 'awaiting_review'
  | 'approved'
  | 'rejected'
  | 'not_applicable';

export interface ChecklistDefinition {
  key: string;
  label: string;
  docType: string;
  matchAliases: string[];
  scope: DocScope;
  requiredByDefault: boolean;
}

/** 8 Product-level requirements */
export const PRODUCT_LEVEL_CHECKLIST: ChecklistDefinition[] = [
  { key: 'COA', label: 'COA', docType: 'COA', matchAliases: ['COA', 'CERTIFICATE OF ANALYSIS'], scope: 'product', requiredByDefault: true },
  { key: 'MSDS', label: 'MSDS', docType: 'MSDS', matchAliases: ['MSDS', 'SDS', 'SAFETY DATA SHEET'], scope: 'product', requiredByDefault: true },
  { key: 'HEALTH_CERT', label: 'Health Certificate', docType: 'HEALTH CERTIFICATE', matchAliases: ['HEALTH CERTIFICATE', 'HEALTH CERT'], scope: 'product', requiredByDefault: true },
  { key: 'GMP', label: 'GMP & Product List', docType: 'GMP', matchAliases: ['GMP', 'GMP ANNEX', 'GMP & PRODUCT LIST', 'WHO GMP'], scope: 'product', requiredByDefault: true },
  { key: 'HALAL', label: 'Halal Certificate', docType: 'HALAL', matchAliases: ['HALAL', 'HALAL CERTIFICATE'], scope: 'product', requiredByDefault: true },
  { key: 'ISO', label: 'ISO Certificate', docType: 'ISO', matchAliases: ['ISO', 'ISO CERTIFICATE'], scope: 'product', requiredByDefault: true },
  { key: 'PHYTO', label: 'Phytosanitary Certificate', docType: 'PHYTOSANITARY', matchAliases: ['PHYTOSANITARY', 'PHYTOSANITARY CERTIFICATE'], scope: 'product', requiredByDefault: false },
  { key: 'FSC', label: 'Free Sale Certificate', docType: 'FREE SALE CERTIFICATE', matchAliases: ['FREE SALE CERTIFICATE', 'FSC'], scope: 'product', requiredByDefault: true },
];

/** 4 Shipment-level requirements (shown ONCE per shipment) */
export const SHIPMENT_LEVEL_CHECKLIST: ChecklistDefinition[] = [
  { key: 'CI', label: 'Commercial Invoice', docType: 'COMMERCIAL INVOICE', matchAliases: ['COMMERCIAL INVOICE', 'CI', 'INVOICE'], scope: 'shipment', requiredByDefault: true },
  { key: 'PL', label: 'Packing List', docType: 'PACKING LIST', matchAliases: ['PACKING LIST', 'PL'], scope: 'shipment', requiredByDefault: true },
  { key: 'BL', label: 'Bill of Lading', docType: 'FINAL BL', matchAliases: ['BILL OF LADING', 'FINAL BL', 'DRAFT BL', 'BL', 'SEA WAYBILL', 'AWB'], scope: 'shipment', requiredByDefault: true },
  { key: 'FORM_A1', label: 'Original Form A1', docType: 'FORM A1', matchAliases: ['FORM A1', 'ORIGINAL FORM A1', 'COO', 'FORM E'], scope: 'shipment', requiredByDefault: true },
];

export const ALL_12_DOCUMENTS: ChecklistDefinition[] = [
  ...SHIPMENT_LEVEL_CHECKLIST,
  ...PRODUCT_LEVEL_CHECKLIST,
];

export function matchesChecklistDefinition(docType: string | null | undefined, def: ChecklistDefinition): boolean {
  const norm = (docType || '').trim().toUpperCase();
  if (!norm) return false;
  if (norm === def.docType) return true;
  return def.matchAliases.includes(norm);
}

export const SIMPLE_DOC_STATUS_META: Record<
  SimpleDocStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  not_received: {
    label: 'Not received',
    badgeClass: 'bg-gray-100 text-gray-600 border-gray-200',
    dotClass: 'bg-gray-400',
  },
  draft: {
    label: 'Draft',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-400',
  },
  awaiting_review: {
    label: 'Received — awaiting review',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
  },
  approved: {
    label: 'Approved',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotClass: 'bg-emerald-500',
  },
  rejected: {
    label: 'Rejected',
    badgeClass: 'bg-red-50 text-red-700 border-red-200',
    dotClass: 'bg-red-500',
  },
  not_applicable: {
    label: 'Not applicable',
    badgeClass: 'bg-gray-50 text-gray-400 border-gray-200',
    dotClass: 'bg-gray-300',
  },
};

export function mapToSimpleDocStatus(params: {
  fulfillmentStatus?: string | null;
  effectiveStatus?: string | null;
  hasFile?: boolean;
  hasPendingExternalUpload?: boolean;
  hasRejectedExternalUpload?: boolean;
  documentTitle?: string | null;
}): SimpleDocStatus {
  const eff = (params.effectiveStatus || '').toLowerCase();
  if (eff === 'not_applicable' || eff === 'waived') return 'not_applicable';

  const ful = (params.fulfillmentStatus || '').toLowerCase();
  if (ful === 'verified' || ful === 'approved') return 'approved';
  if (ful === 'rejected' || (params.hasRejectedExternalUpload && !params.hasPendingExternalUpload && !params.hasFile)) {
    return 'rejected';
  }
  if (params.hasPendingExternalUpload) return 'awaiting_review';
  if (ful === 'received' || params.hasFile) {
    if ((params.documentTitle || '').toLowerCase().includes('draft')) return 'draft';
    return 'awaiting_review';
  }
  return 'not_received';
}

export const SHIPPING_TIMELINE_STAGES = [
  { key: 'booking', label: 'Booking' },
  { key: 'loading', label: 'Loading' },
  { key: 'shipped', label: 'Shipped' },
  { key: 'in_transit', label: 'In Transit' },
  { key: 'arrived', label: 'Arrived' },
  { key: 'warehouse_received', label: 'Warehouse Received' },
  { key: 'completed', label: 'Completed' },
] as const;

export function getTimelineStageIndex(status: string | null | undefined): number {
  const norm = (status || '').toLowerCase();
  if (norm === 'completed' || norm === 'closed') return 6;
  if (norm === 'warehouse_received' || norm === 'inwarded') return 5;
  if (norm === 'arrived' || norm === 'customs_clearance' || norm === 'released') return 4;
  if (norm === 'in_transit' || norm === 'sailing') return 3;
  if (norm === 'shipped' || norm === 'departed' || norm === 'ski_approved') return 2;
  if (norm === 'loading' || norm === 'awaiting_loading') return 1;
  return 0;
}

export function formatOverallShipmentStatus(status: string | null | undefined): {
  label: string;
  className: string;
} {
  const norm = (status || '').toLowerCase();
  if (norm === 'completed' || norm === 'closed') {
    return { label: 'Completed', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  }
  if (norm === 'warehouse_received' || norm === 'inwarded') {
    return { label: 'Warehouse Received', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  }
  if (norm === 'arrived' || norm === 'customs_clearance') {
    return { label: 'Arrived', className: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  if (norm === 'in_transit') {
    return { label: 'In Transit', className: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  if (norm === 'ski_approved') {
    return { label: 'SKI Approved', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  }
  if (norm === 'pending_docs' || norm === 'awaiting_docs') {
    return { label: 'Documents Pending', className: 'bg-amber-50 text-amber-800 border-amber-200' };
  }
  return {
    label: (status || 'Active').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    className: 'bg-gray-100 text-gray-700 border-gray-200',
  };
}
