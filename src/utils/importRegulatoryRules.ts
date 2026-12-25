export type InheritanceLayer =
  | 'general'
  | 'category'
  | 'product'
  | 'manufacturer_site'
  | 'origin'
  | 'shipment_override';

export type RequirementStatus =
  | 'required'
  | 'conditional'
  | 'alternative'
  | 'optional'
  | 'not_applicable';

export type RequirementSource =
  | 'bpom_regulation'
  | 'customs_regulation'
  | 'quarantine_requirement'
  | 'other_authority'
  | 'bpom_query'
  | 'broker_request'
  | 'internal_sop'
  | 'customer_qualification';

export type RuleVerificationStatus =
  | 'draft'
  | 'ai_suggested'
  | 'under_review'
  | 'approved'
  | 'retired';

const STATUTORY_SOURCES = new Set<RequirementSource>([
  'bpom_regulation',
  'customs_regulation',
  'quarantine_requirement',
  'other_authority',
]);

const PLACEHOLDER_REFS = new Set(['tbd', 'n/a', 'na', 'none', '-', 'todo', 'pending', 'unknown']);

export interface RegulatoryProfileLike {
  id: string;
  product_id: string;
  product_source_id?: string | null;
  product_category?: string | null;
  pharmaceutical_grade?: string | null;
  manufacturing_site?: string | null;
  origin_country: string;
  dispatch_country?: string | null;
  intended_use?: string | null;
  trade_agreement?: string | null;
  hs_code?: string | null;
  importing_legal_entity?: string | null;
}

export interface RegulatoryRuleLike {
  id: string;
  inheritance_layer: InheritanceLayer;
  profile_id?: string | null;
  product_id?: string | null;
  product_source_id?: string | null;
  product_category?: string | null;
  pharmaceutical_grade?: string | null;
  manufacturing_site?: string | null;
  origin_country?: string | null;
  dispatch_country?: string | null;
  intended_use?: string | null;
  trade_agreement?: string | null;
  hs_code_prefix?: string | null;
  importing_legal_entity?: string | null;
  document_type: string;
  requirement_status: RequirementStatus;
  requirement_source: RequirementSource;
  document_scope: string;
  required_by_milestone: string;
  original_required?: boolean;
  source_reference?: string | null;
  waiver_authority?: string | null;
  waiver_evidence?: string | null;
  waiver_approved_by?: string | null;
  effective_from: string;
  effective_to?: string | null;
  verification_status: RuleVerificationStatus;
  is_active: boolean;
}

export interface ResolvedRequirement {
  document_type: string;
  effective_status: RequirementStatus;
  winning_rule: RegulatoryRuleLike;
  inherited_from: InheritanceLayer;
  source_label: string;
  has_conflict: boolean;
  conflict_reason?: string;
  unauthorized_waiver_blocked?: boolean;
  source_reference_warning?: string;
  contributing_rules: RegulatoryRuleLike[];
}

const LAYER_PRIORITY: Record<InheritanceLayer, number> = {
  general: 1,
  category: 2,
  origin: 3,
  product: 4,
  manufacturer_site: 5,
  shipment_override: 6,
};

function norm(val?: string | null): string {
  return (val || '').trim().toLowerCase();
}

export function isStatutorySource(source: RequirementSource): boolean {
  return STATUTORY_SOURCES.has(source);
}

export function hasAuthorizedWaiver(rule: RegulatoryRuleLike): boolean {
  return Boolean(
    rule.waiver_authority?.trim() &&
    rule.waiver_evidence?.trim() &&
    rule.waiver_approved_by?.trim()
  );
}

export function getSourceReferenceWarning(rule: RegulatoryRuleLike): string | undefined {
  if (!isStatutorySource(rule.requirement_source)) return undefined;
  const ref = (rule.source_reference || '').trim();
  if (!ref || PLACEHOLDER_REFS.has(ref.toLowerCase()) || ref.length < 5) {
    return `Statutory rule lacks a verifiable regulatory reference ("${ref || 'empty'}")`;
  }
  return undefined;
}

export function ruleMatchesProfile(
  rule: RegulatoryRuleLike,
  profile: RegulatoryProfileLike,
  asOfDate = new Date().toISOString().slice(0, 10)
): boolean {
  if (!rule.is_active) return false;
  if (rule.verification_status !== 'approved') return false;
  if (rule.effective_from && rule.effective_from > asOfDate) return false;
  if (rule.effective_to && rule.effective_to < asOfDate) return false;

  if (rule.profile_id && rule.profile_id !== profile.id) return false;
  if (rule.product_id && rule.product_id !== profile.product_id) return false;
  if (rule.product_source_id && rule.product_source_id !== profile.product_source_id) return false;
  if (rule.product_category && norm(rule.product_category) !== norm(profile.product_category)) return false;
  if (rule.pharmaceutical_grade && norm(rule.pharmaceutical_grade) !== norm(profile.pharmaceutical_grade)) {
    return false;
  }
  // Never widen a site-specific rule to a profile with a missing or different manufacturing site.
  if (rule.manufacturing_site && norm(rule.manufacturing_site) !== norm(profile.manufacturing_site)) {
    return false;
  }
  if (rule.origin_country && norm(rule.origin_country) !== norm(profile.origin_country)) return false;
  if (rule.dispatch_country && norm(rule.dispatch_country) !== norm(profile.dispatch_country)) return false;
  if (rule.intended_use && norm(rule.intended_use) !== norm(profile.intended_use)) return false;
  if (rule.trade_agreement && norm(rule.trade_agreement) !== norm(profile.trade_agreement)) return false;
  if (rule.importing_legal_entity && norm(rule.importing_legal_entity) !== norm(profile.importing_legal_entity)) {
    return false;
  }
  if (rule.hs_code_prefix) {
    const hs = norm(profile.hs_code).replace(/[^0-9]/g, '');
    const pref = norm(rule.hs_code_prefix).replace(/[^0-9]/g, '');
    if (!hs || !hs.startsWith(pref)) return false;
  }

  return true;
}

/**
 * Resolves effective document requirements for a regulatory profile using layered inheritance.
 * - Only active, approved, effective rules participate (never unverified AI suggestions or retired rules).
 * - Higher-specificity layers override lower layers while preserving full provenance.
 * - A shipment_override (or any non-statutory rule) CANNOT silently waive a mandatory statutory rule
 *   without explicit waiver_authority, waiver_evidence, and waiver_approved_by.
 * - Same-layer conflicting statuses are explicitly flagged so an ambiguous shipment cannot silently auto-approve.
 */
export function resolveEffectiveRequirements(
  profile: RegulatoryProfileLike,
  rules: RegulatoryRuleLike[],
  asOfDate = new Date().toISOString().slice(0, 10)
): ResolvedRequirement[] {
  const matched = rules.filter((r) => ruleMatchesProfile(r, profile, asOfDate));
  const byDocType = new Map<string, RegulatoryRuleLike[]>();

  for (const rule of matched) {
    const key = rule.document_type.trim().toUpperCase();
    const list = byDocType.get(key) || [];
    list.push(rule);
    byDocType.set(key, list);
  }

  const resolved: ResolvedRequirement[] = [];
  for (const [docType, list] of byDocType.entries()) {
    const sorted = [...list].sort(
      (a, b) => LAYER_PRIORITY[b.inheritance_layer] - LAYER_PRIORITY[a.inheritance_layer]
    );

    const mandatoryStatutory = sorted.find(
      (r) => isStatutorySource(r.requirement_source) && (r.requirement_status === 'required' || r.requirement_status === 'conditional')
    );

    const topLayer = sorted[0].inheritance_layer;
    const topRules = sorted.filter((r) => r.inheritance_layer === topLayer);
    const distinctStatuses = new Set(topRules.map((r) => r.requirement_status));
    let hasConflict = distinctStatuses.size > 1;
    let conflictReason = hasConflict
      ? `Conflicting ${topLayer} rules for ${docType}: ${Array.from(distinctStatuses).join(' vs ')}`
      : undefined;
    let winner = topRules[0];
    let unauthorizedWaiverBlocked = false;

    // Guard: prevent silent waiver of a mandatory statutory requirement
    if (
      mandatoryStatutory &&
      (winner.requirement_status === 'optional' || winner.requirement_status === 'not_applicable') &&
      winner.id !== mandatoryStatutory.id &&
      !hasAuthorizedWaiver(winner)
    ) {
      unauthorizedWaiverBlocked = true;
      hasConflict = true;
      conflictReason = `Unauthorized waiver blocked: ${winner.inheritance_layer} cannot downgrade statutory ${mandatoryStatutory.requirement_source} requirement for ${docType} without waiver_authority, waiver_evidence, and waiver_approved_by.`;
      winner = mandatoryStatutory;
    }

    resolved.push({
      document_type: docType,
      effective_status: winner.requirement_status,
      winning_rule: winner,
      inherited_from: winner.inheritance_layer,
      source_label: `${winner.requirement_source}${winner.source_reference ? ` (${winner.source_reference})` : ''}`,
      has_conflict: hasConflict,
      conflict_reason: conflictReason,
      unauthorized_waiver_blocked: unauthorizedWaiverBlocked || undefined,
      source_reference_warning: getSourceReferenceWarning(winner),
      contributing_rules: sorted,
    });
  }

  return resolved.sort((a, b) => a.document_type.localeCompare(b.document_type));
}

// =============================================================================
// AVIRA MASTER IMPORT DOCUMENTATION ENGINE
// Single source of truth:
//   UNIVERSAL IMPORT RULES
//   + COUNTRY-OF-ORIGIN RULES (India -> FORM A1, China -> FORM E, Türkiye -> COO)
//   + PRODUCT-SPECIFIC RULES
//   + MANUFACTURER-SPECIFIC RULES
//   + SHIPMENT-SPECIFIC EXCEPTIONS
// =============================================================================

export interface UniversalDocSpec {
  document_type: string;
  label: string;
  document_scope: 'shipment' | 'product';
  approval_workflow: 'standard' | 'draft_controlled';
  original_required: boolean;
  requirement_source: RequirementSource;
  source_reference: string;
}

/** Permanent universal defaults — mandatory for EVERY import shipment. */
export const UNIVERSAL_IMPORT_DOCUMENTS: UniversalDocSpec[] = [
  {
    document_type: 'COMMERCIAL INVOICE',
    label: 'Commercial Invoice',
    document_scope: 'shipment',
    approval_workflow: 'standard',
    original_required: false,
    requirement_source: 'internal_sop',
    source_reference: 'Avira Universal Import Standard',
  },
  {
    document_type: 'PACKING LIST',
    label: 'Packing List',
    document_scope: 'shipment',
    approval_workflow: 'standard',
    original_required: false,
    requirement_source: 'internal_sop',
    source_reference: 'Avira Universal Import Standard',
  },
  {
    document_type: 'FINAL BL',
    label: 'Bill of Lading / AWB',
    document_scope: 'shipment',
    approval_workflow: 'draft_controlled',
    original_required: true,
    requirement_source: 'customs_regulation',
    source_reference: 'Avira Universal Import Standard',
  },
  {
    document_type: 'COA',
    label: 'COA — Certificate of Analysis',
    document_scope: 'product',
    approval_workflow: 'standard',
    original_required: false,
    requirement_source: 'internal_sop',
    source_reference: 'Avira Universal Import Standard',
  },
  {
    document_type: 'MSDS',
    label: 'MSDS — Material Safety Data Sheet',
    document_scope: 'product',
    approval_workflow: 'standard',
    original_required: false,
    requirement_source: 'internal_sop',
    source_reference: 'Avira Universal Import Standard',
  },
];

export interface OriginDocumentDecision {
  document_type: 'FORM A1' | 'FORM E' | 'COO';
  label: string;
  is_preferential: boolean;
  approval_workflow: 'draft_controlled' | 'standard';
  original_required: boolean;
  rationale: string;
  evidence_ref: string;
}

/**
 * Determines the authoritative origin certificate strictly from Country of Origin.
 * - India            -> FORM A1 (preferential; never Form E)
 * - China            -> FORM E  (preferential; never Form A1)
 * - Turkey / Türkiye -> COO     (standard Certificate of Origin; never Form E)
 * - Other countries  -> COO     (standard; never auto-assigns Form A1/E)
 */
export function resolveOriginDocument(
  originCountry: string | null | undefined,
  tradeAgreement?: string | null,
): OriginDocumentDecision {
  const c = norm(originCountry);
  if (c === 'india' || c === 'in' || c === 'ind') {
    return {
      document_type: 'FORM A1',
      label: 'Form A1 (India Preferential Origin)',
      is_preferential: true,
      approval_workflow: 'draft_controlled',
      original_required: true,
      rationale: 'Eligible India-origin shipment (AIFTA preferential tariff); track draft, approval, final and original.',
      evidence_ref: 'gmail:1a23f9200879b151 (Everest) · gmail:1a186e3452bdc5d6 (Mix)',
    };
  }
  if (c === 'china' || c === 'cn' || c === 'chn' || c === 'prc') {
    return {
      document_type: 'FORM E',
      label: 'Form E (China Preferential Origin)',
      is_preferential: true,
      approval_workflow: 'draft_controlled',
      original_required: true,
      rationale: 'Eligible China-origin shipment (ACFTA preferential tariff). Never request Form A1 for China origin.',
      evidence_ref: 'gmail:1a139d0c9f17d05f (Paracetamol China)',
    };
  }
  if (c === 'turkey' || c === 'türkiye' || c === 'turkiye' || c === 'tr' || c === 'tur') {
    return {
      document_type: 'COO',
      label: 'Certificate of Origin (Standard COO)',
      is_preferential: false,
      approval_workflow: 'draft_controlled',
      original_required: true,
      rationale: 'Turkish-origin goods cannot use Form E; use standard Certificate of Origin (COO).',
      evidence_ref: 'gmail:1a22af824aa24108 (Lactose Türkiye)',
    };
  }
  return {
    document_type: 'COO',
    label: tradeAgreement ? `Certificate of Origin (${tradeAgreement})` : 'Certificate of Origin (Standard COO)',
    is_preferential: false,
    approval_workflow: 'standard',
    original_required: false,
    rationale: 'Non-mapped origin country: default to standard COO until trade agreement eligibility is confirmed.',
    evidence_ref: 'Confirm trade agreement & HS rules of origin with CHA',
  };
}

export interface ConsolidatedChecklistEntry {
  document_type: string;
  label: string;
  document_scope: 'shipment' | 'product';
  effective_status: RequirementStatus;
  approval_workflow: 'standard' | 'draft_controlled';
  original_required: boolean;
  layer: InheritanceLayer;
  source_reference: string;
  has_conflict: boolean;
  conflict_reason?: string;
}

/**
 * Generates ONE deduplicated consolidated checklist combining:
 *   UNIVERSAL IMPORT RULES
 *   + COUNTRY-OF-ORIGIN RULES
 *   + PRODUCT-SPECIFIC / MANUFACTURER-SPECIFIC / SHIPMENT-OVERRIDE RULES
 */
export function buildConsolidatedImportChecklist(params: {
  originCountry: string | null | undefined;
  tradeAgreement?: string | null;
  productResolvedRules?: ResolvedRequirement[];
}): ConsolidatedChecklistEntry[] {
  const byKey = new Map<string, ConsolidatedChecklistEntry>();

  // 1. Universal defaults (always present, never optional)
  for (const u of UNIVERSAL_IMPORT_DOCUMENTS) {
    byKey.set(`${u.document_scope}:${u.document_type}`, {
      document_type: u.document_type,
      label: u.label,
      document_scope: u.document_scope,
      effective_status: 'required',
      approval_workflow: u.approval_workflow,
      original_required: u.original_required,
      layer: 'general',
      source_reference: u.source_reference,
      has_conflict: false,
    });
  }

  // 2. Country-of-origin rule (strictly separate COO / FORM A1 / FORM E)
  const originDoc = resolveOriginDocument(params.originCountry, params.tradeAgreement);
  byKey.set(`shipment:${originDoc.document_type}`, {
    document_type: originDoc.document_type,
    label: originDoc.label,
    document_scope: 'shipment',
    effective_status: 'required',
    approval_workflow: originDoc.approval_workflow,
    original_required: originDoc.original_required,
    layer: 'origin',
    source_reference: originDoc.evidence_ref,
    has_conflict: false,
  });

  // 3. Product-, manufacturer-, and shipment-specific approved rules
  for (const r of params.productResolvedRules || []) {
    const dt = r.document_type.trim().toUpperCase();
    // Guard: never inject Form A1 for China or Form E for Türkiye via misconfigured rule
    const c = norm(params.originCountry);
    if ((c === 'china' || c === 'cn') && dt === 'FORM A1') continue;
    if ((c === 'turkey' || c === 'türkiye' || c === 'turkiye') && dt === 'FORM E') continue;

    const scope: 'shipment' | 'product' = r.winning_rule.document_scope === 'shipment' ? 'shipment' : 'product';
    byKey.set(`${scope}:${dt}`, {
      document_type: dt,
      label: dt.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase()),
      document_scope: scope,
      effective_status: r.effective_status,
      approval_workflow: dt === 'FINAL BL' || dt === 'FORM A1' || dt === 'FORM E' || dt === 'COO' ? 'draft_controlled' : 'standard',
      original_required: Boolean(r.winning_rule.original_required),
      layer: r.inherited_from,
      source_reference: r.source_label,
      has_conflict: r.has_conflict,
      conflict_reason: r.conflict_reason,
    });
  }

  return Array.from(byKey.values());
}
