/**
 * AVIRA ERP — Document-First Import Container Tracker Model
 *
 * Strictly DB-driven: the matrix and shipment-document strip render ONLY real
 * `import_shipment_requirements` rows (never fabricated checklist entries).
 *
 * Supports two configurable approval workflows:
 *   - Standard:         Missing -> Received -> Verified
 *   - Draft-controlled: Missing -> Draft Received -> Draft Approved -> Final Received -> Final Verified
 *
 * Plus the 9-stage shipping timeline:
 *   Planned -> Preparing -> Booked -> Loaded -> In Transit -> Arrived -> Customs Clearance -> Warehouse Received -> Closed
 */

export type DocScope = 'product' | 'shipment';
export type ApprovalWorkflowMode = 'standard' | 'draft_controlled';

export type SimpleDocStatus =
  | 'not_received'
  | 'draft'
  | 'draft_approved'
  | 'awaiting_review'
  | 'approved'
  | 'rejected'
  | 'to_confirm'
  | 'not_applicable';

export interface ChecklistDefinition {
  key: string;
  label: string;
  shortLabel?: string;
  docType: string;
  matchAliases: string[];
  scope: DocScope;
  requiredByDefault: boolean;
  defaultWorkflow: ApprovalWorkflowMode;
}

/** Product-level document columns (order mirrors operational mockup) */
export const PRODUCT_LEVEL_CHECKLIST: ChecklistDefinition[] = [
  { key: 'COA', label: 'COA', shortLabel: 'COA', docType: 'COA', matchAliases: ['COA', 'COA / PSCOA', 'PSCOA', 'CERTIFICATE OF ANALYSIS'], scope: 'product', requiredByDefault: true, defaultWorkflow: 'standard' },
  { key: 'MSDS', label: 'MSDS', shortLabel: 'MSDS', docType: 'MSDS', matchAliases: ['MSDS', 'SDS', 'SAFETY DATA SHEET'], scope: 'product', requiredByDefault: true, defaultWorkflow: 'standard' },
  { key: 'GMP', label: 'GMP & Product List', shortLabel: 'GMP', docType: 'GMP', matchAliases: ['GMP', 'GMP ANNEX', 'GMP & PRODUCT LIST', 'WHO GMP'], scope: 'product', requiredByDefault: true, defaultWorkflow: 'standard' },
  { key: 'HEALTH_CERT', label: 'Health Certificate', shortLabel: 'Health', docType: 'HEALTH CERTIFICATE', matchAliases: ['HEALTH CERTIFICATE', 'HEALTH CERT'], scope: 'product', requiredByDefault: true, defaultWorkflow: 'draft_controlled' },
  { key: 'SKI', label: 'SKI Approval', shortLabel: 'SKI', docType: 'SKI APPROVAL', matchAliases: ['SKI', 'SKI APPROVAL', 'SKI APPLICATION'], scope: 'product', requiredByDefault: true, defaultWorkflow: 'standard' },
  { key: 'HALAL', label: 'Halal Certificate', shortLabel: 'Halal', docType: 'HALAL', matchAliases: ['HALAL', 'HALAL CERTIFICATE'], scope: 'product', requiredByDefault: false, defaultWorkflow: 'standard' },
  { key: 'ISO', label: 'ISO Certificate', shortLabel: 'ISO', docType: 'ISO', matchAliases: ['ISO', 'ISO CERTIFICATE'], scope: 'product', requiredByDefault: false, defaultWorkflow: 'standard' },
  { key: 'FSC', label: 'Free Sale Certificate', shortLabel: 'FSC', docType: 'FREE SALE CERTIFICATE', matchAliases: ['FREE SALE CERTIFICATE', 'FSC'], scope: 'product', requiredByDefault: false, defaultWorkflow: 'standard' },
  { key: 'PHYTO', label: 'Phytosanitary Certificate', shortLabel: 'Phyto', docType: 'PHYTOSANITARY', matchAliases: ['PHYTOSANITARY', 'PHYTOSANITARY CERTIFICATE'], scope: 'product', requiredByDefault: false, defaultWorkflow: 'standard' },
  { key: 'LABEL', label: 'Product Label', shortLabel: 'Label', docType: 'PRODUCT LABEL', matchAliases: ['PRODUCT LABEL', 'LABEL', 'PACKAGING LABEL'], scope: 'product', requiredByDefault: false, defaultWorkflow: 'draft_controlled' },
];

/** Shipment-level document types (shown ONCE per shipment) */
export const SHIPMENT_LEVEL_CHECKLIST: ChecklistDefinition[] = [
  { key: 'CI', label: 'Invoice', shortLabel: 'Invoice', docType: 'COMMERCIAL INVOICE', matchAliases: ['COMMERCIAL INVOICE', 'CI', 'INVOICE', 'PROFORMA INVOICE'], scope: 'shipment', requiredByDefault: true, defaultWorkflow: 'draft_controlled' },
  { key: 'PL', label: 'Packing List', shortLabel: 'Packing List', docType: 'PACKING LIST', matchAliases: ['PACKING LIST', 'PL'], scope: 'shipment', requiredByDefault: true, defaultWorkflow: 'draft_controlled' },
  { key: 'BL', label: 'BL', shortLabel: 'BL', docType: 'FINAL BL', matchAliases: ['BILL OF LADING', 'FINAL BL', 'DRAFT BL', 'BL', 'BL INSTRUCTIONS', 'SEA WAYBILL', 'SWB', 'AWB'], scope: 'shipment', requiredByDefault: true, defaultWorkflow: 'draft_controlled' },
  { key: 'FORM_A1', label: 'Form A1', shortLabel: 'Form A1', docType: 'FORM A1', matchAliases: ['FORM A1', 'ORIGINAL FORM A1', 'FORM AI', 'COO', 'FORM E', 'CERTIFICATE OF ORIGIN'], scope: 'shipment', requiredByDefault: true, defaultWorkflow: 'draft_controlled' },
];

export const ALL_12_DOCUMENTS: ChecklistDefinition[] = [
  ...SHIPMENT_LEVEL_CHECKLIST,
  ...PRODUCT_LEVEL_CHECKLIST,
];

/**
 * Core 5 matrix columns shown by default on every shipment detail view,
 * matching the compact reference layout. Extra columns are appended ONLY
 * when real DB requirements exist for them on the selected shipment.
 */
export const CORE_PRODUCT_MATRIX_KEYS = ['COA', 'MSDS', 'GMP', 'HEALTH_CERT', 'SKI'] as const;

export function matchesChecklistDefinition(docType: string | null | undefined, def: ChecklistDefinition): boolean {
  const norm = (docType || '').trim().toUpperCase();
  if (!norm) return false;
  if (norm === def.docType) return true;
  return def.matchAliases.includes(norm);
}

export function isShipmentLevelDocType(docType: string | null | undefined): boolean {
  return SHIPMENT_LEVEL_CHECKLIST.some((def) => matchesChecklistDefinition(docType, def));
}

export function formatShortDocLabel(docType: string | null | undefined): string {
  const found = ALL_12_DOCUMENTS.find((d) => matchesChecklistDefinition(docType, d));
  if (found) return found.shortLabel || found.label;
  return (docType || 'Doc')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export const SIMPLE_DOC_STATUS_META: Record<
  SimpleDocStatus,
  { label: string; shortLabel: string; badgeClass: string; dotClass: string }
> = {
  not_received: {
    label: 'Missing',
    shortLabel: 'Missing',
    badgeClass: 'bg-gray-100 text-gray-600 border-gray-200',
    dotClass: 'bg-gray-400',
  },
  draft: {
    label: 'Draft received',
    shortLabel: 'Draft',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-400',
  },
  draft_approved: {
    label: 'Draft approved',
    shortLabel: 'Draft OK',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    dotClass: 'bg-sky-500',
  },
  awaiting_review: {
    label: 'Awaiting review',
    shortLabel: 'Review',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
  },
  approved: {
    label: 'Verified',
    shortLabel: 'Verified',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotClass: 'bg-emerald-500',
  },
  rejected: {
    label: 'Correction requested',
    shortLabel: 'Correction',
    badgeClass: 'bg-red-50 text-red-700 border-red-200',
    dotClass: 'bg-red-500',
  },
  to_confirm: {
    label: 'Requirement to confirm',
    shortLabel: 'Confirm?',
    badgeClass: 'bg-white text-gray-500 border-dashed border-gray-300',
    dotClass: 'bg-gray-300',
  },
  not_applicable: {
    label: 'Not applicable',
    shortLabel: 'N/A',
    badgeClass: 'bg-gray-50 text-gray-400 border-gray-200',
    dotClass: 'bg-gray-300',
  },
};

export function mapToSimpleDocStatus(params: {
  fulfillmentStatus?: string | null;
  effectiveStatus?: string | null;
  hasRequirement?: boolean;
  hasFile?: boolean;
  hasPendingExternalUpload?: boolean;
  hasRejectedExternalUpload?: boolean;
  hasDraftApprovedVersion?: boolean;
  documentTitle?: string | null;
}): SimpleDocStatus {
  if (params.hasRequirement === false && !params.hasFile && !params.hasPendingExternalUpload) {
    return 'to_confirm';
  }
  const eff = (params.effectiveStatus || '').toLowerCase();
  if (eff === 'not_applicable' || eff === 'waived') return 'not_applicable';

  const ful = (params.fulfillmentStatus || '').toLowerCase();
  if (ful === 'verified' || ful === 'approved') return 'approved';
  if (ful === 'rejected' || (params.hasRejectedExternalUpload && !params.hasPendingExternalUpload && !params.hasFile)) {
    return 'rejected';
  }
  if (params.hasDraftApprovedVersion && !params.hasPendingExternalUpload) {
    return 'draft_approved';
  }
  if (params.hasPendingExternalUpload) return 'awaiting_review';
  if (ful === 'received' || params.hasFile) {
    if ((params.documentTitle || '').toLowerCase().includes('draft')) return 'draft';
    return 'awaiting_review';
  }
  return 'not_received';
}

export const SHIPPING_TIMELINE_STAGES = [
  { key: 'planned', label: 'Planned', dbStatus: 'draft' },
  { key: 'preparing', label: 'Preparing', dbStatus: 'pending_docs' },
  { key: 'booked', label: 'Booked', dbStatus: 'ski_pending' },
  { key: 'loaded', label: 'Loaded', dbStatus: 'ski_approved' },
  { key: 'in_transit', label: 'In Transit', dbStatus: 'in_transit' },
  { key: 'arrived', label: 'Arrived', dbStatus: 'arrived' },
  { key: 'customs_clearance', label: 'Customs Clearance', dbStatus: 'customs_clearance' },
  { key: 'warehouse_received', label: 'Warehouse Received', dbStatus: 'received' },
  { key: 'closed', label: 'Closed', dbStatus: 'closed' },
] as const;

export function getTimelineStageIndex(status: string | null | undefined): number {
  const norm = (status || '').toLowerCase();
  if (norm === 'closed' || norm === 'completed') return 8;
  if (norm === 'received' || norm === 'warehouse_received' || norm === 'inwarded') return 7;
  if (norm === 'customs_clearance' || norm === 'released') return 6;
  if (norm === 'arrived') return 5;
  if (norm === 'in_transit' || norm === 'sailing') return 4;
  if (norm === 'loaded' || norm === 'shipped' || norm === 'departed' || norm === 'ski_approved') return 3;
  if (norm === 'booked' || norm === 'ski_pending') return 2;
  if (norm === 'preparing' || norm === 'pending_docs' || norm === 'awaiting_docs') return 1;
  return 0;
}

export function isClosedShipmentStatus(status: string | null | undefined): boolean {
  const norm = (status || '').toLowerCase();
  return norm === 'closed' || norm === 'completed' || norm === 'cancelled';
}

export function formatOverallShipmentStatus(status: string | null | undefined): {
  label: string;
  className: string;
} {
  const norm = (status || '').toLowerCase();
  if (norm === 'closed' || norm === 'completed') {
    return { label: 'Closed', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  }
  if (norm === 'cancelled') {
    return { label: 'Cancelled', className: 'bg-gray-100 text-gray-500 border-gray-200' };
  }
  if (norm === 'received' || norm === 'warehouse_received' || norm === 'inwarded') {
    return { label: 'Warehouse received', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  }
  if (norm === 'customs_clearance' || norm === 'released') {
    return { label: 'Customs clearance', className: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  if (norm === 'arrived') {
    return { label: 'Arrived', className: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  if (norm === 'in_transit') {
    return { label: 'In transit', className: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  if (norm === 'ski_approved') {
    return { label: 'SKI approved', className: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
  }
  if (norm === 'pending_docs' || norm === 'awaiting_docs') {
    return { label: 'Documents pending', className: 'bg-amber-50 text-amber-800 border-amber-200' };
  }
  if (norm === 'draft') {
    return { label: 'Planned', className: 'bg-slate-100 text-slate-700 border-slate-200' };
  }
  return {
    label: (status || 'Active').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
    className: 'bg-gray-100 text-gray-700 border-gray-200',
  };
}

/**
 * Cross-document dependency map: approving a new version of a shipment source
 * document marks already-verified dependent documents for re-review.
 */
export const DEPENDENT_DOCUMENT_TRIGGERS: Record<string, string[]> = {
  'FINAL BL': ['FORM A1', 'FORM E', 'COO'],
  'DRAFT BL': ['FORM A1', 'FORM E', 'COO'],
  'COMMERCIAL INVOICE': ['FORM A1', 'FORM E', 'COO', 'PACKING LIST'],
  'PACKING LIST': ['FORM A1', 'FORM E', 'COO'],
};
