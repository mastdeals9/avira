import { useCallback, useEffect, useState } from 'react';
import { FileBadge, Plus, AlertTriangle } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';

interface SkiAppRow {
  id: string;
  shipment_id: string;
  application_reference: string | null;
  importing_legal_entity: string;
  manufacturer_name: string | null;
  invoice_reference: string | null;
  status: string;
  submitted_date: string | null;
  approved_date: string | null;
  valid_until: string | null;
}

const SKI_BADGE: Record<string, string> = {
  preparing: 'bg-slate-100 text-slate-700',
  ready_to_submit: 'bg-blue-100 text-blue-800',
  submitted: 'bg-indigo-100 text-indigo-800',
  bpom_query: 'bg-amber-100 text-amber-800',
  resubmitted: 'bg-purple-100 text-purple-800',
  approved: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-red-100 text-red-700',
  cancelled: 'bg-gray-100 text-gray-500',
};

export function ImportSkiWorkspacePanel({ canManageSki }: { canManageSki: boolean }) {
  const [apps, setApps] = useState<SkiAppRow[]>([]);
  const [schemaPending, setSchemaPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [newRef, setNewRef] = useState('');
  const [shipmentId, setShipmentId] = useState('');
  const [shipments, setShipments] = useState<Array<{ id: string; shipment_number: string }>>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [aRes, sRes] = await Promise.all([
        supabase.from('import_ski_applications').select('*').order('created_at', { ascending: false }),
        supabase.from('import_shipments').select('id, shipment_number').order('created_at', { ascending: false }).limit(50),
      ]);
      setShipments((sRes.data || []) as Array<{ id: string; shipment_number: string }>);
      if (aRes.error && (aRes.error.code === '42P01' || String(aRes.error.message).includes('does not exist'))) {
        setSchemaPending(true);
        setApps([]);
      } else {
        setSchemaPending(false);
        setApps((aRes.data || []) as SkiAppRow[]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async () => {
    if (!shipmentId) {
      showToast({ type: 'error', title: 'Select shipment', message: 'Choose a shipment for this SKI application.' });
      return;
    }
    const { error } = await supabase.from('import_ski_applications').insert({
      shipment_id: shipmentId,
      application_reference: newRef.trim() || null,
      status: 'preparing',
    });
    if (error) {
      showToast({ type: 'error', title: 'Create failed', message: error.message });
      return;
    }
    setNewRef('');
    showToast({ type: 'success', title: 'SKI application created', message: 'Ready for document checklist and manual BPOM submission.' });
    await load();
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-blue-900">
        <strong>Manual BPOM tracking mode:</strong> No direct BPOM portal API integration is configured. Prepare submission packages from approved Document Bank versions, submit manually in the official portal, and upload approval evidence here.
      </div>

      {schemaPending && (
        <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <strong>Phase 4 migration pending approval.</strong> Apply{' '}
            <span className="font-mono">20261223150000_import_phase4_verification_and_ski.sql</span> after review.
          </div>
        </div>
      )}

      {canManageSki && !schemaPending && (
        <div className="flex flex-wrap gap-2 bg-slate-50 border rounded-lg p-2.5">
          <select value={shipmentId} onChange={(e) => setShipmentId(e.target.value)} className="px-2 py-1.5 border rounded bg-white">
            <option value="">Select Shipment…</option>
            {shipments.map((s) => <option key={s.id} value={s.id}>{s.shipment_number}</option>)}
          </select>
          <input value={newRef} onChange={(e) => setNewRef(e.target.value)} placeholder="SKI / BPOM Ref (optional)" className="px-2 py-1.5 border rounded bg-white font-mono" />
          <button type="button" onClick={() => { void handleCreate(); }} className="inline-flex items-center gap-1 px-3 py-1.5 bg-blue-600 text-white rounded font-medium">
            <Plus className="w-3.5 h-3.5" /> New SKI Application
          </button>
        </div>
      )}

      <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
        <div className="px-3 py-2 border-b font-semibold flex items-center gap-1.5">
          <FileBadge className="w-4 h-4 text-blue-600" /> SKI Applications ({apps.length})
        </div>
        {loading ? (
          <div className="py-8 text-center text-gray-500">Loading SKI applications…</div>
        ) : apps.length === 0 ? (
          <div className="py-8 text-center text-gray-500">No SKI applications recorded yet.</div>
        ) : (
          <table className="w-full">
            <thead className="bg-gray-50 border-b text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left">Application Ref</th>
                <th className="px-3 py-2 text-left">Entity</th>
                <th className="px-3 py-2 text-left">Manufacturer</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2 text-left">Submitted</th>
                <th className="px-3 py-2 text-left">Approved</th>
                <th className="px-3 py-2 text-left">Valid Until</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {apps.map((a) => (
                <tr key={a.id}>
                  <td className="px-3 py-2 font-mono">{a.application_reference || 'Draft'}</td>
                  <td className="px-3 py-2">{a.importing_legal_entity}</td>
                  <td className="px-3 py-2">{a.manufacturer_name || '—'}</td>
                  <td className="px-3 py-2">
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${SKI_BADGE[a.status] || 'bg-slate-100'}`}>
                      {a.status.replace(/_/g, ' ')}
                    </span>
                  </td>
                  <td className="px-3 py-2">{a.submitted_date || '—'}</td>
                  <td className="px-3 py-2">{a.approved_date || '—'}</td>
                  <td className="px-3 py-2">{a.valid_until || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
