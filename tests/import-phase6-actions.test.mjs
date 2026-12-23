import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDashboardMetrics,
  buildActionDedupKey,
  groupPendingActionsForFollowUp,
} from '../src/utils/importManagementIntelligence.ts';

test('Phase 6: computes deterministic operational metrics accurately', () => {
  const shipments = [
    { id: '1', status: 'pending_docs', ski_status: 'preparing', regulatory_status: 'incomplete', eta: '2026-12-30' },
    { id: '2', status: 'customs_clearance', ski_status: 'approved', regulatory_status: 'approved', eta: '2026-12-25' },
    { id: '3', status: 'closed', ski_status: 'approved', regulatory_status: 'approved', eta: '2026-11-01' },
  ];
  const actions = [
    { id: 'a1', shipment_id: '1', action_type: 'missing_document', title: 'Form A1', status: 'open', due_date: '2026-12-20', external_party_id: 'p-arbind' },
    { id: 'a2', shipment_id: '1', action_type: 'missing_document', title: 'Final BL', status: 'open', due_date: '2026-12-28', external_party_id: 'p-arbind' },
    { id: 'a3', shipment_id: '2', action_type: 'customs_action', title: 'PIB', status: 'open', due_date: null },
    { id: 'a4', shipment_id: '2', action_type: 'missing_document', title: 'Old', status: 'completed', due_date: '2026-12-01' },
  ];

  const m = computeDashboardMetrics(shipments, actions, '2026-12-23');
  assert.equal(m.active_shipments, 2);
  assert.equal(m.awaiting_documents, 1);
  assert.equal(m.ski_pending, 1);
  assert.equal(m.approaching_eta_14d, 2);
  assert.equal(m.customs_pending, 1);
  assert.equal(m.overdue_actions, 1);
  assert.equal(m.unassigned_actions, 1);

  const grouped = groupPendingActionsForFollowUp(actions);
  assert.equal(grouped.get('1::p-arbind')?.length, 2);
  assert.equal(buildActionDedupKey('1', 'missing_document', 'Form A1'), '1::missing_document::form a1');
});
