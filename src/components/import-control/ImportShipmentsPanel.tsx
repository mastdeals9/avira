import { useCallback, useEffect, useState } from 'react';
import {
  Ship,
  Plus,
  Package,
  FileCheck2,
  MessageSquare,
  ShieldAlert,
  Truck,
  X,
  AlertTriangle,
  Eye,
  Download,
  Upload,
  CheckCircle2,
  XCircle,
  FileText,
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
  | 'products_docs'
  | 'emails'
  | 'actions'
  | 'shipping_inward';

const SHIPMENT_LEVEL_DOC_TYPES = new Set([
  'COMMERCIAL INVOICE',
  'PACKING LIST',
  'DRAFT BL',
  'FINAL BL',
  'SEA WAYBILL',
  'BL INSTRUCTIONS',
  'FORM A1',
  'FORM E',
  'COO',
  'INSURANCE',
  'SKI APPLICATION',
  'SKI APPROVAL',
  'PIB',
  'DELIVERY ORDER',
  'COURIER RECEIPT',
]);

const UPLOAD_DOC_TYPES = [
  'COA', 'GMP', 'MSDS', 'HEALTH CERTIFICATE', 'HALAL', 'ISO',
  'FREE SALE CERTIFICATE', 'PHYTOSANITARY', 'CPP', 'SPECIFICATION',
  'COMMERCIAL INVOICE', 'PACKING LIST', 'DRAFT BL', 'FINAL BL',
  'FORM A1', 'COO', 'SKI APPLICATION', 'SKI APPROVAL', 'PIB',
];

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
  const [detailTab, setDetailTab] = useState<DetailTab>('products_docs');
  const [showUpload, setShowUpload] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadDocType, setUploadDocType] = useState('COA');
  const [uploadProductId, setUploadProductId] = useState('');
  const [uploadNotes, setUploadNotes] = useState('');
  const [replaceTargetDoc, setReplaceTargetDoc] = useState<ShipmentDocumentRow | null>(null);
  const [previewDoc, setPreviewDoc] = useState<{ title: string; url: string; mime: string; doc: ShipmentDocumentRow } | null>(null);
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
  const [externalUploads, setExternalUploads] = useState<Array<{
    id: string;
    invitation_id: string;
    shipment_id: string;
    requirement_id: string | null;
    storage_path: string;
    safe_filename: string;
    original_filename: string;
    content_type: string;
    file_size_bytes: number;
    file_sha256: string | null;
    quarantine_status: string;
    review_status: string;
    rejection_reason?: string | null;
    partner_comment: string | null;
    reviewed_by: string | null;
    reviewed_at: string | null;
    created_at: string;
    inviter_name?: string | null;
    inviter_email?: string | null;
    req_doc_type?: string | null;
    req_shipment_item_id?: string | null;
  }>>([]);
  const [portalAuditLog, setPortalAuditLog] = useState<Array<{
    id: string;
    action: string;
    actor_email: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }>>([]);
  const [rejectingUploadId, setRejectingUploadId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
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
  const [editingLogistics, setEditingLogistics] = useState(false);
  const [editShip, setEditShip] = useState({
    status: 'pending_docs',
    vessel_name: '',
    voyage_number: '',
    bl_awb_number: '',
    port_of_loading: '',
    port_of_discharge: '',
    etd: '',
    eta: '',
    freight_forwarder: '',
    customs_broker: '',
  });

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
        const onlyKunal = (syncRes.data as typeof syncStates).filter(
          (st) => st.mailbox_email.trim().toLowerCase() === 'kunal@avira.co.id'
        );
        setSyncStates(onlyKunal);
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
    setDetailTab('products_docs');
    setEditingLogistics(false);
    setEditShip({
      status: shipment.status || 'pending_docs',
      vessel_name: shipment.vessel_name || '',
      voyage_number: shipment.voyage_number || '',
      bl_awb_number: shipment.bl_awb_number || '',
      port_of_loading: shipment.port_of_loading || '',
      port_of_discharge: shipment.port_of_discharge || '',
      etd: shipment.etd ? shipment.etd.slice(0, 10) : '',
      eta: shipment.eta ? shipment.eta.slice(0, 10) : '',
      freight_forwarder: shipment.freight_forwarder || '',
      customs_broker: shipment.customs_broker || '',
    });
    setDetailError(null);
    setLoadingDetail(true);
    setRequirements([]); setPendingActions([]); setCommunications([]); setDocuments([]); setParties([]);
    setExternalUploads([]); setPortalAuditLog([]); setRejectingUploadId(null); setRejectReason('');
    setItems([]); setPlannedBatches([]); setPhysicalContainers([]); setLinkedContainers([]); setLinkedInvoices([]); setActivityLog([]);
    try {
    const [itRes, pcRes, lcRes, liRes, rqRes, alRes, actionRes, commRes, partyRes, linkRes, extUpRes, extAudRes] = await Promise.all([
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
      supabase.from('import_external_uploads').select('*, import_external_invitations(participant_name, participant_email), import_shipment_requirements(document_type, shipment_item_id)').eq('shipment_id', shipment.id).order('created_at', { ascending: false }),
      supabase.from('import_portal_audit_log').select('id, action, actor_email, metadata, created_at').eq('shipment_id', shipment.id).order('created_at', { ascending: false }).limit(50),
    ]);

    const failed = [itRes, pcRes, lcRes, liRes, rqRes, alRes, actionRes, commRes, partyRes, linkRes].find(r => r.error);
    if (failed?.error) throw failed.error;
    setExternalUploads(((extUpRes.data || []) as Array<Record<string, unknown>>).map((u) => {
      const inv = (Array.isArray(u.import_external_invitations) ? u.import_external_invitations[0] : u.import_external_invitations) as { participant_name?: string; participant_email?: string } | null;
      const rq = (Array.isArray(u.import_shipment_requirements) ? u.import_shipment_requirements[0] : u.import_shipment_requirements) as { document_type?: string; shipment_item_id?: string | null } | null;
      return {
        id: String(u.id),
        invitation_id: String(u.invitation_id),
        shipment_id: String(u.shipment_id),
        requirement_id: u.requirement_id ? String(u.requirement_id) : null,
        storage_path: String(u.storage_path || ''),
        safe_filename: String(u.safe_filename || ''),
        original_filename: String(u.original_filename || ''),
        content_type: String(u.content_type || ''),
        file_size_bytes: Number(u.file_size_bytes || 0),
        file_sha256: u.file_sha256 ? String(u.file_sha256) : null,
        quarantine_status: String(u.quarantine_status || 'pending_scan'),
        review_status: String(u.review_status || 'pending_review'),
        rejection_reason: u.rejection_reason ? String(u.rejection_reason) : null,
        partner_comment: u.partner_comment ? String(u.partner_comment) : null,
        reviewed_by: u.reviewed_by ? String(u.reviewed_by) : null,
        reviewed_at: u.reviewed_at ? String(u.reviewed_at) : null,
        created_at: String(u.created_at || ''),
        inviter_name: inv?.participant_name || null,
        inviter_email: inv?.participant_email || null,
        req_doc_type: rq?.document_type || null,
        req_shipment_item_id: rq?.shipment_item_id || null,
      };
    }));
    setPortalAuditLog((extAudRes.data || []) as Array<{ id: string; action: string; actor_email: string | null; metadata: Record<string, unknown> | null; created_at: string }>);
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

  const handleSaveLogistics = async () => {
    if (!selected || !canManageShipments) return;
    setBusyAction('save-logistics');
    try {
      const updates = {
        status: editShip.status,
        vessel_name: editShip.vessel_name.trim() || null,
        voyage_number: editShip.voyage_number.trim() || null,
        bl_awb_number: editShip.bl_awb_number.trim() || null,
        port_of_loading: editShip.port_of_loading.trim() || null,
        port_of_discharge: editShip.port_of_discharge.trim() || null,
        etd: editShip.etd || null,
        eta: editShip.eta || null,
        freight_forwarder: editShip.freight_forwarder.trim() || null,
        customs_broker: editShip.customs_broker.trim() || null,
      };
      const { error } = await supabase.from('import_shipments').update(updates).eq('id', selected.id);
      if (error) throw error;
      await supabase.from('import_shipment_activity_log').insert({
        shipment_id: selected.id,
        event_type: 'shipping_updated',
        summary: `Updated shipping details (status=${updates.status}, vessel=${updates.vessel_name || '—'}, BL=${updates.bl_awb_number || '—'}, ETD=${updates.etd || '—'}, ETA=${updates.eta || '—'}).`,
      });
      setEditingLogistics(false);
      const updated = { ...selected, ...updates };
      showToast({ type: 'success', title: 'Shipping Updated', message: selected.shipment_number });
      await Promise.all([loadShipments(), loadShipmentDetail(updated)]);
    } catch (err) {
      showToast({ type: 'error', title: 'Save failed', message: err instanceof Error ? err.message : String((err as { message?: string })?.message || err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleUploadDocument = async () => {
    if (!selected || !uploadFile) return;
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(uploadFile.type) && !/\.(pdf|jpe?g|png)$/i.test(uploadFile.name)) {
      showToast({ type: 'error', title: 'Unsupported file', message: 'Upload PDF, JPG, or PNG files only.' });
      return;
    }
    setBusyAction('upload-doc');
    try {
      const safeName = uploadFile.name.replace(/[^A-Za-z0-9._-]/g, '_');
      const storagePath = `import-shipments/${selected.id}/${Date.now()}-${safeName}`;
      const { error: stErr } = await supabase.storage.from('documents').upload(storagePath, uploadFile, {
        contentType: uploadFile.type || 'application/octet-stream',
        upsert: false,
      });
      if (stErr) throw stErr;

      const selectedItem = items.find((i) => i.product_id === uploadProductId);
      let docId = replaceTargetDoc?.id || '';
      let verId = '';

      if (replaceTargetDoc) {
        // Versioned replacement: preserve prior version history
        const { data: maxVerRows } = await supabase
          .from('universal_document_versions')
          .select('version_number')
          .eq('document_id', replaceTargetDoc.id)
          .order('version_number', { ascending: false })
          .limit(1);
        const nextVer = ((maxVerRows?.[0]?.version_number as number | undefined) || 1) + 1;
        await supabase
          .from('universal_document_versions')
          .update({ is_current: false })
          .eq('document_id', replaceTargetDoc.id);
        const { data: verRow, error: vErr } = await supabase
          .from('universal_document_versions')
          .insert({
            document_id: replaceTargetDoc.id,
            version_number: nextVer,
            storage_bucket: 'documents',
            storage_path: storagePath,
            original_file_name: uploadFile.name,
            file_size: uploadFile.size,
            mime_type: uploadFile.type || 'application/octet-stream',
            change_summary: uploadNotes.trim() || `Replaced with ${uploadFile.name}`,
            is_current: true,
          })
          .select('id')
          .single();
        if (vErr || !verRow) throw vErr || new Error('Failed to create replacement version');
        verId = verRow.id;
        await supabase
          .from('universal_documents')
          .update({ current_version_id: verId, lifecycle_status: 'received' })
          .eq('id', replaceTargetDoc.id);
      } else {
        const { data: docRow, error: dErr } = await supabase
          .from('universal_documents')
          .insert({
            title: `${selected.shipment_number} — ${uploadDocType}`,
            document_type: uploadDocType,
            lifecycle_status: 'received',
            source_module: 'import_control_tower',
            notes: uploadNotes.trim() || null,
            primary_product_id: selectedItem?.product_id || null,
            primary_product_source_id: selectedItem?.product_source_id || null,
            product_name: selectedItem?.products?.product_name || null,
            manufacturer_name: selectedItem?.product_sources?.supplier_name || null,
          })
          .select('id')
          .single();
        if (dErr || !docRow) throw dErr || new Error('Failed to create document record');
        docId = docRow.id;

        const { data: verRow, error: vErr } = await supabase
          .from('universal_document_versions')
          .insert({
            document_id: docId,
            version_number: 1,
            storage_bucket: 'documents',
            storage_path: storagePath,
            original_file_name: uploadFile.name,
            file_size: uploadFile.size,
            mime_type: uploadFile.type || 'application/octet-stream',
            is_current: true,
          })
          .select('id')
          .single();
        if (vErr || !verRow) throw vErr || new Error('Failed to create document version');
        verId = verRow.id;

        await supabase.from('universal_documents').update({ current_version_id: verId }).eq('id', docId);

        const { error: lErr } = await supabase.from('universal_document_links').insert({
          document_id: docId,
          document_version_id: verId,
          entity_type: 'import_shipment',
          entity_id: selected.id,
          product_id: selectedItem?.product_id || null,
          product_source_id: selectedItem?.product_source_id || null,
          is_primary: true,
        });
        if (lErr) throw lErr;
      }

      // Mark matching requirement as received (never auto-approved!)
      const matchingReq = requirements.find(
        (r) => r.document_type.toUpperCase() === uploadDocType.toUpperCase()
      );
      if (matchingReq && matchingReq.fulfillment_status !== 'verified') {
        await supabase
          .from('import_shipment_requirements')
          .update({ fulfillment_status: 'received' })
          .eq('id', matchingReq.id);
      }

      await supabase.from('import_shipment_activity_log').insert({
        shipment_id: selected.id,
        event_type: 'document_uploaded',
        summary: `Uploaded ${uploadDocType} (${uploadFile.name}) into Universal Document Bank — awaiting Avira review.`,
      });

      setShowUpload(false);
      setReplaceTargetDoc(null);
      setUploadFile(null);
      setUploadNotes('');
      showToast({ type: 'success', title: replaceTargetDoc ? 'New Version Uploaded' : 'Document Uploaded', message: `${uploadDocType} saved to Document Bank (pending review).` });
      await Promise.all([loadShipments(), loadShipmentDetail(selected)]);
    } catch (err) {
      showToast({ type: 'error', title: 'Upload failed', message: err instanceof Error ? err.message : String((err as { message?: string })?.message || err) });
    } finally {
      setBusyAction(null);
    }
  };

  const openPreview = async (d: ShipmentDocumentRow) => {
    if (!d.storage_bucket || !d.storage_path) return;
    const { data, error } = await supabase.storage.from(d.storage_bucket).createSignedUrl(d.storage_path, 300);
    if (error || !data?.signedUrl) {
      showToast({ type: 'error', title: 'Preview unavailable', message: error?.message || 'Could not generate preview link.' });
      return;
    }
    const name = (d.original_file_name || d.title || '').toLowerCase();
    const mime = name.endsWith('.png') ? 'image/png' : (name.endsWith('.jpg') || name.endsWith('.jpeg')) ? 'image/jpeg' : 'application/pdf';
    setPreviewDoc({ title: d.original_file_name || d.title, url: data.signedUrl, mime, doc: d });
  };

  const openExternalUploadPreview = async (u: typeof externalUploads[number]) => {
    if (!u.storage_path) return;
    const { data, error } = await supabase.storage.from('documents').createSignedUrl(u.storage_path, 60);
    if (error || !data?.signedUrl) {
      showToast({ type: 'error', title: 'Preview unavailable', message: error?.message || 'Could not generate safe preview link.' });
      return;
    }
    const lower = (u.safe_filename || u.original_filename || '').toLowerCase();
    const mime = lower.endsWith('.png') ? 'image/png' : (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) ? 'image/jpeg' : 'application/pdf';
    setPreviewDoc({
      title: `${u.original_filename} (Quarantine)`,
      url: data.signedUrl,
      mime,
      doc: {
        id: u.id,
        title: u.original_filename,
        document_type: u.req_doc_type || 'EXTERNAL UPLOAD',
        version_id: null,
        storage_bucket: 'documents',
        storage_path: u.storage_path,
        original_file_name: u.original_filename,
      },
    });
  };

  const handleAcceptExternalUpload = async (u: typeof externalUploads[number]) => {
    if (!selected || !canManageShipments) return;
    setBusyAction(`accept-ext-${u.id}`);
    try {
      const { data, error } = await supabase.rpc('accept_external_shipment_upload', { p_upload_id: u.id });
      if (error) throw error;
      const res = (data || {}) as { duplicate?: boolean; message?: string; version_number?: number };
      showToast({
        type: res.duplicate ? 'info' : 'success',
        title: res.duplicate ? 'Already Accepted' : 'Accepted to Document Bank',
        message: res.message || `${u.original_filename} registered as v${res.version_number || 1} (received — awaiting approval).`,
      });
      await Promise.all([loadShipments(), loadShipmentDetail(selected)]);
    } catch (err) {
      showToast({ type: 'error', title: 'Acceptance blocked', message: err instanceof Error ? err.message : String((err as { message?: string })?.message || err) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectExternalUpload = async (u: typeof externalUploads[number]) => {
    if (!selected || !canManageShipments) return;
    const reason = rejectReason.trim();
    if (!reason) {
      showToast({ type: 'error', title: 'Reason required', message: 'Enter a rejection reason before rejecting.' });
      return;
    }
    setBusyAction(`reject-ext-${u.id}`);
    try {
      const { error } = await supabase.rpc('reject_external_shipment_upload', { p_upload_id: u.id, p_reason: reason });
      if (error) throw error;
      setRejectingUploadId(null);
      setRejectReason('');
      showToast({ type: 'success', title: 'Upload Rejected', message: 'Original upload preserved; partner may upload a replacement.' });
      await Promise.all([loadShipments(), loadShipmentDetail(selected)]);
    } catch (err) {
      showToast({ type: 'error', title: 'Reject failed', message: err instanceof Error ? err.message : String((err as { message?: string })?.message || err) });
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
      ) : (() => {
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
            <div className="bg-white border border-gray-200 rounded-lg px-3 py-8 text-center text-xs text-gray-500">
              No shipments match this filter.
            </div>
          );
        }
        return (
          <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-2.5">
            {filtered.map((s) => {
              const req = allReqSummary[s.id] || { total: 0, verified: 0, missing: 0, awaitingReview: 0 };
              const pct = req.total > 0 ? Math.round((req.verified / req.total) * 100) : 0;
              const piLabels = allLinkedPiLabels[s.id] || [];
              const actCount = allActionCounts[s.id] || 0;
              const isSelected = selected?.id === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => { if (!loadingDetail) void loadShipmentDetail(s); }}
                  className={`text-left bg-white border rounded-xl p-3 space-y-2.5 transition hover:border-blue-400 hover:shadow-sm ${
                    isSelected ? 'border-blue-600 ring-2 ring-blue-100' : 'border-gray-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-mono font-bold text-sm text-blue-700">{s.shipment_number}</div>
                      <div className="text-[11px] text-gray-500">{s.origin_country || '—'} → {s.port_of_discharge || '—'}</div>
                    </div>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold capitalize shrink-0 ${STATUS_BADGE[s.status] || 'bg-slate-100 text-slate-700'}`}>
                      {s.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <div><span className="text-gray-400">Vessel:</span> <span className="font-medium text-gray-800">{s.vessel_name || 'TBA'}</span></div>
                    <div><span className="text-gray-400">BL:</span> <span className="font-mono text-gray-700">{s.bl_awb_number || '—'}</span></div>
                    <div><span className="text-gray-400">ETD:</span> <span className="text-gray-700">{s.etd ? s.etd.slice(0, 10) : '—'}</span></div>
                    <div><span className="text-gray-400">ETA:</span> <span className="text-gray-700">{s.eta ? s.eta.slice(0, 10) : 'TBA'}</span></div>
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-gray-500 font-medium">Documents Approved</span>
                      <span className={`font-semibold tabular-nums ${pct === 100 && req.total > 0 ? 'text-emerald-700' : 'text-amber-700'}`}>
                        {req.total > 0 ? `${req.verified}/${req.total} (${pct}%)` : 'No checklist'}
                      </span>
                    </div>
                    <div className="h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                      <div className={`h-full rounded-full transition-all ${pct === 100 && req.total > 0 ? 'bg-emerald-500' : 'bg-blue-500'}`} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-1.5 border-t text-[10px]">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className={`px-1.5 py-0.5 rounded font-medium ${s.ski_status === 'approved' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>
                        SKI: {s.ski_status.replace(/_/g, ' ')}
                      </span>
                      {piLabels.length > 0 && <span className="font-mono text-gray-600">PI: {piLabels.join(', ')}</span>}
                    </div>
                    {actCount > 0 ? (
                      <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 font-semibold">{actCount} open</span>
                    ) : (
                      <span className="text-gray-400">Open Workspace →</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        );
      })()}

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
              {canManageShipments && (
                <button
                  type="button"
                  onClick={() => {
                    setUploadProductId(items[0]?.product_id || '');
                    setShowUpload(true);
                  }}
                  className="px-2.5 py-1 text-[11px] font-medium bg-blue-600 text-white rounded hover:bg-blue-700"
                >
                  + Upload Document
                </button>
              )}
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

          <div className="flex flex-wrap gap-1 border-b pb-2">
            {[
              { id: 'overview', label: 'Overview', icon: ShieldAlert },
              { id: 'products_docs', label: `Products & Documents (${requirements.length})`, icon: FileCheck2 },
              { id: 'emails', label: `Email Conversations (${communications.length})`, icon: MessageSquare },
              { id: 'actions', label: `Pending Actions (${pendingActions.filter(a => !['completed','cancelled'].includes(a.status)).length})`, icon: AlertTriangle },
              { id: 'shipping_inward', label: 'Shipping & Inward', icon: Truck },
            ].map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setDetailTab(id as DetailTab)}
                className={`inline-flex items-center gap-1 px-3 py-1.5 rounded text-[11px] font-medium ${
                  detailTab === id ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" /> {label}
              </button>
            ))}
          </div>

          {!loadingDetail && !detailError && detailTab === 'overview' && (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 bg-slate-50 p-3 rounded border">
                <div><span className="text-gray-500">Status</span><div className="font-semibold capitalize">{selected.status.replace(/_/g, ' ')}</div></div>
                <div><span className="text-gray-500">Vessel / Voyage</span><div className="font-medium">{selected.vessel_name || '—'} / {selected.voyage_number || '—'}</div></div>
                <div><span className="text-gray-500">BL / AWB</span><div className="font-mono font-medium">{selected.bl_awb_number || 'Not confirmed'}</div></div>
                <div><span className="text-gray-500">ETD / ETA</span><div>{selected.etd ? selected.etd.slice(0, 10) : '—'} / {selected.eta ? selected.eta.slice(0, 10) : 'Not confirmed'}</div></div>
                <div><span className="text-gray-500">SKI Status</span><div className="font-medium">{selected.ski_status.replace(/_/g, ' ')} {selected.ski_number ? `(${selected.ski_number})` : ''}</div></div>
                <div><span className="text-gray-500">Regulatory</span><div className="font-medium">{selected.regulatory_status}</div></div>
                <div><span className="text-gray-500">Document Bank Files</span><div className="font-semibold">{documents.length} linked</div></div>
                <div><span className="text-gray-500">Products Linked</span><div className="font-semibold">{items.length}</div></div>
              </div>
              {selected.notes && (
                <div className="p-3 bg-white border rounded whitespace-pre-wrap text-gray-700">{selected.notes}</div>
              )}
              {activityLog.length > 0 && (
                <div className="border rounded p-3 space-y-1.5">
                  <div className="font-semibold text-gray-800">Recent Activity ({activityLog.length})</div>
                  {activityLog.slice(0, 8).map((a) => (
                    <div key={a.id} className="flex justify-between gap-2 text-[11px] border-t pt-1">
                      <span><strong>{a.event_type}:</strong> {a.summary}</span>
                      <span className="text-gray-400 shrink-0">{new Date(a.created_at).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {!loadingDetail && !detailError && detailTab === 'products_docs' && (() => {
            const docMatchesType = (docType: string) =>
              documents.filter((d) => d.document_type.trim().toUpperCase() === docType.trim().toUpperCase());
            const shipmentLevelReqs = requirements.filter((r) => SHIPMENT_LEVEL_DOC_TYPES.has(r.document_type.trim().toUpperCase()));
            const productLevelReqs = requirements.filter((r) => !SHIPMENT_LEVEL_DOC_TYPES.has(r.document_type.trim().toUpperCase()));
            const renderCard = (r: ShipmentRequirementRow) => {
              const linkedFiles = docMatchesType(r.document_type);
              const hasRealFile = linkedFiles.length > 0;
              const isApproved = r.fulfillment_status === 'verified' || r.fulfillment_status === 'approved';
              const isRejected = r.fulfillment_status === 'rejected';
              const statusLabel = isApproved
                ? 'Approved'
                : isRejected
                  ? 'Rejected'
                  : hasRealFile
                    ? 'Under Review'
                    : r.fulfillment_status === 'received'
                      ? 'Reported (no file)'
                      : 'Not received';
              const statusCls = isApproved
                ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                : isRejected
                  ? 'bg-rose-100 text-rose-800 border-rose-200'
                  : hasRealFile
                    ? 'bg-amber-100 text-amber-800 border-amber-200'
                    : 'bg-slate-100 text-slate-600 border-slate-200';
              return (
                <div key={r.id} className="p-2.5 bg-white border rounded-lg flex flex-col justify-between gap-2 hover:border-blue-300 transition">
                  <div className="space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-semibold text-gray-900 text-[12px] flex items-center gap-1">
                        <FileText className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                        <span>{r.document_type}{r.original_required ? ' *' : ''}</span>
                      </div>
                      <span className={`px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 ${statusCls}`}>
                        {statusLabel}
                      </span>
                    </div>
                    {hasRealFile ? (
                      <div className="text-[11px] text-gray-600 truncate" title={linkedFiles[0].original_file_name || linkedFiles[0].title}>
                        {linkedFiles[0].original_file_name || linkedFiles[0].title}
                        {linkedFiles.length > 1 ? ` (+${linkedFiles.length - 1} more)` : ''}
                      </div>
                    ) : (
                      <div className="text-[11px] text-gray-400">
                        No file linked in Document Bank
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1 pt-1.5 border-t">
                    {!hasRealFile ? (
                      <button
                        type="button"
                        onClick={() => {
                          setReplaceTargetDoc(null);
                          setUploadDocType(r.document_type);
                          setUploadProductId(items[0]?.product_id || '');
                          setShowUpload(true);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-blue-600 text-white text-[10px] font-medium hover:bg-blue-700"
                      >
                        <Upload className="w-3 h-3" /> Upload
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void openPreview(linkedFiles[0])}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-300 text-gray-700 text-[10px] font-medium hover:bg-gray-50"
                        >
                          <Eye className="w-3 h-3" /> View
                        </button>
                        <button
                          type="button"
                          onClick={() => void downloadDocument(linkedFiles[0])}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-300 text-gray-700 text-[10px] font-medium hover:bg-gray-50"
                        >
                          <Download className="w-3 h-3" /> Download
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setReplaceTargetDoc(linkedFiles[0]);
                            setUploadDocType(r.document_type);
                            setUploadProductId(items[0]?.product_id || '');
                            setShowUpload(true);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-blue-200 text-blue-700 text-[10px] font-medium hover:bg-blue-50"
                        >
                          <Upload className="w-3 h-3" /> Replace
                        </button>
                      </>
                    )}
                    {canManageShipments && hasRealFile && !isApproved && (
                      <button
                        type="button"
                        disabled={busyAction === r.id}
                        onClick={() => { void handleUpdateRequirementStatus(r, 'verified'); }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-medium hover:bg-emerald-700 disabled:opacity-40"
                      >
                        <CheckCircle2 className="w-3 h-3" /> Approve
                      </button>
                    )}
                    {canManageShipments && !isRejected && hasRealFile && (
                      <button
                        type="button"
                        disabled={busyAction === r.id}
                        onClick={() => { void handleUpdateRequirementStatus(r, 'rejected'); }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-rose-600 text-white text-[10px] font-medium hover:bg-rose-700 disabled:opacity-40"
                      >
                        <XCircle className="w-3 h-3" /> Reject
                      </button>
                    )}
                  </div>
                </div>
              );
            };
            return (
              <div className="space-y-3 text-xs">
                {/* Linked Products */}
                <div className="border rounded p-2.5 bg-slate-50/70 space-y-1.5">
                  <div className="font-semibold text-gray-800 flex items-center gap-1.5">
                    <Package className="w-3.5 h-3.5 text-blue-600" /> Products ({items.length})
                  </div>
                  {items.length === 0 ? (
                    <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                      No ERP product items linked yet. Run migration <span className="font-mono">20261224110000_link_verified_corn_starch_shipment_items.sql</span> or link approved product records.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      {items.map((it) => {
                        const pbs = plannedBatches.filter((pb) => pb.shipment_item_id === it.id);
                        return (
                          <div key={it.id} className="p-2 bg-white border rounded flex justify-between gap-2">
                            <div>
                              <div className="font-semibold text-gray-900">{it.products?.product_name || it.product_id}</div>
                              <div className="text-[11px] text-gray-600">
                                {it.products?.product_code || ''} · {it.product_sources?.supplier_name || 'Manufacturer to confirm'} {it.product_sources?.grade || ''}
                              </div>
                              {pbs.length > 0 && <div className="text-[10px] text-gray-500 font-mono">Batches: {pbs.map((pb) => `${pb.planned_batch_number} (${pb.planned_qty})`).join(', ')}</div>}
                            </div>
                            <div className="text-right font-mono font-semibold text-blue-700 shrink-0">{it.shipped_qty} {it.uom}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between">
                  <div className="text-[11px] text-gray-500">
                    <strong>Honest document rule:</strong> A document counts as <em>Received</em> only when a genuine file is linked in Universal Document Bank.
                  </div>
                  {canManageShipments && (
                    <button type="button" onClick={() => { void handleSnapshotRequirements(); }} className="px-2.5 py-1 bg-indigo-600 text-white rounded text-[11px] font-medium hover:bg-indigo-700">
                      Refresh checklist
                    </button>
                  )}
                </div>

                {/* Product-Level Document Matrix (Cards) */}
                <div className="space-y-2">
                  <div className="font-semibold text-gray-800">Product-Level Certificates ({productLevelReqs.length})</div>
                  {productLevelReqs.length === 0 ? (
                    <div className="p-3 bg-white border rounded text-center text-gray-500">No product-level certificate requirements recorded.</div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {productLevelReqs.map(renderCard)}
                    </div>
                  )}
                </div>

                {/* Shipment-Level Documents (Cards) */}
                <div className="space-y-2">
                  <div className="font-semibold text-gray-800">Shipment-Level Documents ({shipmentLevelReqs.length})</div>
                  {shipmentLevelReqs.length === 0 ? (
                    <div className="p-3 bg-white border rounded text-center text-gray-500">No shipment-level document requirements recorded.</div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                      {shipmentLevelReqs.map(renderCard)}
                    </div>
                  )}
                </div>

                {/* Genuine Document Bank Files */}
                <div className="text-xs border rounded p-3 space-y-2 bg-white">
                  <h4 className="font-semibold">Universal Document Bank Files ({documents.length})</h4>
                  {documents.length === 0 ? (
                    <p className="text-gray-500">No genuine files uploaded or synced yet.</p>
                  ) : documents.map((d, i) => (
                    <div key={d.id + ':' + d.version_id + ':' + i} className="flex flex-wrap items-center justify-between border-t py-2 gap-2">
                      <div><strong>{d.title}</strong><div className="text-gray-500">{d.document_type} · {d.original_file_name || 'file'}</div></div>
                      <div className="flex items-center gap-1.5">
                        <button type="button" disabled={!d.storage_path || !d.storage_bucket} onClick={() => void openPreview(d)} className="inline-flex items-center gap-1 border rounded px-2 py-1 text-[11px] hover:bg-gray-50 disabled:opacity-50"><Eye className="w-3 h-3" /> View</button>
                        <button type="button" disabled={!d.storage_path || !d.storage_bucket} onClick={() => void downloadDocument(d)} className="inline-flex items-center gap-1 border rounded px-2 py-1 text-[11px] hover:bg-gray-50 disabled:opacity-50"><Download className="w-3 h-3" /> Download</button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* External Uploads Awaiting Review (Quarantine -> Document Bank) */}
                <div className="text-xs border rounded p-3 space-y-2 bg-white">
                  <div className="flex items-center justify-between">
                    <h4 className="font-semibold text-gray-900">
                      External Uploads Awaiting Review ({externalUploads.filter(u => u.review_status === 'pending_review').length} pending / {externalUploads.length} total)
                    </h4>
                    <span className="text-[11px] text-gray-500">Never auto-approved</span>
                  </div>
                  {externalUploads.length === 0 ? (
                    <p className="text-gray-500">No external partner portal uploads for this shipment yet.</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-[11px]">
                        <thead className="bg-slate-50 border-b text-gray-600">
                          <tr>
                            <th className="px-2 py-1.5 text-left">Shipment / Product</th>
                            <th className="px-2 py-1.5 text-left">Doc Type</th>
                            <th className="px-2 py-1.5 text-left">Original Filename</th>
                            <th className="px-2 py-1.5 text-left">Uploaded By</th>
                            <th className="px-2 py-1.5 text-left">Date</th>
                            <th className="px-2 py-1.5 text-left">Quarantine</th>
                            <th className="px-2 py-1.5 text-left">Review</th>
                            <th className="px-2 py-1.5 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y">
                          {externalUploads.map((u) => {
                            const matchedItem = u.req_shipment_item_id ? items.find(it => it.id === u.req_shipment_item_id) : null;
                            const isPending = u.review_status === 'pending_review';
                            return (
                              <tr key={u.id}>
                                <td className="px-2 py-1.5">
                                  <div className="font-mono font-semibold">{selected.shipment_number}</div>
                                  {matchedItem?.products?.product_name && <div className="text-gray-500">{matchedItem.products.product_name}</div>}
                                </td>
                                <td className="px-2 py-1.5">{u.req_doc_type || 'General'}</td>
                                <td className="px-2 py-1.5 font-medium">{u.original_filename}</td>
                                <td className="px-2 py-1.5">
                                  <div>{u.inviter_name || 'External Partner'}</div>
                                  {u.inviter_email && <div className="text-gray-500">{u.inviter_email}</div>}
                                </td>
                                <td className="px-2 py-1.5 whitespace-nowrap">{u.created_at ? u.created_at.slice(0, 10) : '—'}</td>
                                <td className="px-2 py-1.5">
                                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium ${u.quarantine_status === 'clean' ? 'bg-emerald-100 text-emerald-800' : u.quarantine_status === 'rejected' ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-800'}`}>
                                    {u.quarantine_status.replace(/_/g, ' ')}
                                  </span>
                                </td>
                                <td className="px-2 py-1.5">
                                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium ${u.review_status === 'accepted' ? 'bg-emerald-100 text-emerald-800' : u.review_status === 'rejected' ? 'bg-red-100 text-red-700' : 'bg-blue-100 text-blue-800'}`}>
                                    {u.review_status.replace(/_/g, ' ')}
                                  </span>
                                  {u.rejection_reason && <div className="text-[10px] text-red-700 mt-0.5">Reason: {u.rejection_reason}</div>}
                                  {u.reviewed_at && <div className="text-[10px] text-gray-500">Reviewed {u.reviewed_at.slice(0, 10)}</div>}
                                </td>
                                <td className="px-2 py-1.5 text-right whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1">
                                    <button type="button" onClick={() => void openExternalUploadPreview(u)} className="inline-flex items-center gap-0.5 border rounded px-1.5 py-0.5 hover:bg-gray-50">
                                      <Eye className="w-3 h-3" /> Preview
                                    </button>
                                    {canManageShipments && isPending && (
                                      <>
                                        <button type="button" disabled={busyAction === `accept-ext-${u.id}`} onClick={() => void handleAcceptExternalUpload(u)} className="inline-flex items-center gap-0.5 bg-emerald-600 text-white rounded px-1.5 py-0.5 hover:bg-emerald-700 disabled:opacity-50">
                                          <CheckCircle2 className="w-3 h-3" /> Accept
                                        </button>
                                        <button type="button" onClick={() => { setRejectingUploadId(u.id); setRejectReason(''); }} className="inline-flex items-center gap-0.5 bg-red-600 text-white rounded px-1.5 py-0.5 hover:bg-red-700">
                                          <XCircle className="w-3 h-3" /> Reject
                                        </button>
                                      </>
                                    )}
                                  </div>
                                  {rejectingUploadId === u.id && (
                                    <div className="mt-1.5 flex items-center justify-end gap-1">
                                      <input value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="Rejection reason..." className="px-1.5 py-0.5 border rounded text-[11px] w-40" />
                                      <button type="button" disabled={busyAction === `reject-ext-${u.id}`} onClick={() => void handleRejectExternalUpload(u)} className="bg-red-700 text-white rounded px-2 py-0.5 text-[10px]">Confirm</button>
                                      <button type="button" onClick={() => setRejectingUploadId(null)} className="border rounded px-1.5 py-0.5 text-[10px]">Cancel</button>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {portalAuditLog.length > 0 && (
                    <div className="border-t pt-2 space-y-1">
                      <div className="text-[10px] font-semibold text-gray-600 uppercase">Recent Portal Upload & Review History</div>
                      {portalAuditLog.slice(0, 5).map((ev) => (
                        <div key={ev.id} className="text-[10px] text-gray-600 flex flex-wrap justify-between gap-2">
                          <span><strong>{ev.action.replace(/_/g, ' ')}</strong>{ev.actor_email ? ` · ${ev.actor_email}` : ''}{ev.metadata?.reason ? ` — ${String(ev.metadata.reason)}` : ''}</span>
                          <span className="text-gray-400">{ev.created_at.slice(0, 16).replace('T', ' ')}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {!loadingDetail && !detailError && detailTab === 'emails' && (
            <div className="space-y-2 text-xs">
              <div className="p-2 rounded bg-slate-50 border text-[11px] text-gray-600">
                Authorized Import Tracker mailbox: <span className="font-mono font-semibold">kunal@avira.co.id</span> only (<span className="font-mono">sales@avira.co.id</span> is CRM-only). Outbound sending remains disabled.
              </div>
              {communications.length ? communications.map(c => (
                <details key={c.id} className="border p-2 rounded">
                  <summary className="cursor-pointer font-medium">{new Date(c.event_at).toLocaleString()} · {c.sender_name || c.sender_email} · {c.subject || 'Update'}</summary>
                  <p className="whitespace-pre-wrap mt-2">{c.body_text}</p>
                  {c.gmail_message_id && <a className="text-blue-700" target="_blank" rel="noopener noreferrer" href={'https://mail.google.com/mail/u/0/#all/' + encodeURIComponent(c.gmail_message_id)}>Open original email in Gmail</a>}
                </details>
              )) : (
                <p className="text-gray-500 p-3 border rounded">
                  No synchronized messages yet from <span className="font-mono">kunal@avira.co.id</span>. Reconnect OAuth if the sync banner reports HTTP 400.
                </p>
              )}
            </div>
          )}

          {!loadingDetail && !detailError && detailTab === 'actions' && (
            <div className="space-y-2 text-xs">
              <div className="border rounded p-3 space-y-2">
                <h4 className="font-semibold">Open Actions ({pendingActions.filter(a => !['completed','cancelled'].includes(a.status)).length})</h4>
                {pendingActions.filter(a => !['completed','cancelled'].includes(a.status)).length === 0 ? (
                  <p className="text-gray-500">No recorded open actions.</p>
                ) : pendingActions.filter(a => !['completed','cancelled'].includes(a.status)).map(a => {
                  const party = parties.find(p => p.id === a.external_party_id);
                  return (
                    <div key={a.id} className="border-t py-2">
                      <strong>{a.title}</strong> · {party?.display_name || party?.email || (a.internal_owner_id ? 'Assigned internal owner' : 'Owner to confirm')}
                      {(a.due_date || a.expected_response_date) && <span> · Due {a.due_date || a.expected_response_date}</span>}
                      <p className="text-gray-600 whitespace-pre-wrap">{a.description || a.status.replace(/_/g, ' ')}</p>
                    </div>
                  );
                })}
              </div>
              {requirements.filter((r) => r.effective_status === 'required' && r.fulfillment_status !== 'verified').map((r) => (
                <div key={r.id} className="p-2 bg-amber-50 border border-amber-200 rounded">
                  Pending approval/file: <strong>{r.document_type}</strong>
                </div>
              ))}
            </div>
          )}

          {!loadingDetail && !detailError && detailTab === 'shipping_inward' && (
            <div className="space-y-3 text-xs">
              <div className="flex items-center justify-between">
                <div className="font-semibold text-gray-800">Shipping &amp; Tracking Details</div>
                {canManageShipments && !editingLogistics && (
                  <button type="button" onClick={() => setEditingLogistics(true)} className="px-2.5 py-1 border border-blue-200 text-blue-700 bg-blue-50 rounded text-[11px] font-medium hover:bg-blue-100">
                    Edit Shipping
                  </button>
                )}
              </div>
              {editingLogistics ? (
                <div className="p-3 bg-slate-50 border rounded space-y-2">
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                    <select value={editShip.status} onChange={(e) => setEditShip({ ...editShip, status: e.target.value })} className="px-2 py-1.5 border rounded bg-white">
                      {['draft', 'pending_docs', 'ski_pending', 'ski_approved', 'in_transit', 'arrived', 'customs_clearance', 'released', 'received', 'closed'].map((st) => (
                        <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>
                      ))}
                    </select>
                    <input value={editShip.vessel_name} onChange={(e) => setEditShip({ ...editShip, vessel_name: e.target.value })} placeholder="Vessel Name" className="px-2 py-1.5 border rounded bg-white" />
                    <input value={editShip.voyage_number} onChange={(e) => setEditShip({ ...editShip, voyage_number: e.target.value })} placeholder="Voyage #" className="px-2 py-1.5 border rounded bg-white" />
                    <input value={editShip.bl_awb_number} onChange={(e) => setEditShip({ ...editShip, bl_awb_number: e.target.value })} placeholder="BL / AWB #" className="px-2 py-1.5 border rounded bg-white font-mono" />
                    <input value={editShip.port_of_loading} onChange={(e) => setEditShip({ ...editShip, port_of_loading: e.target.value })} placeholder="Port of Loading" className="px-2 py-1.5 border rounded bg-white" />
                    <input value={editShip.port_of_discharge} onChange={(e) => setEditShip({ ...editShip, port_of_discharge: e.target.value })} placeholder="Destination Port" className="px-2 py-1.5 border rounded bg-white" />
                    <input type="date" value={editShip.etd} onChange={(e) => setEditShip({ ...editShip, etd: e.target.value })} title="ETD / Sailing Date" className="px-2 py-1.5 border rounded bg-white" />
                    <input type="date" value={editShip.eta} onChange={(e) => setEditShip({ ...editShip, eta: e.target.value })} title="ETA / Expected Arrival" className="px-2 py-1.5 border rounded bg-white" />
                    <input value={editShip.freight_forwarder} onChange={(e) => setEditShip({ ...editShip, freight_forwarder: e.target.value })} placeholder="Shipping Line / Forwarder" className="px-2 py-1.5 border rounded bg-white col-span-2" />
                    <input value={editShip.customs_broker} onChange={(e) => setEditShip({ ...editShip, customs_broker: e.target.value })} placeholder="Customs Broker" className="px-2 py-1.5 border rounded bg-white col-span-2" />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => setEditingLogistics(false)} className="px-2.5 py-1 border rounded bg-white">Cancel</button>
                    <button type="button" disabled={busyAction === 'save-logistics'} onClick={() => { void handleSaveLogistics(); }} className="px-3 py-1 bg-blue-600 text-white rounded font-medium disabled:opacity-50">
                      {busyAction === 'save-logistics' ? 'Saving…' : 'Save Shipping'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2 p-2.5 bg-slate-50 border rounded">
                  <div><span className="text-gray-500">Vessel / Voyage:</span><div className="font-medium">{selected.vessel_name || '—'} / {selected.voyage_number || '—'}</div></div>
                  <div><span className="text-gray-500">BL / AWB:</span><div className="font-mono">{selected.bl_awb_number || '—'}</div></div>
                  <div><span className="text-gray-500">ETD / ETA:</span><div>{selected.etd ? selected.etd.slice(0, 10) : '—'} / {selected.eta ? selected.eta.slice(0, 10) : '—'}</div></div>
                  <div><span className="text-gray-500">Forwarder / Broker:</span><div>{selected.freight_forwarder || '—'} / {selected.customs_broker || '—'}</div></div>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="p-3 bg-slate-50 rounded border space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold">Linked Purchase Invoices ({linkedInvoices.length})</div>
                    <a href="/batches" className="text-[11px] font-medium text-blue-700 hover:underline">Open Inward (Batches) →</a>
                  </div>
                  {canManageShipments && (
                    <div className="flex gap-1.5">
                      <select value={linkPiSelection} onChange={(e) => setLinkPiSelection(e.target.value)} className="flex-1 px-2 py-1 border rounded bg-white text-[11px]">
                        <option value="">Link existing Purchase Invoice…</option>
                        {piOptions.filter((pi) => !linkedInvoices.some((l) => l.purchase_invoice_id === pi.id)).map((pi) => (
                          <option key={pi.id} value={pi.id}>{pi.invoice_number}</option>
                        ))}
                      </select>
                      <button type="button" disabled={!linkPiSelection || busyAction === 'link-pi'} onClick={() => { void handleLinkExistingPi(); }} className="px-2.5 py-1 bg-blue-600 text-white rounded text-[11px] font-medium disabled:opacity-50">
                        Link PI
                      </button>
                    </div>
                  )}
                  {linkedPiDetails.length === 0 ? (
                    <div className="text-gray-500">No existing Purchase Invoice linked yet.</div>
                  ) : linkedPiDetails.map((pi) => {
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
                        {pi.batches.length > 0 && <div className="text-[10px] text-gray-500 font-mono">Batches: {pi.batches.map((b) => `${b.batch_number}${b.expiry_date ? ` (exp ${b.expiry_date.slice(0, 10)})` : ''}`).join(', ')}</div>}
                      </div>
                    );
                  })}
                </div>
                <div className="p-3 bg-slate-50 rounded border space-y-2">
                  <div className="font-semibold">Physical Containers ({physicalContainers.length})</div>
                  {physicalContainers.length === 0 ? (
                    <div className="text-gray-500">No physical shipping containers recorded.</div>
                  ) : physicalContainers.map((pc) => (
                    <div key={pc.id} className="p-2 bg-white border rounded font-mono">{pc.container_number} · {pc.container_size || '—'} · Seal: {pc.seal_number || '—'}</div>
                  ))}
                  {linkedContainers.length > 0 && (
                    <div className="pt-1 border-t">
                      <div className="font-semibold mb-1">Linked Landed-Cost Containers ({linkedContainers.length})</div>
                      {linkedContainers.map((lc) => (
                        <div key={lc.id} className="text-[11px]">{containerOptions.find((c) => c.id === lc.import_container_id)?.container_ref || lc.import_container_id}</div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              {activityLog.length > 0 && (
                <div className="border rounded p-2.5 space-y-1">
                  <div className="font-semibold text-gray-800">Activity History ({activityLog.length})</div>
                  {activityLog.map((a) => (
                    <div key={a.id} className="flex justify-between gap-2 text-[11px] border-t pt-1">
                      <span><strong>{a.event_type}:</strong> {a.summary}</span>
                      <span className="text-gray-400 shrink-0">{new Date(a.created_at).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {previewDoc && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border shadow-2xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2.5 border-b bg-gray-50">
              <div className="font-semibold text-sm text-gray-900 truncate">{previewDoc.title}</div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void downloadDocument(previewDoc.doc)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 border rounded text-xs font-medium hover:bg-white"
                >
                  <Download className="w-3.5 h-3.5" /> Download
                </button>
                <button type="button" onClick={() => setPreviewDoc(null)} className="p-1 text-gray-500 hover:text-gray-900">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 bg-slate-100 flex items-center justify-center overflow-auto p-2">
              {previewDoc.mime.startsWith('image/') ? (
                <img src={previewDoc.url} alt={previewDoc.title} className="max-w-full max-h-full object-contain rounded shadow" />
              ) : (
                <iframe src={previewDoc.url} title={previewDoc.title} className="w-full h-full rounded border bg-white" />
              )}
            </div>
          </div>
        </div>
      )}

      {showUpload && selected && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border shadow-xl w-full max-w-md p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b pb-2">
              <h3 className="text-sm font-bold">Upload Document — {selected.shipment_number}</h3>
              <button type="button" onClick={() => setShowUpload(false)}><X className="w-4 h-4 text-gray-500" /></button>
            </div>
            <div className="space-y-2">
              <label className="block space-y-1">
                <span className="font-medium text-gray-700">Document Type</span>
                <select value={uploadDocType} onChange={(e) => setUploadDocType(e.target.value)} className="w-full px-2 py-1.5 border rounded bg-white">
                  {UPLOAD_DOC_TYPES.map((dt) => <option key={dt} value={dt}>{dt}</option>)}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-gray-700">Product (optional, for certificates)</span>
                <select value={uploadProductId} onChange={(e) => setUploadProductId(e.target.value)} className="w-full px-2 py-1.5 border rounded bg-white">
                  <option value="">Shipment-wide / Not product-specific</option>
                  {items.map((it) => (
                    <option key={it.id} value={it.product_id}>
                      {it.products?.product_name || it.product_id} ({it.product_sources?.supplier_name || '—'})
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-gray-700">File (PDF, JPG, PNG)</span>
                <input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" onChange={(e) => setUploadFile(e.target.files?.[0] || null)} className="w-full px-2 py-1.5 border rounded bg-white" />
              </label>
              <input value={uploadNotes} onChange={(e) => setUploadNotes(e.target.value)} placeholder="Notes (optional)" className="w-full px-2 py-1.5 border rounded" />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t">
              <button type="button" onClick={() => setShowUpload(false)} className="px-3 py-1.5 border rounded">Cancel</button>
              <button type="button" disabled={!uploadFile || busyAction === 'upload-doc'} onClick={() => { void handleUploadDocument(); }} className="px-3 py-1.5 bg-blue-600 text-white rounded font-medium disabled:opacity-50">
                {busyAction === 'upload-doc' ? 'Uploading…' : 'Upload to Document Bank'}
              </button>
            </div>
          </div>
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
