import { useMemo } from 'react';
import { computeDashboardMetrics, type DashboardActionLike, type DashboardShipmentLike } from '../../utils/importManagementIntelligence';

export function ImportDashboardPanel({
  shipments,
  actions = [],
}: {
  shipments: DashboardShipmentLike[];
  actions?: DashboardActionLike[];
}) {
  const metrics = useMemo(() => computeDashboardMetrics(shipments, actions), [shipments, actions]);

  const cards = [
    { label: 'Active Shipments', value: metrics.active_shipments, tone: 'text-blue-700 bg-blue-50 border-blue-200' },
    { label: 'Awaiting Docs', value: metrics.awaiting_documents, tone: 'text-amber-800 bg-amber-50 border-amber-200' },
    { label: 'Regulatory Pending', value: metrics.awaiting_regulatory, tone: 'text-orange-800 bg-orange-50 border-orange-200' },
    { label: 'SKI Pending', value: metrics.ski_pending, tone: 'text-purple-800 bg-purple-50 border-purple-200' },
    { label: 'ETA ≤ 14 Days', value: metrics.approaching_eta_14d, tone: 'text-indigo-800 bg-indigo-50 border-indigo-200' },
    { label: 'Customs Pending', value: metrics.customs_pending, tone: 'text-teal-800 bg-teal-50 border-teal-200' },
    { label: 'Overdue Actions', value: metrics.overdue_actions, tone: 'text-red-800 bg-red-50 border-red-200' },
    { label: 'Unassigned Actions', value: metrics.unassigned_actions, tone: 'text-slate-800 bg-slate-50 border-slate-200' },
  ];

  return (
    <div className="space-y-3 text-xs">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {cards.map((c) => (
          <div key={c.label} className={`p-3 rounded-lg border ${c.tone}`}>
            <div className="text-[11px] opacity-80 font-medium">{c.label}</div>
            <div className="text-xl font-bold mt-0.5 tabular-nums">{c.value}</div>
          </div>
        ))}
      </div>
      <div className="p-2.5 rounded-lg bg-slate-50 border text-[11px] text-gray-600">
        Metrics are derived deterministically from authoritative shipment, SKI, regulatory, and action records (no AI completion percentages). Automatic daily briefings and follow-up reminders remain disabled until activated.
      </div>
    </div>
  );
}
