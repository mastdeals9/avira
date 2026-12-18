import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import {
  AlertTriangle,
  Bold,
  CheckCircle2,
  Eye,
  EyeOff,
  FileText,
  Italic,
  List,
  Maximize2,
  Minimize2,
  Paperclip,
  Send,
  Underline,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { EmailRecipientAutocompleteInput } from '../crm/EmailRecipientAutocompleteInput';
import { showToast } from '../ToastNotification';
import { showConfirm } from '../ConfirmDialog';
import { loadAllRouteRecipients, normalizeUniqueEmails } from '../../services/sourcingRecipients';
import {
  buildSupplierPoEmailDraft,
  estimateBase64FileSize,
  formatFileSize,
  resolvePoSupplierEmailRoute,
} from '../../utils/importRequirementPo';

export interface PurchaseOrderGmailComposerProps {
  po: {
    id: string;
    po_number: string;
    supplier_id: string;
    supplier_email_status?: string | null;
    supplier_email_sent_at?: string | null;
    suppliers?: {
      id?: string;
      company_name?: string | null;
      email?: string | null;
      country?: string | null;
      contact_person?: string | null;
    } | null;
    purchase_order_items?: Array<{
      description: string;
      products?: { product_name?: string | null } | null;
    }>;
  };
  pdfBase64: string;
  userId?: string | null;
  onClose: () => void;
  onSent: () => void;
  onSupplierEmailSaved?: (supplierId: string, savedEmail: string) => void;
}

const SENDER_EMAIL = 'kunal@avira.co.id';

export function PurchaseOrderGmailComposer({
  po,
  pdfBase64,
  userId,
  onClose,
  onSent,
  onSupplierEmailSaved,
}: PurchaseOrderGmailComposerProps) {
  const supplierName = (po.suppliers?.company_name || '').trim();
  const existingSupplierEmail = (po.suppliers?.email || '').trim();
  const productNames = useMemo(
    () => (po.purchase_order_items || []).map((i) => i.products?.product_name || i.description),
    [po.purchase_order_items]
  );

  const initialDraft = useMemo(
    () =>
      buildSupplierPoEmailDraft({
        poNumber: po.po_number,
        supplierName,
        productNames,
      }),
    [po.po_number, supplierName, productNames]
  );

  const [fullscreen, setFullscreen] = useState(false);
  const [toEmail, setToEmail] = useState(existingSupplierEmail);
  const [ccEmail, setCcEmail] = useState('');
  const [bccEmail, setBccEmail] = useState('');
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState(initialDraft.subject);
  const [htmlBody, setHtmlBody] = useState(initialDraft.htmlBody);

  const [pdfAttached, setPdfAttached] = useState(true);
  const [showPdfPreview, setShowPdfPreview] = useState(false);
  const [sending, setSending] = useState(false);

  const [gmailStatus, setGmailStatus] = useState<'checking' | 'connected' | 'disconnected'>('checking');
  const [supplierEmailMissing, setSupplierEmailMissing] = useState(!existingSupplierEmail);
  const [discoveredEmails, setDiscoveredEmails] = useState<string[]>([]);
  const [selectedDiscoveredEmail, setSelectedDiscoveredEmail] = useState<string>('');
  const [savingSupplierEmail, setSavingSupplierEmail] = useState(false);

  const editorRef = useRef<HTMLDivElement>(null);
  const toEditedRef = useRef(false);
  const ccEditedRef = useRef(false);
  const bccEditedRef = useRef(false);

  const pdfFileName = `PO-${po.po_number}.pdf`;
  const pdfSizeBytes = useMemo(() => estimateBase64FileSize(pdfBase64), [pdfBase64]);

  // Build Blob URL from exact pdfBase64 so preview and attachment are always 100% identical
  const pdfBlobUrl = useMemo(() => {
    if (!pdfBase64) return null;
    try {
      const clean = pdfBase64.replace(/^data:[^;]+;base64,/, '');
      const binary = atob(clean);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: 'application/pdf' });
      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  }, [pdfBase64]);

  useEffect(() => {
    return () => {
      if (pdfBlobUrl) URL.revokeObjectURL(pdfBlobUrl);
    };
  }, [pdfBlobUrl]);

  // Load Purchase Order default recipients & verify Kunal's Gmail connection
  useEffect(() => {
    let active = true;

    void loadAllRouteRecipients().then((routeRecipients) => {
      if (!active) return;
      const resolved = resolvePoSupplierEmailRoute({
        supplierCountry: po.suppliers?.country,
        supplierEmail: existingSupplierEmail,
        routeRecipients,
      });
      setSupplierEmailMissing(resolved.supplierEmailMissing);
      if (!toEditedRef.current) {
        setToEmail(resolved.to.join(', '));
      }
      if (!ccEditedRef.current && resolved.cc.length > 0) {
        setCcEmail(resolved.cc.join(', '));
        setShowCc(true);
      }
      if (!bccEditedRef.current && resolved.bcc.length > 0) {
        setBccEmail(resolved.bcc.join(', '));
        setShowBcc(true);
      }
    });

    void supabase
      .from('gmail_connections')
      .select('email_address, is_connected')
      .ilike('email_address', SENDER_EMAIL)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!active) return;
        setGmailStatus(!error && data?.is_connected ? 'connected' : 'disconnected');
      }, () => {
        if (active) setGmailStatus('disconnected');
      });

    // Discover verified supplier email from existing CRM contacts / Kunal AI email history
    // only when supplier master email is blank (never overwrite an existing supplier email).
    if (!existingSupplierEmail && supplierName) {
      const safeName = supplierName.replace(/[%_,()]/g, ' ').trim();
      if (safeName.length >= 3) {
        void Promise.all([
          supabase
            .from('crm_contacts')
            .select('email')
            .ilike('company_name', `%${safeName}%`)
            .not('email', 'is', null)
            .limit(10),
          supabase
            .from('kunal_ai_email_reviews')
            .select('from_email')
            .ilike('offered_make', `%${safeName}%`)
            .not('from_email', 'is', null)
            .limit(10),
        ]).then(([contactsRes, reviewsRes]) => {
          if (!active) return;
          const rawList: string[] = [];
          for (const row of (contactsRes.data || []) as Array<{ email?: string | null }>) {
            if (row.email) rawList.push(...row.email.split(/[,;\n]+/));
          }
          for (const row of (reviewsRes.data || []) as Array<{ from_email?: string | null }>) {
            if (row.from_email) {
              const m = row.from_email.match(/<([^>]+)>/);
              rawList.push(m ? m[1] : row.from_email);
            }
          }
          const unique = normalizeUniqueEmails(rawList);
          setDiscoveredEmails(unique);
          if (unique.length > 0) setSelectedDiscoveredEmail(unique[0]);
        });
      }
    }

    return () => {
      active = false;
    };
  }, [po.id, po.suppliers?.country, existingSupplierEmail, supplierName]);

  const sanitizedHtml = useMemo(
    () => DOMPurify.sanitize(htmlBody, { ADD_ATTR: ['target'] }),
    [htmlBody]
  );

  const execFormat = (cmd: string) => {
    editorRef.current?.focus();
    document.execCommand(cmd, false);
    if (editorRef.current) {
      setHtmlBody(DOMPurify.sanitize(editorRef.current.innerHTML, { ADD_ATTR: ['target'] }));
    }
  };

  const handleUseDiscoveredEmail = (email: string) => {
    const merged = normalizeUniqueEmails([email, ...toEmail.split(/[,;\n]+/)]);
    toEditedRef.current = true;
    setToEmail(merged.join(', '));
  };

  const handleSaveDiscoveredToSupplier = async (email: string) => {
    if (!po.supplier_id || existingSupplierEmail) return;
    setSavingSupplierEmail(true);
    try {
      const { error } = await supabase
        .from('suppliers')
        .update({ email })
        .eq('id', po.supplier_id)
        .is('email', null);
      if (error) throw error;
      setSupplierEmailMissing(false);
      handleUseDiscoveredEmail(email);
      onSupplierEmailSaved?.(po.supplier_id, email);
      showToast({
        type: 'success',
        title: 'Supplier Email Saved',
        message: `Saved ${email} to ${supplierName || 'Supplier Master'}.`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to save supplier email';
      showToast({ type: 'error', title: 'Error', message: msg });
    } finally {
      setSavingSupplierEmail(false);
    }
  };

  const handleSend = async () => {
    const toList = normalizeUniqueEmails(toEmail.split(/[,;\n]+/));
    if (toList.length === 0) {
      showToast({
        type: 'error',
        title: 'Missing Recipient',
        message: 'Please enter at least one valid TO email address.',
      });
      return;
    }

    const ccList = normalizeUniqueEmails(ccEmail.split(/[,;\n]+/));
    const bccList = normalizeUniqueEmails(bccEmail.split(/[,;\n]+/));

    // Never silently send only to internal PO defaults when supplier email is missing
    if (supplierEmailMissing) {
      const hasExternalOrAddedRecipient = toList.some(
        (addr) => !addr.toLowerCase().endsWith('@avira.co.id')
      );
      if (!hasExternalOrAddedRecipient) {
        showToast({
          type: 'error',
          title: 'Supplier Email Missing',
          message: 'The selected supplier has no email on file. Add a supplier recipient in To before sending.',
        });
        return;
      }
    }

    if (po.supplier_email_status === 'sent') {
      const ok = await showConfirm({
        title: 'Resend Purchase Order Email?',
        message: `PO ${po.po_number} was already emailed${po.supplier_email_sent_at ? ` on ${new Date(po.supplier_email_sent_at).toLocaleString()}` : ''}. Send again?`,
        variant: 'warning',
      });
      if (!ok) return;
    }

    if (!pdfAttached) {
      const ok = await showConfirm({
        title: 'Send Without PO PDF?',
        message: 'The PO PDF attachment was removed. Send email without attaching the PDF?',
        variant: 'warning',
      });
      if (!ok) return;
    }

    setSending(true);
    try {
      const currentHtml = editorRef.current
        ? DOMPurify.sanitize(editorRef.current.innerHTML, { ADD_ATTR: ['target'] })
        : sanitizedHtml;

      const { data: fnData, error: fnErr } = await supabase.functions.invoke('send-bulk-email', {
        body: {
          requiredSenderEmail: SENDER_EMAIL,
          module: 'purchases',
          mode: 'generic',
          toEmails: toList,
          cc: ccList,
          bcc: bccList,
          subject: subject.trim() || initialDraft.subject,
          body: currentHtml,
          isHtml: true,
          workflowType: 'po_supplier_email',
          attachments: pdfAttached && pdfBase64
            ? [
                {
                  filename: pdfFileName,
                  mimeType: 'application/pdf',
                  data: pdfBase64,
                },
              ]
            : [],
        },
      });

      if (fnErr || !fnData?.success) {
        throw new Error(fnData?.error || fnErr?.message || 'Failed to send PO email');
      }

      const nowIso = new Date().toISOString();
      const { error: updErr } = await supabase
        .from('purchase_orders')
        .update({
          supplier_email_status: 'sent',
          supplier_email_sent_at: nowIso,
          supplier_email_sent_by: userId || null,
          supplier_email_to: toList,
          supplier_email_cc: ccList.length > 0 ? ccList : null,
          supplier_email_bcc: bccList.length > 0 ? bccList : null,
          supplier_email_message_id: fnData.messageId || null,
          supplier_email_thread_id: fnData.threadId || null,
        })
        .eq('id', po.id);

      if (updErr) {
        console.warn('PO email tracking update warning:', updErr.message);
      }

      showToast({
        type: 'success',
        title: 'PO Email Sent',
        message: `Sent ${po.po_number} from ${SENDER_EMAIL}.`,
      });
      onSent();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to send PO email';
      showToast({ type: 'error', title: 'Send Failed', message: msg });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4">
      <div
        className={`bg-white flex flex-col shadow-2xl border border-gray-200 overflow-hidden transition-all ${
          fullscreen
            ? 'w-full h-full rounded-none'
            : 'w-full max-w-4xl max-h-[92vh] rounded-t-xl sm:rounded-xl'
        }`}
      >
        {/* Dark Gmail Header Bar */}
        <div className="bg-[#404040] text-white px-4 py-2.5 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-medium truncate">
              Send Purchase Order {po.po_number}
              {supplierName ? ` — ${supplierName}` : ''}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setFullscreen((f) => !f)}
              title={fullscreen ? 'Exit full screen' : 'Full screen'}
              className="p-1 text-gray-300 hover:text-white rounded hover:bg-white/10"
            >
              {fullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
            <button
              type="button"
              disabled={sending}
              onClick={onClose}
              title="Close"
              className="p-1 text-gray-300 hover:text-white rounded hover:bg-white/10 disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Sender & Gmail Connection Status */}
        <div className="px-4 py-2 bg-gray-50 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-gray-500">From</span>
            <span className="font-medium text-gray-900">{SENDER_EMAIL}</span>
          </div>
          <div className="flex items-center gap-1.5">
            {gmailStatus === 'checking' && (
              <span className="text-gray-500 text-[11px]">Verifying Gmail connection…</span>
            )}
            {gmailStatus === 'connected' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-medium">
                <CheckCircle2 className="w-3 h-3" />
                Gmail Connected ({SENDER_EMAIL})
              </span>
            )}
            {gmailStatus === 'disconnected' && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-50 border border-red-200 text-red-700 text-[11px] font-medium">
                <AlertTriangle className="w-3 h-3" />
                Gmail connection unavailable for {SENDER_EMAIL}
              </span>
            )}
          </div>
        </div>

        {/* Warnings & Discovered Email Banners */}
        {po.supplier_email_status === 'sent' && (
          <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 flex items-center gap-2 shrink-0">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              <strong>Already sent</strong>
              {po.supplier_email_sent_at
                ? ` on ${new Date(po.supplier_email_sent_at).toLocaleString()}`
                : ''}. Confirm before resending to avoid duplicate orders.
            </span>
          </div>
        )}

        {supplierEmailMissing && (
          <div className="px-4 py-2 bg-red-50 border-b border-red-200 text-xs text-red-900 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>
                <strong>Supplier email missing:</strong> {supplierName || 'This supplier'} has no email in Supplier Master. Enter a valid supplier email in <strong>To</strong> before sending.
              </span>
            </div>
          </div>
        )}

        {supplierEmailMissing && discoveredEmails.length > 0 && (
          <div className="px-4 py-2 bg-blue-50 border-b border-blue-200 text-xs text-blue-950 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Discovered supplier email(s) from CRM/Gmail history:</span>
              {discoveredEmails.length === 1 ? (
                <span className="font-mono bg-white px-2 py-0.5 rounded border border-blue-200">
                  {discoveredEmails[0]}
                </span>
              ) : (
                <select
                  value={selectedDiscoveredEmail}
                  onChange={(e) => setSelectedDiscoveredEmail(e.target.value)}
                  className="px-2 py-0.5 bg-white border border-blue-300 rounded text-xs"
                >
                  {discoveredEmails.map((em) => (
                    <option key={em} value={em}>
                      {em}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleUseDiscoveredEmail(selectedDiscoveredEmail || discoveredEmails[0])}
                className="px-2 py-0.5 bg-white border border-blue-300 text-blue-800 rounded hover:bg-blue-100 text-[11px] font-medium"
              >
                Use in To
              </button>
              <button
                type="button"
                disabled={savingSupplierEmail}
                onClick={() => {
                  void handleSaveDiscoveredToSupplier(selectedDiscoveredEmail || discoveredEmails[0]);
                }}
                className="px-2 py-0.5 bg-blue-600 text-white rounded hover:bg-blue-700 text-[11px] font-medium disabled:opacity-50"
              >
                {savingSupplierEmail ? 'Saving…' : 'Save to Supplier Master'}
              </button>
            </div>
          </div>
        )}

        {/* Recipient & Subject Fields */}
        <div className="border-b border-gray-200 shrink-0">
          <div className="flex items-center px-4 py-1 border-b border-gray-100">
            <span className="text-xs text-gray-500 w-8 shrink-0">To</span>
            <EmailRecipientAutocompleteInput
              name="po_to_email"
              ariaLabel="To recipients"
              value={toEmail}
              onChange={(val) => {
                toEditedRef.current = true;
                setToEmail(val);
              }}
              placeholder="Recipients (supplier name, contact, or email)"
            />
            <div className="flex gap-2 ml-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowCc((s) => !s)}
                className="text-xs text-gray-500 hover:text-gray-800"
              >
                Cc
              </button>
              <button
                type="button"
                onClick={() => setShowBcc((s) => !s)}
                className="text-xs text-gray-500 hover:text-gray-800"
              >
                Bcc
              </button>
            </div>
          </div>

          {showCc && (
            <div className="flex items-center px-4 py-1 border-b border-gray-100">
              <span className="text-xs text-gray-500 w-8 shrink-0">Cc</span>
              <EmailRecipientAutocompleteInput
                name="po_cc_email"
                ariaLabel="Cc recipients"
                value={ccEmail}
                onChange={(val) => {
                  ccEditedRef.current = true;
                  setCcEmail(val);
                }}
                placeholder="Cc recipients"
              />
            </div>
          )}

          {showBcc && (
            <div className="flex items-center px-4 py-1 border-b border-gray-100">
              <span className="text-xs text-gray-500 w-8 shrink-0">Bcc</span>
              <EmailRecipientAutocompleteInput
                name="po_bcc_email"
                ariaLabel="Bcc recipients"
                value={bccEmail}
                onChange={(val) => {
                  bccEditedRef.current = true;
                  setBccEmail(val);
                }}
                placeholder="Bcc recipients"
              />
            </div>
          )}

          <div className="flex items-center px-4 py-1.5">
            <input
              name="po_subject"
              aria-label="Subject"
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              className="flex-1 text-sm outline-none py-1 text-gray-900 placeholder-gray-400 font-medium"
              placeholder="Subject"
            />
          </div>
        </div>

        {/* Rich Text Formatting Bar + Editor + Optional Embedded PDF Preview */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
          <div className={`flex-1 flex flex-col min-h-0 overflow-hidden ${showPdfPreview ? 'lg:w-1/2 border-b lg:border-b-0 lg:border-r border-gray-200' : 'w-full'}`}>
            <div className="px-4 py-1.5 border-b border-gray-100 bg-gray-50/70 flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => execFormat('bold')}
                title="Bold"
                className="p-1.5 rounded hover:bg-gray-200 text-gray-700"
              >
                <Bold className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => execFormat('italic')}
                title="Italic"
                className="p-1.5 rounded hover:bg-gray-200 text-gray-700"
              >
                <Italic className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => execFormat('underline')}
                title="Underline"
                className="p-1.5 rounded hover:bg-gray-200 text-gray-700"
              >
                <Underline className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => execFormat('insertUnorderedList')}
                title="Bulleted list"
                className="p-1.5 rounded hover:bg-gray-200 text-gray-700"
              >
                <List className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-4 py-3" style={{ minHeight: 210 }}>
              <div
                ref={editorRef}
                contentEditable
                suppressContentEditableWarning
                onBlur={(e) => setHtmlBody(DOMPurify.sanitize(e.currentTarget.innerHTML, { ADD_ATTR: ['target'] }))}
                dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
                className="outline-none text-sm text-gray-800 leading-relaxed space-y-2 min-h-[180px]"
              />
            </div>
          </div>

          {showPdfPreview && (
            <div className="lg:w-1/2 flex flex-col bg-gray-100 min-h-[280px] lg:min-h-0">
              <div className="px-3 py-1.5 bg-gray-200/80 border-b border-gray-300 flex items-center justify-between text-xs text-gray-700 shrink-0">
                <span className="font-medium truncate">
                  PDF Preview: {pdfFileName} ({formatFileSize(pdfSizeBytes)})
                </span>
                <button
                  type="button"
                  onClick={() => setShowPdfPreview(false)}
                  className="px-2 py-0.5 bg-white border border-gray-300 rounded hover:bg-gray-50 text-[11px] font-medium"
                >
                  Close Preview
                </button>
              </div>
              {pdfBlobUrl ? (
                <iframe
                  title={`Preview ${pdfFileName}`}
                  src={pdfBlobUrl}
                  className="w-full flex-1 border-0 min-h-[260px]"
                />
              ) : (
                <div className="flex-1 flex items-center justify-center text-xs text-gray-500 p-4">
                  Unable to render PDF preview.
                </div>
              )}
            </div>
          )}
        </div>

        {/* Attachment Chip Area */}
        <div className="px-4 py-2 border-t border-gray-200 bg-gray-50/50 flex flex-wrap items-center gap-2 shrink-0">
          {pdfAttached ? (
            <div className="inline-flex items-center gap-2 bg-white border border-gray-300 rounded-lg px-3 py-1.5 text-xs text-gray-800 shadow-xs">
              <FileText className="w-4 h-4 text-red-600 shrink-0" />
              <span className="font-mono font-medium">{pdfFileName}</span>
              <span className="text-gray-500">({formatFileSize(pdfSizeBytes)})</span>
              <button
                type="button"
                onClick={() => setShowPdfPreview((p) => !p)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 text-blue-700 hover:bg-blue-100 font-medium"
              >
                {showPdfPreview ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                {showPdfPreview ? 'Close Preview' : 'Preview PDF'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPdfAttached(false);
                  setShowPdfPreview(false);
                }}
                title="Remove attachment"
                className="text-gray-400 hover:text-red-600 p-0.5"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setPdfAttached(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg border border-dashed border-gray-300 text-xs text-gray-600 hover:bg-white hover:text-blue-700"
            >
              <Paperclip className="w-3.5 h-3.5" />
              Re-attach {pdfFileName}
            </button>
          )}
        </div>

        {/* Gmail Footer */}
        <div className="px-4 py-2.5 border-t border-gray-200 bg-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={sending}
              onClick={() => { void handleSend(); }}
              className="inline-flex items-center gap-2 px-5 py-1.5 bg-[#0b57d0] hover:bg-[#0842a0] text-white text-xs font-medium rounded-full shadow-xs disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {sending ? 'Sending…' : 'Send'}
            </button>
            <span className="text-[11px] text-gray-500">
              {pdfAttached ? `1 attachment (${formatFileSize(pdfSizeBytes)})` : 'No attachments'}
            </span>
          </div>
          <button
            type="button"
            disabled={sending}
            onClick={onClose}
            className="px-3 py-1.5 text-xs text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded disabled:opacity-50"
          >
            Discard
          </button>
        </div>
      </div>
    </div>
  );
}
