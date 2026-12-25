import { useEffect, useState } from 'react';
import { X, CheckCircle2, Eye, Clock, ShieldCheck } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';

interface QueueRow {
  requirement_id: string;
  shipment_id: string;
  shipment_number: string;
  document_type: string;
  approval_workflow: 'standard' | 'draft_controlled';
  reviewer_role: 'import_operations' | 'pharmacist' | 'admin';
  fulfillment_status: string;
  document_id: string;
  version_id: string | null;
  version_number: number | null;
  filename: string;
  storage_bucket: string;
  storage_path: string | null;
  link_role: string | null;
}

export function PendingReviewQueueDrawer({
  open,
  onClose,
  canManage,
  onPreview,
  onApproved,
}: {
  open: boolean;
  onClose: () => void;
  canManage: boolean;
  onPreview: (bucket: string, path: string, title: string) => void;
  onApproved: () => Promise<void>;
}) {
  const [rows, setRows] = useState<QueueRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [roleFilter, setRoleFilter] = useState<'all' | 'import_operations' | 'pharmacist'>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  const loadQueue = async () => {
    setLoading(true);
    try {
      const { data: reqs } = await supabase
        .from('import_shipment_requirements')
        .select('id, shipment_id, document_type, approval_workflow, reviewer_role, fulfillment_status, import_shipments(shipment_number, status)')
        .eq('fulfillment_status', 'received');

      const openReqs = ((reqs || []) as Array<Record<string, unknown>>).filter((r) => {
        const sh = Array.isArray(r.import_shipments) ? r.import_shipments[0] : r.import_shipments;
        const st = String((sh as { status?: string } | null)?.status || '').toLowerCase();
        return st !== 'closed' && st !== 'cancelled';
      });
      if (openReqs.length === 0) {
        setRows([]);
        return;
      }
      const reqIds = openReqs.map((r) => String(r.id));
      const { data: links } = await supabase
        .from('import_requirement_document_links')
        .select('requirement_id, universal_document_id, universal_document_version_id, link_role')
        .in('requirement_id', reqIds);

      const verIds = [...new Set(((links || []) as Array<{ universal_document_version_id: string | null }>).map((l) => l.universal_document_version_id).filter(Boolean))] as string[];
      const verMap = new Map<string, { version_number: number | null; original_file_name: string | null; storage_bucket: string; storage_path: string | null }>();
      if (verIds.length > 0) {
        const { data: vers } = await supabase
          .from('universal_document_versions')
          .select('id, version_number, original_file_name, storage_bucket, storage_path')
          .in('id', verIds);
        for (const v of (vers || []) as Array<{ id: string; version_number: number | null; original_file_name: string | null; storage_bucket: string | null; storage_path: string | null }>) {
          verMap.set(v.id, {
            version_number: v.version_number,
            original_file_name: v.original_file_name,
            storage_bucket: v.storage_bucket || 'documents',
            storage_path: v.storage_path,
          });
        }
      }

      const built: QueueRow[] = [];
      for (const req of openReqs) {
        const sh = Array.isArray(req.import_shipments) ? req.import_shipments[0] : req.import_shipments;
        const reqLinks = ((links || []) as Array<{ requirement_id: string; universal_document_id: string; universal_document_version_id: string | null; link_role: string | null }>)
          .filter((l) => l.requirement_id === String(req.id));
        const primary = reqLinks.find((l) => l.link_role === 'primary') || reqLinks[0];
        if (!primary) continue;
        const ver = primary.universal_document_version_id ? verMap.get(primary.universal_document_version_id) : null;
        built.push({
          requirement_id: String(req.id),
          shipment_id: String(req.shipment_id),
          shipment_number: String((sh as { shipment_number?: string } | null)?.shipment_number || 'Shipment'),
          document_type: String(req.document_type),
          approval_workflow: req.approval_workflow === 'draft_controlled' ? 'draft_controlled' : 'standard',
          reviewer_role: (req.reviewer_role === 'pharmacist' ? 'pharmacist' : 'import_operations'),
          fulfillment_status: String(req.fulfillment_status),
          document_id: primary.universal_document_id,
          version_id: primary.universal_document_version_id,
          version_number: ver?.version_number || null,
          filename: ver?.original_file_name || String(req.document_type),
          storage_bucket: ver?.storage_bucket || 'documents',
          storage_path: ver?.storage_path || null,
          link_role: primary.link_role,
        });
      }
      setRows(built);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      setSelectedIds(new Set());
      void loadQueue();
    }
  }, [open]);

  if (!open) return null;

  const visible = rows.filter((r) => (roleFilter === 'all' ? true : r.reviewer_role === roleFilter));

  const approveSingle = async (row: QueueRow, stage: 'draft' | 'final') => {
    if (!row.version_id) {
      showToast({ type: 'error', title: 'Missing version', message: 'Cannot approve without a pinned document version.' });
      return;
    }
    setBusy(row.requirement_id);
    try {
      const { error } = await supabase.rpc('approve_requirement_document', {
        p_requirement_id: row.requirement_id,
        p_document_version_id: row.version_id,
        p_stage: stage,
      });
      if (error) throw error;
      showToast({
        type: 'success',
        title: stage === 'draft' ? 'Draft approved' : 'Document approved',
        message: `${row.shipment_number} · ${row.document_type}`,
      });
      await loadQueue();
      await onApproved();
    } catch (e) {
      showToast({ type: 'error', title: 'Approval blocked', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleBulkApprove = async () => {
    const targets = visible.filter(
      (r) => selectedIds.has(r.requirement_id) && r.version_id && r.approval_workflow === 'standard'
    );
    if (targets.length === 0) {
      showToast({ type: 'info', title: 'Select standard docs', message: 'Draft-controlled docs (BL/Form A1/Form E/COO) require individual review.' });
      return;
    }
    setBusy('bulk');
    let ok = 0;
    for (const r of targets) {
      const { error } = await supabase.rpc('approve_requirement_document', {
        p_requirement_id: r.requirement_id,
        p_document_version_id: r.version_id,
        p_stage: 'final',
      });
      if (!error) ok += 1;
    }
    setBusy(null);
    setSelectedIds(new Set());
    showToast({ type: 'success', title: 'Bulk approved', message: `Approved ${ok}/${targets.length} selected document(s).` });
    await loadQueue();
    await onApproved();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex justify-end">
      <div className="bg-white w-full max-w-2xl h-full shadow-2xl border-l border-gray-200 flex flex-col text-xs">
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            <h3 className="text-sm font-semibold text-gray-900">Pending My Review ({rows.length})</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1 text-gray-400 hover:text-gray-700"><X className="w-4 h-4" /></button>
        </div>

        <div className="px-4 py-2 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {([
              ['all', `All (${rows.length})`],
              ['import_operations', `Import Ops (${rows.filter((r) => r.reviewer_role === 'import_operations').length})`],
              ['pharmacist', `Pharmacist (${rows.filter((r) => r.reviewer_role === 'pharmacist').length})`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setRoleFilter(key)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                  roleFilter === key ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {canManage && selectedIds.size > 0 && (
            <button
              type="button"
              disabled={busy === 'bulk'}
              onClick={() => void handleBulkApprove()}
              className="px-2.5 py-1 rounded bg-emerald-600 text-white text-[11px] font-medium hover:bg-emerald-700 disabled:opacity-50"
            >
              Approve Selected ({selectedIds.size})
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-gray-100">
          {loading ? (
            <div className="p-8 text-center text-gray-400">Loading review queue…</div>
          ) : visible.length === 0 ? (
            <div className="p-8 text-center text-gray-400">No documents awaiting review in this queue.</div>
          ) : visible.map((r) => (
            <div key={r.requirement_id} className="p-3 flex flex-wrap items-center justify-between gap-2 hover:bg-gray-50">
              <div className="flex items-start gap-2 min-w-0">
                {canManage && r.approval_workflow === 'standard' && (
                  <input
                    type="checkbox"
                    checked={selectedIds.has(r.requirement_id)}
                    onChange={(e) => {
                      const next = new Set(selectedIds);
                      if (e.target.checked) next.add(r.requirement_id);
                      else next.delete(r.requirement_id);
                      setSelectedIds(next);
                    }}
                    className="mt-1"
                  />
                )}
                <div className="min-w-0">
                  <div className="font-semibold text-gray-900">
                    <span className="font-mono text-blue-700 mr-1.5">{r.shipment_number}</span>
                    {r.document_type}
                  </div>
                  <div className="text-[11px] text-gray-500 truncate max-w-sm">
                    {r.filename} · v{r.version_number || 1} · {r.reviewer_role === 'pharmacist' ? 'Pharmacist' : 'Import Ops'}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {r.storage_path && (
                  <button
                    type="button"
                    onClick={() => onPreview(r.storage_bucket, r.storage_path!, r.filename)}
                    className="inline-flex items-center gap-1 px-2 py-1 border border-gray-200 rounded bg-white hover:bg-gray-50"
                  >
                    <Eye className="w-3 h-3" /> View
                  </button>
                )}
                {canManage && r.approval_workflow === 'draft_controlled' && (
                  <button
                    type="button"
                    disabled={busy === r.requirement_id}
                    onClick={() => void approveSingle(r, 'draft')}
                    className="inline-flex items-center gap-1 px-2 py-1 bg-sky-600 text-white rounded hover:bg-sky-700 disabled:opacity-50"
                  >
                    <Clock className="w-3 h-3" /> Draft OK
                  </button>
                )}
                {canManage && (
                  <button
                    type="button"
                    disabled={busy === r.requirement_id}
                    onClick={() => void approveSingle(r, 'final')}
                    className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-600 text-white rounded hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-3 h-3" /> Approve
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
