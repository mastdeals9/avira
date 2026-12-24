import { useEffect, useState } from 'react';
import { X, Eye, Link2, CheckCircle2, Mail } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import type { DrawerExtractionOption } from './DocumentCellDrawer';

interface RequirementOption {
  id: string;
  shipment_id: string;
  shipment_number: string;
  document_type: string;
  fulfillment_status: string;
}

export function ExtractionQueueDrawer({
  open,
  onClose,
  extractions,
  canManage,
  onPreviewDocId,
  onRefresh,
}: {
  open: boolean;
  onClose: () => void;
  extractions: DrawerExtractionOption[];
  canManage: boolean;
  onPreviewDocId: (universalDocumentId: string, filename: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [filter, setFilter] = useState<'pending_review' | 'verified' | 'all'>('pending_review');
  const [reqOptions, setReqOptions] = useState<RequirementOption[]>([]);
  const [targetByExt, setTargetByExt] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void (async () => {
      const { data } = await supabase
        .from('import_shipment_requirements')
        .select('id, shipment_id, document_type, fulfillment_status, import_shipments(shipment_number)')
        .order('document_type');
      if (!active) return;
      setReqOptions(
        ((data || []) as Array<Record<string, unknown>>).map((r) => {
          const sh = Array.isArray(r.import_shipments) ? r.import_shipments[0] : r.import_shipments;
          return {
            id: String(r.id),
            shipment_id: String(r.shipment_id),
            shipment_number: String((sh as { shipment_number?: string } | null)?.shipment_number || 'Shipment'),
            document_type: String(r.document_type),
            fulfillment_status: String(r.fulfillment_status),
          };
        })
      );
    })();
    return () => {
      active = false;
    };
  }, [open]);

  if (!open) return null;

  const visible = extractions.filter((e) => (filter === 'all' ? true : e.extraction_status === filter));

  const handleAssign = async (ext: DrawerExtractionOption) => {
    const reqId = targetByExt[ext.id];
    if (!reqId) return;
    setBusyId(ext.id);
    try {
      const { error } = await supabase.rpc('assign_extraction_to_requirement', {
        p_extraction_id: ext.id,
        p_requirement_id: reqId,
        p_link_role: 'primary',
      });
      if (error) throw error;
      showToast({ type: 'success', title: 'Assigned', message: `${ext.original_filename} linked to requirement (awaiting review).` });
      await onRefresh();
    } catch (e) {
      showToast({ type: 'error', title: 'Assign failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex justify-end">
      <div className="bg-white w-full max-w-2xl h-full shadow-2xl border-l border-gray-200 flex flex-col text-xs">
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Mail className="w-4 h-4 text-blue-600" />
            <h3 className="text-sm font-semibold text-gray-900">Email Attachment Review Queue ({extractions.length})</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1 text-gray-400 hover:text-gray-700"><X className="w-4 h-4" /></button>
        </div>

        <div className="px-4 py-2 border-b border-gray-100 flex items-center gap-1.5">
          {([
            ['pending_review', `Pending review (${extractions.filter((e) => e.extraction_status === 'pending_review').length})`],
            ['verified', `Assigned / Verified (${extractions.filter((e) => e.extraction_status === 'verified').length})`],
            ['all', `All (${extractions.length})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                filter === key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-gray-100">
          {visible.length === 0 ? (
            <div className="p-8 text-center text-gray-400">No attachments in this view.</div>
          ) : visible.map((ext) => (
            <div key={ext.id} className="p-3 space-y-2 hover:bg-gray-50/60">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium text-gray-900 truncate">{ext.original_filename}</div>
                  <div className="text-[11px] text-gray-500 flex items-center gap-2 mt-0.5 flex-wrap">
                    <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-medium text-[10px]">
                      {ext.detected_document_type || 'UNCLASSIFIED'}
                    </span>
                    {ext.confidence != null && <span>{Math.round(ext.confidence * 100)}% conf</span>}
                    <span className={ext.extraction_status === 'verified' ? 'text-emerald-700 inline-flex items-center gap-0.5' : 'text-amber-700'}>
                      {ext.extraction_status === 'verified' && <CheckCircle2 className="w-3 h-3" />}
                      {ext.extraction_status.replace(/_/g, ' ')}
                    </span>
                  </div>
                </div>
                {ext.universal_document_id && (
                  <button
                    type="button"
                    onClick={() => onPreviewDocId(ext.universal_document_id!, ext.original_filename)}
                    className="inline-flex items-center gap-1 px-2 py-1 border border-gray-200 rounded bg-white hover:bg-gray-50 shrink-0"
                  >
                    <Eye className="w-3 h-3" /> Preview
                  </button>
                )}
              </div>

              {canManage && ext.universal_document_id && (
                <div className="flex items-center gap-1.5">
                  <select
                    value={targetByExt[ext.id] || ''}
                    onChange={(e) => setTargetByExt((prev) => ({ ...prev, [ext.id]: e.target.value }))}
                    className="flex-1 min-w-0 px-2 py-1 border border-gray-200 rounded bg-white text-[11px]"
                  >
                    <option value="">Assign to shipment requirement…</option>
                    {reqOptions.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.shipment_number} · {r.document_type} ({r.fulfillment_status})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!targetByExt[ext.id] || busyId === ext.id}
                    onClick={() => void handleAssign(ext)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-600 text-white rounded text-[11px] font-medium hover:bg-blue-700 disabled:opacity-40 shrink-0"
                  >
                    <Link2 className="w-3 h-3" /> {busyId === ext.id ? 'Linking…' : 'Assign'}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
