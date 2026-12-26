import { useEffect, useState } from 'react';
import {
  X,
  Eye,
  Download,
  Upload,
  CheckCircle2,
  AlertTriangle,
  Link2,
  FileText,
  Clock,
  ShieldAlert,
  Mail,
  Copy,
  ExternalLink,
  Ban,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import {
  SIMPLE_DOC_STATUS_META,
  type SimpleDocStatus,
} from '../../utils/importDocumentChecklist';

export interface DrawerDocItem {
  document_id: string;
  version_id: string | null;
  version_number: number | null;
  title: string;
  document_type: string;
  source_module?: string | null;
  storage_bucket: string | null;
  storage_path: string | null;
  original_file_name: string | null;
  link_role?: string | null;
  created_at?: string | null;
}

export interface DrawerExtractionOption {
  id: string;
  universal_document_id: string | null;
  universal_document_version_id: string | null;
  original_filename: string;
  detected_document_type: string | null;
  extraction_status: string;
  confidence: number | null;
  extracted_fields: Record<string, unknown> | null;
  reviewed_fields?: Record<string, string> | null;
}

export interface DocumentCellContext {
  title: string;
  scopeLabel: string;
  docType: string;
  requirementId: string | null;
  productId: string | null;
  productSourceId: string | null;
  approvalWorkflow: 'standard' | 'draft_controlled';
  originalRequired?: boolean;
  reviewerRole?: 'import_operations' | 'pharmacist' | 'admin';
  fulfillmentStatus: string | null;
  effectiveStatus: string | null;
  correctionNote: string | null;
  draftApprovedVersionId: string | null;
  approvedVersionId: string | null;
  statusKey: SimpleDocStatus;
  linkedDocs: DrawerDocItem[];
}

function formatCleanSourceLabel(sourceModule?: string | null): string {
  const s = (sourceModule || '').toLowerCase();
  if (s === 'import_control') return 'Received via Email';
  if (s === 'batches') return 'Linked from Batch';
  if (s === 'universal_document_bank') return 'Linked from Document Bank';
  if (s === 'products') return 'Linked from Product Master';
  if (s === 'purchase_invoices') return 'Linked from Purchase Invoice';
  return 'Uploaded Manually';
}

export function DocumentCellDrawer({
  context,
  shipmentId,
  shipmentNumber,
  canManage,
  extractions,
  onClose,
  onPreview,
  onDownload,
  onRequestDocument,
  onRefresh,
}: {
  context: DocumentCellContext | null;
  shipmentId: string;
  shipmentNumber: string;
  canManage: boolean;
  extractions: DrawerExtractionOption[];
  onClose: () => void;
  onPreview: (bucket: string, path: string, title: string) => void;
  onDownload: (bucket: string, path: string, filename: string) => void;
  onRequestDocument?: (docType: string, portalUrl?: string) => void;
  onRefresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [selectedExtractionId, setSelectedExtractionId] = useState('');
  const [correctionReason, setCorrectionReason] = useState('');
  const [showRejectBox, setShowRejectBox] = useState(false);
  const [bankQuery, setBankQuery] = useState('');
  const [bankResults, setBankResults] = useState<Array<{ id: string; title: string; document_type: string; current_version_id: string | null }>>([]);
  const [origStatus, setOrigStatus] = useState<string>('not_required');
  const [origNotes, setOrigNotes] = useState('');
  const [editedFields, setEditedFields] = useState<Record<string, string>>({});
  const [activeInvite, setActiveInvite] = useState<{ id: string; participant_name: string | null; participant_email: string | null; expires_at: string } | null>(null);
  const [portalUrl, setPortalUrl] = useState<string | null>(null);
  const [partnerName, setPartnerName] = useState('');
  const [partnerEmail, setPartnerEmail] = useState('');

  useEffect(() => {
    setSelectedExtractionId('');
    setCorrectionReason('');
    setShowRejectBox(false);
    setBankResults([]);
    setPortalUrl(null);
    if (!context?.requirementId) {
      setOrigStatus('not_required');
      setOrigNotes('');
      setActiveInvite(null);
      return;
    }
    let active = true;
    void (async () => {
      const [{ data }, { data: invRow }] = await Promise.all([
        supabase
          .from('import_original_document_status')
          .select('original_status, notes')
          .eq('requirement_id', context.requirementId)
          .maybeSingle(),
        supabase
          .from('import_external_invitations')
          .select('id, participant_name, participant_email, expires_at')
          .eq('shipment_id', shipmentId)
          .eq('access_mode', 'direct_link')
          .is('revoked_at', null)
          .gt('expires_at', new Date().toISOString())
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      if (!active) return;
      if (data) {
        setOrigStatus(String(data.original_status || 'not_required'));
        setOrigNotes(String(data.notes || ''));
      }
      setActiveInvite(invRow || null);
    })();
    return () => {
      active = false;
    };
  }, [context?.requirementId, shipmentId]);

  if (!context) return null;

  const meta = SIMPLE_DOC_STATUS_META[context.statusKey];
  const primaryDoc = context.linkedDocs[0] || null;
  const matchingExtraction = primaryDoc
    ? extractions.find((e) => e.universal_document_id === primaryDoc.document_id) || null
    : null;

  const handleUpload = async (file: File) => {
    setBusy('upload');
    try {
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_');
      const storagePath = `import-shipments/${shipmentId}/${Date.now()}-${safeName}`;
      const { error: stErr } = await supabase.storage.from('documents').upload(storagePath, file, {
        contentType: file.type || 'application/octet-stream',
        upsert: false,
      });
      if (stErr) throw stErr;

      let docId = primaryDoc?.document_id || '';
      let versionId = '';
      if (primaryDoc) {
        const nextVer = (primaryDoc.version_number || 1) + 1;
        await supabase.from('universal_document_versions').update({ is_current: false }).eq('document_id', primaryDoc.document_id);
        const { data: vRow, error: vErr } = await supabase
          .from('universal_document_versions')
          .insert({
            document_id: primaryDoc.document_id,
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
        versionId = vRow.id;
        await supabase.from('universal_documents').update({ current_version_id: vRow.id, lifecycle_status: 'TEMP' }).eq('id', primaryDoc.document_id);
      } else {
        const { data: dRow, error: dErr } = await supabase
          .from('universal_documents')
          .insert({
            title: `${shipmentNumber} — ${context.docType}`,
            document_type: context.docType,
            lifecycle_status: 'TEMP',
            source_module: 'import_control',
            primary_product_id: context.productId,
            primary_product_source_id: context.productSourceId,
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
        versionId = vRow.id;
        await supabase.from('universal_documents').update({ current_version_id: vRow.id }).eq('id', docId);
        await supabase.from('universal_document_links').insert({
          document_id: docId,
          document_version_id: versionId,
          entity_type: 'import_shipment',
          entity_id: shipmentId,
          product_id: context.productId,
          product_source_id: context.productSourceId,
          is_primary: true,
        });
      }

      if (context.requirementId) {
        const { data: existingLink } = await supabase
          .from('import_requirement_document_links')
          .select('id')
          .eq('requirement_id', context.requirementId)
          .eq('universal_document_id', docId)
          .eq('universal_document_version_id', versionId)
          .maybeSingle();
        if (!existingLink) {
          await supabase.from('import_requirement_document_links').insert({
            requirement_id: context.requirementId,
            universal_document_id: docId,
            universal_document_version_id: versionId,
            link_role: 'primary',
          });
        }
        await supabase
          .from('import_shipment_requirements')
          .update({ fulfillment_status: 'received', correction_note: null })
          .eq('id', context.requirementId);
      }

      showToast({ type: 'success', title: 'Uploaded', message: `${file.name} linked — awaiting review.` });
      await onRefresh();
    } catch (e) {
      showToast({ type: 'error', title: 'Upload failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleAssignExtraction = async () => {
    if (!context.requirementId || !selectedExtractionId) return;
    setBusy('assign-ext');
    try {
      const { error } = await supabase.rpc('assign_extraction_to_requirement', {
        p_extraction_id: selectedExtractionId,
        p_requirement_id: context.requirementId,
        p_link_role: 'primary',
      });
      if (error) throw error;
      showToast({ type: 'success', title: 'Assigned', message: 'Attachment linked — awaiting human review.' });
      setSelectedExtractionId('');
      await onRefresh();
    } catch (e) {
      showToast({ type: 'error', title: 'Assign failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleSearchBank = async () => {
    if (!bankQuery.trim()) return;
    const { data } = await supabase
      .from('universal_documents')
      .select('id, title, document_type, current_version_id')
      .ilike('title', `%${bankQuery.trim()}%`)
      .limit(10);
    setBankResults((data || []) as Array<{ id: string; title: string; document_type: string; current_version_id: string | null }>);
  };

  const handleLinkFromBank = async (doc: { id: string; current_version_id: string | null }) => {
    if (!context.requirementId) return;
    setBusy('link-bank');
    try {
      const checkQ = supabase
        .from('import_requirement_document_links')
        .select('id')
        .eq('requirement_id', context.requirementId)
        .eq('universal_document_id', doc.id);
      const { data: existingLink } = doc.current_version_id
        ? await checkQ.eq('universal_document_version_id', doc.current_version_id).maybeSingle()
        : await checkQ.is('universal_document_version_id', null).maybeSingle();
      if (!existingLink) {
        const { error } = await supabase.from('import_requirement_document_links').insert({
          requirement_id: context.requirementId,
          universal_document_id: doc.id,
          universal_document_version_id: doc.current_version_id,
          link_role: 'primary',
        });
        if (error) throw error;
      }
      await supabase
        .from('import_shipment_requirements')
        .update({ fulfillment_status: 'received', correction_note: null })
        .eq('id', context.requirementId);
      showToast({ type: 'success', title: 'Linked', message: 'Document Bank file attached (awaiting review).' });
      await onRefresh();
    } catch (e) {
      showToast({ type: 'error', title: 'Link failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleApprove = async (stage: 'draft' | 'final', versionId: string | null) => {
    if (!context.requirementId) {
      showToast({ type: 'error', title: 'Cannot approve', message: 'Confirm/create this requirement row first.' });
      return;
    }
    if (!versionId) {
      showToast({ type: 'error', title: 'Cannot approve', message: 'No pinned document version is attached.' });
      return;
    }
    setBusy(`approve-${stage}`);
    try {
      const { data, error } = await supabase.rpc('approve_requirement_document', {
        p_requirement_id: context.requirementId,
        p_document_version_id: versionId,
        p_stage: stage,
      });
      if (error) throw error;
      const reReview = Number(data?.dependent_re_review_count || 0);
      showToast({
        type: 'success',
        title: stage === 'draft' ? 'Draft approved' : 'Final verified',
        message: reReview > 0
          ? `Approved. ${reReview} dependent document(s) flagged for re-review.`
          : 'Approval saved against this exact document version.',
      });
      await onRefresh();
    } catch (e) {
      showToast({ type: 'error', title: 'Approval failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleRequestCorrection = async () => {
    if (!context.requirementId || !correctionReason.trim()) return;
    setBusy('reject');
    try {
      const { error } = await supabase.rpc('request_requirement_correction', {
        p_requirement_id: context.requirementId,
        p_reason: correctionReason.trim(),
      });
      if (error) throw error;
      setShowRejectBox(false);
      setCorrectionReason('');
      showToast({ type: 'success', title: 'Correction requested', message: 'Reason recorded.' });
      await onRefresh();
    } catch (e) {
      showToast({ type: 'error', title: 'Failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleGenerateExternalLink = async () => {
    setBusy('ext-link');
    try {
      const rawBytes = new Uint8Array(32);
      crypto.getRandomValues(rawBytes);
      const rawToken = Array.from(rawBytes).map((b) => b.toString(16).padStart(2, '0')).join('');
      const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawToken));
      const tokenHash = Array.from(new Uint8Array(hashBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
      const expiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();

      const { data: created, error } = await supabase
        .from('import_external_invitations')
        .insert({
          shipment_id: shipmentId,
          participant_name: partnerName.trim() || 'Supplier Partner',
          participant_email: partnerEmail.trim().toLowerCase() || 'partner@external.local',
          token_hash: tokenHash,
          access_mode: 'direct_link',
          allowed_requirement_ids: context.requirementId ? [context.requirementId] : [],
          allow_upload: true,
          allow_reply: true,
          allow_logistics_update: !context.requirementId,
          expires_at: expiresAt,
        })
        .select('id, participant_name, participant_email, expires_at')
        .single();
      if (error || !created) throw error || new Error('Failed to create external upload link');

      const link = `${window.location.origin}/import-partner-portal?token=${rawToken}`;
      setActiveInvite(created);
      setPortalUrl(link);
      await navigator.clipboard?.writeText(link).catch(() => {});
      showToast({ type: 'success', title: 'External link created', message: 'Secure 14-day upload link copied to clipboard.' });
    } catch (e) {
      showToast({ type: 'error', title: 'Link creation failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleRevokeExternalLink = async () => {
    if (!activeInvite) return;
    setBusy('ext-revoke');
    try {
      const { error } = await supabase
        .from('import_external_invitations')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', activeInvite.id);
      if (error) throw error;
      setActiveInvite(null);
      setPortalUrl(null);
      showToast({ type: 'success', title: 'Link revoked', message: 'External partner link can no longer be used.' });
    } catch (e) {
      showToast({ type: 'error', title: 'Revoke failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  const handleSaveOriginalStatus = async () => {
    if (!context.requirementId) return;
    setBusy('orig');
    try {
      const { error } = await supabase.from('import_original_document_status').upsert(
        {
          requirement_id: context.requirementId,
          original_status: origStatus,
          notes: origNotes.trim() || null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'requirement_id' }
      );
      if (error) throw error;
      showToast({ type: 'success', title: 'Saved', message: 'Original document tracking updated.' });
    } catch (e) {
      showToast({ type: 'error', title: 'Save failed', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex justify-end">
      <div className="bg-white w-full max-w-lg h-full shadow-2xl border-l border-gray-200 flex flex-col text-xs">
        {/* Header */}
        <div className="px-4 py-3 border-b border-gray-200 flex items-start justify-between gap-2">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="text-sm font-semibold text-gray-900">{context.title}</h3>
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium ${meta.badgeClass}`}>
                <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                {meta.label}
              </span>
            </div>
            <div className="text-[11px] text-gray-500">
              {context.scopeLabel} · Reviewer: {context.reviewerRole === 'pharmacist' ? 'Pharmacist' : 'Import Ops'} · {context.approvalWorkflow === 'draft_controlled' ? 'Draft → Final' : 'Standard'}
            </div>
          </div>
          <button type="button" onClick={onClose} className="p-1 text-gray-400 hover:text-gray-700">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {!context.requirementId && (
            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <strong>No confirmed requirement row yet.</strong> This cell is marked <em>Requirement to confirm</em>. Add it to the shipment&apos;s regulatory requirements before approving.
              </div>
            </div>
          )}

          {context.correctionNote && (
            <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div>{context.correctionNote}</div>
            </div>
          )}

          {/* Linked Documents & Versions */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Attached Files ({context.linkedDocs.length})</span>
              {canManage && context.requirementId && (
                <label className="inline-flex items-center gap-1 px-2 py-1 rounded border border-blue-200 bg-blue-50 text-blue-700 font-medium cursor-pointer hover:bg-blue-100">
                  <Upload className="w-3 h-3" /> {busy === 'upload' ? 'Uploading…' : 'Upload / Replace'}
                  <input
                    type="file"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleUpload(f);
                      e.target.value = '';
                    }}
                  />
                </label>
              )}
            </div>

            {context.linkedDocs.length === 0 ? (
              <div className="p-3 rounded-lg border border-dashed border-gray-200 text-center text-gray-400">
                No file attached yet.
              </div>
            ) : (
              <div className="space-y-1.5">
                {context.linkedDocs.map((d) => {
                  const isApprovedVer = context.approvedVersionId && context.approvedVersionId === d.version_id;
                  const isDraftApprovedVer = context.draftApprovedVersionId && context.draftApprovedVersionId === d.version_id;
                  return (
                    <div key={`${d.document_id}-${d.version_id}`} className="p-2.5 rounded-lg border border-gray-200 bg-gray-50/70 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-medium text-gray-900 truncate flex items-center gap-1.5">
                            <FileText className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                            {d.original_file_name || d.title}
                          </div>
                          <div className="text-[10px] text-gray-500 mt-0.5 flex items-center gap-2 flex-wrap">
                            <span>v{d.version_number || 1}</span>
                            <span className="px-1 rounded bg-slate-100 text-slate-600">{formatCleanSourceLabel(d.source_module)}</span>
                            {d.link_role && <span className="capitalize">{d.link_role}</span>}
                            {isApprovedVer && <span className="text-emerald-700 font-semibold">Approved</span>}
                            {!isApprovedVer && isDraftApprovedVer && <span className="text-sky-700 font-semibold">Draft Approved</span>}
                            {!isApprovedVer && !isDraftApprovedVer && <span className="text-amber-700">Received</span>}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {d.storage_path && (
                            <>
                              <button
                                type="button"
                                onClick={() => onPreview(d.storage_bucket || 'documents', d.storage_path!, d.original_file_name || d.title)}
                                className="inline-flex items-center gap-1 px-2 py-1 border border-gray-200 bg-white rounded hover:bg-gray-100"
                              >
                                <Eye className="w-3 h-3" /> View
                              </button>
                              <button
                                type="button"
                                onClick={() => onDownload(d.storage_bucket || 'documents', d.storage_path!, d.original_file_name || `${d.title}.pdf`)}
                                className="inline-flex items-center p-1 border border-gray-200 bg-white rounded hover:bg-gray-100"
                                title="Download"
                              >
                                <Download className="w-3 h-3" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {canManage && context.requirementId && d.version_id && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-gray-200/70">
                          {context.approvalWorkflow === 'draft_controlled' && (
                            <button
                              type="button"
                              disabled={busy === 'approve-draft'}
                              onClick={() => void handleApprove('draft', d.version_id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50"
                            >
                              <Clock className="w-3 h-3" /> Approve Draft
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy === 'approve-final'}
                            onClick={() => void handleApprove('final', d.version_id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <CheckCircle2 className="w-3 h-3" /> {context.approvalWorkflow === 'draft_controlled' ? 'Verify Final' : 'Approve'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowRejectBox((v) => !v)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 text-red-700 bg-white hover:bg-red-50"
                          >
                            Request Correction
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {showRejectBox && (
              <div className="p-2.5 rounded-lg border border-red-200 bg-red-50/40 space-y-2">
                <textarea
                  rows={2}
                  value={correctionReason}
                  onChange={(e) => setCorrectionReason(e.target.value)}
                  placeholder="Describe the required correction…"
                  className="w-full px-2.5 py-1.5 border border-gray-200 rounded bg-white"
                />
                <div className="flex justify-end gap-1.5">
                  <button type="button" onClick={() => setShowRejectBox(false)} className="px-2 py-1 border border-gray-200 bg-white rounded">Cancel</button>
                  <button
                    type="button"
                    disabled={!correctionReason.trim() || busy === 'reject'}
                    onClick={() => void handleRequestCorrection()}
                    className="px-2.5 py-1 bg-red-600 text-white rounded font-medium disabled:opacity-50"
                  >
                    Save Correction Request
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Human-Readable Structured Extraction (replaces raw JSON) */}
          {matchingExtraction && (() => {
            const ef = (matchingExtraction.extracted_fields || {}) as Record<string, unknown>;
            const sf = (ef.structured_fields || {}) as Record<string, string | null>;
            const method = String(ef.extraction_method || 'unknown');
            const ocrErr = ef.extraction_error ? String(ef.extraction_error) : null;
            const excerpt = ef.raw_text_excerpt ? String(ef.raw_text_excerpt) : '';
            const fieldDefs: Array<[string, string]> = Object.entries(sf).length > 0
              ? Object.keys(sf).map((k) => [k, k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())])
              : [
                  ['invoice_number', 'Invoice / PFI No.'],
                  ['bl_number', 'BL Number'],
                  ['batch_number', 'Batch Number'],
                  ['hs_code', 'HS Code'],
                  ['manufacturer_name', 'Manufacturer'],
                  ['mfg_date', 'Mfg Date'],
                  ['expiry_date', 'Expiry Date'],
                ];
            const currentVal = (k: string) =>
              editedFields[k] !== undefined
                ? editedFields[k]
                : (matchingExtraction.reviewed_fields?.[k] ?? sf[k] ?? (ef[k] != null ? String(ef[k]) : ''));

            const handleSaveReviewedFields = async () => {
              setBusy('save-fields');
              try {
                const merged: Record<string, string> = {};
                for (const [k] of fieldDefs) merged[k] = currentVal(k);
                const { error } = await supabase
                  .from('import_attachment_extractions')
                  .update({ reviewed_fields: merged, reviewed_at: new Date().toISOString() })
                  .eq('id', matchingExtraction.id);
                if (error) throw error;
                showToast({ type: 'success', title: 'Saved', message: 'Reviewed extracted fields updated.' });
                await onRefresh();
              } catch (e) {
                showToast({ type: 'error', title: 'Save failed', message: e instanceof Error ? e.message : String(e) });
              } finally {
                setBusy(null);
              }
            };

            const handleReextract = async () => {
              setBusy('reextract');
              try {
                const { data, error } = await supabase.functions.invoke('import-gmail-sync-worker', {
                  body: { mailboxEmail: 'kunal@avira.co.id', mode: 'reextract', extractionId: matchingExtraction.id, dryRun: false },
                });
                if (error || data?.ok === false) {
                  throw new Error(data?.extraction_error || data?.error || error?.message || 'Re-extraction failed');
                }
                showToast({ type: 'success', title: 'Re-extracted', message: `${data?.document_type || 'Document'} via ${data?.ocr_model_used || data?.extraction_method || 'extractor'}.` });
                await onRefresh();
              } catch (e) {
                showToast({ type: 'error', title: 'Re-extraction failed', message: e instanceof Error ? e.message : String(e) });
              } finally {
                setBusy(null);
              }
            };

            return (
              <div className="space-y-2 pt-2 border-t border-gray-100">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">
                    Extracted Fields · {matchingExtraction.detected_document_type || 'OTHER'}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${ocrErr ? 'bg-red-100 text-red-700' : 'bg-slate-100 text-slate-600'}`}>
                      {ocrErr ? 'OCR Error' : method.replace(/_/g, ' ')}
                    </span>
                    {canManage && (
                      <button
                        type="button"
                        disabled={busy === 'reextract'}
                        onClick={() => void handleReextract()}
                        className="px-2 py-0.5 rounded border border-gray-200 bg-white text-[10px] font-medium hover:bg-gray-50 disabled:opacity-50"
                      >
                        {busy === 'reextract' ? 'Extracting…' : 'Re-extract'}
                      </button>
                    )}
                  </div>
                </div>

                {ocrErr && (
                  <details className="p-2 rounded bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                    <summary className="cursor-pointer font-medium">Text extraction pending — click Re-extract to retry</summary>
                    <div className="mt-1 text-[10px] text-amber-800">Audit detail: {ocrErr}</div>
                  </details>
                )}

                <div className="grid grid-cols-2 gap-1.5">
                  {fieldDefs.map(([k, label]) => (
                    <label key={k} className="space-y-0.5">
                      <span className="text-[10px] text-gray-500">{label}</span>
                      <input
                        disabled={!canManage}
                        value={currentVal(k)}
                        placeholder="—"
                        onChange={(e) => setEditedFields((prev) => ({ ...prev, [k]: e.target.value }))}
                        className="w-full px-2 py-1 border border-gray-200 rounded bg-white text-[11px] disabled:bg-gray-50"
                      />
                    </label>
                  ))}
                </div>

                {canManage && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={busy === 'save-fields'}
                      onClick={() => void handleSaveReviewedFields()}
                      className="px-2.5 py-1 rounded bg-gray-900 text-white text-[11px] font-medium hover:bg-gray-800 disabled:opacity-50"
                    >
                      Save Corrections
                    </button>
                  </div>
                )}

                {excerpt && (
                  <details className="text-[10px] text-gray-500">
                    <summary className="cursor-pointer hover:text-gray-800">Source text excerpt (p.1–{String(ef.page_count || 1)})</summary>
                    <div className="mt-1 p-2 rounded bg-slate-50 border border-slate-200 whitespace-pre-wrap max-h-28 overflow-y-auto text-gray-700">
                      {excerpt}
                    </div>
                  </details>
                )}
              </div>
            );
          })()}

          {/* Request & External Partner Upload Link */}
          {canManage && context.requirementId && (
            <div className="space-y-2 pt-2 border-t border-gray-100">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Request & External Upload Link</span>
                {onRequestDocument && (
                  <button
                    type="button"
                    onClick={() => onRequestDocument(context.docType, portalUrl || undefined)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 bg-white text-gray-700 font-medium hover:bg-gray-50"
                  >
                    <Mail className="w-3 h-3" /> Request Document
                  </button>
                )}
              </div>

              {activeInvite ? (
                <div className="p-2.5 rounded-lg border border-sky-200 bg-sky-50/60 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-sky-900">
                    <span>
                      Active link for <strong>{activeInvite.participant_name || 'Partner'}</strong> · expires{' '}
                      {new Date(activeInvite.expires_at).toLocaleDateString()}
                    </span>
                    <button
                      type="button"
                      disabled={busy === 'ext-revoke'}
                      onClick={() => void handleRevokeExternalLink()}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-200 bg-white text-red-700 hover:bg-red-50 disabled:opacity-50"
                    >
                      <Ban className="w-3 h-3" /> Revoke
                    </button>
                  </div>
                  {portalUrl ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(portalUrl);
                          showToast({ type: 'success', title: 'Copied', message: 'External upload link copied.' });
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-sky-600 text-white font-medium hover:bg-sky-700"
                      >
                        <Copy className="w-3 h-3" /> Copy Link
                      </button>
                      {onRequestDocument && (
                        <button
                          type="button"
                          onClick={() => onRequestDocument(context.docType, portalUrl)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-sky-300 bg-white text-sky-800 hover:bg-sky-50"
                        >
                          <Mail className="w-3 h-3" /> Send Link
                        </button>
                      )}
                      <a
                        href={portalUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 bg-white text-gray-700 hover:bg-gray-50"
                      >
                        <ExternalLink className="w-3 h-3" /> Preview External Portal
                      </a>
                    </div>
                  ) : (
                    <div className="text-[10px] text-sky-800 flex items-center justify-between gap-2">
                      <span>For security, tokens are stored hashed. Revoke or generate a new link to copy/share again.</span>
                      <button
                        type="button"
                        disabled={busy === 'ext-link'}
                        onClick={() => void handleGenerateExternalLink()}
                        className="px-2 py-0.5 rounded bg-sky-600 text-white font-medium shrink-0 hover:bg-sky-700 disabled:opacity-50"
                      >
                        New Link
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      value={partnerName}
                      onChange={(e) => setPartnerName(e.target.value)}
                      placeholder="Partner name (e.g. Arbind)"
                      className="px-2 py-1 border border-gray-200 rounded bg-white text-[11px]"
                    />
                    <input
                      value={partnerEmail}
                      onChange={(e) => setPartnerEmail(e.target.value)}
                      placeholder="Partner email (optional)"
                      className="px-2 py-1 border border-gray-200 rounded bg-white text-[11px]"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={busy === 'ext-link'}
                    onClick={() => void handleGenerateExternalLink()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-sky-600 text-white font-medium hover:bg-sky-700 disabled:opacity-50"
                  >
                    <Copy className="w-3 h-3" /> {busy === 'ext-link' ? 'Generating…' : 'Create & Copy External Upload Link'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Select from Email Attachments */}
          {canManage && context.requirementId && (
            <div className="space-y-2 pt-2 border-t border-gray-100">
              <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Select from Email Attachments ({extractions.length})</span>
              <div className="flex gap-1.5">
                <select
                  value={selectedExtractionId}
                  onChange={(e) => setSelectedExtractionId(e.target.value)}
                  className="flex-1 min-w-0 px-2 py-1.5 border border-gray-200 rounded-md bg-white"
                >
                  <option value="">Choose attachment…</option>
                  {extractions.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      [{ex.detected_document_type || 'OTHER'}] {ex.original_filename}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!selectedExtractionId || busy === 'assign-ext'}
                  onClick={() => void handleAssignExtraction()}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-900 text-white rounded-md font-medium disabled:opacity-40"
                >
                  <Link2 className="w-3 h-3" /> Assign
                </button>
              </div>
            </div>
          )}

          {/* Select from Document Bank */}
          {canManage && context.requirementId && (
            <div className="space-y-2 pt-2 border-t border-gray-100">
              <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Select from Document Bank</span>
              <div className="flex gap-1.5">
                <input
                  value={bankQuery}
                  onChange={(e) => setBankQuery(e.target.value)}
                  placeholder="Search title…"
                  className="flex-1 px-2 py-1.5 border border-gray-200 rounded-md"
                />
                <button type="button" onClick={() => void handleSearchBank()} className="px-2.5 py-1.5 border border-gray-200 rounded-md hover:bg-gray-50">Search</button>
              </div>
              {bankResults.length > 0 && (
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {bankResults.map((b) => (
                    <div key={b.id} className="flex items-center justify-between gap-2 px-2 py-1 border rounded bg-gray-50">
                      <span className="truncate">{b.title}</span>
                      <button type="button" onClick={() => void handleLinkFromBank(b)} className="text-blue-600 font-medium shrink-0">Link</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Original Document Status — shown ONLY when physical originals are required */}
          {context.requirementId && context.originalRequired && (
            <div className="space-y-2 pt-2 border-t border-gray-100">
              <span className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Original Hard-Copy Status</span>
              <div className="flex gap-1.5">
                <select
                  value={origStatus}
                  disabled={!canManage}
                  onChange={(e) => setOrigStatus(e.target.value)}
                  className="px-2 py-1.5 border border-gray-200 rounded-md bg-white"
                >
                  <option value="not_required">Not required</option>
                  <option value="expected">Expected</option>
                  <option value="in_transit">In transit (courier)</option>
                  <option value="received">Received</option>
                  <option value="verified">Verified</option>
                </select>
                <input
                  value={origNotes}
                  disabled={!canManage}
                  onChange={(e) => setOrigNotes(e.target.value)}
                  placeholder="AWB / notes…"
                  className="flex-1 px-2 py-1.5 border border-gray-200 rounded-md"
                />
                {canManage && (
                  <button
                    type="button"
                    disabled={busy === 'orig'}
                    onClick={() => void handleSaveOriginalStatus()}
                    className="px-2.5 py-1.5 border border-gray-200 rounded-md hover:bg-gray-50"
                  >
                    Save
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
