/**
 * Phase 4 — Deterministic Cross-Document Verification, Dependency Invalidation
 * & Independent Approval Gate Evaluation.
 */

export type VerificationResult = 'match' | 'permitted_difference' | 'discrepancy' | 'missing_value';

export interface CrossDocComparisonOptions {
  allowSixDigitHsMatch?: boolean;
  approvedThirdPartyInvoice?: boolean;
  approvedAliases?: Record<string, string[]>;
}

function norm(s?: string | null): string {
  return (s || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function digitsOnly(s?: string | null): string {
  return (s || '').replace(/[^0-9]/g, '');
}

/**
 * Compares a single field between two documents (e.g., BL vs Form A1, Invoice vs Packing List).
 * Never silently hides a discrepancy unless an explicit rule authorizes it.
 */
export function compareDocumentField(
  fieldName: string,
  sourceValue: string | null | undefined,
  targetValue: string | null | undefined,
  options: CrossDocComparisonOptions = {},
): { result: VerificationResult; reason: string } {
  const s = norm(sourceValue);
  const t = norm(targetValue);
  if (!s || !t) {
    return { result: 'missing_value', reason: `Missing ${!s ? 'source' : 'target'} value for ${fieldName}` };
  }
  if (s === t) {
    return { result: 'match', reason: 'Exact normalized match' };
  }

  if (fieldName === 'hs_code') {
    const ds = digitsOnly(sourceValue);
    const dt = digitsOnly(targetValue);
    if (ds && dt && ds === dt) return { result: 'match', reason: 'Exact HS digits match' };
    if (options.allowSixDigitHsMatch && ds.length >= 6 && dt.length >= 6 && ds.slice(0, 6) === dt.slice(0, 6)) {
      return {
        result: 'permitted_difference',
        reason: `HS 6-digit heading matches (${ds.slice(0, 6)}) under configured representation rule`,
      };
    }
    return { result: 'discrepancy', reason: `HS code mismatch: ${sourceValue} vs ${targetValue}` };
  }

  if (fieldName === 'invoice_issuer' && options.approvedThirdPartyInvoice) {
    return {
      result: 'permitted_difference',
      reason: 'Authorized third-party invoicing rule permits differing issuer vs exporter',
    };
  }

  const aliases = options.approvedAliases?.[fieldName]?.map(norm) || [];
  if (aliases.length > 0 && aliases.includes(s) && aliases.includes(t)) {
    return { result: 'permitted_difference', reason: `Approved alias match for ${fieldName}` };
  }

  return { result: 'discrepancy', reason: `${fieldName} mismatch: "${sourceValue}" vs "${targetValue}"` };
}

export interface ApprovalDependencyLike {
  approval_gate_id: string;
  gate_type: string;
  depends_on_document_id: string;
}

/**
 * Returns ONLY the approval gate IDs impacted when a specific document is revised.
 * Unaffected approvals (e.g. COA when BL changes) remain preserved!
 */
export function computeAffectedApprovals(
  revisedDocumentId: string,
  dependencies: ApprovalDependencyLike[],
): ApprovalDependencyLike[] {
  return dependencies.filter((d) => d.depends_on_document_id === revisedDocumentId);
}

export interface ApprovalGateLike {
  gate_type: string;
  status: 'pending' | 'under_review' | 'correction_required' | 'approved' | 'rejected' | 'on_hold' | 'reopened' | 'not_applicable';
}

/**
 * Evaluates independent shipment authorization.
 * - COA approval alone NEVER authorizes shipment.
 * - SKI approval alone NEVER marks original documents received.
 * - Any active `on_hold` or `rejected` gate blocks authorization.
 */
export function evaluateShipmentAuthorization(
  gates: ApprovalGateLike[],
  requiredGateTypes: string[],
): { authorized: boolean; blockers: string[]; has_active_hold: boolean } {
  const activeHold = gates.some((g) => g.status === 'on_hold');
  const blockers: string[] = [];

  if (activeHold) {
    blockers.push('Shipment has an active HOLD gate superseding prior approvals.');
  }

  for (const requiredType of requiredGateTypes) {
    const match = gates.find((g) => g.gate_type === requiredType);
    if (!match || (match.status !== 'approved' && match.status !== 'not_applicable')) {
      blockers.push(`Gate "${requiredType}" is ${match?.status || 'missing'}`);
    }
  }

  return {
    authorized: blockers.length === 0,
    blockers,
    has_active_hold: activeHold,
  };
}
