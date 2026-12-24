import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Mail,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Ship,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import { useNavigation } from '../../contexts/NavigationContext';
import type { RegulatoryProfileLike, RegulatoryRuleLike } from '../../utils/importRegulatoryRules';
import {
  PRODUCT_LEVEL_CHECKLIST,
  SHIPMENT_LEVEL_CHECKLIST,
  SIMPLE_DOC_STATUS_META,
  SHIPPING_TIMELINE_STAGES,
  formatOverallShipmentStatus,
  getTimelineStageIndex,
  mapToSimpleDocStatus,
  matchesChecklistDefinition,
  type SimpleDocStatus,
} from '../../utils/importDocumentChecklist';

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
  effective_status: string;
  fulfillment_status: string;
  verified_at?: string | null;
}

interface ShipmentDocumentRow {
  id: string;
  title: string;
  document_type: string;
  version_id: string | null;
  version_number: number | null;
  storage_bucket: string | null;
  storage_path: string | null;
  original_file_name: string | null;
  created_at?: string | null;
  product_id?: string | null;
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
  reviewed_at: string | null;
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
  subject: string | null;
  body_text: string | null;
  event_at: string | null;
  gmail_message_id: string | null;
}

interface LinkedPiDetail {
  id: string;
  invoice_number: string;
  invoice_date: string | null;
  total_ordered: number;
  total_received: number;
  batch_numbers: string[];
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
  const [listSuppliers, setListSuppliers] = useState<Record<string, string[]>>({});
  const [listDocStats, setListDocStats] = useState<Record<string, { approved: number; total: number; pending: number; awaiting: number }>>({});
  const [listActionCounts, setListActionCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selected, setSelected] = useState<ShipmentRow | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [items, setItems] = useState<ShipmentItemRow[]>([]);
  const [requirements, setRequirements] = useState<ShipmentRequirementRow[]>([]);
  const [documents, setDocuments] = useState<ShipmentDocumentRow[]>([]);
  const [externalUploads, setExternalUploads] = useState<ExternalUploadRow[]>([]);
  const [pendingActions, setPendingActions] = useState<PendingActionRow[]>([]);
  const [communications, setCommunications] = useState<CommunicationRow[]>([]);
  const [skiStatus, setSkiStatus] = useState<string | null>(null);
  const [linkedPis, setLinkedPis] = useState<LinkedPiDetail[]>([]);
  const [piOptions, setPiOptions] = useState<Array<{ id: string; invoice_number: string }>>([]);
  const [linkPiSelection, setLinkPiSelection] = useState('');

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{ key: string; reqId: string | null; uploadId: string | null; name: string } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [previewDoc, setPreviewDoc] = useState<{ title: string; url: string; mime: string } | null>(null);
  const [expandedEmailId, setExpandedEmailId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [newShip, setNewShip] = useState({ shipment_number: '', origin_country: 'India', port_of_discharge: 'Tanjung Priok' });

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

  const loadShipments = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const [shRes, itRes, rqRes, acRes, piRes] = await Promise.all([
        supabase
          .from('import_shipments')
          .select('*')
          .order('created_at', { ascending: false }),
        supabase.from('import_shipment_items').select('shipment_id, products(product_name), product_sources(supplier_name)'),
        supabase.from('import_shipment_requirements').select('shipment_id, fulfillment_status, effective_status'),
        supabase.from('import_pending_actions').select('shipment_id, status'),
        supabase.from('purchase_invoices').select('id, invoice_number').order('invoice_date', { ascending: false }).limit(50),
      ]);
      if (shRes.error) throw shRes.error;
      setShipments((shRes.data || []) as ShipmentRow[]);
      setPiOptions((piRes.data || []) as Array<{ id: string; invoice_number: string }>);

      const itemMap: Record<string, string[]> = {};
      const supMap: Record<string, string[]> = {};
      for (const r of (itRes.data || []) as Array<{
        shipment_id: string;
        products?: { product_name?: string } | Array<{ product_name?: string }> | null;
        product_sources?: { supplier_name?: string | null } | Array<{ supplier_name?: string | null }> | null;
      }>) {
        const name = Array.isArray(r.products) ? r.products[0]?.product_name : r.products?.product_name;
        if (name) {
          itemMap[r.shipment_id] = itemMap[r.shipment_id] || [];
          if (!itemMap[r.shipment_id].includes(name)) itemMap[r.shipment_id].push(name);
        }
        const sup = Array.isArray(r.product_sources) ? r.product_sources[0]?.supplier_name : r.product_sources?.supplier_name;
        if (sup) {
          supMap[r.shipment_id] = supMap[r.shipment_id] || [];
          if (!supMap[r.shipment_id].includes(sup)) supMap[r.shipment_id].push(sup);
        }
      }
      setListItems(itemMap);
      setListSuppliers(supMap);

      const stats: Record<string, { approved: number; total: number; pending: number; awaiting: number }> = {};
      for (const r of (rqRes.data || []) as Array<{ shipment_id: string; fulfillment_status: string; effective_status: string }>) {
        if (r.effective_status === 'not_applicable') continue;
        const s = stats[r.shipment_id] || { approved: 0, total: 0, pending: 0, awaiting: 0 };
        s.total += 1;
        if (r.fulfillment_status === 'verified') s.approved += 1;
        else if (r.fulfillment_status === 'received') s.awaiting += 1;
        else s.pending += 1;
        stats[r.shipment_id] = s;
      }
      setListDocStats(stats);

      const actMap: Record<string, number> = {};
      for (const a of (acRes.data || []) as Array<{ shipment_id: string; status: string }>) {
        if (['open', 'pending', 'overdue'].includes((a.status || '').toLowerCase())) {
          actMap[a.shipment_id] = (actMap[a.shipment_id] || 0) + 1;
        }
      }
      setListActionCounts(actMap);
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e);
      setListError(msg || 'Unable to load shipments.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadShipments();
  }, [loadShipments]);

  const loadDetail = useCallback(async (shipment: ShipmentRow) => {
    setSelected(shipment);
    setLoadingDetail(true);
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
      const [itRes, rqRes, linkRes, extRes, actRes, commRes, skiRes, piLinkRes] = await Promise.all([
        supabase
          .from('import_shipment_items')
          .select('*, products(product_name, product_code), product_sources(supplier_name, grade)')
          .eq('shipment_id', shipment.id),
        supabase
          .from('import_shipment_requirements')
          .select('*')
          .eq('shipment_id', shipment.id),
        supabase
          .from('universal_document_links')
          .select('document_id, document_version_id, product_id')
          .eq('entity_type', 'import_shipment')
          .eq('entity_id', shipment.id),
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
          .select('id, sender_name, sender_email, subject, body_text, event_at, gmail_message_id')
          .eq('shipment_id', shipment.id)
          .order('event_at', { ascending: false })
          .limit(50),
        supabase
          .from('import_ski_applications')
          .select('status')
          .eq('shipment_id', shipment.id)
          .order('created_at', { ascending: false })
          .limit(1),
        supabase
          .from('import_shipment_invoices')
          .select('purchase_invoice_id')
          .eq('shipment_id', shipment.id),
      ]);

      setItems((itRes.data || []) as ShipmentItemRow[]);
      setRequirements((rqRes.data || []) as ShipmentRequirementRow[]);
      setPendingActions((actRes.data || []) as PendingActionRow[]);
      setCommunications((commRes.data || []) as CommunicationRow[]);
      setSkiStatus((skiRes.data?.[0] as { status?: string } | undefined)?.status || null);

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
            reviewed_at: u.reviewed_at ? String(u.reviewed_at) : null,
          };
        })
      );

      const links = (linkRes.data || []) as Array<{ document_id: string; document_version_id: string | null; product_id: string | null }>;
      if (links.length > 0) {
        const docIds = [...new Set(links.map((l) => l.document_id))];
        const [dRes, vRes] = await Promise.all([
          supabase.from('universal_documents').select('id, title, document_type, current_version_id, primary_product_id, created_at').in('id', docIds),
          supabase.from('universal_document_versions').select('id, document_id, version_number, storage_bucket, storage_path, original_file_name, created_at').in('document_id', docIds),
        ]);
        setDocuments(
          links.flatMap((l) => {
            const d = (dRes.data || []).find((x) => x.id === l.document_id);
            if (!d) return [];
            const v = (vRes.data || []).find((x) => x.id === (l.document_version_id || d.current_version_id));
            return [{
              id: d.id,
              title: d.title,
              document_type: d.document_type,
              version_id: v?.id || null,
              version_number: v?.version_number || null,
              storage_bucket: v?.storage_bucket || null,
              storage_path: v?.storage_path || null,
              original_file_name: v?.original_file_name || null,
              created_at: v?.created_at || d.created_at || null,
              product_id: l.product_id || d.primary_product_id || null,
            }];
          })
        );
      } else {
        setDocuments([]);
      }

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
    } finally {
      setLoadingDetail(false);
    }
  }, []);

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
        showToast({
          type: 'error',
          title: 'Direct link unavailable',
          message: error?.message || 'Apply migration 20261224180000_direct_india_partner_bearer_link.sql first.',
        });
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

  const handleCreateShipment = async () => {
    if (!newShip.shipment_number.trim()) return;
    setBusyKey('create-ship');
    try {
      const { error } = await supabase.from('import_shipments').insert({
        shipment_number: newShip.shipment_number.trim(),
        origin_country: newShip.origin_country.trim() || null,
        port_of_discharge: newShip.port_of_discharge.trim() || null,
        status: 'pending_docs',
        transport_mode: 'sea',
      });
      if (error) throw error;
      setShowCreate(false);
      setNewShip({ shipment_number: '', origin_country: 'India', port_of_discharge: 'Tanjung Priok' });
      await loadShipments();
    } catch (e) {
      showToast({ type: 'error', title: 'Create failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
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

  const handleUploadFile = async (
    file: File,
    docType: string,
    productId: string | null,
    productSourceId: string | null,
    existingDoc: ShipmentDocumentRow | null,
    reqId: string | null,
    rowKey: string
  ) => {
    if (!selected) return;
    setBusyKey(rowKey);
    try {
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_');
      const storagePath = `import-shipments/${selected.id}/${Date.now()}-${safeName}`;
      const { error: stErr } = await supabase.storage.from('documents').upload(storagePath, file, {
        contentType: file.type || 'application/octet-stream',
        upsert: false,
      });
      if (stErr) throw stErr;

      let docId = existingDoc?.id || '';
      if (existingDoc) {
        const nextVer = (existingDoc.version_number || 1) + 1;
        await supabase.from('universal_document_versions').update({ is_current: false }).eq('document_id', existingDoc.id);
        const { data: vRow, error: vErr } = await supabase
          .from('universal_document_versions')
          .insert({
            document_id: existingDoc.id,
            version_number: nextVer,
            storage_bucket: 'documents',
            storage_path: storagePath,
            original_file_name: file.name,
            file_size: file.size,
            mime_type: file.type || 'application/octet-stream',
            is_current: true,
          })
          .select('id')
          .single();
        if (vErr || !vRow) throw vErr || new Error('Version creation failed');
        await supabase.from('universal_documents').update({ current_version_id: vRow.id, lifecycle_status: 'TEMP' }).eq('id', existingDoc.id);
        await supabase.from('universal_document_links').update({ document_version_id: vRow.id }).eq('document_id', existingDoc.id).eq('entity_type', 'import_shipment').eq('entity_id', selected.id);
      } else {
        const { data: dRow, error: dErr } = await supabase
          .from('universal_documents')
          .insert({
            title: `${selected.shipment_number} — ${docType}`,
            document_type: docType,
            lifecycle_status: 'TEMP',
            source_module: 'import_control',
            primary_product_id: productId,
            primary_product_source_id: productSourceId,
          })
          .select('id')
          .single();
        if (dErr || !dRow) throw dErr || new Error('Document creation failed');
        docId = dRow.id;
        const { data: vRow, error: vErr } = await supabase
          .from('universal_document_versions')
          .insert({
            document_id: docId,
            version_number: 1,
            storage_bucket: 'documents',
            storage_path: storagePath,
            original_file_name: file.name,
            file_size: file.size,
            mime_type: file.type || 'application/octet-stream',
            is_current: true,
          })
          .select('id')
          .single();
        if (vErr || !vRow) throw vErr || new Error('Version creation failed');
        await supabase.from('universal_documents').update({ current_version_id: vRow.id }).eq('id', docId);
        await supabase.from('universal_document_links').insert({
          document_id: docId,
          document_version_id: vRow.id,
          entity_type: 'import_shipment',
          entity_id: selected.id,
          product_id: productId,
          product_source_id: productSourceId,
          is_primary: true,
        });
      }

      if (reqId) {
        await supabase.from('import_shipment_requirements').update({ fulfillment_status: 'received' }).eq('id', reqId);
      }
      showToast({ type: 'success', title: 'Uploaded', message: `${file.name} uploaded — awaiting review.` });
      await Promise.all([loadShipments(), loadDetail(selected)]);
    } catch (e) {
      showToast({ type: 'error', title: 'Upload failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenPreview = async (bucket: string, path: string, title: string) => {
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 180);
    if (error || !data?.signedUrl) {
      showToast({ type: 'error', title: 'Preview unavailable', message: error?.message || 'Could not sign URL.' });
      return;
    }
    const lower = title.toLowerCase();
    const mime = lower.endsWith('.png') ? 'image/png' : (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) ? 'image/jpeg' : 'application/pdf';
    setPreviewDoc({ title, url: data.signedUrl, mime });
  };

  const handleDownload = async (bucket: string, path: string, filename: string) => {
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 120);
    if (error || !data?.signedUrl) return;
    const a = document.createElement('a');
    a.href = data.signedUrl;
    a.download = filename;
    a.rel = 'noopener noreferrer';
    a.click();
  };

  const handleApproveRow = async (reqId: string | null, extUpload: ExternalUploadRow | null, rowKey: string) => {
    if (!selected || !canManageShipments) return;
    setBusyKey(rowKey);
    try {
      if (extUpload && extUpload.review_status === 'pending_review') {
        const { error } = await supabase.rpc('accept_external_shipment_upload', { p_upload_id: extUpload.id });
        if (error) throw error;
      }
      if (reqId) {
        const { error } = await supabase
          .from('import_shipment_requirements')
          .update({ fulfillment_status: 'verified', verified_at: new Date().toISOString() })
          .eq('id', reqId);
        if (error) throw error;
      }
      showToast({ type: 'success', title: 'Approved', message: 'Document approved and saved to Document Bank.' });
      await Promise.all([loadShipments(), loadDetail(selected)]);
    } catch (e) {
      showToast({ type: 'error', title: 'Approval failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmReject = async () => {
    if (!selected || !rejectTarget || !rejectReason.trim()) return;
    setBusyKey(rejectTarget.key);
    try {
      if (rejectTarget.uploadId) {
        const { error } = await supabase.rpc('reject_external_shipment_upload', {
          p_upload_id: rejectTarget.uploadId,
          p_reason: rejectReason.trim(),
        });
        if (error) throw error;
      }
      if (rejectTarget.reqId) {
        await supabase
          .from('import_shipment_requirements')
          .update({ fulfillment_status: 'rejected' })
          .eq('id', rejectTarget.reqId);
      }
      setRejectTarget(null);
      setRejectReason('');
      showToast({ type: 'success', title: 'Rejected', message: 'Rejection reason recorded; replacement upload enabled.' });
      await Promise.all([loadShipments(), loadDetail(selected)]);
    } catch (e) {
      showToast({ type: 'error', title: 'Reject failed', message: e instanceof Error ? e.message : String(e) });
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

  // Summary strip counts
  const summary = useMemo(() => {
    let docsPending = 0;
    let awaitingApproval = 0;
    let inTransit = 0;
    let arrived = 0;
    let completed = 0;
    for (const s of shipments) {
      const st = listDocStats[s.id];
      if (st) {
        docsPending += st.pending;
        awaitingApproval += st.awaiting;
      }
      const norm = (s.status || '').toLowerCase();
      if (norm === 'completed' || norm === 'closed') completed += 1;
      else if (norm === 'arrived' || norm === 'customs_clearance' || norm === 'warehouse_received') arrived += 1;
      else if (norm === 'in_transit' || norm === 'shipped') inTransit += 1;
    }
    return { active: shipments.length - completed, docsPending, awaitingApproval, inTransit, arrived, completed };
  }, [shipments, listDocStats]);

  // Unified 12-document tracking table rows for selected shipment
  const docRows = useMemo(() => {
    if (!selected) return [];
    const out: Array<{
      key: string;
      name: string;
      docType: string;
      scopeLabel: string;
      groupHeader?: string;
      productId: string | null;
      productSourceId: string | null;
      required: boolean;
      reqId: string | null;
      doc: ShipmentDocumentRow | null;
      extUpload: ExternalUploadRow | null;
      statusKey: SimpleDocStatus;
      uploadedBy: string;
      lastUpdated: string;
    }> = [];

    // 4 Shipment-level rows (ONCE)
    for (const def of SHIPMENT_LEVEL_CHECKLIST) {
      const req = requirements.find((r) => !r.shipment_item_id && matchesChecklistDefinition(r.document_type, def)) || null;
      const doc = documents.find((d) => !d.product_id && matchesChecklistDefinition(d.document_type, def)) || null;
      const ext = req ? externalUploads.find((u) => u.requirement_id === req.id) || null : null;
      const statusKey = mapToSimpleDocStatus({
        fulfillmentStatus: req?.fulfillment_status,
        effectiveStatus: req?.effective_status,
        hasFile: Boolean(doc?.storage_path),
        hasPendingExternalUpload: ext?.review_status === 'pending_review',
        hasRejectedExternalUpload: ext?.review_status === 'rejected',
        documentTitle: doc?.title,
      });
      out.push({
        key: `ship-${def.key}`,
        name: def.label,
        docType: def.docType,
        scopeLabel: 'Shipment-level',
        productId: null,
        productSourceId: null,
        required: def.requiredByDefault,
        reqId: req?.id || null,
        doc,
        extUpload: ext,
        statusKey,
        uploadedBy: ext ? (ext.inviter_name || ext.inviter_email || 'India Partner') : doc ? 'Avira' : '—',
        lastUpdated: (ext?.created_at || doc?.created_at || req?.verified_at || '').slice(0, 10) || '—',
      });
    }

    // 8 Product-level rows grouped by product
    const activeItems = items.length > 0
      ? items
      : [{ id: '__default__', shipment_id: selected.id, product_id: '', product_source_id: null, shipped_qty: null, uom: null, products: { product_name: 'Shipment Product', product_code: '' }, product_sources: null }];

    for (const item of activeItems) {
      const pName = item.products?.product_name || 'Product';
      const mfg = item.product_sources?.supplier_name ? ` · ${item.product_sources.supplier_name}` : '';
      for (let i = 0; i < PRODUCT_LEVEL_CHECKLIST.length; i += 1) {
        const def = PRODUCT_LEVEL_CHECKLIST[i];
        const req = requirements.find(
          (r) => (item.id === '__default__' || r.shipment_item_id === item.id) && matchesChecklistDefinition(r.document_type, def)
        ) || null;
        const doc = documents.find(
          (d) => (!item.product_id || d.product_id === item.product_id) && matchesChecklistDefinition(d.document_type, def)
        ) || null;
        const ext = req ? externalUploads.find((u) => u.requirement_id === req.id) || null : null;
        const statusKey = mapToSimpleDocStatus({
          fulfillmentStatus: req?.fulfillment_status,
          effectiveStatus: req?.effective_status,
          hasFile: Boolean(doc?.storage_path),
          hasPendingExternalUpload: ext?.review_status === 'pending_review',
          hasRejectedExternalUpload: ext?.review_status === 'rejected',
          documentTitle: doc?.title,
        });
        out.push({
          key: `prod-${item.id}-${def.key}`,
          name: def.label,
          docType: def.docType,
          scopeLabel: pName,
          groupHeader: i === 0 ? `${pName}${mfg}${item.shipped_qty ? ` (${item.shipped_qty.toLocaleString()} ${item.uom || 'kg'})` : ''}` : undefined,
          productId: item.product_id || null,
          productSourceId: item.product_source_id || null,
          required: def.requiredByDefault,
          reqId: req?.id || null,
          doc,
          extUpload: ext,
          statusKey,
          uploadedBy: ext ? (ext.inviter_name || ext.inviter_email || 'India Partner') : doc ? 'Avira' : '—',
          lastUpdated: (ext?.created_at || doc?.created_at || req?.verified_at || '').slice(0, 10) || '—',
        });
      }
    }
    return out;
  }, [selected, items, requirements, documents, externalUploads]);

  // ===========================================================================
  // MAIN IMPORT DASHBOARD (clean summary strip + single scannable table)
  // ===========================================================================
  if (!selected) {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-gray-600">
            <span><strong className="text-gray-900 tabular-nums">{summary.active}</strong> Active imports</span>
            <span><strong className="text-amber-700 tabular-nums">{summary.docsPending}</strong> Documents pending</span>
            <span><strong className="text-amber-700 tabular-nums">{summary.awaitingApproval}</strong> Awaiting approval</span>
            <span><strong className="text-blue-700 tabular-nums">{summary.inTransit}</strong> In transit</span>
            <span><strong className="text-blue-700 tabular-nums">{summary.arrived}</strong> Arrived</span>
            <span><strong className="text-emerald-700 tabular-nums">{summary.completed}</strong> Completed</span>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void loadShipments()} className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-gray-200 rounded-lg bg-white hover:bg-gray-50">
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
            {canManageShipments && (
              <button type="button" onClick={() => setShowCreate((v) => !v)} className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded-lg hover:bg-blue-700">
                <Plus className="w-3.5 h-3.5" /> New Shipment
              </button>
            )}
          </div>
        </div>

        {showCreate && (
          <div className="bg-white border border-gray-200 rounded-lg p-3 flex flex-wrap items-end gap-2 text-xs">
            <label className="space-y-1"><span className="text-gray-500">Shipment Ref</span><input value={newShip.shipment_number} onChange={(e) => setNewShip({ ...newShip, shipment_number: e.target.value })} placeholder="SHP-26-..." className="block px-2.5 py-1.5 border border-gray-200 rounded-md" /></label>
            <label className="space-y-1"><span className="text-gray-500">Origin</span><input value={newShip.origin_country} onChange={(e) => setNewShip({ ...newShip, origin_country: e.target.value })} className="block px-2.5 py-1.5 border border-gray-200 rounded-md" /></label>
            <label className="space-y-1"><span className="text-gray-500">Destination Port</span><input value={newShip.port_of_discharge} onChange={(e) => setNewShip({ ...newShip, port_of_discharge: e.target.value })} className="block px-2.5 py-1.5 border border-gray-200 rounded-md" /></label>
            <button type="button" disabled={busyKey === 'create-ship'} onClick={() => void handleCreateShipment()} className="px-3 py-1.5 bg-blue-600 text-white rounded-md font-medium">Save</button>
            <button type="button" onClick={() => setShowCreate(false)} className="px-2.5 py-1.5 border border-gray-200 rounded-md">Cancel</button>
          </div>
        )}

        {listError && <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{listError}</div>}

        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 border-b border-gray-200 text-gray-500">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">Shipment</th>
                  <th className="px-4 py-2.5 text-left font-medium">Products</th>
                  <th className="px-4 py-2.5 text-left font-medium">Manufacturer</th>
                  <th className="px-4 py-2.5 text-left font-medium">Origin → Destination</th>
                  <th className="px-4 py-2.5 text-left font-medium">Vessel</th>
                  <th className="px-4 py-2.5 text-left font-medium">ETD</th>
                  <th className="px-4 py-2.5 text-left font-medium">ETA</th>
                  <th className="px-4 py-2.5 text-left font-medium">Documents approved</th>
                  <th className="px-4 py-2.5 text-left font-medium">Pending actions</th>
                  <th className="px-4 py-2.5 text-left font-medium">Overall status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {loading ? (
                  <tr><td colSpan={10} className="px-4 py-10 text-center text-gray-400">Loading shipments…</td></tr>
                ) : shipments.length === 0 ? (
                  <tr><td colSpan={10} className="px-4 py-10 text-center text-gray-400">No active shipments found.</td></tr>
                ) : shipments.map((s) => {
                  const st = listDocStats[s.id] || { approved: 0, total: 12, pending: 12, awaiting: 0 };
                  const badge = formatOverallShipmentStatus(s.status);
                  return (
                    <tr
                      key={s.id}
                      onClick={() => void loadDetail(s)}
                      className="cursor-pointer hover:bg-blue-50/40 transition"
                    >
                      <td className="px-4 py-3 font-mono font-semibold text-blue-700 whitespace-nowrap">{s.shipment_number}</td>
                      <td className="px-4 py-3 text-gray-800">{(listItems[s.id] || []).join(', ') || '—'}</td>
                      <td className="px-4 py-3 text-gray-600">{(listSuppliers[s.id] || []).join(', ') || '—'}</td>
                      <td className="px-4 py-3 text-gray-600 whitespace-nowrap">{s.origin_country || '—'} → {s.port_of_discharge || 'Indonesia'}</td>
                      <td className="px-4 py-3 text-gray-600">{s.vessel_name || '—'}</td>
                      <td className="px-4 py-3 text-gray-600 tabular-nums whitespace-nowrap">{s.etd ? s.etd.slice(0, 10) : '—'}</td>
                      <td className="px-4 py-3 text-gray-600 tabular-nums whitespace-nowrap">{s.eta ? s.eta.slice(0, 10) : '—'}</td>
                      <td className="px-4 py-3 tabular-nums">
                        <span className={st.approved === st.total && st.total > 0 ? 'text-emerald-700 font-semibold' : 'text-gray-700'}>
                          {st.approved}/{st.total || 12}
                        </span>
                      </td>
                      <td className="px-4 py-3 tabular-nums text-gray-700">{listActionCounts[s.id] || 0}</td>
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
      </div>
    );
  }

  // ===========================================================================
  // SHIPMENT DETAIL — ONE SIMPLE DOCUMENT TRACKING TABLE
  // ===========================================================================
  const overall = formatOverallShipmentStatus(selected.status);
  const stageIdx = getTimelineStageIndex(selected.status);
  const approvedCount = docRows.filter((r) => r.statusKey === 'approved').length;

  return (
    <div className="space-y-5">
      {/* Compact Header */}
      <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <button type="button" onClick={() => setSelected(null)} className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-900">
              <ArrowLeft className="w-3.5 h-3.5" /> Shipments
            </button>
            <span className="text-gray-300">/</span>
            <h2 className="text-base font-semibold font-mono text-gray-900">{selected.shipment_number}</h2>
            <span className={`px-2 py-0.5 rounded-full border text-[11px] font-medium ${overall.className}`}>{overall.label}</span>
            {skiStatus && (
              <span className="px-2 py-0.5 rounded-full border bg-gray-50 border-gray-200 text-gray-600 text-[11px]">
                SKI: {skiStatus.replace(/_/g, ' ')}
              </span>
            )}
          </div>
          {canManageShipments && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busyKey === 'copy-link'}
                onClick={() => void handleCopyIndiaLink(false)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
              >
                <Copy className="w-3.5 h-3.5" /> Copy India Link
              </button>
              <button
                type="button"
                disabled={busyKey === 'regen-link'}
                onClick={() => void handleCopyIndiaLink(true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                title="Revoke previous link and generate a new direct bearer link"
              >
                <RotateCw className="w-3.5 h-3.5" /> Regenerate
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-gray-600">
          <span><span className="text-gray-400">Products:</span> {items.map((i) => i.products?.product_name).filter(Boolean).join(', ') || '—'}</span>
          <span><span className="text-gray-400">Supplier:</span> {items.map((i) => i.product_sources?.supplier_name).filter(Boolean).join(', ') || '—'}</span>
          <span><span className="text-gray-400">Route:</span> {selected.origin_country || '—'} → {selected.port_of_discharge || 'Indonesia'}</span>
          <span><span className="text-gray-400">Vessel:</span> {selected.vessel_name || '—'}{selected.voyage_number ? ` / ${selected.voyage_number}` : ''}</span>
          <span><span className="text-gray-400">Container:</span> {selected.container_number || '—'}</span>
          <span><span className="text-gray-400">ETD:</span> {selected.etd ? selected.etd.slice(0, 10) : '—'}</span>
          <span><span className="text-gray-400">ETA:</span> {selected.eta ? selected.eta.slice(0, 10) : '—'}</span>
        </div>
      </div>

      {/* ONE COMPREHENSIVE DOCUMENT TRACKING TABLE */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-gray-100 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-900">
            Document Checklist <span className="text-gray-400 font-normal ml-1">({approvedCount}/{docRows.length} approved)</span>
          </h3>
          {loadingDetail && <span className="text-[11px] text-gray-400">Refreshing…</span>}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 border-b border-gray-200 text-gray-500">
              <tr>
                <th className="px-4 py-2 text-left font-medium">Document name</th>
                <th className="px-3 py-2 text-left font-medium">Scope</th>
                <th className="px-3 py-2 text-left font-medium">Required</th>
                <th className="px-3 py-2 text-left font-medium">Received file</th>
                <th className="px-3 py-2 text-left font-medium">Document status</th>
                <th className="px-3 py-2 text-left font-medium">Uploaded by</th>
                <th className="px-3 py-2 text-left font-medium">Last updated</th>
                <th className="px-4 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {docRows.map((row) => {
                const meta = SIMPLE_DOC_STATUS_META[row.statusKey];
                const fileBucket = row.extUpload?.review_status === 'pending_review' ? 'documents' : (row.doc?.storage_bucket || 'documents');
                const filePath = row.extUpload?.review_status === 'pending_review' ? row.extUpload.storage_path : row.doc?.storage_path;
                const fileName = row.extUpload?.review_status === 'pending_review' ? row.extUpload.original_filename : row.doc?.original_file_name;
                const hasFile = Boolean(filePath);
                const showApproveReject = canManageShipments && hasFile && row.statusKey !== 'approved';
                return (
                  <Fragment key={row.key}>
                    {row.groupHeader && (
                      <tr className="bg-gray-50/70">
                        <td colSpan={8} className="px-4 py-1.5 text-[11px] font-semibold text-gray-700">
                          {row.groupHeader}
                        </td>
                      </tr>
                    )}
                    <tr className="hover:bg-gray-50/40">
                      <td className="px-4 py-2 font-medium text-gray-900 whitespace-nowrap">{row.name}</td>
                      <td className="px-3 py-2 text-gray-500 whitespace-nowrap">{row.scopeLabel}</td>
                      <td className="px-3 py-2 text-gray-500">{row.required ? 'Yes' : 'Optional'}</td>
                      <td className="px-3 py-2 text-gray-700 max-w-[200px] truncate" title={fileName || ''}>
                        {fileName || <span className="text-gray-300">—</span>}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-medium ${meta.badgeClass}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                          {meta.label}
                        </span>
                        {row.extUpload?.review_status === 'rejected' && row.extUpload.rejection_reason && (
                          <div className="text-[10px] text-red-700 mt-0.5">{row.extUpload.rejection_reason}</div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-gray-500 whitespace-nowrap">{row.uploadedBy}</td>
                      <td className="px-3 py-2 text-gray-500 tabular-nums whitespace-nowrap">{row.lastUpdated}</td>
                      <td className="px-4 py-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {!hasFile ? (
                            <label className="inline-flex items-center gap-1 px-2 py-1 rounded border border-blue-200 bg-blue-50 text-blue-700 text-[11px] font-medium cursor-pointer hover:bg-blue-100">
                              <Upload className="w-3 h-3" /> {busyKey === row.key ? '…' : 'Upload'}
                              <input
                                type="file"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  if (f) void handleUploadFile(f, row.docType, row.productId, row.productSourceId, row.doc, row.reqId, row.key);
                                  e.target.value = '';
                                }}
                              />
                            </label>
                          ) : (
                            <>
                              <button type="button" onClick={() => void handleOpenPreview(fileBucket, filePath!, fileName || row.name)} className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-50"><Eye className="w-3 h-3" /> View</button>
                              <button type="button" onClick={() => void handleDownload(fileBucket, filePath!, fileName || `${row.name}.pdf`)} className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-50"><Download className="w-3 h-3" /></button>
                              <label className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-50 cursor-pointer">
                                Replace
                                <input
                                  type="file"
                                  className="hidden"
                                  onChange={(e) => {
                                    const f = e.target.files?.[0];
                                    if (f) void handleUploadFile(f, row.docType, row.productId, row.productSourceId, row.doc, row.reqId, row.key);
                                    e.target.value = '';
                                  }}
                                />
                              </label>
                              {showApproveReject && (
                                <>
                                  <button type="button" disabled={busyKey === row.key} onClick={() => void handleApproveRow(row.reqId, row.extUpload, row.key)} className="inline-flex items-center gap-0.5 px-2 py-1 rounded bg-emerald-600 text-white text-[11px] hover:bg-emerald-700 disabled:opacity-50"><CheckCircle2 className="w-3 h-3" /> Approve</button>
                                  <button type="button" onClick={() => { setRejectTarget({ key: row.key, reqId: row.reqId, uploadId: row.extUpload?.id || null, name: row.name }); setRejectReason(''); }} className="inline-flex items-center gap-0.5 px-2 py-1 rounded bg-red-600 text-white text-[11px] hover:bg-red-700"><XCircle className="w-3 h-3" /> Reject</button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Reject Reason Modal */}
      {rejectTarget && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-gray-200 shadow-lg max-w-md w-full p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h4 className="font-semibold text-sm text-gray-900">Reject {rejectTarget.name}</h4>
              <button type="button" onClick={() => setRejectTarget(null)}><X className="w-4 h-4 text-gray-400" /></button>
            </div>
            <textarea
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              rows={3}
              placeholder="Enter required rejection reason..."
              className="w-full px-3 py-2 border border-gray-200 rounded-lg"
            />
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRejectTarget(null)} className="px-3 py-1.5 border border-gray-200 rounded-lg">Cancel</button>
              <button type="button" disabled={!rejectReason.trim() || busyKey === rejectTarget.key} onClick={() => void handleConfirmReject()} className="px-3 py-1.5 bg-red-600 text-white rounded-lg font-medium disabled:opacity-50">Confirm Reject</button>
            </div>
          </div>
        </div>
      )}

      {/* In-App Preview Modal */}
      {previewDoc && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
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

      {/* Compact Shipping Tracking Section */}
      <div className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2"><Ship className="w-4 h-4 text-blue-600" /> Shipping Tracking</h3>
          {canManageShipments && (
            <button type="button" disabled={busyKey === 'save-shipping'} onClick={() => void handleSaveShipping()} className="inline-flex items-center gap-1 px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-medium hover:bg-blue-700 disabled:opacity-50">
              <Save className="w-3.5 h-3.5" /> Save Shipping
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {SHIPPING_TIMELINE_STAGES.map((st, idx) => (
            <div key={st.key} className="flex items-center gap-1.5">
              <span className={`px-2 py-0.5 rounded-full border ${idx <= stageIdx ? 'bg-blue-50 border-blue-200 text-blue-700 font-medium' : 'bg-gray-50 border-gray-200 text-gray-400'}`}>{st.label}</span>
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

      {/* Simple Actionable Pending Actions Table */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-gray-100">
          <h3 className="text-sm font-semibold text-gray-900">Pending Actions ({pendingActions.length})</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-gray-50 border-b border-gray-200 text-gray-500">
              <tr>
                <th className="px-4 py-2 text-left font-medium">Pending item</th>
                <th className="px-3 py-2 text-left font-medium">Shipment</th>
                <th className="px-3 py-2 text-left font-medium">Responsible person</th>
                <th className="px-3 py-2 text-left font-medium">Due date</th>
                <th className="px-4 py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {pendingActions.length === 0 ? (
                <tr><td colSpan={5} className="px-4 py-4 text-center text-gray-400">No open pending actions.</td></tr>
              ) : pendingActions.map((a) => (
                <tr key={a.id}>
                  <td className="px-4 py-2 text-gray-900 font-medium">{a.title}</td>
                  <td className="px-3 py-2 font-mono text-gray-600">{selected.shipment_number}</td>
                  <td className="px-3 py-2 text-gray-600">{a.external_party_id ? 'External Partner' : a.internal_owner_id ? 'Avira Team' : 'Unassigned'}</td>
                  <td className="px-3 py-2 text-gray-600 tabular-nums">{a.due_date ? a.due_date.slice(0, 10) : '—'}</td>
                  <td className="px-4 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => showToast({ type: 'info', title: 'Email Reminder', message: 'Outbound sending is disabled during development testing.' })}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 text-[11px] hover:bg-gray-50"
                    >
                      <Mail className="w-3 h-3" /> Send Email
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Clean Email Thread Viewer (kunal@avira.co.id only) */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <div className="px-4 py-2.5 border-b border-gray-100 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-gray-900">Email Conversations ({communications.length})</h3>
          <span className="text-[11px] text-gray-500">Mailbox: <span className="font-mono">kunal@avira.co.id</span> only</span>
        </div>
        <div className="divide-y divide-gray-100 text-xs">
          {communications.length === 0 ? (
            <div className="px-4 py-4 text-center text-gray-400">No linked email threads yet.</div>
          ) : communications.map((c) => (
            <div key={c.id} className="px-4 py-2.5">
              <button
                type="button"
                onClick={() => setExpandedEmailId(expandedEmailId === c.id ? null : c.id)}
                className="w-full flex items-center justify-between gap-2 text-left"
              >
                <div className="min-w-0">
                  <span className="font-medium text-gray-900">{c.subject || '(No subject)'}</span>
                  <span className="text-gray-400 ml-2">{c.sender_name || c.sender_email || ''}</span>
                </div>
                <span className="text-[11px] text-gray-400 tabular-nums whitespace-nowrap">{c.event_at ? c.event_at.slice(0, 10) : ''}</span>
              </button>
              {expandedEmailId === c.id && (
                <div className="mt-2 p-2.5 bg-gray-50 rounded border border-gray-100 text-gray-700 whitespace-pre-wrap text-[11px]">
                  {c.body_text || '(Empty message body)'}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Existing PI -> Batches Inward Completion Strip */}
      <div className="bg-white border border-gray-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="space-y-0.5">
          <div className="font-semibold text-gray-900">Purchase Invoice & Warehouse Inward</div>
          <div className="text-gray-500">
            {linkedPis.length > 0
              ? linkedPis.map((p) => `${p.invoice_number} (${p.total_received}/${p.total_ordered} received${p.batch_numbers.length ? ` · ${p.batch_numbers.join(', ')}` : ''})`).join(' · ')
              : 'No existing Purchase Invoice linked yet.'}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canManageShipments && (
            <>
              <select value={linkPiSelection} onChange={(e) => setLinkPiSelection(e.target.value)} className="px-2 py-1.5 border border-gray-200 rounded-md text-xs">
                <option value="">Link existing PI…</option>
                {piOptions.map((p) => <option key={p.id} value={p.id}>{p.invoice_number}</option>)}
              </select>
              <button type="button" disabled={!linkPiSelection || busyKey === 'link-pi'} onClick={() => void handleLinkPi()} className="px-2.5 py-1.5 border border-gray-200 rounded-md hover:bg-gray-50 disabled:opacity-50">Link</button>
            </>
          )}
          <button type="button" onClick={() => setCurrentPage('batches')} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-gray-900 text-white font-medium hover:bg-gray-800">
            Open Batches Inward <ExternalLink className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  );
}
