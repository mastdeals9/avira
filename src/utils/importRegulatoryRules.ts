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
