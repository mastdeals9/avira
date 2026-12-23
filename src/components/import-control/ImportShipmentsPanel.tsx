import { useCallback, useEffect, useState } from 'react';
import {
  Ship,
  Plus,
  Package,
  FileCheck2,
  Link2,
  MessageSquare,
  Clock,
  ShieldAlert,
  Truck,
  History,
  X,
  AlertTriangle,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import { resolveEffectiveRequirements, type RegulatoryProfileLike, type RegulatoryRuleLike } from '../../utils/importRegulatoryRules';

export interface ImportShipmentRow {
  id: string;
  shipment_number: string;
  status: string;
  transport_mode: string;
  incoterm: string | null;
  origin_country: string | null;
  dispatch_country: string | null;
  port_of_loading: string | null;
  port_of_discharge: string | null;
  vessel_name: string | null;
  voyage_number: string | null;
  bl_awb_number: string | null;
  bl_type: string | null;
  etd: string | null;
  eta: string | null;
  ata: string | null;
  ski_number: string | null;
  ski_status: string;
  regulatory_status: string;
  freight_forwarder: string | null;
  customs_broker: string | null;
  notes: string | null;
  created_at: string;
}

interface ShipmentItemRow {
  id: string;
  shipment_id: string;
  purchase_order_id: string | null;
  product_id: string;
  product_source_id: string | null;
  regulatory_profile_id: string | null;
  shipped_qty: number;
  received_qty: number;
  shortage_qty: number;
  excess_qty: number;
  damaged_qty: number;
  rejected_qty: number;
  uom: string;
  products?: { product_name: string; product_code: string } | null;
  purchase_orders?: { po_number: string } | null;
}

interface PlannedBatchRow {
  id: string;
  shipment_item_id: string;
  planned_batch_number: string;
  mfg_date: string | null;
  expiry_date: string | null;
  planned_qty: number;
  reconciliation_status: string;
  actual_batch_id: string | null;
}

interface PhysicalContainerRow {
  id: string;
  container_number: string;
  container_size: string | null;
  seal_number: string | null;
  carrier: string | null;
  weight_kg: number | null;
}

interface ShipmentRequirementRow {
  id: string;
  document_type: string;
  effective_status: string;
  requirement_source: string;
  inherited_from: string;
  source_reference: string | null;
  document_scope: string;
  fulfillment_status: string;
  original_required: boolean;
  planned_batch_id: string | null;
}

interface ActivityLogRow {
  id: string;
  event_type: string;
  summary: string;
  created_at: string;
}

type DetailTab =
  | 'overview'
  | 'products'
  | 'erp'
  | 'documents'
  | 'comms'
  | 'actions'
  | 'regulatory'
  | 'logistics'
  | 'history';

const STATUS_BADGE: Record<string, string> = {
  draft: 'bg-slate-100 text-slate-700',
  pending_docs: 'bg-amber-100 text-amber-800',
  ski_pending: 'bg-orange-100 text-orange-800',
  ski_approved: 'bg-emerald-100 text-emerald-800',
  in_transit: 'bg-blue-100 text-blue-800',
  arrived: 'bg-indigo-100 text-indigo-800',
  customs_clearance: 'bg-purple-100 text-purple-800',
  released: 'bg-teal-100 text-teal-800',
  received: 'bg-green-100 text-green-800',
  closed: 'bg-gray-100 text-gray-600',
  cancelled: 'bg-red-100 text-red-700',
};

export function ImportShipmentsPanel({
  canManageShipments,
  profiles,
  rules,
}: {
  canManageShipments: boolean;
  profiles: RegulatoryProfileLike[];
  rules: RegulatoryRuleLike[];
}) {
  const [shipments, setShipments] = useState<ImportShipmentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [schemaPending, setSchemaPending] = useState(false);
  const [selected, setSelected] = useState<ImportShipmentRow | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('overview');
  const [showCreate, setShowCreate] = useState(false);

  const [items, setItems] = useState<ShipmentItemRow[]>([]);
  const [plannedBatches, setPlannedBatches] = useState<PlannedBatchRow[]>([]);
  const [physicalContainers, setPhysicalContainers] = useState<PhysicalContainerRow[]>([]);
  const [linkedContainers, setLinkedContainers] = useState<Array<{ id: string; import_container_id: string; notes: string | null }>>([]);
  const [linkedInvoices, setLinkedInvoices] = useState<Array<{ id: string; purchase_invoice_id: string; allocated_notes: string | null }>>([]);
  const [requirements, setRequirements] = useState<ShipmentRequirementRow[]>([]);
  const [activityLog, setActivityLog] = useState<ActivityLogRow[]>([]);

  const [poOptions, setPoOptions] = useState<Array<{ id: string; po_number: string }>>([]);
  const [piOptions, setPiOptions] = useState<Array<{ id: string; invoice_number: string }>>([]);
  const [containerOptions, setContainerOptions] = useState<Array<{ id: string; container_number: string }>>([]);

  const [createForm, setCreateForm] = useState({
    shipment_number: `SHP-${new Date().getFullYear().toString().slice(-2)}-${String(Math.floor(Math.random() * 900 + 100))}`,
    source_mode: 'po' as 'po' | 'multi_po' | 'pi' | 'container' | 'manual',
    transport_mode: 'sea',
    origin_country: 'India',
    dispatch_country: 'India',
    port_of_loading: '',
    port_of_discharge: 'Tanjung Priok',
    bl_awb_number: '',
    etd: '',
    eta: '',
    selected_po_ids: [] as string[],
    selected_pi_id: '',
    selected_container_id: '',
    notes: '',
  });

  const loadShipments = useCallback(async () => {
    setLoading(true);
    try {
      const [sRes, poRes, piRes, ctRes] = await Promise.all([
        supabase.from('import_shipments').select('*').order('created_at', { ascending: false }),
        supabase.from('purchase_orders').select('id, po_number').order('created_at', { ascending: false }).limit(50),
        supabase.from('purchase_invoices').select('id, invoice_number').order('created_at', { ascending: false }).limit(50),
        supabase.from('import_containers').select('id, container_number').order('created_at', { ascending: false }).limit(50),
      ]);
      setPoOptions((poRes.data || []) as Array<{ id: string; po_number: string }>);
      setPiOptions((piRes.data || []) as Array<{ id: string; invoice_number: string }>);
      setContainerOptions((ctRes.data || []) as Array<{ id: string; container_number: string }>);

      if (sRes.error && (sRes.error.code === '42P01' || String(sRes.error.message).includes('does not exist'))) {
        setSchemaPending(true);
        setShipments([]);
      } else {
        setSchemaPending(false);
        setShipments((sRes.data || []) as ImportShipmentRow[]);
      }
    } catch (err) {
      console.error('[ImportShipmentsPanel] load error:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShipments();
  }, [loadShipments]);

  const loadShipmentDetail = useCallback(async (shipment: ImportShipmentRow) => {
    setSelected(shipment);
    setDetailTab('overview');
    const [itRes, pcRes, lcRes, liRes, rqRes, alRes] = await Promise.all([
      supabase
        .from('import_shipment_items')
        .select('*, products(product_name, product_code), purchase_orders(po_number)')
        .eq('shipment_id', shipment.id),
      supabase.from('import_shipment_physical_containers').select('*').eq('shipment_id', shipment.id),
      supabase.from('import_shipment_containers').select('id, import_container_id, notes').eq('shipment_id', shipment.id),
      supabase.from('import_shipment_invoices').select('id, purchase_invoice_id, allocated_notes').eq('shipment_id', shipment.id),
      supabase.from('import_shipment_requirements').select('*').eq('shipment_id', shipment.id).order('document_type'),
      supabase.from('import_shipment_activity_log').select('id, event_type, summary, created_at').eq('shipment_id', shipment.id).order('created_at', { ascending: false }),
    ]);

    const itemRows = (itRes.data || []) as ShipmentItemRow[];
    setItems(itemRows);
    setPhysicalContainers((pcRes.data || []) as PhysicalContainerRow[]);
    setLinkedContainers((lcRes.data || []) as Array<{ id: string; import_container_id: string; notes: string | null }>);
    setLinkedInvoices((liRes.data || []) as Array<{ id: string; purchase_invoice_id: string; allocated_notes: string | null }>);
    setRequirements((rqRes.data || []) as ShipmentRequirementRow[]);
    setActivityLog((alRes.data || []) as ActivityLogRow[]);

    if (itemRows.length > 0) {
      const pbRes = await supabase
        .from('import_shipment_planned_batches')
        .select('*')
        .in('shipment_item_id', itemRows.map((i) => i.id));
      setPlannedBatches((pbRes.data || []) as PlannedBatchRow[]);
    } else {
      setPlannedBatches([]);
    }
  }, []);

  const handleCreateShipment = async () => {
    if (!createForm.shipment_number.trim()) {
      showToast({ type: 'error', title: 'Missing number', message: 'Enter a shipment number.' });
      return;
    }
    const { data: created, error } = await supabase
      .from('import_shipments')
      .insert({
        shipment_number: createForm.shipment_number.trim(),
        transport_mode: createForm.transport_mode,
        origin_country: createForm.origin_country || null,
        dispatch_country: createForm.dispatch_country || null,
        port_of_loading: createForm.port_of_loading || null,
        port_of_discharge: createForm.port_of_discharge || null,
        bl_awb_number: createForm.bl_awb_number || null,
        etd: createForm.etd || null,
        eta: createForm.eta || null,
        notes: createForm.notes || null,
      })
      .select()
      .single();

    if (error || !created) {
      showToast({ type: 'error', title: 'Create failed', message: error?.message || 'Unable to create shipment.' });
      return;
    }

    if (createForm.source_mode === 'pi' && createForm.selected_pi_id) {
      await supabase.from('import_shipment_invoices').insert({
        shipment_id: created.id,
        purchase_invoice_id: createForm.selected_pi_id,
      });
    }
    if (createForm.source_mode === 'container' && createForm.selected_container_id) {
      await supabase.from('import_shipment_containers').insert({
        shipment_id: created.id,
        import_container_id: createForm.selected_container_id,
      });
    }

    await supabase.from('import_shipment_activity_log').insert({
      shipment_id: created.id,
      event_type: 'shipment_created',
      summary: `Shipment ${created.shipment_number} created (${createForm.source_mode}).`,
    });

    showToast({ type: 'success', title: 'Shipment created', message: created.shipment_number });
    setShowCreate(false);
    await loadShipments();
    await loadShipmentDetail(created as ImportShipmentRow);
  };

  const handleSnapshotRequirements = async () => {
    if (!selected) return;
    const rowsToInsert: Array<Record<string, unknown>> = [];
    for (const item of items) {
      const matchedProfile = profiles.find(
        (p) =>
          (item.regulatory_profile_id && p.id === item.regulatory_profile_id) ||
          (p.product_id === item.product_id && (!item.product_source_id || p.product_source_id === item.product_source_id))
      );
      if (!matchedProfile) continue;
      const resolved = resolveEffectiveRequirements(matchedProfile, rules);
      for (const req of resolved) {
        rowsToInsert.push({
          shipment_id: selected.id,
          shipment_item_id: item.id,
          rule_id: req.winning_rule.id,
          document_type: req.document_type,
          effective_status: req.effective_status,
          requirement_source: req.winning_rule.requirement_source,
          inherited_from: req.inherited_from,
          source_reference: req.winning_rule.source_reference || null,
          document_scope: req.winning_rule.document_scope,
          original_required: Boolean(req.winning_rule.original_required),
          snapshot_rule_json: req.winning_rule,
        });
      }
    }
    if (rowsToInsert.length === 0) {
      showToast({ type: 'warning', title: 'No matching rules', message: 'Link shipment items with approved regulatory profiles first.' });
      return;
    }
    const { error } = await supabase.from('import_shipment_requirements').insert(rowsToInsert);
    if (error) {
      showToast({ type: 'error', title: 'Snapshot failed', message: error.message });
      return;
    }
    await supabase.from('import_shipment_activity_log').insert({
      shipment_id: selected.id,
      event_type: 'requirements_snapshotted',
      summary: `Froze ${rowsToInsert.length} regulatory requirement snapshot row(s).`,
    });
    showToast({ type: 'success', title: 'Snapshot frozen', message: `${rowsToInsert.length} requirements captured.` });
    await loadShipmentDetail(selected);
  };

  if (schemaPending) {
    return (
      <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
        <div>
          <strong>Phase 2 migration pending approval.</strong> Apply{' '}
          <span className="font-mono">20261223130000_import_shipments_phase2.sql</span> after review to enable live shipment tracking.
          Existing finance, inventory, batches, and landed-cost containers remain untouched.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-gray-600">
          <Ship className="w-4 h-4 text-blue-600" />
          <span className="font-semibold text-gray-900">Import Shipments ({shipments.length})</span>
          <span className="text-gray-400">· Planned batches never create inventory stock</span>
        </div>
        {canManageShipments && (
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            <Plus className="w-3.5 h-3.5" /> New Shipment
          </button>
        )}
      </div>

      {loading ? (
        <div className="py-10 text-center text-xs text-gray-500">Loading shipments…</div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 border-b text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Shipment #</th>
                <th className="px-3 py-2 text-left font-medium">Status</th>
                <th className="px-3 py-2 text-left font-medium">Mode</th>
                <th className="px-3 py-2 text-left font-medium">Origin → POD</th>
                <th className="px-3 py-2 text-left font-medium">BL / AWB</th>
                <th className="px-3 py-2 text-left font-medium">ETA</th>
                <th className="px-3 py-2 text-left font-medium">SKI</th>
                <th className="px-3 py-2 text-left font-medium">Regulatory</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {shipments.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-3 py-8 text-center text-gray-500">
                    No shipments recorded yet.
                  </td>
                </tr>
              ) : (
                shipments.map((s) => (
                  <tr
                    key={s.id}
                    onClick={() => { void loadShipmentDetail(s); }}
                    className={`cursor-pointer hover:bg-blue-50/40 ${selected?.id === s.id ? 'bg-blue-50/60' : ''}`}
                  >
                    <td className="px-3 py-2 font-mono font-semibold text-blue-700">{s.shipment_number}</td>
                    <td className="px-3 py-2">
                      <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${STATUS_BADGE[s.status] || 'bg-slate-100'}`}>
                        {s.status.replace(/_/g, ' ')}
                      </span>
                    </td>
                    <td className="px-3 py-2 uppercase">{s.transport_mode}</td>
                    <td className="px-3 py-2">{s.origin_country || '—'} → {s.port_of_discharge || '—'}</td>
                    <td className="px-3 py-2 font-mono">{s.bl_awb_number || '—'}</td>
                    <td className="px-3 py-2">{s.eta || '—'}</td>
                    <td className="px-3 py-2">{s.ski_status.replace(/_/g, ' ')}</td>
                    <td className="px-3 py-2">{s.regulatory_status}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {selected && (
        <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-3">
          <div className="flex items-center justify-between border-b pb-2">
            <div>
              <h3 className="text-sm font-bold text-gray-900 font-mono">{selected.shipment_number}</h3>
              <p className="text-[11px] text-gray-500">
                {selected.origin_country || '—'} → {selected.port_of_discharge || '—'} · Mode: {selected.transport_mode.toUpperCase()}
              </p>
            </div>
            <button type="button" onClick={() => setSelected(null)} className="p-1 text-gray-400 hover:text-gray-700">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-wrap gap-1 border-b pb-2">
            {[
              { id: 'overview', label: 'Overview', icon: Ship },
              { id: 'products', label: `Products & Planned Batches (${items.length})`, icon: Package },
              { id: 'erp', label: 'Linked ERP Records', icon: Link2 },
              { id: 'documents', label: `Document Checklist (${requirements.length})`, icon: FileCheck2 },
              { id: 'comms', label: 'Communication Timeline', icon: MessageSquare },
              { id: 'actions', label: 'Pending Actions', icon: Clock },
              { id: 'regulatory', label: 'Regulatory Status', icon: ShieldAlert },
              { id: 'logistics', label: `Logistics (${physicalContainers.length})`, icon: Truck },
              { id: 'history', label: `Activity History (${activityLog.length})`, icon: History },
            ].map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setDetailTab(id as DetailTab)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium ${
                  detailTab === id ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                <Icon className="w-3 h-3" /> {label}
              </button>
            ))}
          </div>

          {detailTab === 'overview' && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div><span className="text-gray-500">BL / AWB:</span> <div className="font-mono font-medium">{selected.bl_awb_number || '—'}</div></div>
              <div><span className="text-gray-500">ETD / ETA:</span> <div>{selected.etd || '—'} / {selected.eta || '—'}</div></div>
              <div><span className="text-gray-500">SKI Number:</span> <div className="font-mono">{selected.ski_number || '—'} ({selected.ski_status})</div></div>
              <div><span className="text-gray-500">Customs Broker:</span> <div>{selected.customs_broker || '—'}</div></div>
            </div>
          )}

          {detailTab === 'products' && (
            <div className="space-y-2 text-xs">
              <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                Planned batches are pre-arrival operational tracking records. Actual inventory batches are created only through approved receiving.
              </div>
              {items.length === 0 ? (
                <div className="text-gray-500 py-4 text-center">No shipment items added yet.</div>
              ) : (
                <table className="w-full">
                  <thead className="bg-gray-50 border-b">
                    <tr>
                      <th className="px-2 py-1.5 text-left">Product</th>
                      <th className="px-2 py-1.5 text-left">PO #</th>
                      <th className="px-2 py-1.5 text-right">Shipped</th>
                      <th className="px-2 py-1.5 text-right">Received</th>
                      <th className="px-2 py-1.5 text-right">Short/Dmg/Rej</th>
                      <th className="px-2 py-1.5 text-left">Planned Batches</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {items.map((it) => {
                      const pbs = plannedBatches.filter((pb) => pb.shipment_item_id === it.id);
                      return (
                        <tr key={it.id}>
                          <td className="px-2 py-1.5 font-medium">{it.products?.product_name || it.product_id}</td>
                          <td className="px-2 py-1.5 font-mono">{it.purchase_orders?.po_number || '—'}</td>
                          <td className="px-2 py-1.5 text-right">{it.shipped_qty} {it.uom}</td>
                          <td className="px-2 py-1.5 text-right">{it.received_qty} {it.uom}</td>
                          <td className="px-2 py-1.5 text-right">{it.shortage_qty} / {it.damaged_qty} / {it.rejected_qty}</td>
                          <td className="px-2 py-1.5">
                            {pbs.length === 0 ? '—' : pbs.map((pb) => `${pb.planned_batch_number} (${pb.planned_qty})`).join(', ')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {detailTab === 'erp' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-2.5 bg-slate-50 rounded border">
                <div className="font-semibold mb-1">Linked Purchase Invoices ({linkedInvoices.length})</div>
                {linkedInvoices.length === 0 ? <div className="text-gray-500">None linked.</div> : linkedInvoices.map((li) => (
                  <div key={li.id} className="font-mono">{li.purchase_invoice_id}</div>
                ))}
              </div>
              <div className="p-2.5 bg-slate-50 rounded border">
                <div className="font-semibold mb-1">Linked Financial Landed-Cost Containers ({linkedContainers.length})</div>
                {linkedContainers.length === 0 ? <div className="text-gray-500">None linked.</div> : linkedContainers.map((lc) => (
                  <div key={lc.id} className="font-mono">{lc.import_container_id}</div>
                ))}
              </div>
            </div>
          )}

          {detailTab === 'documents' && (
            <div className="space-y-2 text-xs">
              {canManageShipments && (
                <button
                  type="button"
                  onClick={() => { void handleSnapshotRequirements(); }}
                  className="px-2.5 py-1 bg-indigo-600 text-white rounded text-[11px] font-medium hover:bg-indigo-700"
                >
                  Generate Immutable Requirement Snapshot
                </button>
              )}
              {requirements.length === 0 ? (
                <div className="text-gray-500 py-4 text-center">No requirement snapshot frozen yet.</div>
              ) : (
                <table className="w-full">
                  <thead className="bg-gray-50 border-b">
                    <tr>
                      <th className="px-2 py-1.5 text-left">Document</th>
                      <th className="px-2 py-1.5 text-left">Status</th>
                      <th className="px-2 py-1.5 text-left">Layer / Source</th>
                      <th className="px-2 py-1.5 text-left">Scope</th>
                      <th className="px-2 py-1.5 text-left">Fulfillment</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {requirements.map((r) => (
                      <tr key={r.id}>
                        <td className="px-2 py-1.5 font-medium">{r.document_type}{r.original_required ? ' *' : ''}</td>
                        <td className="px-2 py-1.5">{r.effective_status}</td>
                        <td className="px-2 py-1.5">{r.inherited_from} · {r.requirement_source}</td>
                        <td className="px-2 py-1.5">{r.document_scope}</td>
                        <td className="px-2 py-1.5">{r.fulfillment_status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {detailTab === 'comms' && (
            <div className="text-xs text-gray-600 py-4">
              Dedicated import-shipment Gmail sync worker is planned for <strong>Phase 3</strong> (5–15 min incremental polling of authorized mailboxes without modifying CRM email processing).
            </div>
          )}

          {detailTab === 'actions' && (
            <div className="text-xs space-y-1">
              {requirements.filter((r) => r.effective_status === 'required' && r.fulfillment_status !== 'verified').map((r) => (
                <div key={r.id} className="p-2 bg-amber-50 border border-amber-200 rounded">
                  Missing/unverified: <strong>{r.document_type}</strong> ({r.document_scope})
                </div>
              ))}
              {requirements.filter((r) => r.effective_status === 'required' && r.fulfillment_status !== 'verified').length === 0 && (
                <div className="text-gray-500 py-4 text-center">No pending required document actions.</div>
              )}
            </div>
          )}

          {detailTab === 'regulatory' && (
            <div className="text-xs space-y-1">
              <div>Regulatory Status: <strong>{selected.regulatory_status}</strong></div>
              <div>SKI Status: <strong>{selected.ski_status}</strong> ({selected.ski_number || 'no number'})</div>
              <div>Snapshot Rows: <strong>{requirements.length}</strong></div>
            </div>
          )}

          {detailTab === 'logistics' && (
            <div className="text-xs space-y-2">
              <div>Vessel / Voyage: {selected.vessel_name || '—'} / {selected.voyage_number || '—'}</div>
              <div className="font-semibold">Physical Containers ({physicalContainers.length})</div>
              {physicalContainers.length === 0 ? (
                <div className="text-gray-500">No physical shipping containers recorded (kept separate from financial landed-cost containers).</div>
              ) : (
                physicalContainers.map((pc) => (
                  <div key={pc.id} className="p-2 bg-slate-50 border rounded font-mono">
                    {pc.container_number} · {pc.container_size || '—'} · Seal: {pc.seal_number || '—'}
                  </div>
                ))
              )}
            </div>
          )}

          {detailTab === 'history' && (
            <div className="text-xs space-y-1.5">
              {activityLog.length === 0 ? (
                <div className="text-gray-500 py-4 text-center">No activity logged yet.</div>
              ) : (
                activityLog.map((a) => (
                  <div key={a.id} className="p-2 bg-gray-50 rounded border flex justify-between gap-2">
                    <span><strong>{a.event_type}:</strong> {a.summary}</span>
                    <span className="text-gray-400 shrink-0">{new Date(a.created_at).toLocaleString()}</span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border shadow-xl w-full max-w-lg p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b pb-2">
              <h3 className="text-sm font-bold">Create Import Shipment</h3>
              <button type="button" onClick={() => setShowCreate(false)}><X className="w-4 h-4 text-gray-500" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                value={createForm.shipment_number}
                onChange={(e) => setCreateForm({ ...createForm, shipment_number: e.target.value })}
                placeholder="Shipment Number"
                className="px-2 py-1.5 border rounded font-mono"
              />
              <select
                value={createForm.source_mode}
                onChange={(e) => setCreateForm({ ...createForm, source_mode: e.target.value as typeof createForm.source_mode })}
                className="px-2 py-1.5 border rounded bg-white"
              >
                <option value="po">From 1 PO</option>
                <option value="multi_po">From Multiple POs</option>
                <option value="pi">From Purchase Invoice</option>
                <option value="container">From Import Container</option>
                <option value="manual">Manual</option>
              </select>
              <select
                value={createForm.transport_mode}
                onChange={(e) => setCreateForm({ ...createForm, transport_mode: e.target.value })}
                className="px-2 py-1.5 border rounded bg-white"
              >
                <option value="sea">Sea</option>
                <option value="air">Air</option>
                <option value="courier">Courier</option>
                <option value="land">Land</option>
              </select>
              <input
                value={createForm.bl_awb_number}
                onChange={(e) => setCreateForm({ ...createForm, bl_awb_number: e.target.value })}
                placeholder="BL / AWB Number"
                className="px-2 py-1.5 border rounded font-mono"
              />
              <input
                value={createForm.origin_country}
                onChange={(e) => setCreateForm({ ...createForm, origin_country: e.target.value })}
                placeholder="Origin Country"
                className="px-2 py-1.5 border rounded"
              />
              <input
                value={createForm.port_of_discharge}
                onChange={(e) => setCreateForm({ ...createForm, port_of_discharge: e.target.value })}
                placeholder="Port of Discharge"
                className="px-2 py-1.5 border rounded"
              />
              {createForm.source_mode === 'pi' && (
                <select
                  value={createForm.selected_pi_id}
                  onChange={(e) => setCreateForm({ ...createForm, selected_pi_id: e.target.value })}
                  className="col-span-2 px-2 py-1.5 border rounded bg-white"
                >
                  <option value="">Select Purchase Invoice…</option>
                  {piOptions.map((pi) => <option key={pi.id} value={pi.id}>{pi.invoice_number}</option>)}
                </select>
              )}
              {createForm.source_mode === 'container' && (
                <select
                  value={createForm.selected_container_id}
                  onChange={(e) => setCreateForm({ ...createForm, selected_container_id: e.target.value })}
                  className="col-span-2 px-2 py-1.5 border rounded bg-white"
                >
                  <option value="">Select Import Container…</option>
                  {containerOptions.map((ct) => <option key={ct.id} value={ct.id}>{ct.container_number}</option>)}
                </select>
              )}
              {(createForm.source_mode === 'po' || createForm.source_mode === 'multi_po') && (
                <div className="col-span-2 text-[11px] text-gray-500">
                  PO catalog available ({poOptions.length} POs); link PO line items after creation with split shipped quantities.
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t">
              <button type="button" onClick={() => setShowCreate(false)} className="px-3 py-1.5 border rounded">Cancel</button>
              <button type="button" onClick={() => { void handleCreateShipment(); }} className="px-3 py-1.5 bg-blue-600 text-white rounded font-medium">
                Create Shipment
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
