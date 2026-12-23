import { useCallback, useEffect, useState } from 'react';
import { Mail, RefreshCw, AlertTriangle, CheckCircle2, XCircle, Link2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import { HISTORICAL_PILOT_THREADS } from '../../utils/importGmailIntelligence';

interface SyncStateRow {
  id: string;
  mailbox_email: string;
  enabled: boolean;
  sync_interval_minutes: number;
  last_sync_at: string | null;
  last_success_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
  pending_queue_count: number;
  dead_letter_count: number;
}

interface CandidateRow {
  id: string;
  candidate_ref: string;
  primary_thread_id: string;
  proposed_title: string;
  manufacturer_name: string | null;
  supplier_name: string | null;
  po_refs: string[];
  invoice_refs: string[];
  bl_awb_refs: string[];
  container_refs: string[];
  batch_refs: string[];
  confidence: number;
  review_status: string;
  conflicts: unknown[];
}

export function ImportGmailDiscoveryPanel({ canManage }: { canManage: boolean }) {
  const [syncStates, setSyncStates] = useState<SyncStateRow[]>([]);
  const [candidates, setCandidates] = useState<CandidateRow[]>([]);
  const [schemaPending, setSchemaPending] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sRes, cRes] = await Promise.all([
        supabase.from('import_gmail_sync_state').select('*').order('mailbox_email'),
        supabase.from('import_discovery_candidates').select('*').order('created_at', { ascending: false }),
      ]);
      const missing = [sRes.error, cRes.error].some(
        (e) => e && (e.code === '42P01' || String(e.message).includes('does not exist'))
      );
      if (missing) {
        setSchemaPending(true);
        setSyncStates([]);
        setCandidates([]);
      } else {
        setSchemaPending(false);
        setSyncStates((sRes.data || []) as SyncStateRow[]);
        setCandidates((cRes.data || []) as CandidateRow[]);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateCandidateStatus = async (id: string, status: 'confirmed_new' | 'rejected') => {
    const { error } = await supabase
      .from('import_discovery_candidates')
      .update({ review_status: status, reviewed_at: new Date().toISOString() })
      .eq('id', id);
    if (error) {
      showToast({ type: 'error', title: 'Update failed', message: error.message });
      return;
    }
    showToast({ type: 'success', title: 'Candidate updated', message: status.replace(/_/g, ' ') });
    await load();
  };

  return (
    <div className="space-y-3 text-xs">
      {schemaPending && (
        <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <strong>Phase 3 migration pending approval.</strong> Apply{' '}
            <span className="font-mono">20261223140000_import_phase3_gmail_intelligence.sql</span> after review. Sync jobs remain{' '}
            <strong>disabled</strong> until explicitly activated.
          </div>
        </div>
      )}

      <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 font-semibold text-gray-900">
            <Mail className="w-4 h-4 text-blue-600" />
            Import Gmail Sync Health
          </div>
          <button
            type="button"
            onClick={() => { void load(); }}
            className="inline-flex items-center gap-1 px-2 py-1 border rounded text-[11px] hover:bg-gray-50"
          >
            <RefreshCw className="w-3 h-3" /> Refresh
          </button>
        </div>
        {syncStates.length === 0 ? (
          <div className="text-gray-500 py-2">
            No active import sync workers configured. Existing authorized mailboxes (<span className="font-mono">kunal@avira.co.id</span>,{' '}
            <span className="font-mono">sales@avira.co.id</span>) remain isolated on CRM ingestion until activation.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {syncStates.map((s) => (
              <div key={s.id} className="p-2.5 bg-slate-50 border rounded flex justify-between items-center">
                <div>
                  <div className="font-mono font-semibold">{s.mailbox_email}</div>
                  <div className="text-[11px] text-gray-500">
                    Interval: {s.sync_interval_minutes}m · Pending: {s.pending_queue_count} · Failed: {s.dead_letter_count}
                  </div>
                </div>
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${s.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-200 text-gray-700'}`}>
                  {s.enabled ? 'Enabled' : 'Disabled'}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
        <div className="font-semibold text-gray-900">
          Discovery Staging Queue ({candidates.length})
        </div>
        {loading ? (
          <div className="py-6 text-center text-gray-500">Loading discovery queue…</div>
        ) : candidates.length === 0 ? (
          <div className="space-y-2">
            <div className="text-gray-500">
              No staged candidates yet. Controlled historical pilot thread references ready for authorized backfill:
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
              {HISTORICAL_PILOT_THREADS.map((t) => (
                <div key={t.gmail_thread_id} className="p-2 bg-slate-50 border rounded flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{t.label}</span>
                  <span className="font-mono text-[10px] text-gray-500 shrink-0">{t.gmail_thread_id}</span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {candidates.map((c) => (
              <div key={c.id} className="p-2.5 border rounded-lg flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="font-semibold text-gray-900">
                    <span className="font-mono text-blue-700 mr-1.5">{c.candidate_ref}</span>
                    {c.proposed_title}
                  </div>
                  <div className="text-[11px] text-gray-500">
                    {c.manufacturer_name || 'Unknown mfr'} · Confidence: {Math.round(c.confidence * 100)}% · Status: {c.review_status}
                  </div>
                </div>
                {canManage && c.review_status === 'pending_review' && (
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => { void updateCandidateStatus(c.id, 'confirmed_new'); }}
                      className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-600 text-white rounded text-[11px]"
                    >
                      <CheckCircle2 className="w-3 h-3" /> Confirm
                    </button>
                    <button
                      type="button"
                      onClick={() => { void updateCandidateStatus(c.id, 'rejected'); }}
                      className="inline-flex items-center gap-1 px-2 py-1 bg-gray-200 text-gray-700 rounded text-[11px]"
                    >
                      <XCircle className="w-3 h-3" /> Reject
                    </button>
                    <span className="inline-flex items-center gap-1 px-2 py-1 border rounded text-[11px] text-gray-600">
                      <Link2 className="w-3 h-3" /> Thread {c.primary_thread_id.slice(0, 8)}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
