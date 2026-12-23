import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import {
  AlertTriangle,
  Bold,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Italic,
  List,
  Loader2,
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
import {
  DEFAULT_SENDER_DISPLAY_NAMES,
  loadAllRouteRecipients,
  loadSenderDisplayNames,
  normalizeUniqueEmails,
} from '../../services/sourcingRecipients';
import { deduplicateRecipientsAcrossLists } from '../../utils/gmailReplyAll';
import { buildPurchaseOrderEmailHtml } from '../../utils/emailFormatting';
import { FALLBACK_COMPANY, type CompanySnapshot } from '../../types/company';
import {
  buildSupplierPoEmailDraft,
  decodeAndValidatePdfBase64,
  filterExternalSupplierEmailCandidates,
  formatFileSize,
  formatPoPdfFilename,
  resolvePoSupplierEmailRoute,
  type SupplierEmailCandidate,
} from '../../utils/importRequirementPo';
import { PurchaseOrderPdfCanvasPreview } from './PurchaseOrderPdfCanvasPreview';

export interface PurchaseOrderGmailComposerProps {
  po: {
    id: string;
    po_number: string;
    supplier_id: string;
    currency?: string | null;
    expected_delivery_date?: string | null;
    company_snapshot?: CompanySnapshot | null;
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
      specification?: string | null;
      quantity: number;
      unit: string;
      unit_price: number;
      line_total: number;
      products?: { product_name?: string | null } | null;
      product_sources?: { supplier_name?: string | null; grade?: string | null } | null;
    }>;
  };
  pdfBase64: string;
  userId?: string | null;
  onClose: () => void;
  onSent: () => void;
  onSupplierEmailSaved?: (supplierId: string, savedEmail: string) => void;
}

const SENDER_EMAIL = 'kunal@avira.co.id';

function createPdfBlob(bytes: Uint8Array): Blob {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Blob([copy], { type: 'application/pdf' });
}

export function PurchaseOrderGmailComposer({
  po,
  pdfBase64,
  userId,
  onClose,
  onSent,
  onSupplierEmailSaved,
}: PurchaseOrderGmailComposerProps) {
  const supplierName = (po.suppliers?.company_name || '').trim();
  const contactPerson = (po.suppliers?.contact_person || '').trim();
  const existingSupplierEmail = (po.suppliers?.email || '').trim();

  const poItemsForEmail = useMemo(
    () =>
      (po.purchase_order_items || []).map((item) => {
        const makeBase = (item.product_sources?.supplier_name || '').trim();
        const grade = (item.product_sources?.grade || '').trim();
        return {
          productName: item.products?.product_name || item.description || '-',
          makeName: makeBase ? (grade ? `${makeBase} (${grade})` : makeBase) : '-',
          specification: item.specification || '-',
          quantity: Number(item.quantity || 0),
          unit: item.unit || 'kg',
          unitPrice: Number(item.unit_price || 0),
          lineTotal: Number(item.line_total || 0),
          expectedDeliveryDate: po.expected_delivery_date || null,
        };
      }),
    [po.purchase_order_items, po.expected_delivery_date]
  );

  const productNames = useMemo(
    () => poItemsForEmail.map((i) => i.productName),
    [poItemsForEmail]
  );

  const [senderDisplayName, setSenderDisplayName] = useState(DEFAULT_SENDER_DISPLAY_NAMES.kunal);

  const initialSubject = useMemo(
    () =>
      buildSupplierPoEmailDraft({
        poNumber: po.po_number,
        supplierName,
        productNames,
      }).subject,
    [po.po_number, supplierName, productNames]
  );

  const buildCurrentHtmlDraft = (displayName: string, company: CompanySnapshot) =>
    buildPurchaseOrderEmailHtml({
      poNumber: po.po_number,
      supplierName,
      contactPerson,
      currency: po.currency || 'USD',
      expectedDeliveryDate: po.expected_delivery_date,
      items: poItemsForEmail,
      company,
      senderName: displayName,
    });

  const [fullscreen, setFullscreen] = useState(false);
  const [toEmail, setToEmail] = useState(existingSupplierEmail);
  const [ccEmail, setCcEmail] = useState('');
  const [bccEmail, setBccEmail] = useState('');
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState(initialSubject);
  const [htmlBody, setHtmlBody] = useState(() =>
    buildCurrentHtmlDraft(DEFAULT_SENDER_DISPLAY_NAMES.kunal, po.company_snapshot ?? FALLBACK_COMPANY)
  );

  const pdfValidation = useMemo(() => decodeAndValidatePdfBase64(pdfBase64), [pdfBase64]);
  const [pdfAttached, setPdfAttached] = useState(true);
  const [showPdfPreview, setShowPdfPreview] = useState(true);
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [gmailStatus, setGmailStatus] = useState<'checking' | 'connected' | 'disconnected'>('checking');
  const [supplierEmailMissing, setSupplierEmailMissing] = useState(!existingSupplierEmail);
  const [discoveredCandidates, setDiscoveredCandidates] = useState<SupplierEmailCandidate[]>([]);
  const [selectedDiscoveredEmail, setSelectedDiscoveredEmail] = useState<string>('');
  const [savingSupplierEmail, setSavingSupplierEmail] = useState(false);

  const modalRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const bodyEditedRef = useRef(false);
  const toEditedRef = useRef(false);
  const ccEditedRef = useRef(false);
  const bccEditedRef = useRef(false);

  const pdfFileName = useMemo(() => formatPoPdfFilename(po.po_number), [po.po_number]);

  // Load PO default recipients, CRM sender display name, company snapshot, and verify Gmail connection
  useEffect(() => {
    let active = true;

    void Promise.all([
      loadAllRouteRecipients(),
      loadSenderDisplayNames(),
      po.company_snapshot
        ? Promise.resolve(po.company_snapshot)
        : supabase
            .from('app_settings')
            .select('company_name, company_address, company_email, company_phone, company_npwp')
            .limit(1)
            .maybeSingle()
            .then(
              ({ data }) => (data ? (data as unknown as CompanySnapshot) : FALLBACK_COMPANY),
              () => FALLBACK_COMPANY
            ),
    ]).then(([routeRecipients, displayNames, resolvedCompany]) => {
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

      const kunalDisplay = displayNames.kunal || DEFAULT_SENDER_DISPLAY_NAMES.kunal;
      setSenderDisplayName(kunalDisplay);
      if (!bodyEditedRef.current) {
        setHtmlBody(buildCurrentHtmlDraft(kunalDisplay, resolvedCompany));
      }
    });

    void supabase
      .from('gmail_connections')
      .select('email_address, is_connected')
      .ilike('email_address', SENDER_EMAIL)
      .maybeSingle()
      .then(
        ({ data, error }) => {
          if (!active) return;
          setGmailStatus(!error && data?.is_connected ? 'connected' : 'disconnected');
        },
        () => {
          if (active) setGmailStatus('disconnected');
        }
      );

    // Discover external supplier email candidates ONLY when supplier master email is blank.
    // Excludes kunal@avira.co.id and all internal Avira sender addresses.
    // Never auto-assigns or auto-saves an unconfirmed candidate.
    if (!existingSupplierEmail && (supplierName || po.id)) {
      const safeName = supplierName.replace(/[%_,()]/g, ' ').trim();
      void (async () => {
        const rawCandidates: Array<{ email: string; sourceLabel: string }> = [];

        // 1. Prioritize incoming external sender addresses from the PO's linked CRM inquiry history
        const { data: allocs } = await supabase
          .from('purchase_order_requirement_allocations')
          .select('crm_inquiry_id, crm_inquiries(inquiry_number)')
          .eq('po_id', po.id)
          .not('crm_inquiry_id', 'is', null);

        const inqLabelById = new Map<string, string>();
        for (const a of (allocs || []) as Array<{
          crm_inquiry_id?: string | null;
          crm_inquiries?: { inquiry_number?: string | null } | Array<{ inquiry_number?: string | null }> | null;
        }>) {
          if (!a.crm_inquiry_id) continue;
          const rel = Array.isArray(a.crm_inquiries) ? a.crm_inquiries[0] : a.crm_inquiries;
          inqLabelById.set(
            a.crm_inquiry_id,
            rel?.inquiry_number ? `Linked inquiry email history (${rel.inquiry_number})` : 'Linked inquiry email history'
          );
        }

        const inquiryIds = Array.from(inqLabelById.keys());
        if (inquiryIds.length > 0) {
          const { data: reviews } = await supabase
            .from('kunal_ai_email_reviews')
            .select('from_email, matched_inquiry_id')
            .in('matched_inquiry_id', inquiryIds)
            .not('from_email', 'is', null)
            .limit(20);
          for (const row of (reviews || []) as Array<{
            from_email?: string | null;
            matched_inquiry_id?: string | null;
          }>) {
            if (!row.from_email) continue;
            const m = row.from_email.match(/<([^>]+)>/);
            const emailAddr = (m ? m[1] : row.from_email).trim();
            const sourceLabel =
              (row.matched_inquiry_id && inqLabelById.get(row.matched_inquiry_id)) ||
              'Linked inquiry email history';
            rawCandidates.push({ email: emailAddr, sourceLabel });
          }
        }

        // 2. Also check CRM contacts matching supplier company name
        if (safeName.length >= 3) {
          const { data: contacts } = await supabase
            .from('crm_contacts')
            .select('email, company_name')
            .ilike('company_name', `%${safeName}%`)
            .not('email', 'is', null)
            .limit(10);
          for (const row of (contacts || []) as Array<{ email?: string | null; company_name?: string | null }>) {
            if (!row.email) continue;
            const label = row.company_name ? `CRM contact (${row.company_name})` : 'CRM supplier contact';
            for (const part of row.email.split(/[,;\n]+/)) {
              if (part.trim()) {
                rawCandidates.push({ email: part.trim(), sourceLabel: label });
              }
            }
          }
        }

        if (!active) return;
        const filtered = filterExternalSupplierEmailCandidates({
          candidates: rawCandidates,
          excludeEmails: [SENDER_EMAIL],
        });
        setDiscoveredCandidates(filtered);
        if (filtered.length > 0) {
          setSelectedDiscoveredEmail(filtered[0].email);
        }
      })();
    }

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [po.id, po.suppliers?.country, existingSupplierEmail, supplierName]);

  const sanitizedHtml = useMemo(
    () => DOMPurify.sanitize(htmlBody, { ADD_ATTR: ['target'] }),
    [htmlBody]
  );

  const execFormat = (cmd: string) => {
    editorRef.current?.focus();
    document.execCommand(cmd, false);
    if (editorRef.current) {
      bodyEditedRef.current = true;
      setHtmlBody(DOMPurify.sanitize(editorRef.current.innerHTML, { ADD_ATTR: ['target'] }));
    }
  };

  /**
   * Safari-safe Open PDF in New Tab:
   * Never pass `noopener,noreferrer` when opening a same-origin blob: URL in Safari/WebKit,
   * because that isolates the new tab and triggers `WebKitBlobResource error 1`.
   */
  const handleOpenPdfNewTab = () => {
    setActionError(null);
    if (!pdfValidation.valid || !pdfValidation.bytes) {
      const msg = pdfValidation.error || 'PDF data is invalid and cannot be opened.';
      setActionError(msg);
      showToast({ type: 'error', title: 'PDF Unavailable', message: msg });
      return;
    }
    try {
      const blob = createPdfBlob(pdfValidation.bytes);
      const url = URL.createObjectURL(blob);
      const win = window.open(url, '_blank');
      if (!win) {
        URL.revokeObjectURL(url);
        const msg = 'Browser blocked opening the PDF in a new tab. Please allow pop-ups or use Download PDF.';
        setActionError(msg);
        showToast({ type: 'error', title: 'Pop-up Blocked', message: msg });
        return;
      }
      try { win.opener = null; } catch { /* ignore */ }
      // Keep the blob URL alive long enough for Safari to finish loading the PDF viewer
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to open PDF in a new tab.';
      setActionError(msg);
      showToast({ type: 'error', title: 'Open PDF Failed', message: msg });
    }
  };

  const handleDownloadPdf = () => {
    setActionError(null);
    if (!pdfValidation.valid || !pdfValidation.bytes) {
      const msg = pdfValidation.error || 'PDF data is invalid and cannot be downloaded.';
      setActionError(msg);
      showToast({ type: 'error', title: 'PDF Unavailable', message: msg });
      return;
    }
    try {
      const blob = createPdfBlob(pdfValidation.bytes);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = pdfFileName;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      // Delay revocation so Safari finishes reading the blob stream before cleanup
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to download PDF.';
      setActionError(msg);
      showToast({ type: 'error', title: 'Download Failed', message: msg });
    }
  };

  const handleUseDiscoveredEmail = (email: string) => {
    const merged = normalizeUniqueEmails([email, ...toEmail.split(/[,;\n]+/)]);
    toEditedRef.current = true;
    setToEmail(merged.join(', '));
    setActionError(null);
  };

  const handleSaveDiscoveredToSupplier = async (email: string) => {
    if (!po.supplier_id || existingSupplierEmail) return;
    setSavingSupplierEmail(true);
    setActionError(null);
    try {
      const { error } = await supabase
        .from('suppliers')
        .update({ email })
        .eq('id', po.supplier_id)
        .or('email.is.null,email.eq.');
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
      setActionError(msg);
      showToast({ type: 'error', title: 'Error', message: msg });
    } finally {
      setSavingSupplierEmail(false);
    }
  };

  const readFieldWithPendingDraft = (stateVal: string, inputName: string): string => {
    const inputEl = modalRef.current?.querySelector<HTMLInputElement>(`input[name="${inputName}"]`);
    const draft = (inputEl?.value || '').trim();
    return draft ? `${stateVal},${draft}` : stateVal;
  };

  const handleSend = async () => {
    setActionError(null);

    // Include any typed-but-not-yet-committed draft text in To/Cc/Bcc (normal Gmail behaviour)
    const effectiveToRaw = readFieldWithPendingDraft(toEmail, 'po_to_email');
    const effectiveCcRaw = readFieldWithPendingDraft(ccEmail, 'po_cc_email');
    const effectiveBccRaw = readFieldWithPendingDraft(bccEmail, 'po_bcc_email');

    const rawTo = normalizeUniqueEmails(effectiveToRaw.split(/[,;\n]+/));
    if (rawTo.length === 0) {
      const msg = 'Please enter at least one valid TO email address.';
      setActionError(msg);
      showToast({ type: 'error', title: 'Missing Recipient', message: msg });
      return;
    }

    // Keep state synced with any committed draft
    if (rawTo.join(', ') !== toEmail) setToEmail(rawTo.join(', '));

    const rawCc = normalizeUniqueEmails(effectiveCcRaw.split(/[,;\n]+/));
    const rawBcc = normalizeUniqueEmails(effectiveBccRaw.split(/[,;\n]+/));
    const deduped = deduplicateRecipientsAcrossLists({ to: rawTo, cc: rawCc, bcc: rawBcc });

    if (pdfAttached && !pdfValidation.valid) {
      const msg = pdfValidation.error || 'Cannot attach an invalid PDF.';
      setActionError(msg);
      showToast({ type: 'error', title: 'Invalid PO PDF', message: msg });
      return;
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

      // Upload the exact validated PDF bytes to crm-documents storage and send via signed attachmentUrls
      // (matches GmailLikeComposer.tsx and avoids oversized raw base64 JSON payloads to send-bulk-email).
      const attachmentUrls: Array<{
        url: string;
        filename: string;
        mimeType: string;
        storagePath: string;
      }> = [];
      if (pdfAttached && pdfValidation.valid && pdfValidation.bytes) {
        const safeFolder = userId || 'po';
        const storagePath = `email-attachments/${safeFolder}/${Date.now()}_${pdfFileName}`;
        const pdfBlob = createPdfBlob(pdfValidation.bytes);
        const { error: uploadErr } = await supabase.storage
          .from('crm-documents')
          .upload(storagePath, pdfBlob, {
            contentType: 'application/pdf',
            upsert: false,
          });
        if (uploadErr) {
          throw new Error(`Failed to upload ${pdfFileName} for sending: ${uploadErr.message}`);
        }
        const { data: signedData, error: signedErr } = await supabase.storage
          .from('crm-documents')
          .createSignedUrl(storagePath, 3600);
        if (signedErr || !signedData?.signedUrl) {
          throw new Error(`Failed to create signed URL for ${pdfFileName}: ${signedErr?.message || 'Unknown error'}`);
        }
        attachmentUrls.push({
          url: signedData.signedUrl,
          filename: pdfFileName,
          mimeType: 'application/pdf',
          storagePath,
        });
      }

      const sendAttemptId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `po-${po.id}-${Date.now()}`;

      const { data: fnData, error: fnErr } = await supabase.functions.invoke('send-bulk-email', {
        body: {
          requiredSenderEmail: SENDER_EMAIL,
          senderEmail: SENDER_EMAIL,
          replyTo: SENDER_EMAIL,
          senderName: senderDisplayName,
          module: 'purchases',
          mode: 'generic',
          workflowType: 'po_supplier_email',
          toEmails: deduped.to,
          cc: deduped.cc,
          bcc: deduped.bcc,
          subject: subject.trim() || initialSubject,
          body: currentHtml,
          isHtml: true,
          attachmentUrls,
          sendAttemptId,
        },
      });

      if (fnErr || !fnData?.success) {
        let edgeErrMsg = fnData?.error || '';
        if (!edgeErrMsg && fnErr) {
          const ctx = (fnErr as { context?: Response }).context;
          if (ctx && typeof ctx.text === 'function') {
            const status = ctx.status;
            const rawText = await ctx.text().catch(() => '');
            let parsedMsg = '';
            try {
              const parsed = JSON.parse(rawText);
              parsedMsg = parsed?.error || parsed?.message || '';
            } catch {
              parsedMsg = rawText.slice(0, 300);
            }
            edgeErrMsg = parsedMsg
              ? `[HTTP ${status}] ${parsedMsg}`
              : `[HTTP ${status}] ${fnErr.message}`;
          } else {
            edgeErrMsg = fnErr.message || 'Failed to send PO email via Gmail.';
          }
        }
        throw new Error(edgeErrMsg || 'Failed to send PO email via Gmail.');
      }

      const nowIso = new Date().toISOString();
      const { error: updErr } = await supabase
        .from('purchase_orders')
        .update({
          supplier_email_status: 'sent',
          supplier_email_sent_at: nowIso,
          supplier_email_sent_by: userId || null,
          supplier_email_to: deduped.to,
          supplier_email_cc: deduped.cc.length > 0 ? deduped.cc : null,
          supplier_email_bcc: deduped.bcc.length > 0 ? deduped.bcc : null,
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
        message: `Sent ${pdfFileName} from ${SENDER_EMAIL} to ${deduped.to.join(', ')}.`,
      });
      onSent();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to send PO email';
      setActionError(msg);
      showToast({ type: 'error', title: 'Send Failed', message: msg });
    } finally {
      setSending(false);
    }
  };

  const selectedCandidate = discoveredCandidates.find((c) => c.email === selectedDiscoveredEmail) || discoveredCandidates[0];

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4">
      <div
        ref={modalRef}
        className={`bg-white flex flex-col shadow-2xl border border-gray-200 overflow-hidden transition-all ${
          fullscreen
            ? 'w-full h-full rounded-none'
            : 'w-full max-w-6xl max-h-[94vh] rounded-t-xl sm:rounded-xl'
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
            <span className="font-medium text-gray-900">
              {senderDisplayName} &lt;{SENDER_EMAIL}&gt;
            </span>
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

        {/* Duplicate-Send Confirmation Banner */}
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

        {/* Non-blocking Missing Supplier Email Warning */}
        {supplierEmailMissing && (
          <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 flex items-center gap-2 shrink-0">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>Supplier email not available. Please enter recipient email.</span>
          </div>
        )}

        {/* Optional External Supplier Email Candidates (never includes Avira internal addresses) */}
        {supplierEmailMissing && discoveredCandidates.length > 0 && selectedCandidate && (
          <div className="px-4 py-2 bg-blue-50 border-b border-blue-200 text-xs text-blue-950 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Suggested external contact(s):</span>
              {discoveredCandidates.length === 1 ? (
                <span className="inline-flex items-center gap-1.5 font-mono bg-white px-2 py-0.5 rounded border border-blue-200">
                  {selectedCandidate.email}
                  <span className="font-sans text-[10px] text-blue-700">({selectedCandidate.sourceLabel})</span>
                </span>
              ) : (
                <select
                  value={selectedDiscoveredEmail}
                  onChange={(e) => setSelectedDiscoveredEmail(e.target.value)}
                  className="px-2 py-0.5 bg-white border border-blue-300 rounded text-xs"
                >
                  {discoveredCandidates.map((c) => (
                    <option key={c.email} value={c.email}>
                      {c.email} — {c.sourceLabel}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleUseDiscoveredEmail(selectedCandidate.email)}
                className="px-2 py-0.5 bg-white border border-blue-300 text-blue-800 rounded hover:bg-blue-100 text-[11px] font-medium"
              >
                Use in To
              </button>
              <button
                type="button"
                disabled={savingSupplierEmail}
                onClick={() => {
                  void handleSaveDiscoveredToSupplier(selectedCandidate.email);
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
                setActionError(null);
              }}
              placeholder="Enter any valid email (e.g. supplier@company.com)"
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

        {/* Rich Text Editor + Safari-Safe PDF.js Canvas Preview Split Pane */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
          <div className={`flex flex-col min-h-0 min-w-0 overflow-hidden ${showPdfPreview ? 'lg:w-1/2 border-b lg:border-b-0 lg:border-r border-gray-200' : 'w-full'}`}>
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
            <div className="flex-1 overflow-y-auto px-4 py-3" style={{ minHeight: 240 }}>
              <div
                ref={editorRef}
                contentEditable
                suppressContentEditableWarning
                onInput={() => { bodyEditedRef.current = true; }}
                onBlur={(e) => {
                  bodyEditedRef.current = true;
                  setHtmlBody(DOMPurify.sanitize(e.currentTarget.innerHTML, { ADD_ATTR: ['target'] }));
                }}
                dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
                className="crm-html-editor outline-none text-sm text-gray-800 leading-relaxed min-h-[200px]"
              />
            </div>
          </div>

          {showPdfPreview && (
            <div className="lg:w-1/2 min-w-0 flex flex-col bg-gray-100 h-[440px] lg:h-auto lg:min-h-[420px]">
              <div className="px-3 py-1.5 bg-gray-200/80 border-b border-gray-300 flex items-center justify-between gap-2 text-xs text-gray-800 shrink-0">
                <span className="font-medium truncate">
                  {pdfFileName} ({formatFileSize(pdfValidation.sizeBytes)})
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleOpenPdfNewTab}
                    disabled={!pdfValidation.valid}
                    className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-gray-300 rounded hover:bg-gray-50 text-[11px] font-medium disabled:opacity-50"
                  >
                    <ExternalLink className="w-3 h-3" />
                    Open PDF in New Tab
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPdf}
                    disabled={!pdfValidation.valid}
                    className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-gray-300 rounded hover:bg-gray-50 text-[11px] font-medium disabled:opacity-50"
                  >
                    <Download className="w-3 h-3" />
                    Download PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPdfPreview(false)}
                    className="px-2 py-0.5 bg-white border border-gray-300 rounded hover:bg-gray-50 text-[11px] font-medium"
                  >
                    Close Preview
                  </button>
                </div>
              </div>
              {pdfValidation.valid && pdfValidation.bytes ? (
                <PurchaseOrderPdfCanvasPreview
                  bytes={pdfValidation.bytes}
                  fileName={pdfFileName}
                />
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center text-xs text-red-700 p-4 text-center gap-1">
                  <AlertTriangle className="w-5 h-5" />
                  <span className="font-medium">Unable to render PDF preview</span>
                  <span>{pdfValidation.error || 'Invalid PDF data.'}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Inline Error Banner (never fails silently) */}
        {actionError && (
          <div className="px-4 py-2 bg-red-50 border-t border-red-200 text-xs text-red-800 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-red-500 hover:text-red-800"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Attachment Chip Area */}
        <div className="px-4 py-2 border-t border-gray-200 bg-gray-50/50 flex flex-wrap items-center gap-2 shrink-0">
          {pdfAttached ? (
            <div className="inline-flex flex-wrap items-center gap-2 bg-white border border-gray-300 rounded-lg px-3 py-1.5 text-xs text-gray-800 shadow-xs">
              <FileText className="w-4 h-4 text-red-600 shrink-0" />
              <span className="font-mono font-medium">{pdfFileName}</span>
              <span className="text-gray-500">({formatFileSize(pdfValidation.sizeBytes)})</span>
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
                onClick={handleOpenPdfNewTab}
                disabled={!pdfValidation.valid}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-100 text-gray-700 hover:bg-gray-200 font-medium disabled:opacity-50"
              >
                <ExternalLink className="w-3 h-3" />
                Open
              </button>
              <button
                type="button"
                onClick={handleDownloadPdf}
                disabled={!pdfValidation.valid}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-100 text-gray-700 hover:bg-gray-200 font-medium disabled:opacity-50"
              >
                <Download className="w-3 h-3" />
                Download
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
              {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              {sending ? 'Sending…' : 'Send'}
            </button>
            <span className="text-[11px] text-gray-500">
              {pdfAttached ? `1 attachment (${formatFileSize(pdfValidation.sizeBytes)})` : 'No attachments'}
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
