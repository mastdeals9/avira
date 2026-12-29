import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  HelpCircle,
  Mail,
  PackageCheck,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Ship,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import { useNavigation } from '../../contexts/NavigationContext';
import { getSignedUrlCached, openDocumentUrlSafely } from '../../utils/signedUrlCache';
import { resolveOriginDocument, type RegulatoryProfileLike, type RegulatoryRuleLike } from '../../utils/importRegulatoryRules';
import {
  CORE_PRODUCT_MATRIX_KEYS,
  PRODUCT_LEVEL_CHECKLIST,
  SHIPPING_TIMELINE_STAGES,
  SIMPLE_DOC_STATUS_META,
  formatOverallShipmentStatus,
  formatShortDocLabel,
  getTimelineStageIndex,
  isClosedShipmentStatus,
  isShipmentLevelDocType,
  mapToSimpleDocStatus,
  matchesChecklistDefinition,
  type ChecklistDefinition,
  type SimpleDocStatus,
} from '../../utils/importDocumentChecklist';
import { NewPlannedContainerModal } from './NewPlannedContainerModal';
import {
  DocumentCellDrawer,
  type DocumentCellContext,
  type DrawerDocItem,
  type DrawerExtractionOption,
} from './DocumentCellDrawer';
import { ExtractionQueueDrawer } from './ExtractionQueueDrawer';
import { EmailComposerModal, type EmailComposerSeed } from './EmailComposerModal';
import { PendingReviewQueueDrawer } from './PendingReviewQueueDrawer';

interface ShipmentRow {
  id: string;
  shipment_number: string;
  status: string;
  transport_mode: string;
  origin_country: string | null;
  port_of_loading: string | null;
  port_of_discharge: string | null;
  shipping_line?: string | null;
  vessel_name: string | null;
  voyage_number: string | null;
  container_number?: string | null;
  seal_number?: string | null;
  bl_awb_number: string | null;
  etd: string | null;
  actual_departure?: string | null;
  eta: string | null;
  actual_arrival?: string | null;
  ski_status?: string | null;
  notes?: string | null;
}

interface ShipmentItemRow {
  id: string;
  shipment_id: string;
  product_id: string;
  product_source_id: string | null;
  shipped_qty: number | null;
  uom: string | null;
  products?: { product_name: string; product_code: string } | null;
  product_sources?: { supplier_name: string | null; grade: string | null } | null;
}

interface ShipmentRequirementRow {
  id: string;
  shipment_id: string;
  shipment_item_id: string | null;
  document_type: string;
  document_scope: string;
  effective_status: string;
  fulfillment_status: string;
  original_required?: boolean;
  approval_workflow?: 'standard' | 'draft_controlled';
  reviewer_role?: 'import_operations' | 'pharmacist' | 'admin';
  draft_approved_version_id?: string | null;
  approved_version_id?: string | null;
  correction_note?: string | null;
  verified_at?: string | null;
}

interface ReqLinkRow {
  requirement_id: string;
  universal_document_id: string;
  universal_document_version_id: string | null;
  link_role: string | null;
  linked_at: string | null;
}

interface ExternalUploadRow {
  id: string;
  shipment_id: string;
  requirement_id: string | null;
  storage_path: string;
  safe_filename: string;
  original_filename: string;
  quarantine_status: string;
  review_status: string;
  rejection_reason: string | null;
  inviter_name: string | null;
  inviter_email: string | null;
  created_at: string;
}

interface PendingActionRow {
  id: string;
  title: string;
  internal_owner_id: string | null;
  external_party_id: string | null;
  due_date: string | null;
  status: string;
}

interface CommunicationRow {
  id: string;
  sender_name: string | null;
  sender_email: string | null;
  recipient_emails?: string[] | null;
  cc_emails?: string[] | null;
  subject: string | null;
  body_text: string | null;
  event_at: string | null;
  gmail_message_id: string | null;
  gmail_thread_id: string | null;
  rfc_message_id?: string | null;
  direction: string | null;
}

interface CourierPackageRow {
  id: string;
  courier_name: string | null;
  tracking_number: string | null;
  dispatch_date: string | null;
  actual_delivery_date: string | null;
  status: string | null;
}

interface MessageAttachmentRow {
  id: string;
  gmail_message_id: string;
  gmail_thread_id: string;
  filename: string;
  mime_type: string | null;
  size_bytes: number | null;
  file_sha256: string | null;
  universal_document_id: string | null;
  universal_document_version_id: string | null;
  extraction_id: string | null;
  status: string;
  last_error: string | null;
}

interface LinkedPiDetail {
  id: string;
  invoice_number: string;
  invoice_date: string | null;
  total_ordered: number;
  total_received: number;
  batch_numbers: string[];
}

type DetailTab = 'documents' | 'emails' | 'shipping' | 'receiving';

function StatusIcon({ status, hasFile }: { status: SimpleDocStatus; hasFile?: boolean }) {
  if (status === 'approved') {
    return <CheckCircle2 className="w-4 h-4 text-emerald-600" aria-label="Available & Verified" />;
  }
  if (status === 'draft_approved') {
    return <CheckCircle2 className="w-4 h-4 text-sky-600" aria-label="Available & Draft approved" />;
  }
  // Availability is strictly separated from review: ANY linked file shows GREEN availability indicator
  if (hasFile && (status === 'awaiting_review' || status === 'draft')) {
    return (
      <span className="relative inline-flex items-center justify-center" title="File available (GREEN) — awaiting human review">
        <span className="w-4 h-4 rounded-full bg-emerald-500 text-white inline-flex items-center justify-center">
          <Clock className="w-2.5 h-2.5" />
        </span>
      </span>
    );
  }
  if (status === 'awaiting_review' || status === 'draft') {
    return <Clock className="w-4 h-4 text-amber-500" aria-label="Awaiting review" />;
  }
  if (status === 'rejected') {
    return <AlertCircle className="w-4 h-4 text-red-500" aria-label="Correction requested" />;
  }
  if (status === 'to_confirm') {
    return <HelpCircle className="w-4 h-4 text-gray-400" aria-label="Requirement to confirm" />;
  }
  return <span className="inline-block w-3 h-3 rounded-full bg-gray-300" aria-label="Missing" />;
}

export function ImportShipmentsPanel({
  canManageShipments,
}: {
  canManageShipments: boolean;
  profiles?: RegulatoryProfileLike[];
  rules?: RegulatoryRuleLike[];
}) {
  const { setCurrentPage } = useNavigation();

  const [shipments, setShipments] = useState<ShipmentRow[]>([]);
  const [listItems, setListItems] = useState<Record<string, string[]>>({});
  const [listDocStats, setListDocStats] = useState<Record<string, { approved: number; total: number; awaiting: number }>>({});
  const [listActionCounts, setListActionCounts] = useState<Record<string, number>>({});
  const [listResponsible, setListResponsible] = useState<Record<string, string>>({});
  const [listFilter, setListFilter] = useState<'active' | 'closed'>('active');
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [extractions, setExtractions] = useState<DrawerExtractionOption[]>([]);
  const [showExtractionQueue, setShowExtractionQueue] = useState(false);
  const [showReviewQueue, setShowReviewQueue] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);

  const [selected, setSelected] = useState<ShipmentRow | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('documents');
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [items, setItems] = useState<ShipmentItemRow[]>([]);
  const [requirements, setRequirements] = useState<ShipmentRequirementRow[]>([]);
  const [reqDocLinks, setReqDocLinks] = useState<ReqLinkRow[]>([]);
  const [docsById, setDocsById] = useState<Map<string, DrawerDocItem>>(new Map());
  const [versionsById, setVersionsById] = useState<Map<string, { id: string; document_id: string; version_number: number | null; storage_bucket: string | null; storage_path: string | null; original_file_name: string | null; created_at: string | null }>>(new Map());
  const [shipmentBankDocs, setShipmentBankDocs] = useState<DrawerDocItem[]>([]);
  const [externalUploads, setExternalUploads] = useState<ExternalUploadRow[]>([]);
  const [pendingActions, setPendingActions] = useState<PendingActionRow[]>([]);
  const [communications, setCommunications] = useState<CommunicationRow[]>([]);
  const [msgAttachments, setMsgAttachments] = useState<MessageAttachmentRow[]>([]);
  const [showFullMsgIds, setShowFullMsgIds] = useState<Record<string, boolean>>({});
  const [couriers, setCouriers] = useState<CourierPackageRow[]>([]);
  const [linkedPis, setLinkedPis] = useState<LinkedPiDetail[]>([]);
  const [piOptions, setPiOptions] = useState<Array<{ id: string; invoice_number: string }>>([]);
  const [linkPiSelection, setLinkPiSelection] = useState('');

  const [drawerContext, setDrawerContext] = useState<DocumentCellContext | null>(null);
  const [composerSeed, setComposerSeed] = useState<EmailComposerSeed | null>(null);
  const [docStatusFilter, setDocStatusFilter] = useState<'all' | 'missing' | 'draft' | 'received' | 'pending_review' | 'approved'>('all');
  const [expandedThreads, setExpandedThreads] = useState<Record<string, boolean>>({});
  const [previewDoc, setPreviewDoc] = useState<{ title: string; url: string; mime: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [shipForm, setShipForm] = useState({
    shipping_line: '',
    vessel_name: '',
    voyage_number: '',
    container_number: '',
    seal_number: '',
    bl_awb_number: '',
    port_of_loading: '',
    port_of_discharge: '',
    etd: '',
    actual_departure: '',
    eta: '',
    actual_arrival: '',
    status: 'pending_docs',
  });

  const loadExtractions = useCallback(async () => {
    const { data } = await supabase
      .from('import_attachment_extractions')
      .select('id, universal_document_id, universal_document_version_id, original_filename, detected_document_type, extraction_status, confidence, extracted_fields, reviewed_fields')
      .order('created_at', { ascending: false });
    setExtractions((data || []) as DrawerExtractionOption[]);
  }, []);

  const loadShipments = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const [shRes, itRes, rqRes, acRes, piRes] = await Promise.all([
        supabase.from('import_shipments').select('*').order('created_at', { ascending: false }),
        supabase.from('import_shipment_items').select('shipment_id, product_id, products(product_name), product_sources(supplier_name, grade)'),
        supabase.from('import_shipment_requirements').select('shipment_id, fulfillment_status, effective_status'),
        supabase.from('import_pending_actions').select('shipment_id, status, title'),
        supabase.from('purchase_invoices').select('id, invoice_number').order('invoice_date', { ascending: false }).limit(50),
      ]);
      if (shRes.error) throw shRes.error;
      setPiOptions((piRes.data || []) as Array<{ id: string; invoice_number: string }>);

      const rawListItems = (itRes.data || []) as Array<{
        shipment_id: string;
        product_id?: string | null;
        products?: { product_name?: string } | Array<{ product_name?: string }> | null;
        product_sources?: { supplier_name?: string | null; grade?: string | null } | Array<{ supplier_name?: string | null; grade?: string | null }> | null;
      }>;

      const labelFallbackByProd = new Map<string, { product_name: string; product_code: string }>();
      const needsListFallback = rawListItems.some((r) => {
        const prod = Array.isArray(r.products) ? r.products[0] : r.products;
        return Boolean(r.product_id && !prod?.product_name);
      });
      if (needsListFallback) {
        const lblRes = await supabase.rpc('get_import_shipment_product_labels', { p_shipment_id: null });
        if (!lblRes.error && Array.isArray(lblRes.data)) {
          for (const row of lblRes.data as Array<{ product_id: string; product_name: string; product_code: string }>) {
            if (row.product_id && row.product_name) {
              labelFallbackByProd.set(row.product_id, {
                product_name: row.product_name,
                product_code: row.product_code || '',
              });
            }
          }
        }
      }
      setShipments((shRes.data || []) as ShipmentRow[]);

      const itemMap: Record<string, string[]> = {};
      for (const r of rawListItems) {
        const prod = Array.isArray(r.products) ? r.products[0] : r.products;
        const src = Array.isArray(r.product_sources) ? r.product_sources[0] : r.product_sources;
        const resolvedName = prod?.product_name || (r.product_id ? labelFallbackByProd.get(r.product_id)?.product_name : undefined);
        if (resolvedName) {
          const shortMfg = src?.supplier_name ? src.supplier_name.split(' ')[0] : '';
          const label = shortMfg ? `${resolvedName} · ${shortMfg}` : resolvedName;
          itemMap[r.shipment_id] = itemMap[r.shipment_id] || [];
          if (!itemMap[r.shipment_id].includes(label)) itemMap[r.shipment_id].push(label);
        }
      }
      setListItems(itemMap);

      const stats: Record<string, { approved: number; total: number; awaiting: number }> = {};
      for (const r of (rqRes.data || []) as Array<{ shipment_id: string; fulfillment_status: string; effective_status: string }>) {
        if (r.effective_status === 'not_applicable') continue;
        const s = stats[r.shipment_id] || { approved: 0, total: 0, awaiting: 0 };
        s.total += 1;
        if (r.fulfillment_status === 'verified') s.approved += 1;
        else if (r.fulfillment_status === 'received') s.awaiting += 1;
        stats[r.shipment_id] = s;
      }
      setListDocStats(stats);

      const actMap: Record<string, number> = {};
      const respMap: Record<string, string> = {};
      for (const a of (acRes.data || []) as Array<{ shipment_id: string; status: string; title: string }>) {
        if (['open', 'pending', 'overdue', 'awaiting_partner'].includes((a.status || '').toLowerCase())) {
          actMap[a.shipment_id] = (actMap[a.shipment_id] || 0) + 1;
          if (!respMap[a.shipment_id]) {
            const ownerMatch = a.title.match(/\(Owner:\s*([^—)]+)/i);
            if (ownerMatch) respMap[a.shipment_id] = ownerMatch[1].trim();
          }
        }
      }
      setListActionCounts(actMap);
      setListResponsible(respMap);
      await loadExtractions();
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e);
      setListError(msg || 'Unable to load shipments.');
    } finally {
      setLoading(false);
    }
  }, [loadExtractions]);

  useEffect(() => {
    void loadShipments();
  }, [loadShipments]);

  const loadDetailSeqRef = useRef(0);

  const loadDetail = useCallback(async (shipment: ShipmentRow) => {
    const seq = ++loadDetailSeqRef.current;
    setSelected(shipment);
    setLoadingDetail(true);
    // Immediately clear previous shipment workspace so stale matrix rows never flash under the new header
    setItems([]);
    setRequirements([]);
    setReqDocLinks([]);
    setDocsById(new Map());
    setVersionsById(new Map());
    setShipmentBankDocs([]);
    setExternalUploads([]);
    setPendingActions([]);
    setCommunications([]);
    setCouriers([]);
    setMsgAttachments([]);
    setLinkedPis([]);
    setDrawerContext(null);
    setShipForm({
      shipping_line: shipment.shipping_line || '',
      vessel_name: shipment.vessel_name || '',
      voyage_number: shipment.voyage_number || '',
      container_number: shipment.container_number || '',
      seal_number: shipment.seal_number || '',
      bl_awb_number: shipment.bl_awb_number || '',
      port_of_loading: shipment.port_of_loading || '',
      port_of_discharge: shipment.port_of_discharge || '',
      etd: shipment.etd ? shipment.etd.slice(0, 10) : '',
      actual_departure: shipment.actual_departure ? shipment.actual_departure.slice(0, 10) : '',
      eta: shipment.eta ? shipment.eta.slice(0, 10) : '',
      actual_arrival: shipment.actual_arrival ? shipment.actual_arrival.slice(0, 10) : '',
      status: shipment.status || 'pending_docs',
    });

    try {
      const [itRes, rqRes, extRes, actRes, commRes, piLinkRes, courierRes, attRes] = await Promise.all([
        supabase
          .from('import_shipment_items')
          .select('*, products(product_name, product_code), product_sources(supplier_name, grade)')
          .eq('shipment_id', shipment.id),
        supabase
          .from('import_shipment_requirements')
          .select('*')
          .eq('shipment_id', shipment.id)
          .order('document_type'),
        supabase
          .from('import_external_uploads')
          .select('*, import_external_invitations(participant_name, participant_email)')
          .eq('shipment_id', shipment.id)
          .order('created_at', { ascending: false }),
        supabase
          .from('import_pending_actions')
          .select('id, title, internal_owner_id, external_party_id, due_date, status')
          .eq('shipment_id', shipment.id)
          .order('due_date', { ascending: true }),
        supabase
          .from('import_shipment_communications')
          .select('id, sender_name, sender_email, recipient_emails, cc_emails, subject, body_text, event_at, gmail_message_id, gmail_thread_id, rfc_message_id, direction')
          .eq('shipment_id', shipment.id)
          .order('event_at', { ascending: false })
          .limit(100),
        supabase
          .from('import_shipment_invoices')
          .select('purchase_invoice_id')
          .eq('shipment_id', shipment.id),
        supabase
          .from('import_courier_packages')
          .select('id, courier_name, tracking_number, dispatch_date, actual_delivery_date, status')
          .eq('shipment_id', shipment.id)
          .order('created_at', { ascending: false }),
        supabase
          .from('import_gmail_message_attachments')
          .select('id, gmail_message_id, gmail_thread_id, filename, mime_type, size_bytes, file_sha256, universal_document_id, universal_document_version_id, extraction_id, status, last_error')
          .eq('shipment_id', shipment.id)
          .order('created_at', { ascending: true }),
      ]);

      if (seq !== loadDetailSeqRef.current) return;
      const loadedReqs = (rqRes.data || []) as ShipmentRequirementRow[];
      let loadedItems = (itRes.data || []) as ShipmentItemRow[];
      if (loadedItems.some((it) => Boolean(it.product_id && !it.products?.product_name))) {
        const lblRes = await supabase.rpc('get_import_shipment_product_labels', {
          p_shipment_id: shipment.id,
        });
        if (!lblRes.error && Array.isArray(lblRes.data)) {
          const byId = new Map<string, { product_name: string; product_code: string }>();
          for (const row of lblRes.data as Array<{ product_id: string; product_name: string; product_code: string }>) {
            if (row.product_id && row.product_name) {
              byId.set(row.product_id, {
                product_name: row.product_name,
                product_code: row.product_code || '',
              });
            }
          }
          loadedItems = loadedItems.map((it) => {
            if (it.products?.product_name || !it.product_id) return it;
            const label = byId.get(it.product_id);
            return label ? { ...it, products: label } : it;
          });
        }
      }
      if (seq !== loadDetailSeqRef.current) return;
      setItems(loadedItems);
      setRequirements(loadedReqs);
      setPendingActions((actRes.data || []) as PendingActionRow[]);
      setCommunications((commRes.data || []) as CommunicationRow[]);
      setCouriers((courierRes.data || []) as CourierPackageRow[]);
      setMsgAttachments((attRes.data || []) as MessageAttachmentRow[]);

      setExternalUploads(
        ((extRes.data || []) as Array<Record<string, unknown>>).map((u) => {
          const inv = (Array.isArray(u.import_external_invitations) ? u.import_external_invitations[0] : u.import_external_invitations) as { participant_name?: string; participant_email?: string } | null;
          return {
            id: String(u.id),
            shipment_id: String(u.shipment_id),
            requirement_id: u.requirement_id ? String(u.requirement_id) : null,
            storage_path: String(u.storage_path || ''),
            safe_filename: String(u.safe_filename || ''),
            original_filename: String(u.original_filename || ''),
            quarantine_status: String(u.quarantine_status || 'pending_scan'),
            review_status: String(u.review_status || 'pending_review'),
            rejection_reason: u.rejection_reason ? String(u.rejection_reason) : null,
            inviter_name: inv?.participant_name || 'India Partner',
            inviter_email: inv?.participant_email || null,
            created_at: String(u.created_at || ''),
          };
        })
      );

      // Load real document links from BOTH import_requirement_document_links AND universal_document_links
      const reqIds = loadedReqs.map((r) => r.id);
      const [reqLinkRes, uniLinkRes] = await Promise.all([
        reqIds.length > 0
          ? supabase
              .from('import_requirement_document_links')
              .select('requirement_id, universal_document_id, universal_document_version_id, link_role, linked_at')
              .in('requirement_id', reqIds)
          : Promise.resolve({ data: [] as ReqLinkRow[] }),
        supabase
          .from('universal_document_links')
          .select('document_id, document_version_id')
          .eq('entity_type', 'import_shipment')
          .eq('entity_id', shipment.id),
      ]);

      const rLinks = (reqLinkRes.data || []) as ReqLinkRow[];
      setReqDocLinks(rLinks);

      const allDocIds = [
        ...new Set([
          ...rLinks.map((l) => l.universal_document_id),
          ...((uniLinkRes.data || []) as Array<{ document_id: string }>).map((l) => l.document_id),
        ]),
      ].filter(Boolean);

      const newDocsMap = new Map<string, DrawerDocItem>();
      const newVersionsMap = new Map<string, { id: string; document_id: string; version_number: number | null; storage_bucket: string | null; storage_path: string | null; original_file_name: string | null; created_at: string | null }>();
      const bankDocsList: DrawerDocItem[] = [];
      if (allDocIds.length > 0) {
        const [dRes, vRes] = await Promise.all([
          supabase.from('universal_documents').select('id, title, document_type, source_module, current_version_id, created_at').in('id', allDocIds),
          supabase.from('universal_document_versions').select('id, document_id, version_number, storage_bucket, storage_path, original_file_name, created_at').in('document_id', allDocIds),
        ]);
        const allVersions = (vRes.data || []) as Array<{ id: string; document_id: string; version_number: number | null; storage_bucket: string | null; storage_path: string | null; original_file_name: string | null; created_at: string | null }>;
        for (const v of allVersions) newVersionsMap.set(v.id, v);
        for (const d of (dRes.data || []) as Array<{ id: string; title: string; document_type: string; source_module: string | null; current_version_id: string | null; created_at: string | null }>) {
          const versions = allVersions
            .filter((v) => v.document_id === d.id)
            .sort((a, b) => Number(b.version_number || 0) - Number(a.version_number || 0));
          const latest = versions.find((v) => v.id === d.current_version_id) || versions[0] || null;
          const entry: DrawerDocItem = {
            document_id: d.id,
            version_id: latest?.id || null,
            version_number: latest?.version_number || null,
            title: d.title,
            document_type: d.document_type,
            source_module: d.source_module,
            storage_bucket: latest?.storage_bucket || 'documents',
            storage_path: latest?.storage_path || null,
            original_file_name: latest?.original_file_name || null,
            created_at: latest?.created_at || d.created_at || null,
          };
          newDocsMap.set(d.id, entry);
          bankDocsList.push(entry);
        }
      }
      if (seq !== loadDetailSeqRef.current) return;
      setDocsById(newDocsMap);
      setVersionsById(newVersionsMap);
      setShipmentBankDocs(bankDocsList);

      const piIds = [...new Set(((piLinkRes.data || []) as Array<{ purchase_invoice_id: string }>).map((p) => p.purchase_invoice_id))];
      if (piIds.length > 0) {
        const [piInfoRes, piItemRes, piAllocRes] = await Promise.all([
          supabase.from('purchase_invoices').select('id, invoice_number, invoice_date').in('id', piIds),
          supabase.from('purchase_invoice_items').select('id, invoice_id, quantity, batches(batch_number)').in('invoice_id', piIds),
          supabase.from('purchase_invoice_receiving_allocations').select('purchase_invoice_item_id, received_quantity').in('purchase_invoice_id', piIds),
        ]);
        const allocByItem = new Map<string, number>();
        for (const a of (piAllocRes.data || []) as Array<{ purchase_invoice_item_id: string; received_quantity: number }>) {
          allocByItem.set(a.purchase_invoice_item_id, (allocByItem.get(a.purchase_invoice_item_id) || 0) + Number(a.received_quantity || 0));
        }
        setLinkedPis(
          ((piInfoRes.data || []) as Array<{ id: string; invoice_number: string; invoice_date: string | null }>).map((pi) => {
            const pItems = ((piItemRes.data || []) as Array<{ id: string; invoice_id: string; quantity: number; batches?: { batch_number?: string } | Array<{ batch_number?: string }> | null }>).filter((x) => x.invoice_id === pi.id);
            const ordered = pItems.reduce((s, x) => s + Number(x.quantity || 0), 0);
            const received = pItems.reduce((s, x) => s + (allocByItem.get(x.id) || 0), 0);
            const bNums = pItems.map((x) => (Array.isArray(x.batches) ? x.batches[0]?.batch_number : x.batches?.batch_number)).filter(Boolean) as string[];
            return { id: pi.id, invoice_number: pi.invoice_number, invoice_date: pi.invoice_date, total_ordered: ordered, total_received: received, batch_numbers: [...new Set(bNums)] };
          })
        );
      } else {
        setLinkedPis([]);
      }
      await loadExtractions();
    } finally {
      if (seq === loadDetailSeqRef.current) {
        setLoadingDetail(false);
      }
    }
  }, [loadExtractions]);

  const refreshSelected = useCallback(async () => {
    if (!selected) return;
    await Promise.all([loadShipments(), loadDetail(selected)]);
  }, [selected, loadShipments, loadDetail]);

  // Secure preview via existing ERP signedUrlCache.ts (handles hash-based paths,
  // PDF magic-byte sniffing, active markup blocking & Safari blob URL rules).
  const handleOpenPreview = async (bucket: string, path: string, title: string) => {
    const resolvedUrl = await getSignedUrlCached(bucket, path, 600, { originalFilename: title });
    if (!resolvedUrl) {
      showToast({ type: 'error', title: 'Preview unavailable', message: 'Could not securely load this stored file version.' });
      return;
    }
    const lower = title.toLowerCase();
    const mime = lower.endsWith('.png')
      ? 'image/png'
      : (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp'))
        ? 'image/jpeg'
        : lower.endsWith('.pdf')
          ? 'application/pdf'
          : 'application/octet-stream';
    setPreviewDoc({ title, url: resolvedUrl, mime });
  };

  const handlePreviewDocId = async (universalDocId: string, filename: string, versionId?: string | null) => {
    const q = versionId
      ? supabase.from('universal_document_versions').select('storage_bucket, storage_path').eq('id', versionId).maybeSingle()
      : supabase.from('universal_document_versions').select('storage_bucket, storage_path').eq('document_id', universalDocId).order('version_number', { ascending: false }).limit(1).maybeSingle();
    const { data: v } = await q;
    if (!v?.storage_path) {
      showToast({ type: 'info', title: 'No file', message: 'No stored file found for this document version.' });
      return;
    }
    await handleOpenPreview(v.storage_bucket || 'documents', v.storage_path, filename);
  };

  const handleDownload = async (bucket: string, path: string, filename: string) => {
    const resolvedUrl = await getSignedUrlCached(bucket, path, 300, { download: filename, originalFilename: filename });
    if (!resolvedUrl) {
      showToast({ type: 'error', title: 'Download failed', message: 'Could not fetch this file from private storage.' });
      return;
    }
    const a = document.createElement('a');
    a.href = resolvedUrl;
    a.download = filename;
    if (!resolvedUrl.startsWith('blob:')) a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleCopyIndiaLink = async (regenerate = false) => {
    if (!selected) return;
    setBusyKey(regenerate ? 'regen-link' : 'copy-link');
    try {
      const { data, error } = await supabase.rpc('generate_direct_india_link_token', {
        p_shipment_id: selected.id,
        p_expires_days: 90,
        p_regenerate: regenerate,
      });
      if (error || !data?.token) {
        showToast({ type: 'error', title: 'Direct link unavailable', message: error?.message || 'Unable to generate link.' });
        return;
      }
      const url = `${window.location.origin}/import-partner-portal?token=${data.token}`;
      await navigator.clipboard.writeText(url).catch(() => {});
      showToast({
        type: 'success',
        title: regenerate ? 'New India Link Copied' : 'India Link Copied',
        message: 'Opens this shipment directly with no login or OTP.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleSyncEmails = async () => {
    if (!canManageShipments) return;
    setBusyKey('sync-email');
    try {
      const { data, error } = await supabase.functions.invoke('import-gmail-sync-worker', {
        body: { mailboxEmail: 'kunal@avira.co.id', mode: 'incremental', dryRun: false, maxMessagesPerRun: 15 },
      });
      if (error) throw error;
      if (data?.error) throw new Error(String(data.error));
      if (data?.skipped) {
        showToast({ type: 'info', title: 'Sync skipped', message: String(data.reason || 'disabled') });
        return;
      }
      if (data?.dryRun) {
        showToast({ type: 'error', title: 'Sync ran in dry-run', message: 'No records were persisted. Redeploy import-gmail-sync-worker.' });
        return;
      }
      if (Array.isArray(data?.writeErrors) && data.writeErrors.length > 0) {
        showToast({
          type: 'error',
          title: `Partial sync (${data.writeErrors.length} error(s))`,
          message: String(data.writeErrors[0]),
        });
        await refreshSelected();
        return;
      }
      const rem = Number(data?.remainingInThreads || 0);
      showToast({
        type: 'success',
        title: 'Gmail Sync Completed',
        message: `Processed ${data?.processedInRun ?? 0} message(s)${rem > 0 ? ` · ${rem} remaining (click Sync again)` : ''}`,
      });
      await refreshSelected();
    } catch (e) {
      showToast({ type: 'error', title: 'Sync failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenRequestDocsComposer = () => {
    if (!selected) return;
    const missing = requirements.filter((r) => r.fulfillment_status === 'pending' || r.fulfillment_status === 'requested' || r.fulfillment_status === 'rejected');
    const latestComm = communications[0];
    const seedRecipients = latestComm?.sender_email && latestComm.sender_email.toLowerCase() !== 'kunal@avira.co.id'
      ? [latestComm.sender_email]
      : (latestComm?.recipient_emails || []).filter((e) => e.toLowerCase() !== 'kunal@avira.co.id');
    const bodyText = [
      'Dear Team,',
      '',
      `Please share the following pending documents for ${selected.shipment_number}:`,
      ...(missing.length > 0 ? missing.map((m) => `- ${m.document_type} (${m.fulfillment_status})`) : ['- All currently listed requirements have files.']),
      '',
      'Best regards,',
      'PT Shubham Anzen Pharma Jaya',
    ].join('\n');
    setComposerSeed({
      shipmentId: selected.id,
      shipmentNumber: selected.shipment_number,
      mode: 'request_docs',
      to: seedRecipients,
      cc: (latestComm?.cc_emails || []).filter((e) => e.toLowerCase() !== 'kunal@avira.co.id'),
      subject: `Pending Documents — ${selected.shipment_number}`,
      bodyText,
      gmailThreadId: latestComm?.gmail_thread_id || null,
      inReplyTo: latestComm?.rfc_message_id || null,
      referencesHeader: latestComm?.rfc_message_id || null,
    });
  };

  const handleOpenReplyComposer = (thread: { threadId: string; subject: string; messages: CommunicationRow[] }) => {
    if (!selected) return;
    const latest = thread.messages[0];
    const replyTo = latest?.sender_email && latest.sender_email.toLowerCase() !== 'kunal@avira.co.id'
      ? [latest.sender_email]
      : (latest?.recipient_emails || []).filter((e) => e.toLowerCase() !== 'kunal@avira.co.id');
    const subj = /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
    setComposerSeed({
      shipmentId: selected.id,
      shipmentNumber: selected.shipment_number,
      mode: 'reply',
      to: replyTo,
      cc: (latest?.cc_emails || []).filter((e) => e.toLowerCase() !== 'kunal@avira.co.id'),
      subject: subj,
      bodyText: '',
      gmailThreadId: latest?.gmail_thread_id || null,
      inReplyTo: latest?.rfc_message_id || null,
      referencesHeader: thread.messages.map((m) => m.rfc_message_id).filter(Boolean).join(' ') || null,
    });
  };

  const handleSaveShipping = async () => {
    if (!selected) return;
    setBusyKey('save-shipping');
    try {
      const { data, error } = await supabase
        .from('import_shipments')
        .update({
          shipping_line: shipForm.shipping_line.trim() || null,
          vessel_name: shipForm.vessel_name.trim() || null,
          voyage_number: shipForm.voyage_number.trim() || null,
          container_number: shipForm.container_number.trim() || null,
          seal_number: shipForm.seal_number.trim() || null,
          bl_awb_number: shipForm.bl_awb_number.trim() || null,
          port_of_loading: shipForm.port_of_loading.trim() || null,
          port_of_discharge: shipForm.port_of_discharge.trim() || null,
          etd: shipForm.etd || null,
          actual_departure: shipForm.actual_departure || null,
          eta: shipForm.eta || null,
          actual_arrival: shipForm.actual_arrival || null,
          status: shipForm.status,
        })
        .eq('id', selected.id)
        .select('*')
        .single();
      if (error) throw error;
      showToast({ type: 'success', title: 'Saved', message: 'Shipping details updated.' });
      await Promise.all([loadShipments(), loadDetail(data as ShipmentRow)]);
    } catch (e) {
      showToast({ type: 'error', title: 'Save failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleLinkPi = async () => {
    if (!selected || !linkPiSelection) return;
    setBusyKey('link-pi');
    try {
      const { error } = await supabase.from('import_shipment_invoices').insert({
        shipment_id: selected.id,
        purchase_invoice_id: linkPiSelection,
      });
      if (error) throw error;
      setLinkPiSelection('');
      await loadDetail(selected);
    } catch (e) {
      showToast({ type: 'error', title: 'Link failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleExternalUploadReview = async (uploadId: string, action: 'accept' | 'reject') => {
    setBusyKey(`ext-${uploadId}`);
    try {
      if (action === 'accept') {
        const { error } = await supabase.rpc('accept_external_shipment_upload', { p_upload_id: uploadId });
        if (error) throw error;
        showToast({ type: 'success', title: 'Accepted', message: 'Moved to Document Bank (awaiting approval).' });
      } else {
        const { error } = await supabase.rpc('reject_external_shipment_upload', {
          p_upload_id: uploadId,
          p_reason: 'Rejected during Avira review — please upload replacement.',
        });
        if (error) throw error;
        showToast({ type: 'success', title: 'Rejected', message: 'Partner can upload a replacement.' });
      }
      await refreshSelected();
    } catch (e) {
      showToast({ type: 'error', title: 'Action failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
  };

  // Helper: resolve linked docs & status for a real requirement row
  const buildReqContext = useCallback(
    (req: ShipmentRequirementRow | null, fallbackDocType: string, scopeLabel: string, productId: string | null, productSourceId: string | null): DocumentCellContext => {
      const links = req ? reqDocLinks.filter((l) => l.requirement_id === req.id) : [];
      const linkedDocs: DrawerDocItem[] = links.flatMap((l) => {
        const d = docsById.get(l.universal_document_id);
        if (!d) return [];
        // Always resolve the EXACT pinned version referenced by import_requirement_document_links
        const exactVer = l.universal_document_version_id ? versionsById.get(l.universal_document_version_id) : null;
        return [{
          ...d,
          version_id: exactVer?.id || l.universal_document_version_id || d.version_id,
          version_number: exactVer ? exactVer.version_number : d.version_number,
          storage_bucket: exactVer?.storage_bucket || d.storage_bucket,
          storage_path: exactVer?.storage_path || d.storage_path,
          original_file_name: exactVer?.original_file_name || d.original_file_name,
          created_at: exactVer?.created_at || d.created_at,
          link_role: l.link_role,
        }];
      });
      const extPending = req ? externalUploads.some((u) => u.requirement_id === req.id && u.review_status === 'pending_review') : false;
      const extRejected = req ? externalUploads.some((u) => u.requirement_id === req.id && u.review_status === 'rejected') : false;
      const statusKey = mapToSimpleDocStatus({
        hasRequirement: Boolean(req),
        fulfillmentStatus: req?.fulfillment_status,
        effectiveStatus: req?.effective_status,
        hasFile: linkedDocs.length > 0,
        hasPendingExternalUpload: extPending,
        hasRejectedExternalUpload: extRejected,
        hasDraftApprovedVersion: Boolean(req?.draft_approved_version_id),
        documentTitle: linkedDocs[0]?.title,
      });
      return {
        title: formatShortDocLabel(req?.document_type || fallbackDocType),
        scopeLabel,
        docType: req?.document_type || fallbackDocType,
        requirementId: req?.id || null,
        productId,
        productSourceId,
        approvalWorkflow: req?.approval_workflow || 'standard',
        originalRequired: Boolean(req?.original_required),
        reviewerRole: req?.reviewer_role || 'import_operations',
        fulfillmentStatus: req?.fulfillment_status || null,
        effectiveStatus: req?.effective_status || null,
        correctionNote: req?.correction_note || null,
        draftApprovedVersionId: req?.draft_approved_version_id || null,
        approvedVersionId: req?.approved_version_id || null,
        statusKey,
        linkedDocs,
      };
    },
    [reqDocLinks, docsById, versionsById, externalUploads]
  );

  // Derived shipment-level cards (STRICTLY real DB requirements only!)
  const shipmentDocCards = useMemo(
    () =>
      requirements
        .filter((r) => isShipmentLevelDocType(r.document_type) && !r.shipment_item_id)
        .map((r) => buildReqContext(r, r.document_type, 'Shipment-level', null, null)),
    [requirements, buildReqContext]
  );

  // Derived product-level matrix columns (core 5 + any extra real product reqs)
  const matrixColumns = useMemo<ChecklistDefinition[]>(() => {
    const core = PRODUCT_LEVEL_CHECKLIST.filter((d) =>
      (CORE_PRODUCT_MATRIX_KEYS as readonly string[]).includes(d.key)
    );
    const extras = PRODUCT_LEVEL_CHECKLIST.filter(
      (d) =>
        !(CORE_PRODUCT_MATRIX_KEYS as readonly string[]).includes(d.key) &&
        requirements.some((r) => matchesChecklistDefinition(r.document_type, d))
    );
    return [...core, ...extras];
  }, [requirements]);

  // Grouped Gmail threads
  const emailThreads = useMemo(() => {
    const map = new Map<string, CommunicationRow[]>();
    for (const c of communications) {
      const tid = c.gmail_thread_id || c.subject || c.id;
      const arr = map.get(tid) || [];
      arr.push(c);
      map.set(tid, arr);
    }
    return [...map.entries()].map(([threadId, msgs]) => ({
      threadId,
      subject: msgs[0]?.subject || '(No subject)',
      latestAt: msgs[0]?.event_at || '',
      messages: msgs,
    }));
  }, [communications]);

  const pendingExtractionsCount = useMemo(
    () => extractions.filter((e) => e.extraction_status === 'pending_review').length,
    [extractions]
  );

  const visibleShipments = useMemo(
    () => shipments.filter((s) => (listFilter === 'closed' ? isClosedShipmentStatus(s.status) : !isClosedShipmentStatus(s.status))),
    [shipments, listFilter]
  );

  const activeCount = shipments.filter((s) => !isClosedShipmentStatus(s.status)).length;
  const closedCount = shipments.filter((s) => isClosedShipmentStatus(s.status)).length;
  const overviewStats = useMemo(() => {
    let pendingDocs = 0;
    let awaitingReview = 0;
    let inTransit = 0;
    let bookingPending = 0;
    for (const s of shipments) {
      if (isClosedShipmentStatus(s.status)) continue;
      const st = listDocStats[s.id];
      if (st) {
        pendingDocs += Math.max(0, st.total - st.approved - st.awaiting);
        awaitingReview += st.awaiting;
      }
      const norm = (s.status || '').toLowerCase();
      if (norm === 'in_transit') inTransit += 1;
      if (norm === 'pending_docs' || norm === 'draft') bookingPending += 1;
    }
    return { total: shipments.length, active: activeCount, pendingDocs, awaitingReview, inTransit, bookingPending, closed: closedCount };
  }, [shipments, listDocStats, activeCount, closedCount]);

  // ===========================================================================
  // MAIN COMPACT SHIPMENT LIST
  // ===========================================================================
  if (!selected) {
    return (
      <div className="space-y-3">
        {/* Live Control Tower Overview KPIs (Screen 1) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
          {[
            { label: 'Total imports', val: overviewStats.total, cls: 'text-gray-900' },
            { label: 'Active', val: overviewStats.active, cls: 'text-blue-700' },
            { label: 'Pending docs', val: overviewStats.pendingDocs, cls: 'text-amber-700' },
            { label: 'Awaiting review', val: overviewStats.awaitingReview, cls: 'text-amber-700' },
            { label: 'Booking pending', val: overviewStats.bookingPending, cls: 'text-slate-700' },
            { label: 'In transit', val: overviewStats.inTransit, cls: 'text-emerald-700' },
            { label: 'Closed', val: overviewStats.closed, cls: 'text-gray-500' },
          ].map((k) => (
            <div key={k.label} className="bg-white border border-gray-200 rounded-lg px-3 py-2">
              <div className="text-[10px] text-gray-500 truncate">{k.label}</div>
              <div className={`text-lg font-bold tabular-nums leading-tight ${k.cls}`}>{k.val}</div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setListFilter('active')}
              className={`px-3 py-1 rounded-full text-xs font-medium border transition ${
                listFilter === 'active'
                  ? 'bg-gray-900 text-white border-gray-900'
                  : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
              }`}
            >
              Active ({activeCount})
            </button>
            <button
              type="button"
              onClick={() => setListFilter('closed')}
              className={`px-3 py-1 rounded-full text-xs font-medium border transition ${
                listFilter === 'closed'
                  ? 'bg-gray-900 text-white border-gray-900'
                  : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
              }`}
            >
              Closed ({closedCount})
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowReviewQueue(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-emerald-200 bg-emerald-50 text-emerald-800 rounded-lg font-medium hover:bg-emerald-100"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Pending My Review ({overviewStats.awaitingReview})
            </button>
            <button
              type="button"
              onClick={() => setShowExtractionQueue(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-amber-200 bg-amber-50 text-amber-800 rounded-lg font-medium hover:bg-amber-100"
            >
              <Mail className="w-3.5 h-3.5" /> Email Attachments ({pendingExtractionsCount})
            </button>
            <button
              type="button"
              onClick={() => void loadShipments()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-gray-200 rounded-lg bg-white hover:bg-gray-50"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
            {canManageShipments && (
              <button
                type="button"
                onClick={() => setShowCreateModal(true)}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700"
              >
                <Plus className="w-3.5 h-3.5" /> Create New Import
              </button>
            )}
          </div>
        </div>

        {listError && <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{listError}</div>}

        <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 border-b border-gray-200 text-gray-500">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">Container</th>
                  <th className="px-3 py-2.5 text-left font-medium">Products & Manufacturers</th>
                  <th className="px-3 py-2.5 text-left font-medium">Docs</th>
                  <th className="px-3 py-2.5 text-left font-medium">Pending actions</th>
                  <th className="px-3 py-2.5 text-left font-medium">Responsible</th>
                  <th className="px-3 py-2.5 text-left font-medium">ETD / ETA</th>
                  <th className="px-4 py-2.5 text-left font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {loading ? (
                  <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">Loading containers…</td></tr>
                ) : visibleShipments.length === 0 ? (
                  <tr><td colSpan={7} className="px-4 py-10 text-center text-gray-400">No {listFilter} containers found.</td></tr>
                ) : visibleShipments.map((s) => {
                  const st = listDocStats[s.id] || { approved: 0, total: 0, awaiting: 0 };
                  const badge = formatOverallShipmentStatus(s.status);
                  const prodList = listItems[s.id] || [];
                  return (
                    <tr
                      key={s.id}
                      onClick={() => { setDetailTab('documents'); void loadDetail(s); }}
                      className="cursor-pointer hover:bg-blue-50/40 transition"
                    >
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-mono font-semibold text-blue-700">{s.shipment_number}</div>
                        <div className="text-[11px] text-gray-400">{s.origin_country || '—'} → {s.port_of_discharge || 'Jakarta'}</div>
                      </td>
                      <td className="px-3 py-3 text-gray-800 max-w-xs">
                        {prodList.length > 0 ? prodList.join(', ') : <span className="text-gray-400">No items mapped</span>}
                      </td>
                      <td className="px-3 py-2.5 tabular-nums whitespace-nowrap">
                        {(() => {
                          const receivedCount = Math.min(st.total, st.approved + st.awaiting);
                          const missingCount = Math.max(0, st.total - receivedCount);
                          return (
                            <div className="flex flex-col leading-tight">
                              <span className="text-[11px] font-medium text-gray-900">
                                Received <span className={receivedCount === st.total && st.total > 0 ? 'text-emerald-700 font-semibold' : 'text-blue-700 font-semibold'}>{receivedCount}/{st.total}</span>
                              </span>
                              <span className="text-[10px] text-gray-500 mt-0.5">
                                Approved <span className={st.total > 0 && st.approved === st.total ? 'text-emerald-700 font-semibold' : 'text-gray-700'}>{st.approved}/{st.total}</span>
                                {missingCount > 0 && (
                                  <span className="ml-1.5 text-amber-700 font-medium">· Missing {missingCount}</span>
                                )}
                              </span>
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-3 py-3 tabular-nums text-gray-800 font-medium">{listActionCounts[s.id] || 0}</td>
                      <td className="px-3 py-3 text-gray-600">{listResponsible[s.id] || '—'}</td>
                      <td className="px-3 py-3 text-gray-600 tabular-nums whitespace-nowrap">
                        <div>{s.etd ? s.etd.slice(0, 10) : 'TBA'}</div>
                        <div className="text-[10px] text-gray-400">{s.eta ? `ETA ${s.eta.slice(0, 10)}` : 'ETA TBA'}</div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-full border text-[11px] font-medium ${badge.className}`}>{badge.label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <NewPlannedContainerModal
          open={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onCreated={() => { void loadShipments(); }}
        />

        <ExtractionQueueDrawer
          open={showExtractionQueue}
          onClose={() => setShowExtractionQueue(false)}
          extractions={extractions}
          canManage={canManageShipments}
          onPreviewDocId={(docId, name) => void handlePreviewDocId(docId, name)}
          onRefresh={loadShipments}
        />

        <PendingReviewQueueDrawer
          open={showReviewQueue}
          onClose={() => setShowReviewQueue(false)}
          canManage={canManageShipments}
          onPreview={(b, p, t) => void handleOpenPreview(b, p, t)}
          onApproved={loadShipments}
        />

        {previewDoc && (
          <div className="fixed inset-0 z-[60] bg-black/50 flex items-center justify-center p-4">
            <div className="bg-white rounded-xl border border-gray-200 shadow-xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden">
              <div className="px-4 py-2.5 border-b border-gray-200 flex items-center justify-between text-xs">
                <span className="font-semibold text-gray-900 truncate">{previewDoc.title}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openDocumentUrlSafely(previewDoc.url, previewDoc.title)}
                    className="text-blue-600 hover:underline inline-flex items-center gap-1"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> Open in tab
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const a = document.createElement('a');
                      a.href = previewDoc.url;
                      a.download = previewDoc.title;
                      a.click();
                    }}
                    className="text-gray-600 hover:underline"
                  >
                    Download
                  </button>
                  <button type="button" onClick={() => setPreviewDoc(null)}><X className="w-4 h-4 text-gray-500" /></button>
                </div>
              </div>
              <div className="flex-1 bg-gray-100">
                {previewDoc.mime.startsWith('image/') ? (
                  <img src={previewDoc.url} alt={previewDoc.title} className="w-full h-full object-contain" />
                ) : previewDoc.mime === 'application/pdf' ? (
                  <object data={previewDoc.url} type="application/pdf" className="w-full h-full">
                    <iframe src={previewDoc.url} title={previewDoc.title} className="w-full h-full border-0" />
                  </object>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center gap-3 text-xs text-gray-600">
                    <p>Inline preview is not available for this file type.</p>
                    <button
                      type="button"
                      onClick={() => openDocumentUrlSafely(previewDoc.url, previewDoc.title)}
                      className="px-3 py-1.5 bg-blue-600 text-white rounded-lg font-medium"
                    >
                      Download {previewDoc.title}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ===========================================================================
  // SHIPMENT DETAIL — COMPACT 4-TAB WORKSPACE (matches reference mockup)
  // ===========================================================================
  const overall = formatOverallShipmentStatus(selected.status);
  const stageIdx = getTimelineStageIndex(selected.status);
  const isClosed = isClosedShipmentStatus(selected.status);
  const pendingExternalUploads = externalUploads.filter((u) => u.review_status === 'pending_review');
  const openActions = isClosed ? [] : pendingActions.filter((a) => ['open', 'pending', 'overdue', 'awaiting_partner'].includes((a.status || '').toLowerCase()));
  const unmappedReqs = requirements.filter((r) => !isShipmentLevelDocType(r.document_type) && !r.shipment_item_id);

  const matchesStatusFilter = (statusKey: SimpleDocStatus) => {
    if (docStatusFilter === 'all') return true;
    if (docStatusFilter === 'missing') return statusKey === 'not_received' || statusKey === 'to_confirm';
    if (docStatusFilter === 'draft') return statusKey === 'draft' || statusKey === 'draft_approved';
    if (docStatusFilter === 'received') return statusKey === 'awaiting_review' || statusKey === 'rejected';
    if (docStatusFilter === 'pending_review') return statusKey === 'awaiting_review' || statusKey === 'draft' || statusKey === 'rejected';
    if (docStatusFilter === 'approved') return statusKey === 'approved';
    return true;
  };
  const visibleShipmentDocCards = shipmentDocCards.filter((c) => matchesStatusFilter(c.statusKey));

  return (
    <div className="space-y-2.5">
      {/* Ultra-Compact Header Bar (single-screen operational layout) */}
      <div className="bg-white border border-gray-200 rounded-lg px-3.5 py-2 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <button type="button" onClick={() => setSelected(null)} className="inline-flex items-center gap-1 text-[11px] text-gray-500 hover:text-gray-900">
              <ArrowLeft className="w-3.5 h-3.5" /> Back
            </button>
            <span className="text-gray-300">|</span>
            <h2 className="text-sm font-bold text-gray-900 font-mono">{selected.shipment_number}</h2>
            <span className={`px-2 py-0.5 rounded-full border text-[10px] font-medium ${overall.className}`}>{overall.label}</span>
            <span className="text-[11px] text-gray-500 truncate">
              {selected.origin_country || '—'} → {selected.port_of_discharge || 'Jakarta'}
              {selected.vessel_name ? ` · ${selected.vessel_name}` : ''}
              {selected.bl_awb_number ? ` · BL ${selected.bl_awb_number}` : ''}
              {selected.etd ? ` · ETD ${selected.etd.slice(0, 10)}` : ''}
              {selected.eta ? ` · ETA ${selected.eta.slice(0, 10)}` : ''}
            </span>
            {loadingDetail && <span className="text-[10px] text-gray-400">Syncing…</span>}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="px-2 py-0.5 rounded bg-gray-100 text-gray-700 font-medium tabular-nums">{items.length} prod</span>
            <span className="px-2 py-0.5 rounded bg-gray-100 text-gray-700 font-medium tabular-nums">{communications.length} msg</span>
            {!isClosed && (
              <span className={`px-2 py-0.5 rounded font-medium tabular-nums ${openActions.length > 0 ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600'}`}>
                {openActions.length} action{openActions.length === 1 ? '' : 's'}
              </span>
            )}
            <button
              type="button"
              onClick={handleOpenRequestDocsComposer}
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 bg-white text-[11px] text-gray-700 hover:bg-gray-50"
            >
              <Mail className="w-3 h-3" /> Request Docs
            </button>
            {canManageShipments && (
              <>
                <button
                  type="button"
                  disabled={busyKey === 'copy-link'}
                  onClick={() => void handleCopyIndiaLink(false)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-blue-600 text-white text-[11px] font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  <Copy className="w-3 h-3" /> India Link
                </button>
                <button
                  type="button"
                  disabled={busyKey === 'regen-link'}
                  onClick={() => void handleCopyIndiaLink(true)}
                  className="inline-flex items-center p-1 rounded border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                  title="Regenerate direct India link"
                >
                  <RotateCw className="w-3 h-3" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Compact Pending Actions Strip (hidden for closed shipments!) */}
        {openActions.length > 0 && (
          <div className="rounded border border-amber-200 bg-amber-50/70 px-2.5 py-1 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[11px] text-amber-900">
            <span className="font-semibold shrink-0">Pending:</span>
            {openActions.map((a) => (
              <span key={a.id} className="truncate max-w-md">• {a.title}</span>
            ))}
          </div>
        )}
      </div>

      {/* 4 Pill Tabs (Documents default — NOT stacked vertically!) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1 p-1 rounded-full bg-gray-100 border border-gray-200">
          {([
            ['documents', 'Documents'],
            ['emails', `Emails (${communications.length})`],
            ['shipping', 'Shipping'],
            ['receiving', 'Receiving'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setDetailTab(key)}
              className={`px-3.5 py-1 rounded-full text-xs font-medium transition ${
                detailTab === key ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {detailTab === 'documents' && (
          <button
            type="button"
            onClick={() => setShowExtractionQueue(true)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-amber-200 bg-amber-50 text-amber-800 text-xs font-medium hover:bg-amber-100"
          >
            <Mail className="w-3.5 h-3.5" /> Assign Email Attachments ({pendingExtractionsCount})
          </button>
        )}
      </div>

      {/* ================================================================= */}
      {/* TAB 1: DOCUMENTS (DEFAULT)                                        */}
      {/* ================================================================= */}
      {detailTab === 'documents' && (
        <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-3">
          {/* Compact Status Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {([
                ['all', 'All'],
                ['missing', 'Missing'],
                ['draft', 'Draft'],
                ['received', 'Received'],
                ['pending_review', 'Pending Review'],
                ['approved', 'Approved'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setDocStatusFilter(key)}
                  className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition ${
                    docStatusFilter === key
                      ? 'bg-gray-900 text-white border-gray-900'
                      : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setShowReviewQueue(true)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50 text-emerald-800 text-[11px] font-medium hover:bg-emerald-100"
            >
              <CheckCircle2 className="w-3 h-3" /> Pending Review
            </button>
          </div>

          {/* External Quarantine Banner (only when pending uploads exist) */}
          {pendingExternalUploads.length > 0 && (
            <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-3 space-y-2">
              <div className="text-xs font-semibold text-blue-900">External Uploads Awaiting Review ({pendingExternalUploads.length})</div>
              {pendingExternalUploads.map((u) => (
                <div key={u.id} className="flex flex-wrap items-center justify-between gap-2 text-xs bg-white rounded border border-blue-100 px-2.5 py-1.5">
                  <div className="truncate">
                    <span className="font-medium text-gray-900">{u.original_filename}</span>
                    <span className="text-gray-500 ml-2">by {u.inviter_name || u.inviter_email || 'India Partner'}</span>
                  </div>
                  {canManageShipments && (
                    <div className="flex items-center gap-1.5">
                      <button type="button" onClick={() => void handleOpenPreview('documents', u.storage_path, u.original_filename)} className="px-2 py-0.5 border border-gray-200 rounded hover:bg-gray-50">View</button>
                      <button type="button" disabled={busyKey === `ext-${u.id}`} onClick={() => void handleExternalUploadReview(u.id, 'accept')} className="px-2 py-0.5 bg-emerald-600 text-white rounded">Accept</button>
                      <button type="button" disabled={busyKey === `ext-${u.id}`} onClick={() => void handleExternalUploadReview(u.id, 'reject')} className="px-2 py-0.5 bg-red-600 text-white rounded">Reject</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Section 1: Shipment Documents (compact horizontal strip — real DB rows ONLY) */}
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wide">Shipment Documents</h3>
            {visibleShipmentDocCards.length === 0 ? (
              <div className="text-[11px] text-gray-400 py-1">No matching shipment-level documents.</div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-1.5">
                {visibleShipmentDocCards.map((card) => {
                  const meta = SIMPLE_DOC_STATUS_META[card.statusKey];
                  const fileCount = card.linkedDocs.length;
                  const isAvailable = fileCount > 0;
                  return (
                    <button
                      key={card.requirementId || card.docType}
                      type="button"
                      onClick={() => setDrawerContext(card)}
                      className={`text-left rounded-md border px-2.5 py-1.5 transition flex items-center justify-between gap-1.5 ${
                        isAvailable
                          ? 'border-emerald-200 bg-emerald-50/40 hover:border-emerald-400'
                          : 'border-gray-200 bg-white hover:border-blue-400 hover:bg-blue-50/30'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[12px] font-semibold text-gray-900 truncate">{card.title}</div>
                        <div className="text-[10px] text-gray-500">
                          {isAvailable ? (fileCount > 1 ? `${fileCount} ver · ` : '') : ''}
                          {meta.shortLabel}
                        </div>
                      </div>
                      <StatusIcon status={card.statusKey} hasFile={isAvailable} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Section 2: Product Document Matrix (compact 32px rows, sticky header) */}
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wide">Product Document Matrix</h3>
            {items.length === 0 ? (
              <div className="rounded-lg border border-gray-200 divide-y divide-gray-100">
                <div className="px-3 py-1.5 bg-gray-50 text-[11px] text-gray-500">
                  No products mapped to this shipment yet. Showing real requirements ({unmappedReqs.length}):
                </div>
                {unmappedReqs.length === 0 ? (
                  <div className="px-3 py-3 text-xs text-gray-400 text-center">No product-level requirements recorded.</div>
                ) : unmappedReqs.map((r) => {
                  const ctx = buildReqContext(r, r.document_type, 'Shipment requirement (unscoped)', null, null);
                  if (!matchesStatusFilter(ctx.statusKey)) return null;
                  const meta = SIMPLE_DOC_STATUS_META[ctx.statusKey];
                  return (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => setDrawerContext(ctx)}
                      className="w-full px-3 h-8 flex items-center justify-between gap-2 text-[12px] hover:bg-blue-50/40 text-left"
                    >
                      <span className="font-medium text-gray-900">{formatShortDocLabel(r.document_type)}</span>
                      <span className="inline-flex items-center gap-1.5 text-[11px] text-gray-600">
                        <StatusIcon status={ctx.statusKey} hasFile={ctx.linkedDocs.length > 0} />
                        {ctx.linkedDocs.length > 1 ? `${ctx.linkedDocs.length} ver · ` : ''}{meta.shortLabel}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <>
                <div className="overflow-x-auto border border-gray-200 rounded-lg max-h-[60vh]">
                  <table className="w-full text-[12px]">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 sticky top-0 z-10">
                      <tr>
                        <th className="px-2.5 py-1.5 text-left font-medium">Product</th>
                        {matrixColumns.map((col) => (
                          <th key={col.key} className="px-2 py-1.5 text-center font-medium whitespace-nowrap">
                            {col.shortLabel || col.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {items.map((item) => {
                        const prodName = item.products?.product_name || 'Product';
                        const mfgShort = item.product_sources?.supplier_name
                          ? item.product_sources.supplier_name.split(' ')[0]
                          : '';
                        const rowLabel = `${prodName}${mfgShort ? ` · ${mfgShort}` : ''}`;
                        return (
                          <tr key={item.id} className="hover:bg-gray-50/60 h-9">
                            <td className="px-2.5 py-1 whitespace-nowrap">
                              <span className="font-medium text-gray-900">{rowLabel}</span>
                              {item.shipped_qty != null && (
                                <span className="ml-1.5 text-[10px] text-gray-400 tabular-nums">
                                  {Number(item.shipped_qty).toLocaleString()} {item.uom || 'kg'}
                                </span>
                              )}
                            </td>
                            {matrixColumns.map((col) => {
                              const matchedReq =
                                requirements.find(
                                  (r) => r.shipment_item_id === item.id && matchesChecklistDefinition(r.document_type, col)
                                ) ||
                                requirements.find(
                                  (r) => !r.shipment_item_id && matchesChecklistDefinition(r.document_type, col)
                                ) ||
                                null;
                              const ctx = buildReqContext(
                                matchedReq,
                                col.docType,
                                rowLabel,
                                item.product_id,
                                item.product_source_id
                              );
                              const dimmed = !matchesStatusFilter(ctx.statusKey);
                              return (
                                <td key={col.key} className="px-1.5 py-0.5 text-center">
                                  <button
                                    type="button"
                                    onClick={() => setDrawerContext(ctx)}
                                    title={`${col.label}: ${ctx.linkedDocs.length > 0 ? `Linked (${ctx.linkedDocs.length} file${ctx.linkedDocs.length > 1 ? 's' : ''}) · ` : 'Missing · '}${SIMPLE_DOC_STATUS_META[ctx.statusKey].label}`}
                                    className={`inline-flex items-center justify-center w-7 h-7 rounded hover:bg-blue-50 transition ${dimmed ? 'opacity-20' : ''}`}
                                  >
                                    <StatusIcon status={ctx.statusKey} hasFile={ctx.linkedDocs.length > 0} />
                                  </button>
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Compact Legend */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-gray-500">
                  <span className="inline-flex items-center gap-1"><span className="w-3 h-3 rounded-full bg-emerald-500 text-white inline-flex items-center justify-center"><Clock className="w-2 h-2" /></span> Linked (Received)</span>
                  <span className="inline-flex items-center gap-1"><CheckCircle2 className="w-3 h-3 text-emerald-600" /> Approved</span>
                  <span className="inline-flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-full bg-gray-300" /> Missing</span>
                  <span className="inline-flex items-center gap-1"><HelpCircle className="w-3 h-3 text-gray-400" /> To confirm</span>
                  <span className="inline-flex items-center gap-1"><AlertCircle className="w-3 h-3 text-red-500" /> Correction</span>
                </div>
              </>
            )}
          </div>

          {/* Read-only view of shipment Document Bank files when no requirement rows exist yet (e.g. SHP-26-MIX before proposal migration approval) */}
          {requirements.length === 0 && shipmentBankDocs.length > 0 && (
            <details className="border-t border-gray-100 pt-3">
              <summary className="cursor-pointer text-xs font-semibold text-gray-800 hover:text-blue-700">
                Shipment Document Bank Files ({shipmentBankDocs.length}) — not yet mapped to requirements
              </summary>
              <div className="mt-2 divide-y divide-gray-100 border border-gray-200 rounded-lg max-h-72 overflow-y-auto text-xs">
                {shipmentBankDocs.map((d) => (
                  <div key={d.document_id} className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-gray-50">
                    <div className="min-w-0">
                      <div className="font-medium text-gray-900 truncate">{d.original_file_name || d.title}</div>
                      <div className="text-[10px] text-gray-500">{d.document_type} · v{d.version_number || 1}{d.source_module ? ` · ${d.source_module}` : ''}</div>
                    </div>
                    {d.storage_path && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button type="button" onClick={() => void handleOpenPreview(d.storage_bucket || 'documents', d.storage_path!, d.original_file_name || d.title)} className="text-[11px] text-blue-600 hover:underline">View</button>
                        <button type="button" onClick={() => void handleDownload(d.storage_bucket || 'documents', d.storage_path!, d.original_file_name || d.title)} className="text-[11px] text-gray-600 hover:underline">Download</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}

          {/* Collapsible Cross-Document Reconciliation (read-only; never overwrites PO/PI/batch) */}
          <details className="border-t border-gray-100 pt-3">
            <summary className="cursor-pointer text-xs font-semibold text-gray-800 hover:text-blue-700">
              Document Reconciliation (Invoice · Packing List · BL · {resolveOriginDocument(selected.origin_country).document_type} · COA · SKI)
            </summary>
            <div className="mt-2 overflow-x-auto border border-gray-200 rounded-lg">
              {(() => {
                const originDocType = resolveOriginDocument(selected.origin_country).document_type;
                const keyDocs = ['COMMERCIAL INVOICE', 'PACKING LIST', 'FINAL BL', originDocType, 'COA', 'SKI APPROVAL'];
                const byType = keyDocs.map((dt) => {
                  const req = requirements.find((r) => r.document_type.toUpperCase() === dt || (dt === 'FINAL BL' && r.document_type.toUpperCase() === 'DRAFT BL'));
                  const links = req ? reqDocLinks.filter((l) => l.requirement_id === req.id) : [];
                  const ext = links.length > 0 ? extractions.find((e) => e.universal_document_id === links[0].universal_document_id) : null;
                  const ef = (ext?.extracted_fields || {}) as Record<string, unknown>;
                  const sf = (ef.structured_fields || {}) as Record<string, string | null>;
                  const rf = ext?.reviewed_fields || {};
                  const pick = (k: string) => (rf[k] || sf[k] || (ef[k] != null ? String(ef[k]) : '')).trim();
                  return {
                    label: formatShortDocLabel(dt),
                    status: req ? req.fulfillment_status : 'missing',
                    batch: pick('batch_number'),
                    hs: pick('hs_code'),
                    invoice: pick('invoice_number') || pick('invoice_reference'),
                    bl: pick('bl_number') || pick('bl_reference'),
                    qty: pick('quantity') || pick('net_weight') || pick('gross_weight'),
                  };
                });
                const checkRow = (label: string, vals: string[]) => {
                  const nonEmpty = vals.filter(Boolean).map((v) => v.toLowerCase().replace(/\s+/g, ''));
                  const unique = new Set(nonEmpty);
                  const state = nonEmpty.length === 0 ? 'Missing' : unique.size === 1 ? 'Match' : 'Mismatch';
                  return { label, state, vals };
                };
                const rows = [
                  checkRow('Batch No.', byType.map((x) => x.batch)),
                  checkRow('HS Code', byType.map((x) => x.hs)),
                  checkRow('Invoice Ref', byType.map((x) => x.invoice)),
                  checkRow('BL Ref', byType.map((x) => x.bl)),
                  checkRow('Qty / Weight', byType.map((x) => x.qty)),
                ];
                return (
                  <table className="w-full text-[11px]">
                    <thead className="bg-gray-50 border-b text-gray-500">
                      <tr>
                        <th className="px-2.5 py-1.5 text-left font-medium">Field</th>
                        {byType.map((d) => (
                          <th key={d.label} className="px-2 py-1.5 text-left font-medium whitespace-nowrap">
                            {d.label}
                            <span className="block text-[9px] font-normal text-gray-400 capitalize">{d.status}</span>
                          </th>
                        ))}
                        <th className="px-2 py-1.5 text-left font-medium">Check</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {rows.map((r) => (
                        <tr key={r.label}>
                          <td className="px-2.5 py-1.5 font-medium text-gray-700 whitespace-nowrap">{r.label}</td>
                          {r.vals.map((v, i) => (
                            <td key={i} className="px-2 py-1.5 text-gray-600 whitespace-nowrap">{v || <span className="text-gray-300">—</span>}</td>
                          ))}
                          <td className="px-2 py-1.5 whitespace-nowrap">
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                              r.state === 'Match' ? 'bg-emerald-50 text-emerald-700'
                                : r.state === 'Mismatch' ? 'bg-red-50 text-red-700'
                                  : 'bg-gray-100 text-gray-500'
                            }`}>{r.state}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                );
              })()}
            </div>
          </details>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 2: EMAILS (collapsed threads, kunal@avira.co.id only)         */}
      {/* ================================================================= */}
      {detailTab === 'emails' && (
        <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-gray-600">
              <strong className="text-gray-900">{emailThreads.length} thread(s) · {communications.length} message(s)</strong>
              <span className="ml-2 text-gray-400">Mailbox: <span className="font-mono">kunal@avira.co.id</span> only</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowExtractionQueue(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 border border-amber-200 bg-amber-50 text-amber-800 rounded-lg text-xs font-medium"
              >
                Extract / Review ({pendingExtractionsCount})
              </button>
              {canManageShipments && (
                <button
                  type="button"
                  disabled={busyKey === 'sync-email'}
                  onClick={() => void handleSyncEmails()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${busyKey === 'sync-email' ? 'animate-spin' : ''}`} /> Sync Emails
                </button>
              )}
            </div>
          </div>

          <div className="divide-y divide-gray-100 text-xs">
            {emailThreads.length === 0 ? (
              <div className="px-4 py-8 text-center text-gray-400">No linked email conversations yet.</div>
            ) : emailThreads.map((thread) => {
              const isOpen = Boolean(expandedThreads[thread.threadId]);
              return (
                <div key={thread.threadId}>
                  <div className="px-4 py-3 flex items-center justify-between gap-2 hover:bg-gray-50">
                    <button
                      type="button"
                      onClick={() => setExpandedThreads((prev) => ({ ...prev, [thread.threadId]: !isOpen }))}
                      className="flex-1 flex items-center gap-2 min-w-0 text-left"
                    >
                      {isOpen ? <ChevronDown className="w-4 h-4 text-gray-400 shrink-0" /> : <ChevronRight className="w-4 h-4 text-gray-400 shrink-0" />}
                      <span className="font-semibold text-gray-900 truncate">{thread.subject}</span>
                      <span className="px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-600 text-[10px] shrink-0">
                        {thread.messages.length} msgs
                      </span>
                    </button>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[11px] text-gray-400 tabular-nums">{thread.latestAt ? thread.latestAt.slice(0, 10) : ''}</span>
                      {canManageShipments && (
                        <button
                          type="button"
                          onClick={() => handleOpenReplyComposer(thread)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 bg-white text-[11px] font-medium text-gray-700 hover:bg-blue-50 hover:border-blue-200 hover:text-blue-700"
                        >
                          <Mail className="w-3 h-3" /> Reply
                        </button>
                      )}
                    </div>
                  </div>
                  {isOpen && (
                    <div className="px-6 pb-3 space-y-2 bg-gray-50/40">
                      {thread.messages.map((m) => {
                        const rawBody = m.body_text || '';
                        const isFull = Boolean(showFullMsgIds[m.id]);
                        // Collapse quoted history & email signatures by default
                        const compactBody = rawBody
                          .split(/\n(?:On .+ wrote:|From:\s|Best regards|Regards,|Warm regards|Thanks & regards|--\s*$)/i)[0]
                          .trim();
                        const hasMoreBody = compactBody.length < rawBody.trim().length - 10;
                        const atts = m.gmail_message_id
                          ? msgAttachments.filter((a) => a.gmail_message_id === m.gmail_message_id)
                          : [];

                        return (
                          <div key={m.id} className="p-2.5 bg-white border border-gray-200 rounded-lg space-y-1.5">
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="font-medium text-gray-900">{m.sender_name || m.sender_email || 'Unknown'}</span>
                              <span className="text-gray-400 tabular-nums">{m.event_at ? m.event_at.slice(0, 16).replace('T', ' ') : ''}</span>
                            </div>
                            <div className="text-[11px] text-gray-700 whitespace-pre-wrap max-h-48 overflow-y-auto">
                              {(isFull ? rawBody : compactBody) || '(Empty body)'}
                            </div>
                            {hasMoreBody && (
                              <button
                                type="button"
                                onClick={() => setShowFullMsgIds((prev) => ({ ...prev, [m.id]: !isFull }))}
                                className="text-[10px] text-blue-600 hover:underline"
                              >
                                {isFull ? 'Compact message' : 'Show full message'}
                              </button>
                            )}
                            {atts.length > 0 && (
                              <div className="pt-1.5 border-t border-gray-100 flex flex-wrap gap-1.5">
                                {atts.map((att) => (
                                  <div key={att.id} className="inline-flex flex-wrap items-center gap-1.5 px-2 py-1 rounded border border-gray-200 bg-gray-50 text-[10px]">
                                    <span className="font-medium text-gray-800 max-w-[180px] truncate" title={att.filename}>{att.filename}</span>
                                    {att.size_bytes != null && <span className="text-gray-400">{Math.round(att.size_bytes / 1024)}KB</span>}
                                    <span className={att.status === 'failed' ? 'text-red-600' : 'text-emerald-700'}>{att.status}</span>
                                    {att.universal_document_id && (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() => void handlePreviewDocId(att.universal_document_id!, att.filename, att.universal_document_version_id)}
                                          className="text-blue-600 hover:underline"
                                        >
                                          View
                                        </button>
                                        <button
                                          type="button"
                                          onClick={async () => {
                                            const { data: v } = att.universal_document_version_id
                                              ? await supabase.from('universal_document_versions').select('storage_bucket, storage_path').eq('id', att.universal_document_version_id).maybeSingle()
                                              : await supabase.from('universal_document_versions').select('storage_bucket, storage_path').eq('document_id', att.universal_document_id!).order('version_number', { ascending: false }).limit(1).maybeSingle();
                                            if (v?.storage_path) void handleDownload(v.storage_bucket || 'documents', v.storage_path, att.filename);
                                          }}
                                          className="text-gray-600 hover:underline"
                                        >
                                          Download
                                        </button>
                                      </>
                                    )}
                                    {canManageShipments && att.extraction_id && (
                                      <button
                                        type="button"
                                        disabled={busyKey === `reext-${att.extraction_id}`}
                                        onClick={async () => {
                                          setBusyKey(`reext-${att.extraction_id}`);
                                          try {
                                            const { data, error } = await supabase.functions.invoke('import-gmail-sync-worker', {
                                              body: { mailboxEmail: 'kunal@avira.co.id', mode: 'reextract', extractionId: att.extraction_id, dryRun: false },
                                            });
                                            if (error || data?.ok === false) throw new Error(data?.extraction_error || data?.error || error?.message || 'Re-extract failed');
                                            showToast({ type: 'success', title: 'Re-extracted', message: `${att.filename}: ${data?.document_type || 'ok'}` });
                                            await refreshSelected();
                                          } catch (e) {
                                            showToast({ type: 'error', title: 'Re-extract failed', message: e instanceof Error ? e.message : String(e) });
                                          } finally {
                                            setBusyKey(null);
                                          }
                                        }}
                                        className="text-amber-700 hover:underline disabled:opacity-40"
                                      >
                                        {busyKey === `reext-${att.extraction_id}` ? 'Extracting…' : 'Re-extract'}
                                      </button>
                                    )}
                                    {canManageShipments && (
                                      <button
                                        type="button"
                                        onClick={() => setShowExtractionQueue(true)}
                                        className="text-gray-700 hover:underline"
                                      >
                                        Assign
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 3: SHIPPING (9-stage timeline + editable fields + couriers)   */}
      {/* ================================================================= */}
      {detailTab === 'shipping' && (
        <div className="space-y-4">
          <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                <Ship className="w-4 h-4 text-blue-600" /> Shipping Progress
              </h3>
              {canManageShipments && (
                <button
                  type="button"
                  disabled={busyKey === 'save-shipping'}
                  onClick={() => void handleSaveShipping()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" /> Save Shipping
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {SHIPPING_TIMELINE_STAGES.map((st, idx) => (
                <div key={st.key} className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!canManageShipments}
                    onClick={() => setShipForm((prev) => ({ ...prev, status: st.dbStatus }))}
                    className={`px-2 py-0.5 rounded-full border transition ${
                      idx <= stageIdx
                        ? 'bg-blue-50 border-blue-200 text-blue-700 font-medium'
                        : 'bg-gray-50 border-gray-200 text-gray-400 hover:border-gray-300'
                    }`}
                  >
                    {st.label}
                  </button>
                  {idx < SHIPPING_TIMELINE_STAGES.length - 1 && <span className="text-gray-300">→</span>}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2.5 text-xs">
              {[
                { key: 'shipping_line', label: 'Shipping line', type: 'text' },
                { key: 'vessel_name', label: 'Vessel', type: 'text' },
                { key: 'voyage_number', label: 'Voyage', type: 'text' },
                { key: 'container_number', label: 'Container no.', type: 'text' },
                { key: 'seal_number', label: 'Seal no.', type: 'text' },
                { key: 'bl_awb_number', label: 'BL number', type: 'text' },
                { key: 'port_of_loading', label: 'Port of loading', type: 'text' },
                { key: 'port_of_discharge', label: 'Port of discharge', type: 'text' },
                { key: 'etd', label: 'ETD', type: 'date' },
                { key: 'actual_departure', label: 'Actual departure', type: 'date' },
                { key: 'eta', label: 'ETA', type: 'date' },
                { key: 'actual_arrival', label: 'Actual arrival', type: 'date' },
              ].map((f) => (
                <label key={f.key} className="space-y-1">
                  <span className="text-[11px] text-gray-500">{f.label}</span>
                  <input
                    type={f.type}
                    disabled={!canManageShipments}
                    value={(shipForm as Record<string, string>)[f.key]}
                    onChange={(e) => setShipForm({ ...shipForm, [f.key]: e.target.value })}
                    className="w-full px-2 py-1.5 border border-gray-200 rounded-md text-xs disabled:bg-gray-50"
                  />
                </label>
              ))}
            </div>
          </div>

          <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-2 text-xs">
            <h3 className="text-sm font-semibold text-gray-900">Original Documents & Courier Tracking</h3>
            {couriers.length === 0 ? (
              <div className="text-gray-400">No courier packages recorded yet. Track individual original docs inside each cell in the Documents tab.</div>
            ) : (
              <div className="divide-y divide-gray-100">
                {couriers.map((c) => (
                  <div key={c.id} className="py-2 flex items-center justify-between gap-2">
                    <div>
                      <span className="font-medium text-gray-900">{c.courier_name || 'Courier'}</span>
                      {c.tracking_number && <span className="ml-2 font-mono text-gray-600">{c.tracking_number}</span>}
                    </div>
                    <span className="text-[11px] text-gray-500">{c.status || '—'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 4: RECEIVING (existing PO/PI + Batches inward + Close)        */}
      {/* ================================================================= */}
      {detailTab === 'receiving' && (
        <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                <PackageCheck className="w-4 h-4 text-emerald-600" /> Purchase Invoices & Warehouse Inward
              </h3>
              <p className="text-gray-500 mt-0.5">Reuse the existing ERP Purchase Invoice → Batches → Warehouse Inward workflow.</p>
            </div>
            <button
              type="button"
              onClick={() => setCurrentPage('batches')}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-gray-900 text-white font-medium hover:bg-gray-800"
            >
              Open Batches Inward <ExternalLink className="w-3 h-3" />
            </button>
          </div>

          <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg">
            {linkedPis.length === 0 ? (
              <div className="px-4 py-4 text-gray-400 text-center">No existing Purchase Invoice linked yet.</div>
            ) : linkedPis.map((p) => (
              <div key={p.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-semibold text-gray-900">{p.invoice_number}</span>
                  {p.invoice_date && <span className="ml-2 text-gray-400">{p.invoice_date.slice(0, 10)}</span>}
                  {p.batch_numbers.length > 0 && <div className="text-[11px] text-gray-500">Batches: {p.batch_numbers.join(', ')}</div>}
                </div>
                <span className="tabular-nums font-medium text-gray-700">
                  {p.total_received.toLocaleString()} / {p.total_ordered.toLocaleString()} received
                </span>
              </div>
            ))}
          </div>

          {canManageShipments && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={linkPiSelection}
                  onChange={(e) => setLinkPiSelection(e.target.value)}
                  className="px-2.5 py-1.5 border border-gray-200 rounded-lg text-xs"
                >
                  <option value="">Link existing Purchase Invoice…</option>
                  {piOptions.map((p) => <option key={p.id} value={p.id}>{p.invoice_number}</option>)}
                </select>
                <button
                  type="button"
                  disabled={!linkPiSelection || busyKey === 'link-pi'}
                  onClick={() => void handleLinkPi()}
                  className="px-3 py-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-40"
                >
                  Link PI
                </button>
              </div>
              {!isClosedShipmentStatus(selected.status) && (
                <button
                  type="button"
                  disabled={busyKey === 'close-ship'}
                  onClick={async () => {
                    setBusyKey('close-ship');
                    try {
                      const { data, error } = await supabase
                        .from('import_shipments')
                        .update({ status: 'closed' })
                        .eq('id', selected.id)
                        .select('*')
                        .single();
                      if (error) throw error;
                      showToast({ type: 'success', title: 'Shipment closed', message: `${selected.shipment_number} moved to Closed (no accounting entries created).` });
                      await Promise.all([loadShipments(), loadDetail(data as ShipmentRow)]);
                    } catch (e) {
                      showToast({ type: 'error', title: 'Close failed', message: e instanceof Error ? e.message : String(e) });
                    } finally {
                      setBusyKey(null);
                    }
                  }}
                  className="px-3 py-1.5 border border-emerald-200 bg-emerald-50 text-emerald-800 rounded-lg font-medium hover:bg-emerald-100 disabled:opacity-50"
                >
                  {busyKey === 'close-ship' ? 'Closing…' : 'Complete & Close Shipment'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Slide-over Drawers */}
      <DocumentCellDrawer
        context={drawerContext}
        shipmentId={selected.id}
        shipmentNumber={selected.shipment_number}
        canManage={canManageShipments}
        extractions={extractions}
        onClose={() => setDrawerContext(null)}
        onPreview={(b, p, t) => void handleOpenPreview(b, p, t)}
        onDownload={(b, p, f) => void handleDownload(b, p, f)}
        onRequestDocument={(docType, portalUrl) => {
          const subject = `${selected.shipment_number} — Document Request: ${docType}`;
          const linkNote = portalUrl
            ? `\n\nYou can securely upload ${docType} here (no login required):\n${portalUrl}`
            : '';
          setComposerSeed({
            shipmentId: selected.id,
            shipmentNumber: selected.shipment_number,
            mode: 'request_docs',
            to: [],
            cc: [],
            subject,
            bodyText: `Dear Partner,\n\nPlease share the ${docType} for shipment ${selected.shipment_number} at your earliest convenience.${linkNote}\n\nThank you,\nPT Avira Parama Farma`,
          });
        }}
        onRefresh={async () => {
          await refreshSelected();
          setDrawerContext(null);
        }}
      />

      <ExtractionQueueDrawer
        open={showExtractionQueue}
        onClose={() => setShowExtractionQueue(false)}
        extractions={extractions}
        canManage={canManageShipments}
        onPreviewDocId={(docId, name) => void handlePreviewDocId(docId, name)}
        onRefresh={refreshSelected}
      />

      <EmailComposerModal
        seed={composerSeed}
        onClose={() => setComposerSeed(null)}
        onQueuedOrSent={refreshSelected}
      />

      {/* In-App Preview Modal */}
      {previewDoc && (
        <div className="fixed inset-0 z-[60] bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-gray-200 shadow-xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden">
            <div className="px-4 py-2.5 border-b border-gray-200 flex items-center justify-between text-xs">
              <span className="font-semibold text-gray-900 truncate">{previewDoc.title}</span>
              <div className="flex items-center gap-2">
                <a href={previewDoc.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline inline-flex items-center gap-1"><ExternalLink className="w-3.5 h-3.5" /> Open</a>
                <button type="button" onClick={() => setPreviewDoc(null)}><X className="w-4 h-4 text-gray-500" /></button>
              </div>
            </div>
            <div className="flex-1 bg-gray-100">
              {previewDoc.mime.startsWith('image/') ? (
                <img src={previewDoc.url} alt={previewDoc.title} className="w-full h-full object-contain" />
              ) : (
                <iframe src={previewDoc.url} title={previewDoc.title} className="w-full h-full border-0" />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
