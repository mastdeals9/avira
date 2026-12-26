import { useCallback, useEffect, useMemo, useState } from 'react';
import { Upload, CheckCircle2, AlertTriangle, Ship, FileText, RefreshCw, Save } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { validateExternalUpload } from '../utils/importExternalPortal';
import {
  SIMPLE_DOC_STATUS_META,
  SHIPPING_TIMELINE_STAGES,
  getTimelineStageIndex,
  mapToSimpleDocStatus,
  formatOverallShipmentStatus,
  formatShortDocLabel,
} from '../utils/importDocumentChecklist';

interface PortalShipment {
  id: string;
  shipment_number: string;
  transport_mode: string;
  origin_country: string | null;
  port_of_loading: string | null;
  port_of_discharge: string | null;
  shipping_line: string | null;
  vessel_name: string | null;
  voyage_number: string | null;
  container_number: string | null;
  seal_number: string | null;
  bl_awb_number: string | null;
  etd: string | null;
  actual_departure: string | null;
  eta: string | null;
  actual_arrival: string | null;
  status: string;
}

interface PortalItem {
  id: string;
  product_id: string;
  shipped_qty: number | null;
  uom: string | null;
  products?: { product_name?: string; product_code?: string } | null;
  product_sources?: { supplier_name?: string | null } | null;
}

interface PortalRequirement {
  id: string;
  shipment_item_id: string | null;
  document_type: string;
  document_scope?: string;
  effective_status: string;
  fulfillment_status: string;
  original_required: boolean;
  correction_note?: string | null;
  link_count?: number;
  has_file?: boolean;
}

interface PortalPermissions {
  is_document_scoped: boolean;
  allow_upload: boolean;
  allow_reply: boolean;
  allow_logistics_update: boolean;
}

interface PortalUpload {
  id: string;
  requirement_id: string | null;
  original_filename: string;
  safe_filename: string;
  quarantine_status: string;
  review_status: string;
  rejection_reason: string | null;
  created_at: string;
  reviewed_at: string | null;
}

async function fileToBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < buf.byteLength; i += 1) binary += String.fromCharCode(buf[i]);
  return btoa(binary);
}

export default function ImportPartnerPortal() {
  const token = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('token')?.trim() || ''
    : '';

  const [loading, setLoading] = useState(Boolean(token));
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shipment, setShipment] = useState<PortalShipment | null>(null);
  const [items, setItems] = useState<PortalItem[]>([]);
  const [requirements, setRequirements] = useState<PortalRequirement[]>([]);
  const [uploads, setUploads] = useState<PortalUpload[]>([]);
  const [permissions, setPermissions] = useState<PortalPermissions>({
    is_document_scoped: false,
    allow_upload: true,
    allow_reply: true,
    allow_logistics_update: false,
  });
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
  });

  const invokeDirect = useCallback(async (body: Record<string, unknown>) => {
    const { data: res, error: fnErr } = await supabase.functions.invoke('import-partner-portal-api', {
      body,
      headers: { 'x-portal-token': token },
    });
    if (fnErr) throw new Error(fnErr.message || 'Unable to connect to portal.');
    if (res?.error) throw new Error(String(res.error));
    return res;
  }, [token]);

  const loadShipment = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await invokeDirect({ action: 'get_shipment' });
      const s = res.shipment as PortalShipment | null;
      setShipment(s);
      setItems((res.items || []) as PortalItem[]);
      setRequirements((res.requirements || []) as PortalRequirement[]);
      setUploads((res.uploads || []) as PortalUpload[]);
      if (res.permissions) {
        const p = res.permissions as Partial<PortalPermissions>;
        setPermissions({
          is_document_scoped: Boolean(p.is_document_scoped),
          allow_upload: p.allow_upload !== false,
          allow_reply: p.allow_reply !== false,
          allow_logistics_update: Boolean(p.allow_logistics_update),
        });
      }
      if (s) {
        setShipForm({
          shipping_line: s.shipping_line || '',
          vessel_name: s.vessel_name || '',
          voyage_number: s.voyage_number || '',
          container_number: s.container_number || '',
          seal_number: s.seal_number || '',
          bl_awb_number: s.bl_awb_number || '',
          port_of_loading: s.port_of_loading || '',
          port_of_discharge: s.port_of_discharge || '',
          etd: s.etd ? s.etd.slice(0, 10) : '',
          actual_departure: s.actual_departure ? s.actual_departure.slice(0, 10) : '',
          eta: s.eta ? s.eta.slice(0, 10) : '',
          actual_arrival: s.actual_arrival ? s.actual_arrival.slice(0, 10) : '',
        });
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'This link is invalid, expired, or has been revoked.');
    } finally {
      setLoading(false);
    }
  }, [token, invokeDirect]);

  useEffect(() => {
    void loadShipment();
  }, [loadShipment]);

  const handleFileUpload = async (file: File, requirementId: string | null, rowKey: string, docLabel: string) => {
    const check = validateExternalUpload(file);
    if (!check.ok) {
      setError(check.error || 'Unsupported file.');
      return;
    }
    setBusyKey(rowKey);
    setError(null);
    setNotice(null);
    try {
      const contentBase64 = await fileToBase64(file);
      await invokeDirect({
        action: 'upload_document',
        requirementId,
        filename: file.name,
        contentType: file.type,
        contentBase64,
        comment: `Uploaded directly for ${docLabel}`,
      });
      setNotice(`"${file.name}" uploaded — Received, awaiting Avira review.`);
      await loadShipment();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveShipping = async () => {
    setBusyKey('shipping');
    setError(null);
    setNotice(null);
    try {
      await invokeDirect({ action: 'update_shipping', ...shipForm });
      setNotice('Shipping details saved.');
      await loadShipment();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not save shipping details.');
    } finally {
      setBusyKey(null);
    }
  };

  const rows = useMemo(() => {
    const itemNameById = new Map<string, string>();
    for (const item of items) {
      itemNameById.set(item.id, item.products?.product_name || 'Product');
    }
    return requirements.map((req) => {
      const up = uploads.find((u) => u.requirement_id === req.id) || null;
      const scopeLabel = req.shipment_item_id
        ? itemNameById.get(req.shipment_item_id) || 'Product'
        : 'Shipment-level';
      const hasLinkedFile = Boolean(req.has_file) || (req.link_count || 0) > 0 || up?.review_status === 'accepted';
      return {
        key: req.id,
        name: formatShortDocLabel(req.document_type),
        scope: scopeLabel,
        required: req.effective_status !== 'optional' && req.effective_status !== 'conditional',
        reqId: req.id,
        latestUpload: up,
        correctionNote: req.correction_note || null,
        hasLinkedFile,
        statusKey: mapToSimpleDocStatus({
          hasRequirement: true,
          fulfillmentStatus: req.fulfillment_status,
          effectiveStatus: req.effective_status,
          hasPendingExternalUpload: up?.review_status === 'pending_review',
          hasRejectedExternalUpload: up?.review_status === 'rejected',
          hasFile: hasLinkedFile,
        }),
      };
    });
  }, [items, requirements, uploads]);

  if (!token) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center p-6">
        <div className="max-w-md w-full border border-gray-200 rounded-xl p-6 text-center space-y-2">
          <AlertTriangle className="w-8 h-8 text-amber-500 mx-auto" />
          <h1 className="text-base font-semibold text-gray-900">Direct Shipment Link Required</h1>
          <p className="text-sm text-gray-600">
            Open the unique shipment link shared by Avira ERP to upload documents and update shipping details. No login or OTP is required.
          </p>
        </div>
      </div>
    );
  }

  const stageIdx = getTimelineStageIndex(shipment?.status);
  const overall = formatOverallShipmentStatus(shipment?.status);
  const approvedCount = rows.filter((r) => r.statusKey === 'approved').length;
  const pendingCount = rows.filter((r) => r.statusKey === 'not_received' || r.statusKey === 'rejected').length;

  return (
    <div className="min-h-screen bg-gray-50/60 text-gray-900">
      <div className="max-w-6xl mx-auto px-4 py-6 space-y-5">
        {/* Compact Header */}
        <div className="bg-white border border-gray-200 rounded-xl px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-lg font-semibold text-gray-900">
                {shipment ? shipment.shipment_number : 'Avira Shipment Workspace'}
              </h1>
              {shipment && (
                <span className={`px-2 py-0.5 text-xs font-medium rounded-full border ${overall.className}`}>
                  {overall.label}
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-1">
              {items.map((i) => i.products?.product_name).filter(Boolean).join(', ') || 'Direct partner workspace'}
              {shipment?.origin_country ? ` · ${shipment.origin_country} → ${shipment.port_of_discharge || 'Indonesia'}` : ''}
              {' · '}{approvedCount}/{rows.length} approved · {pendingCount} pending
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadShipment()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-200 rounded-lg hover:bg-gray-50"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>

        {error && (
          <div className="px-4 py-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">{error}</div>
        )}
        {notice && (
          <div className="px-4 py-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" /> {notice}
          </div>
        )}

        {loading ? (
          <div className="bg-white border border-gray-200 rounded-xl p-12 text-center text-sm text-gray-500">
            Loading shipment…
          </div>
        ) : shipment ? (
          <>
            {/* ONE Simple Document Tracking Table */}
            <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                  <FileText className="w-4 h-4 text-blue-600" /> Required Documents ({approvedCount}/{rows.length} Approved)
                </h2>
                <span className="text-[11px] text-gray-500">
                  Uploads go to Avira review · Approval is completed by Avira
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-gray-50/80 border-b border-gray-200 text-gray-500">
                    <tr>
                      <th className="px-4 py-2.5 text-left font-medium">Document</th>
                      <th className="px-4 py-2.5 text-left font-medium">Scope</th>
                      <th className="px-4 py-2.5 text-left font-medium">Required</th>
                      <th className="px-4 py-2.5 text-left font-medium">Uploaded File</th>
                      <th className="px-4 py-2.5 text-left font-medium">Status</th>
                      <th className="px-4 py-2.5 text-left font-medium">Updated</th>
                      <th className="px-4 py-2.5 text-right font-medium">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {rows.map((r) => {
                      const meta = SIMPLE_DOC_STATUS_META[r.statusKey];
                      const canUpload = r.statusKey !== 'approved' && r.statusKey !== 'not_applicable';
                      return (
                        <tr key={r.key} className="hover:bg-gray-50/50">
                          <td className="px-4 py-2.5 font-medium text-gray-900">{r.name}</td>
                          <td className="px-4 py-2.5 text-gray-600">{r.scope}</td>
                          <td className="px-4 py-2.5 text-gray-500">{r.required ? 'Yes' : 'Optional'}</td>
                          <td className="px-4 py-2.5 text-gray-700">
                            {r.latestUpload
                              ? r.latestUpload.original_filename
                              : r.hasLinkedFile
                              ? <span className="text-emerald-700 font-medium">Received on file</span>
                              : <span className="text-gray-400">—</span>}
                          </td>
                          <td className="px-4 py-2.5">
                            <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[11px] font-medium ${meta.badgeClass}`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                              {meta.label}
                            </span>
                            {r.latestUpload?.review_status === 'rejected' && r.latestUpload.rejection_reason && (
                              <div className="text-[11px] text-red-700 mt-0.5">
                                Reason: {r.latestUpload.rejection_reason}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-gray-500 whitespace-nowrap">
                            {r.latestUpload?.created_at ? r.latestUpload.created_at.slice(0, 10) : '—'}
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            {canUpload ? (
                              <label className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-blue-200 bg-blue-50 text-blue-700 font-medium cursor-pointer hover:bg-blue-100">
                                <Upload className="w-3 h-3" />
                                {busyKey === r.key ? 'Uploading…' : r.latestUpload ? 'Replace' : 'Upload'}
                                <input
                                  type="file"
                                  className="hidden"
                                  disabled={busyKey === r.key}
                                  onChange={(e) => {
                                    const f = e.target.files?.[0];
                                    if (f) void handleFileUpload(f, r.reqId, r.key, r.name);
                                    e.target.value = '';
                                  }}
                                />
                              </label>
                            ) : (
                              <span className="text-[11px] text-gray-400">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Compact Shipping Details & Timeline — only for shipment-level links with logistics permission */}
            {permissions.allow_logistics_update && !permissions.is_document_scoped && (
            <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                  <Ship className="w-4 h-4 text-blue-600" /> Shipping & Container Details
                </h2>
                <button
                  type="button"
                  disabled={busyKey === 'shipping'}
                  onClick={() => void handleSaveShipping()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-medium hover:bg-blue-700 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" /> {busyKey === 'shipping' ? 'Saving…' : 'Save Shipping'}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {SHIPPING_TIMELINE_STAGES.map((st, idx) => (
                  <div key={st.key} className="flex items-center gap-1.5">
                    <span className={`px-2 py-0.5 rounded-full border ${idx <= stageIdx ? 'bg-blue-50 border-blue-200 text-blue-700 font-medium' : 'bg-gray-50 border-gray-200 text-gray-400'}`}>
                      {st.label}
                    </span>
                    {idx < SHIPPING_TIMELINE_STAGES.length - 1 && <span className="text-gray-300">→</span>}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                {[
                  { key: 'shipping_line', label: 'Shipping Line', type: 'text' },
                  { key: 'vessel_name', label: 'Vessel', type: 'text' },
                  { key: 'voyage_number', label: 'Voyage', type: 'text' },
                  { key: 'container_number', label: 'Container No.', type: 'text' },
                  { key: 'seal_number', label: 'Seal No.', type: 'text' },
                  { key: 'bl_awb_number', label: 'BL Number', type: 'text' },
                  { key: 'port_of_loading', label: 'Port of Loading', type: 'text' },
                  { key: 'port_of_discharge', label: 'Port of Discharge', type: 'text' },
                  { key: 'etd', label: 'ETD', type: 'date' },
                  { key: 'actual_departure', label: 'Actual Departure', type: 'date' },
                  { key: 'eta', label: 'ETA', type: 'date' },
                  { key: 'actual_arrival', label: 'Actual Arrival', type: 'date' },
                ].map((f) => (
                  <label key={f.key} className="space-y-1">
                    <span className="text-[11px] text-gray-500 font-medium">{f.label}</span>
                    <input
                      type={f.type}
                      value={(shipForm as Record<string, string>)[f.key]}
                      onChange={(e) => setShipForm({ ...shipForm, [f.key]: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-gray-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                  </label>
                ))}
              </div>
            </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
