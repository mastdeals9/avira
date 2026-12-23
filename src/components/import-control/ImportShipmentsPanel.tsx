import { useCallback, useEffect, useState } from 'react';
import {
  Ship,
  Plus,
  Package,
  FileCheck2,
  Link2,
  MessageSquare,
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
  product_sources?: { supplier_name: string | null; grade: string | null } | null;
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
  shipment_item_id: string | null;
  rule_id: string | null;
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

interface PendingActionRow {
  id: string;
  shipment_id: string;
  title: string;
  description: string | null;
  status: string;
  due_date: string | null;
  expected_response_date: string | null;
  source_evidence_ref: string | null;
  external_party_id: string | null;
  internal_owner_id: string | null;
}
interface CommunicationRow {
  id: string;
  sender_name: string | null;
  sender_email: string | null;
  subject: string | null;
  body_text: string;
  event_at: string;
  gmail_message_id: string | null;
}
interface PartyRow { id: string; display_name: string | null; email: string | null; }
interface ShipmentDocumentRow {
  id: string;
  title: string;
  document_type: string;
  version_id: string | null;
  storage_bucket: string | null;
  storage_path: string | null;
  original_file_name: string | null;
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
  const [detailTab, setDetailTab] = useState<DetailTab>('documents');
  const [showCreate, setShowCreate] = useState(false);

  const [items, setItems] = useState<ShipmentItemRow[]>([]);
  const [plannedBatches, setPlannedBatches] = useState<PlannedBatchRow[]>([]);
  const [physicalContainers, setPhysicalContainers] = useState<PhysicalContainerRow[]>([]);
  const [linkedContainers, setLinkedContainers] = useState<Array<{ id: string; import_container_id: string; notes: string | null }>>([]);
  const [linkedInvoices, setLinkedInvoices] = useState<Array<{ id: string; purchase_invoice_id: string; allocated_notes: string | null }>>([]);
  const [requirements, setRequirements] = useState<ShipmentRequirementRow[]>([]);
  const [activityLog, setActivityLog] = useState<ActivityLogRow[]>([]);
  const [pendingActions, setPendingActions] = useState<PendingActionRow[]>([]);
  const [communications, setCommunications] = useState<CommunicationRow[]>([]);
  const [parties, setParties] = useState<PartyRow[]>([]);
  const [documents, setDocuments] = useState<ShipmentDocumentRow[]>([]);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [legalEntity, setLegalEntity] = useState('');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [syncStates, setSyncStates] = useState<Array<{
    mailbox_email: string;
    enabled: boolean;
    last_success_at: string | null;
    last_sync_at: string | null;
    consecutive_failures: number;
    last_error: string | null;
  }>>([]);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);

  const [piOptions, setPiOptions] = useState<Array<{ id: string; invoice_number: string }>>([]);
  const [containerOptions, setContainerOptions] = useState<Array<{ id: string; container_ref: string }>>([]);
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [allReqSummary, setAllReqSummary] = useState<Record<string, { total: number; verified: number; missing: number; awaitingReview: number }>>({});
  const [allActionCounts, setAllActionCounts] = useState<Record<string, number>>({});
  const [allLinkedPiLabels, setAllLinkedPiLabels] = useState<Record<string, string[]>>({});
  const [linkPiSelection, setLinkPiSelection] = useState<string>('');
  const [linkedPiDetails, setLinkedPiDetails] = useState<Array<{
    id: string;
    invoice_number: string;
    invoice_date: string | null;
    supplier_name: string | null;
    total_ordered: number;
    total_received: number;
    batches: Array<{ batch_number: string; expiry_date: string | null; qty: number }>;
  }>>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [createForm, setCreateForm] = useState({
    shipment_number: `SHP-${new Date().getFullYear().toString().slice(-2)}-${String(Math.floor(Math.random() * 900 + 100))}`,
    source_mode: 'manual' as 'pi' | 'container' | 'manual',
    transport_mode: 'sea',
    origin_country: '',
    dispatch_country: '',
    port_of_loading: '',
    port_of_discharge: 'Tanjung Priok',
    bl_awb_number: '',
    etd: '',
    eta: '',
    selected_pi_id: '',
    selected_container_id: '',
    notes: '',
  });

  const loadShipments = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const [sRes, piRes, ctRes, syncRes, reqAllRes, actAllRes, invLinkAllRes] = await Promise.all([
        supabase.from('import_shipments').select('*').order('created_at', { ascending: false }),
        supabase.from('purchase_invoices').select('id, invoice_number').order('created_at', { ascending: false }).limit(100),
        supabase.from('import_containers').select('id, container_ref').order('created_at', { ascending: false }).limit(100),
        supabase
          .from('import_gmail_sync_state')
          .select('mailbox_email, enabled, last_success_at, last_sync_at, consecutive_failures, last_error')
          .order('mailbox_email'),
        supabase.from('import_shipment_requirements').select('shipment_id, effective_status, fulfillment_status'),
        supabase.from('import_pending_actions').select('shipment_id, status'),
        supabase.from('import_shipment_invoices').select('shipment_id, purchase_invoice_id'),
      ]);
      const piList = (piRes.data || []) as Array<{ id: string; invoice_number: string }>;
      setPiOptions(piList);
      setContainerOptions((ctRes.data || []) as Array<{ id: string; container_ref: string }>);
      if (!syncRes.error && syncRes.data) {
        setSyncStates(syncRes.data as typeof syncStates);
      }

      const reqMap: Record<string, { total: number; verified: number; missing: number; awaitingReview: number }> = {};
      for (const r of (reqAllRes.data || []) as Array<{ shipment_id: string; effective_status: string; fulfillment_status: string }>) {
        if (r.effective_status !== 'required') continue;
        if (!reqMap[r.shipment_id]) reqMap[r.shipment_id] = { total: 0, verified: 0, missing: 0, awaitingReview: 0 };
        reqMap[r.shipment_id].total += 1;
        if (r.fulfillment_status === 'verified' || r.fulfillment_status === 'approved') {
          reqMap[r.shipment_id].verified += 1;
        } else if (['received', 'awaiting_review', 'pending_review'].includes(r.fulfillment_status)) {
          reqMap[r.shipment_id].awaitingReview += 1;
        } else {
          reqMap[r.shipment_id].missing += 1;
        }
      }
      setAllReqSummary(reqMap);

      const actMap: Record<string, number> = {};
      for (const a of (actAllRes.data || []) as Array<{ shipment_id: string; status: string }>) {
        if (!['completed', 'cancelled'].includes(a.status)) {
          actMap[a.shipment_id] = (actMap[a.shipment_id] || 0) + 1;
        }
      }
      setAllActionCounts(actMap);

      const piById = new Map(piList.map((p) => [p.id, p.invoice_number]));
      const piLinksMap: Record<string, string[]> = {};
      for (const l of (invLinkAllRes.data || []) as Array<{ shipment_id: string; purchase_invoice_id: string }>) {
        const label = piById.get(l.purchase_invoice_id) || l.purchase_invoice_id.slice(0, 8);
        if (!piLinksMap[l.shipment_id]) piLinksMap[l.shipment_id] = [];
        piLinksMap[l.shipment_id].push(label);
      }
      setAllLinkedPiLabels(piLinksMap);
      setLastRefreshedAt(new Date().toISOString());

      if (sRes.error && (sRes.error.code === '42P01' || String(sRes.error.message).includes('does not exist'))) {
        setSchemaPending(true);
        setShipments([]);
      } else {
        setSchemaPending(false);
        if (sRes.error) throw sRes.error;
        setShipments((sRes.data || []) as ImportShipmentRow[]);
      }
    } catch (err) {
      setListError(err instanceof Error ? err.message : String((err as {message?: string})?.message || err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShipments();
    const timer = window.setInterval(() => {
      void loadShipments();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [loadShipments]);

  const loadShipmentDetail = useCallback(async (shipment: ImportShipmentRow) => {
    setSelected(shipment);
    setDetailTab('documents');
    setDetailError(null);
    setLoadingDetail(true);
    setRequirements([]); setPendingActions([]); setCommunications([]); setDocuments([]); setParties([]);
    setItems([]); setPlannedBatches([]); setPhysicalContainers([]); setLinkedContainers([]); setLinkedInvoices([]); setActivityLog([]);
    try {
    const [itRes, pcRes, lcRes, liRes, rqRes, alRes, actionRes, commRes, partyRes, linkRes] = await Promise.all([
      supabase
        .from('import_shipment_items')
        .select('*, products(product_name, product_code), product_sources(supplier_name,grade), purchase_orders(po_number)')
        .eq('shipment_id', shipment.id),
      supabase.from('import_shipment_physical_containers').select('*').eq('shipment_id', shipment.id),
      supabase.from('import_shipment_containers').select('id, import_container_id, notes').eq('shipment_id', shipment.id),
      supabase.from('import_shipment_invoices').select('id, purchase_invoice_id, allocated_notes').eq('shipment_id', shipment.id),
      supabase.from('import_shipment_requirements').select('*').eq('shipment_id', shipment.id).order('document_type'),
      supabase.from('import_shipment_activity_log').select('id, event_type, summary, created_at').eq('shipment_id', shipment.id).order('created_at', { ascending: false }),
      supabase.from('import_pending_actions').select('*').eq('shipment_id', shipment.id).order('requested_at', { ascending: false }),
      supabase.from('import_shipment_communications').select('id,sender_name,sender_email,subject,body_text,event_at,gmail_message_id').eq('shipment_id', shipment.id).order('event_at', { ascending: false }).limit(100),
      supabase.from('import_shipment_parties').select('id,display_name,email').eq('shipment_id', shipment.id),
      supabase.from('universal_document_links').select('document_id,document_version_id').eq('entity_type','import_shipment').eq('entity_id',shipment.id),
    ]);

    const failed = [itRes, pcRes, lcRes, liRes, rqRes, alRes, actionRes, commRes, partyRes, linkRes].find(r => r.error);
    if (failed?.error) throw failed.error;
    setPendingActions((actionRes.data || []) as PendingActionRow[]);
    setCommunications((commRes.data || []) as CommunicationRow[]);
    setParties((partyRes.data || []) as PartyRow[]);
    const links = (linkRes.data || []) as Array<{document_id: string; document_version_id: string | null}>;
    if (links.length) {
      const [docRes, versionRes] = await Promise.all([
        supabase.from('universal_documents').select('id,title,document_type,current_version_id').in('id', [...new Set(links.map(l => l.document_id))]),
        supabase.from('universal_document_versions').select('id,document_id,storage_bucket,storage_path,original_file_name').in('document_id', [...new Set(links.map(l => l.document_id))]),
      ]);
      if (docRes.error || versionRes.error) throw docRes.error || versionRes.error;
      setDocuments(links.flatMap(l => {
        const d = (docRes.data || []).find(x => x.id === l.document_id);
        if (!d) return [];
        const v = (versionRes.data || []).find(x => x.id === (l.document_version_id || d.current_version_id));
        return [{ id:d.id, title:d.title, document_type:d.document_type, version_id:v?.id || null,
          storage_bucket:v?.storage_bucket || null, storage_path:v?.storage_path || null, original_file_name:v?.original_file_name || null }];
      }));
    }
    const itemRows = (itRes.data || []) as ShipmentItemRow[];
    setItems(itemRows);
    setPhysicalContainers((pcRes.data || []) as PhysicalContainerRow[]);
    setLinkedContainers((lcRes.data || []) as Array<{ id: string; import_container_id: string; notes: string | null }>);
    const invLinks = (liRes.data || []) as Array<{ id: string; purchase_invoice_id: string; allocated_notes: string | null }>;
    setLinkedInvoices(invLinks);
    if (invLinks.length > 0) {
      const piIds = [...new Set(invLinks.map((l) => l.purchase_invoice_id))];
      const [pInfoRes, pItemRes, pAllocRes] = await Promise.all([
        supabase.from('purchase_invoices').select('id, invoice_number, invoice_date, suppliers(company_name)').in('id', piIds),
        supabase.from('purchase_invoice_items').select('id, invoice_id, quantity, batch_id, batches(batch_number, expiry_date)').in('invoice_id', piIds),
        supabase.from('purchase_invoice_receiving_allocations').select('purchase_invoice_item_id, received_quantity').in('purchase_invoice_id', piIds),
      ]);
      const allocByItem = new Map<string, number>();
      for (const a of (pAllocRes.data || []) as Array<{ purchase_invoice_item_id: string; received_quantity: number }>) {
        allocByItem.set(a.purchase_invoice_item_id, (allocByItem.get(a.purchase_invoice_item_id) || 0) + Number(a.received_quantity || 0));
      }
      setLinkedPiDetails(((pInfoRes.data || []) as Array<{ id: string; invoice_number: string; invoice_date: string | null; suppliers?: { company_name?: string } | Array<{ company_name?: string }> | null }>).map((pi) => {
        const piItems = ((pItemRes.data || []) as Array<{ id: string; invoice_id: string; quantity: number; batches?: { batch_number?: string; expiry_date?: string | null } | Array<{ batch_number?: string; expiry_date?: string | null }> | null }>).filter((it) => it.invoice_id === pi.id);
        const totalOrdered = piItems.reduce((s, it) => s + Number(it.quantity || 0), 0);
        const totalReceived = piItems.reduce((s, it) => s + (allocByItem.get(it.id) || 0), 0);
        const sup = Array.isArray(pi.suppliers) ? pi.suppliers[0]?.company_name : pi.suppliers?.company_name;
        const batches = piItems.flatMap((it) => {
          const b = Array.isArray(it.batches) ? it.batches[0] : it.batches;
          return b?.batch_number ? [{ batch_number: b.batch_number, expiry_date: b.expiry_date || null, qty: Number(it.quantity || 0) }] : [];
        });
        return {
          id: pi.id,
          invoice_number: pi.invoice_number,
          invoice_date: pi.invoice_date,
          supplier_name: sup || null,
          total_ordered: totalOrdered,
          total_received: totalReceived,
          batches,
        };
      }));
    } else {
      setLinkedPiDetails([]);
    }
    setRequirements((rqRes.data || []) as ShipmentRequirementRow[]);
    setActivityLog((alRes.data || []) as ActivityLogRow[]);

    if (itemRows.length > 0) {
      const pbRes = await supabase
        .from('import_shipment_planned_batches')
        .select('*')
        .in('shipment_item_id', itemRows.map((i) => i.id));
      if (pbRes.error) throw pbRes.error;
      setPlannedBatches((pbRes.data || []) as PlannedBatchRow[]);
    } else {
      setPlannedBatches([]);
    }
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : String((err as {message?: string})?.message || err));
    } finally { setLoadingDetail(false); }
  }, []);

  const downloadDocument = async (d: ShipmentDocumentRow) => {
    if (!d.storage_bucket || !d.storage_path) return;
    const { data, error } = await supabase.storage.from(d.storage_bucket).download(d.storage_path);
    if (error || !data) {
      showToast({type:'error',title:'Document unavailable',message:error?.message || 'File missing'});
      return;
    }
    // Untrusted documents must not execute inline in the ERP origin.
    const url = URL.createObjectURL(new Blob([data], {type:'application/octet-stream'}));
    const a = document.createElement('a');
    a.href = url; a.download = d.original_file_name || d.title; document.body.appendChild(a);
    a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleCreateShipment = async () => {
    if (!createForm.shipment_number.trim() || !legalEntity.trim()) {
      showToast({ type: 'error', title: 'Missing number', message: 'Enter a shipment number and confirm the importing legal entity.' });
      return;
    }
    const { data: created, error } = await supabase
      .from('import_shipments')
      .insert({
        shipment_number: createForm.shipment_number.trim(),
        importing_legal_entity: legalEntity.trim(),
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
      const {error:linkError} = await supabase.from('import_shipment_invoices').insert({
        shipment_id: created.id,
        purchase_invoice_id: createForm.selected_pi_id,
      });
      if (linkError) showToast({type:'error',title:'Shipment created, PI link failed',message:linkError.message});
    }
    if (createForm.source_mode === 'container' && createForm.selected_container_id) {
      const {error:linkError} = await supabase.from('import_shipment_containers').insert({
        shipment_id: created.id,
        import_container_id: createForm.selected_container_id,
      });
      if(linkError) showToast({type:'error',title:'Shipment created, container link failed',message:linkError.message});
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

  const handleLinkExistingPi = async () => {
    if (!selected || !linkPiSelection) return;
    setBusyAction('link-pi');
    try {
      const { error } = await supabase.from('import_shipment_invoices').insert({
        shipment_id: selected.id,
        purchase_invoice_id: linkPiSelection,
      });
      if (error) throw error;
      const piLabel = piOptions.find((p) => p.id === linkPiSelection)?.invoice_number || linkPiSelection;
      await supabase.from('import_shipment_activity_log').insert({
        shipment_id: selected.id,
        event_type: 'purchase_invoice_linked',
        summary: `Linked existing Purchase Invoice ${piLabel}.`,
      });
      setLinkPiSelection('');
      showToast({ type: 'success', title: 'PI Linked', message: `Linked ${piLabel} to ${selected.shipment_number}.` });
      await Promise.all([loadShipments(), loadShipmentDetail(selected)]);
    } catch (err) {
      showToast({ type: 'error', title: 'Link failed', message: err instanceof Error ? err.message : String((err as { message?: string })?.message || err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateRequirementStatus = async (req: ShipmentRequirementRow, nextStatus: 'verified' | 'rejected' | 'pending') => {
    if (!selected || !canManageShipments) return;
    setBusyAction(req.id);
    try {
      const { error } = await supabase
        .from('import_shipment_requirements')
        .update({
          fulfillment_status: nextStatus,
          ...(nextStatus === 'verified' ? { verified_at: new Date().toISOString() } : {}),
        })
        .eq('id', req.id);
      if (error) throw error;
      await supabase.from('import_shipment_activity_log').insert({
        shipment_id: selected.id,
        event_type: `document_${nextStatus}`,
        summary: `${req.document_type} marked ${nextStatus}.`,
      });
      showToast({ type: 'success', title: 'Updated', message: `${req.document_type} → ${nextStatus}.` });
      await Promise.all([loadShipments(), loadShipmentDetail(selected)]);
    } catch (err) {
      showToast({ type: 'error', title: 'Update failed', message: err instanceof Error ? err.message : String((err as { message?: string })?.message || err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyPortalLink = async () => {
    const url = `${window.location.origin}/import-partner-portal`;
    try {
      await navigator.clipboard.writeText(url);
      showToast({ type: 'success', title: 'Portal Link Copied', message: url });
    } catch {
      showToast({ type: 'info', title: 'India Partner Portal', message: url });
    }
  };

  const handleSnapshotRequirements = async () => {
    if (!selected) return;
    const rowsToInsert: Array<Record<string, unknown>> = [];
    for (const item of items) {
      const matchedProfiles = profiles.filter(
        (p) =>
          p.product_id === item.product_id && p.product_source_id === item.product_source_id && Boolean(item.product_source_id) &&
          (!item.regulatory_profile_id || p.id === item.regulatory_profile_id)
      );
      if (matchedProfiles.length !== 1) continue;
      const resolved = resolveEffectiveRequirements(matchedProfiles[0], rules);
      for (const req of resolved) {
        if (req.has_conflict || requirements.some(r => r.shipment_item_id === item.id && r.document_type === req.document_type)) continue;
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
          <strong>Import tracking is not installed in this database yet.</strong> Contact your ERP administrator.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
          <Ship className="w-4 h-4 text-blue-600" />
          <span className="font-semibold text-gray-900">Import Container Tracker</span>
          {lastRefreshedAt && (
            <span className="text-[11px] text-gray-400">
              · Auto-refreshes 60s (updated {new Date(lastRefreshedAt).toLocaleTimeString()})
            </span>
          )}
          {syncStates.length > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1.5">
              {syncStates.map((st) => {
                const failed = st.consecutive_failures > 0 || Boolean(st.last_error);
                return (
                  <span
                    key={st.mailbox_email}
                    title={st.last_error || (st.last_success_at ? `Last Gmail sync: ${new Date(st.last_success_at).toLocaleString()}` : 'Gmail sync awaiting worker deployment')}
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                      failed
                        ? 'bg-red-50 text-red-700 border-red-200'
                        : st.last_success_at
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-amber-50 text-amber-800 border-amber-200'
                    }`}
                  >
                    {st.mailbox_email}: {failed ? `Sync error (${st.consecutive_failures})` : st.last_success_at ? `Synced ${new Date(st.last_success_at).toLocaleDateString()}` : 'Pending sync'}
                  </span>
                );
              })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs inline-flex items-center gap-1"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> Show completed</label>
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
      </div>

      {/* KPI Summary Strip */}
      {!loading && !listError && (() => {
        const active = shipments.filter((s) => !['closed', 'cancelled'].includes(s.status));
        const docsPending = active.filter((s) => (allReqSummary[s.id]?.missing || 0) > 0 || s.status === 'pending_docs').length;
        const approvalsReq = active.filter((s) => (allReqSummary[s.id]?.awaitingReview || 0) > 0).length;
        const awaitingSailing = active.filter((s) => ['draft', 'pending_docs', 'ski_pending', 'ski_approved'].includes(s.status)).length;
        const inTransit = active.filter((s) => s.status === 'in_transit').length;
        const arrivedNotInward = active.filter((s) => ['arrived', 'customs_clearance', 'released'].includes(s.status)).length;
        const kpis = [
          { label: 'Active Containers', val: active.length, tone: 'bg-blue-50 text-blue-800 border-blue-200', f: 'all' },
          { label: 'Documents Pending', val: docsPending, tone: 'bg-amber-50 text-amber-800 border-amber-200', f: 'docs_pending' },
          { label: 'Approvals Required', val: approvalsReq, tone: 'bg-orange-50 text-orange-800 border-orange-200', f: 'awaiting_approval' },
          { label: 'Awaiting Sailing', val: awaitingSailing, tone: 'bg-slate-50 text-slate-800 border-slate-200', f: 'awaiting_loading' },
          { label: 'In Transit', val: inTransit, tone: 'bg-indigo-50 text-indigo-800 border-indigo-200', f: 'in_transit' },
          { label: 'Arrived / Not Inwarded', val: arrivedNotInward, tone: 'bg-purple-50 text-purple-800 border-purple-200', f: 'awaiting_inward' },
        ];
        return (
          <div className="space-y-2">
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
              {kpis.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  onClick={() => setStatusFilter(k.f)}
                  className={`text-left p-2.5 rounded-lg border transition ${k.tone} ${statusFilter === k.f ? 'ring-2 ring-blue-500' : 'hover:opacity-90'}`}
                >
                  <div className="text-[10px] font-medium opacity-80">{k.label}</div>
                  <div className="text-lg font-bold tabular-nums leading-tight mt-0.5">{k.val}</div>
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              {[
                { id: 'all', label: 'All imports' },
                { id: 'docs_pending', label: 'Documents pending' },
                { id: 'awaiting_approval', label: 'Awaiting approval' },
                { id: 'awaiting_loading', label: 'Awaiting loading' },
                { id: 'in_transit', label: 'In transit' },
                { id: 'arrived', label: 'Arrived' },
                { id: 'awaiting_inward', label: 'Awaiting inward' },
                { id: 'completed', label: 'Completed' },
              ].map((fp) => (
                <button
                  key={fp.id}
                  type="button"
                  onClick={() => setStatusFilter(fp.id)}
                  className={`px-2.5 py-1 rounded-full border font-medium transition ${
                    statusFilter === fp.id
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  {fp.label}
                </button>
              ))}
            </div>
          </div>
        );
      })()}

      {listError ? <div role="alert" className="text-red-700 text-xs">{listError}</div> : loading ? (
        <div className="py-10 text-center text-xs text-gray-500">Loading shipments…</div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 border-b text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Shipment #</th>
                <th className="px-3 py-2 text-left font-medium">Status</th>
                <th className="px-3 py-2 text-left font-medium">Origin → POD</th>
                <th className="px-3 py-2 text-left font-medium">Vessel / BL</th>
                <th className="px-3 py-2 text-left font-medium">ETD / ETA</th>
                <th className="px-3 py-2 text-left font-medium">Docs %</th>
                <th className="px-3 py-2 text-left font-medium">SKI</th>
                <th className="px-3 py-2 text-left font-medium">Linked PI</th>
                <th className="px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {(() => {
                const filtered = shipments.filter((s) => {
                  const req = allReqSummary[s.id];
                  if (statusFilter === 'completed') return ['received', 'closed'].includes(s.status);
                  if (!showArchived && statusFilter === 'all' && ['received', 'closed', 'cancelled'].includes(s.status)) return false;
                  if (statusFilter === 'docs_pending') return (req?.missing || 0) > 0 || s.status === 'pending_docs';
                  if (statusFilter === 'awaiting_approval') return (req?.awaitingReview || 0) > 0;
                  if (statusFilter === 'awaiting_loading') return ['draft', 'pending_docs', 'ski_pending', 'ski_approved'].includes(s.status);
                  if (statusFilter === 'in_transit') return s.status === 'in_transit';
                  if (statusFilter === 'arrived') return s.status === 'arrived';
                  if (statusFilter === 'awaiting_inward') return ['arrived', 'customs_clearance', 'released'].includes(s.status);
                  return true;
                });
                if (filtered.length === 0) {
                  return (
                    <tr>
                      <td colSpan={9} className="px-3 py-8 text-center text-gray-500">
                        No shipments match this filter.
                      </td>
                    </tr>
                  );
                }
                return filtered.map((s) => {
                  const req = allReqSummary[s.id] || { total: 0, verified: 0, missing: 0, awaitingReview: 0 };
                  const pct = req.total > 0 ? Math.round((req.verified / req.total) * 100) : 0;
                  const piLabels = allLinkedPiLabels[s.id] || [];
                  const actCount = allActionCounts[s.id] || 0;
                  return (
                    <tr
                      key={s.id}
                      onClick={() => { if (!loadingDetail) void loadShipmentDetail(s); }}
                      className={`cursor-pointer hover:bg-blue-50/40 ${selected?.id === s.id ? 'bg-blue-50/60' : ''}`}
                    >
                      <td className="px-3 py-2 font-mono font-semibold text-blue-700">{s.shipment_number}</td>
                      <td className="px-3 py-2">
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${STATUS_BADGE[s.status] || 'bg-slate-100'}`}>
                          {s.status.replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="px-3 py-2">{s.origin_country || '—'} → {s.port_of_discharge || '—'}</td>
                      <td className="px-3 py-2">
                        <div className="font-medium text-gray-800">{s.vessel_name || '—'}</div>
                        <div className="font-mono text-[10px] text-gray-500">{s.bl_awb_number || '—'}</div>
                      </td>
                      <td className="px-3 py-2 text-[11px]">
                        <div>ETD: {s.etd ? s.etd.slice(0, 10) : '—'}</div>
                        <div>ETA: {s.eta ? s.eta.slice(0, 10) : '—'}</div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <span className={`font-semibold tabular-nums ${pct === 100 && req.total > 0 ? 'text-emerald-700' : 'text-amber-700'}`}>
                            {req.total > 0 ? `${pct}%` : '—'}
                          </span>
                          {req.missing > 0 && (
                            <span className="text-[10px] text-red-600">({req.missing} missing)</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                          s.ski_status === 'approved' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'
                        }`}>
                          {s.ski_status.replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px]">{piLabels.length > 0 ? piLabels.join(', ') : '—'}</td>
                      <td className="px-3 py-2 text-right">
                        {actCount > 0 ? (
                          <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 font-semibold text-[10px]">{actCount} open</span>
                        ) : (
                          <span className="text-gray-400">0</span>
                        )}
                      </td>
                    </tr>
                  );
                });
              })()}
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
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { void handleCopyPortalLink(); }}
                className="px-2.5 py-1 text-[11px] font-medium border border-blue-200 text-blue-700 bg-blue-50 rounded hover:bg-blue-100"
              >
                Copy India Portal Link
              </button>
              <button type="button" onClick={() => setSelected(null)} className="p-1 text-gray-400 hover:text-gray-700">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {loadingDetail && <div className="text-xs text-gray-500">Loading shipment evidence…</div>}
          {detailError && <div role="alert" className="text-xs text-red-700 p-2 border border-red-200 rounded">Unable to retrieve complete shipment data: {detailError}</div>}
          {!loadingDetail && !detailError && <div className="space-y-2 text-xs">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 bg-slate-50 p-3 rounded">
              <div><strong>Status</strong><div>{selected.status.replace(/_/g,' ')}</div></div>
              <div><strong>BL / AWB</strong><div>{selected.bl_awb_number || 'Not confirmed'}</div></div>
              <div><strong>ETA</strong><div>{selected.eta || 'Not confirmed'}</div></div>
              <div><strong>SKI</strong><div>{selected.ski_status.replace(/_/g,' ')}</div></div>
            </div>
            {items.length > 0 && <div>{items.map(i => <div key={i.id}><strong>{i.products?.product_name || 'Product to confirm'}</strong> · {i.product_sources?.supplier_name || 'Make to confirm'} · {i.shipped_qty} {i.uom}</div>)}</div>}
            {selected.notes && <p className="whitespace-pre-wrap text-gray-700">{selected.notes}</p>}
            <div className="border rounded p-3">
              <h4 className="font-semibold mb-2">Pending from whom</h4>
              {pendingActions.filter(a => !['completed','cancelled'].includes(a.status)).length === 0
                ? <p className="text-gray-500">No recorded open actions. Check the checklist and email evidence before assuming completion.</p>
                : pendingActions.filter(a => !['completed','cancelled'].includes(a.status)).map(a => {
                    const party = parties.find(p => p.id === a.external_party_id);
                    return <div key={a.id} className="border-t py-2">
                      <strong>{a.title}</strong> · {party?.display_name || party?.email || (a.internal_owner_id ? 'Assigned internal owner' : 'Owner to confirm')}
                      {(a.due_date || a.expected_response_date) && <span> · {a.due_date || a.expected_response_date}</span>}
                      <p className="text-gray-600 whitespace-pre-wrap">{a.description || a.status.replace(/_/g,' ')}</p>
                    </div>;
                  })}
            </div>
            {communications[0] && <div className="bg-slate-50 border rounded p-3">
              <h4 className="font-semibold">Latest email or update</h4>
              <p className="text-gray-500">{communications[0].sender_name || communications[0].sender_email} · {new Date(communications[0].event_at).toLocaleString()}</p>
              <p className="whitespace-pre-wrap">{communications[0].body_text.slice(0,1800)}</p>
            </div>}
          </div>}
          <div className="flex flex-wrap gap-1 border-b pb-2">
            {[
              { id: 'products', label: `Products (${items.length})`, icon: Package },
              { id: 'erp', label: 'Linked PO / PI', icon: Link2 },
              { id: 'documents', label: `Documents (${requirements.length})`, icon: FileCheck2 },
              { id: 'comms', label: 'Email history', icon: MessageSquare },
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
                          <td className="px-2 py-1.5 font-medium">{it.products?.product_name || it.product_id}<div className="text-gray-500">{it.product_sources?.supplier_name || 'Make to confirm'} {it.product_sources?.grade || ''}</div></td>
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
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 rounded border space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold">Linked Purchase Invoices ({linkedInvoices.length})</div>
                    <a
                      href="/batches"
                      className="text-[11px] font-medium text-blue-700 hover:underline"
                    >
                      Open Inward (Batches) →
                    </a>
                  </div>
                  {canManageShipments && (
                    <div className="flex gap-1.5">
                      <select
                        value={linkPiSelection}
                        onChange={(e) => setLinkPiSelection(e.target.value)}
                        className="flex-1 px-2 py-1 border rounded bg-white text-[11px]"
                      >
                        <option value="">Link existing Purchase Invoice…</option>
                        {piOptions
                          .filter((pi) => !linkedInvoices.some((l) => l.purchase_invoice_id === pi.id))
                          .map((pi) => (
                            <option key={pi.id} value={pi.id}>{pi.invoice_number}</option>
                          ))}
                      </select>
                      <button
                        type="button"
                        disabled={!linkPiSelection || busyAction === 'link-pi'}
                        onClick={() => { void handleLinkExistingPi(); }}
                        className="px-2.5 py-1 bg-blue-600 text-white rounded text-[11px] font-medium disabled:opacity-50"
                      >
                        Link PI
                      </button>
                    </div>
                  )}
                  {linkedPiDetails.length === 0 ? (
                    <div className="text-gray-500">No existing Purchase Invoice linked yet.</div>
                  ) : (
                    linkedPiDetails.map((pi) => {
                      const pctIn = pi.total_ordered > 0 ? Math.min(100, Math.round((pi.total_received / pi.total_ordered) * 100)) : 0;
                      const isComplete = pi.total_ordered > 0 && pi.total_received >= pi.total_ordered - 0.0001;
                      return (
                        <div key={pi.id} className="p-2 bg-white border rounded space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-semibold text-blue-700">{pi.invoice_number}</span>
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${isComplete ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
                              {isComplete ? 'IMPORT COMPLETED' : `Inward ${pctIn}% (${pi.total_received} / ${pi.total_ordered})`}
                            </span>
                          </div>
                          <div className="text-[11px] text-gray-600">{pi.supplier_name || '—'} · {pi.invoice_date ? pi.invoice_date.slice(0, 10) : '—'}</div>
                          {pi.batches.length > 0 && (
                            <div className="text-[10px] text-gray-500 font-mono">
                              Batches: {pi.batches.map((b) => `${b.batch_number}${b.expiry_date ? ` (exp ${b.expiry_date.slice(0, 10)})` : ''}`).join(', ')}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
                <div className="p-3 bg-slate-50 rounded border space-y-2">
                  <div className="font-semibold">Linked Landed-Cost Containers ({linkedContainers.length})</div>
                  {linkedContainers.length === 0 ? <div className="text-gray-500">None linked.</div> : linkedContainers.map((lc) => {
                    const label = containerOptions.find((c) => c.id === lc.import_container_id)?.container_ref || lc.import_container_id;
                    return <div key={lc.id} className="p-2 bg-white border rounded font-medium">{label}</div>;
                  })}
                </div>
              </div>
              <div className="text-[11px] text-gray-500">
                Purchase Invoices, Batches, and Warehouse Inward remain authoritative in existing Avira ERP modules. Partial receiving stays open until full quantities are confirmed through Inward.
              </div>
            </div>
          )}

          {!loadingDetail && !detailError && detailTab === 'documents' && (
            <div className="space-y-2 text-xs">
              {canManageShipments && (
                <button
                  type="button"
                  onClick={() => { void handleSnapshotRequirements(); }}
                  className="px-2.5 py-1 bg-indigo-600 text-white rounded text-[11px] font-medium hover:bg-indigo-700"
                >
                  Refresh document checklist from approved requirements
                </button>
              )}
              {requirements.length === 0 ? (
                <div className="text-gray-500 py-4 text-center">No approved checklist recorded yet. Review product / Make requirements.</div>
              ) : (
                <table className="w-full">
                  <thead className="bg-gray-50 border-b">
                    <tr>
                      <th className="px-2 py-1.5 text-left">Document</th>
                      <th className="px-2 py-1.5 text-left">Status</th>
                      <th className="px-2 py-1.5 text-left">Layer / Source</th>
                      <th className="px-2 py-1.5 text-left">Scope</th>
                      <th className="px-2 py-1.5 text-left">Fulfillment</th>
                      {canManageShipments && <th className="px-2 py-1.5 text-right">Review</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {requirements.map((r) => {
                      const badge =
                        r.fulfillment_status === 'verified' || r.fulfillment_status === 'approved'
                          ? 'bg-emerald-100 text-emerald-800'
                          : r.fulfillment_status === 'rejected'
                            ? 'bg-rose-100 text-rose-800'
                            : ['received', 'awaiting_review', 'pending_review'].includes(r.fulfillment_status)
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-slate-100 text-slate-700';
                      return (
                        <tr key={r.id}>
                          <td className="px-2 py-1.5 font-medium">{r.document_type}{r.original_required ? ' *' : ''}</td>
                          <td className="px-2 py-1.5">{r.effective_status}</td>
                          <td className="px-2 py-1.5">{r.inherited_from} · {r.requirement_source}</td>
                          <td className="px-2 py-1.5">{r.document_scope}</td>
                          <td className="px-2 py-1.5">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${badge}`}>
                              {r.fulfillment_status.replace(/_/g, ' ')}
                            </span>
                          </td>
                          {canManageShipments && (
                            <td className="px-2 py-1.5 text-right space-x-1 whitespace-nowrap">
                              <button
                                type="button"
                                disabled={busyAction === r.id || r.fulfillment_status === 'verified'}
                                onClick={() => { void handleUpdateRequirementStatus(r, 'verified'); }}
                                className="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px] disabled:opacity-40"
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                disabled={busyAction === r.id || r.fulfillment_status === 'rejected'}
                                onClick={() => { void handleUpdateRequirementStatus(r, 'rejected'); }}
                                className="px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] disabled:opacity-40"
                              >
                                Reject
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {!loadingDetail && !detailError && detailTab === 'comms' && (
            <div className="space-y-2 text-xs">
              {communications.length ? communications.map(c => <details key={c.id} className="border p-2 rounded">
                <summary className="cursor-pointer font-medium">{new Date(c.event_at).toLocaleString()} · {c.sender_name || c.sender_email} · {c.subject || 'Update'}</summary>
                <p className="whitespace-pre-wrap mt-2">{c.body_text}</p>
                {c.gmail_message_id && <a className="text-blue-700" target="_blank" rel="noopener noreferrer" href={'https://mail.google.com/mail/u/0/#all/' + encodeURIComponent(c.gmail_message_id)}>Open original email (matching mailbox)</a>}
              </details>) : <p className="text-gray-500">No synchronized messages yet.</p>}
            </div>
          )}

          {!loadingDetail && !detailError && detailTab === 'documents' && (
            <div className="text-xs border rounded p-3 space-y-2">
              <h4 className="font-semibold">Received files in Document Bank ({documents.length})</h4>
              <p className="text-gray-500">Receiving a file does not constitute regulatory approval.</p>
              {documents.map((d,i) => <div key={d.id + ':' + d.version_id + ':' + i} className="flex items-center justify-between border-t py-2 gap-2">
                <div><strong>{d.title}</strong><div className="text-gray-500">{d.document_type}</div></div>
                <button type="button" disabled={!d.storage_path || !d.storage_bucket} onClick={() => void downloadDocument(d)} className="border rounded px-2 py-1 disabled:opacity-50">Download</button>
              </div>)}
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
                  {containerOptions.map((ct) => <option key={ct.id} value={ct.id}>{ct.container_ref}</option>)}
                </select>
              )}
              <input value={legalEntity} onChange={e => setLegalEntity(e.target.value)} placeholder="Importing legal entity (required)" className="col-span-2 px-2 py-1.5 border rounded" />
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
