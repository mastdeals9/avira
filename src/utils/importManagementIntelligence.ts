/**
 * Phase 6 — Deterministic Management Dashboard KPIs & Consolidated Follow-Up Grouping.
 * No fake AI completion percentages; every metric derives strictly from authoritative records.
 */

export interface DashboardShipmentLike {
  id: string;
  status: string;
  ski_status: string;
  regulatory_status: string;
  eta?: string | null;
}

export interface DashboardActionLike {
  id: string;
  shipment_id: string;
  action_type: string;
  title: string;
  status: string;
  due_date?: string | null;
  internal_owner_id?: string | null;
  external_party_id?: string | null;
}

export interface DashboardMetrics {
  active_shipments: number;
  awaiting_documents: number;
  awaiting_regulatory: number;
  ski_pending: number;
  approaching_eta_14d: number;
  customs_pending: number;
  overdue_actions: number;
  unassigned_actions: number;
}

export function computeDashboardMetrics(
  shipments: DashboardShipmentLike[],
  actions: DashboardActionLike[],
  todayIso = new Date().toISOString().slice(0, 10),
): DashboardMetrics {
  const closedStatuses = new Set(['received', 'closed', 'cancelled']);
  const active = shipments.filter((s) => !closedStatuses.has(s.status));
  const todayMs = Date.parse(todayIso);
  const in14dMs = todayMs + 14 * 86_400_000;

  const openActions = actions.filter((a) => !['completed', 'cancelled'].includes(a.status));

  return {
    active_shipments: active.length,
    awaiting_documents: active.filter((s) => s.status === 'pending_docs').length,
    awaiting_regulatory: active.filter((s) => ['pending', 'incomplete', 'conflict'].includes(s.regulatory_status)).length,
    ski_pending: active.filter((s) => ['preparing', 'submitted', 'query'].includes(s.ski_status)).length,
    approaching_eta_14d: active.filter((s) => {
      if (!s.eta) return false;
      const ms = Date.parse(s.eta);
      return ms >= todayMs && ms <= in14dMs;
    }).length,
    customs_pending: active.filter((s) => ['arrived', 'customs_clearance'].includes(s.status)).length,
    overdue_actions: openActions.filter((a) => Boolean(a.due_date && a.due_date < todayIso)).length,
    unassigned_actions: openActions.filter((a) => !a.internal_owner_id && !a.external_party_id).length,
  };
}

export function buildActionDedupKey(shipmentId: string, actionType: string, targetRef: string): string {
  return `${shipmentId}::${actionType}::${targetRef.trim().toLowerCase()}`;
}

export function groupPendingActionsForFollowUp<T extends DashboardActionLike>(
  actions: T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const a of actions) {
    if (['completed', 'cancelled'].includes(a.status)) continue;
    const key = `${a.shipment_id}::${a.external_party_id || a.internal_owner_id || 'unassigned'}`;
    const list = grouped.get(key) || [];
    list.push(a);
    grouped.set(key, list);
  }
  return grouped;
}
