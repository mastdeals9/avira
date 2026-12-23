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

export interface RegulatoryProfileLike {
  id: string;
  product_id: string;
  product_source_id?: string | null;
  product_category?: string | null;
  origin_country: string;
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
  origin_country?: string | null;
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
  if (rule.origin_country && norm(rule.origin_country) !== norm(profile.origin_country)) return false;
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
 * - Only active, approved, effective rules participate (never unverified AI suggestions).
 * - Higher-specificity layers override lower layers while preserving full provenance.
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
    const topLayer = sorted[0].inheritance_layer;
    const topRules = sorted.filter((r) => r.inheritance_layer === topLayer);
    const distinctStatuses = new Set(topRules.map((r) => r.requirement_status));
    const hasConflict = distinctStatuses.size > 1;
    const winner = topRules[0];

    resolved.push({
      document_type: docType,
      effective_status: winner.requirement_status,
      winning_rule: winner,
      inherited_from: winner.inheritance_layer,
      source_label: `${winner.requirement_source}${winner.source_reference ? ` (${winner.source_reference})` : ''}`,
      has_conflict: hasConflict,
      conflict_reason: hasConflict
        ? `Conflicting ${topLayer} rules for ${docType}: ${Array.from(distinctStatuses).join(' vs ')}`
        : undefined,
      contributing_rules: sorted,
    });
  }

  return resolved.sort((a, b) => a.document_type.localeCompare(b.document_type));
}
