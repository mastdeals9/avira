import { useEffect, useState } from 'react';
import { X, Send, Eye, Mail, AlertTriangle } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import { validateEmailRecipients } from '../../../supabase/functions/import-gmail-sync-worker/gapClosureCore';

export interface EmailComposerSeed {
  shipmentId: string;
  shipmentNumber: string;
  mode: 'request_docs' | 'reply';
  to: string[];
  cc: string[];
  subject: string;
  bodyText: string;
  gmailThreadId?: string | null;
  inReplyTo?: string | null;
  referencesHeader?: string | null;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function toBodyHtml(text: string): string {
  return `<div style="font-family:Arial,sans-serif;font-size:13px;line-height:1.5;color:#111827;">${escapeHtml(text).replace(/\n/g, '<br/>')}</div>`;
}

export function EmailComposerModal({
  seed,
  onClose,
  onQueuedOrSent,
}: {
  seed: EmailComposerSeed | null;
  onClose: () => void;
  onQueuedOrSent: () => Promise<void>;
}) {
  const [toInput, setToInput] = useState('');
  const [ccInput, setCcInput] = useState('');
  const [subject, setSubject] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<'draft' | 'send' | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  useEffect(() => {
    if (!seed) return;
    setToInput(seed.to.join(', '));
    setCcInput(seed.cc.join(', '));
    setSubject(seed.subject);
    setBodyText(seed.bodyText);
    setShowPreview(false);
    setConfirmed(false);
    setStatusNote(null);
  }, [seed]);

  if (!seed) return null;

  const parseList = (raw: string) =>
    raw
      .split(/[,;\n]+/)
      .map((x) => x.trim())
      .filter(Boolean);

  const handleQueueOrSend = async (action: 'draft' | 'send') => {
    const toRes = validateEmailRecipients(parseList(toInput));
    const ccRes = validateEmailRecipients(parseList(ccInput));
    if (toRes.valid.length === 0 || toRes.rejected.length > 0 || ccRes.rejected.length > 0) {
      showToast({
        type: 'error',
        title: 'Invalid recipients',
        message: 'Check To / CC email addresses before continuing.',
      });
      return;
    }
    if (!subject.trim() || !bodyText.trim()) {
      showToast({ type: 'error', title: 'Required', message: 'Subject and message body are required.' });
      return;
    }
    if (action === 'send' && !confirmed) {
      showToast({ type: 'info', title: 'Approval required', message: 'Tick the confirmation checkbox to approve sending.' });
      return;
    }

    setBusy(action);
    setStatusNote(null);
    try {
      const idempotencyKey = `import-outbox:${seed.shipmentId}:${seed.mode}:${Date.now()}`;
      const { data: inserted, error: insErr } = await supabase
        .from('import_email_outbox')
        .insert({
          shipment_id: seed.shipmentId,
          idempotency_key: idempotencyKey,
          sender_email: 'kunal@avira.co.id',
          to_emails: toRes.valid,
          cc_emails: ccRes.valid,
          subject: subject.trim(),
          body_html: toBodyHtml(bodyText.trim()),
          in_reply_to: seed.inReplyTo || null,
          references_header: seed.referencesHeader || null,
          gmail_thread_id: seed.gmailThreadId || null,
          status: action === 'draft' ? 'draft' : 'queued',
        })
        .select('id, status')
        .single();
      if (insErr || !inserted) throw insErr || new Error('Could not create outbox entry');

      if (action === 'draft') {
        showToast({ type: 'success', title: 'Draft saved', message: 'Saved to import_email_outbox as draft.' });
        await onQueuedOrSent();
        onClose();
        return;
      }

      // Invoke worker in deliver_outbox mode (worker still enforces IMPORT_OUTBOX_ALLOW_SEND)
      const { data: res, error: fnErr } = await supabase.functions.invoke('import-gmail-sync-worker', {
        body: {
          mailboxEmail: 'kunal@avira.co.id',
          mode: 'deliver_outbox',
          dryRun: false,
        },
      });
      if (fnErr) {
        setStatusNote(`Queued in outbox (${inserted.id.slice(0, 8)}), worker call failed: ${fnErr.message}`);
        showToast({ type: 'info', title: 'Queued (not yet sent)', message: fnErr.message });
        return;
      }
      if (res?.skipped) {
        setStatusNote(`Queued in outbox safely. Sending paused: ${res.reason || 'IMPORT_OUTBOX_ALLOW_SEND is disabled'}.`);
        showToast({ type: 'info', title: 'Queued — send guard active', message: String(res.reason || 'IMPORT_OUTBOX_ALLOW_SEND is disabled') });
        await onQueuedOrSent();
        return;
      }
      const itemRes = Array.isArray(res?.results) ? res.results.find((r: { id?: string }) => r.id === inserted.id) : null;
      if (itemRes?.status === 'sent') {
        showToast({ type: 'success', title: 'Email sent', message: `Confirmed via Gmail (${itemRes.gmailMessageId || 'sent'}).` });
        await onQueuedOrSent();
        onClose();
      } else {
        setStatusNote(itemRes?.error || 'Delivery did not confirm sent — check outbox before retrying.');
        showToast({ type: 'error', title: 'Delivery not confirmed', message: itemRes?.error || 'Check Sent mail before resending.' });
        await onQueuedOrSent();
      }
    } catch (e) {
      showToast({ type: 'error', title: 'Outbox error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] bg-black/40 flex items-center justify-center p-4">
      <div className="bg-white rounded-xl border border-gray-200 shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden text-xs">
        <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Mail className="w-4 h-4 text-blue-600" />
            <h3 className="text-sm font-semibold text-gray-900">
              {seed.mode === 'reply' ? 'Reply on Thread' : 'Request Pending Documents'} — {seed.shipmentNumber}
            </h3>
          </div>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-700"><X className="w-4 h-4" /></button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-700">
            <span>From: <strong className="font-mono">kunal@avira.co.id</strong> (sole authorized Import Tracker mailbox)</span>
            {seed.gmailThreadId && <span className="font-mono text-slate-500">Thread: {seed.gmailThreadId.slice(0, 12)}…</span>}
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-gray-600">To *</span>
            <input
              value={toInput}
              onChange={(e) => setToInput(e.target.value)}
              placeholder="recipient@example.com, second@example.com"
              className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-gray-600">CC</span>
            <input
              value={ccInput}
              onChange={(e) => setCcInput(e.target.value)}
              placeholder="cc@example.com"
              className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-gray-600">Subject *</span>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              className="w-full px-2.5 py-1.5 border border-gray-200 rounded-md"
            />
          </label>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-gray-600">{showPreview ? 'Rendered preview' : 'Message *'}</span>
              <button
                type="button"
                onClick={() => setShowPreview((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-blue-600 hover:underline"
              >
                <Eye className="w-3 h-3" /> {showPreview ? 'Edit' : 'Preview'}
              </button>
            </div>
            {showPreview ? (
              <div className="p-3 rounded-md border border-gray-200 bg-gray-50 min-h-[160px] whitespace-pre-wrap text-gray-800">
                {bodyText}
              </div>
            ) : (
              <textarea
                rows={8}
                value={bodyText}
                onChange={(e) => setBodyText(e.target.value)}
                className="w-full px-2.5 py-2 border border-gray-200 rounded-md font-sans"
              />
            )}
          </div>

          {statusNote && (
            <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2 text-[11px]">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{statusNote}</span>
            </div>
          )}

          <label className="flex items-start gap-2 p-2.5 rounded-lg bg-blue-50/60 border border-blue-100 cursor-pointer text-[11px] text-blue-900">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
            <span>I reviewed the recipients, subject, and message body and approve queuing/sending this email from <strong>kunal@avira.co.id</strong>.</span>
          </label>
        </div>

        <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleQueueOrSend('draft')}
            className="px-3 py-1.5 border border-gray-200 bg-white rounded-lg text-gray-700 hover:bg-gray-100 disabled:opacity-50"
          >
            {busy === 'draft' ? 'Saving…' : 'Save Draft'}
          </button>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="px-3 py-1.5 border border-gray-200 bg-white rounded-lg">Cancel</button>
            <button
              type="button"
              disabled={!confirmed || busy !== null}
              onClick={() => void handleQueueOrSend('send')}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" /> {busy === 'send' ? 'Submitting…' : 'Approve & Send'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
