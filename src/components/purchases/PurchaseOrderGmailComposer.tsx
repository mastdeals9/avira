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
  formatFileSize,
  formatPoPdfFilename,
  resolvePoSupplierEmailRoute,
} from '../../utils/importRequirementPo';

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

  const [gmailStatus, setGmailStatus] = useState<'checking' | 'connected' | 'disconnected'>('checking');
  const [supplierEmailMissing, setSupplierEmailMissing] = useState(!existingSupplierEmail);
  const [discoveredEmails, setDiscoveredEmails] = useState<string[]>([]);
  const [selectedDiscoveredEmail, setSelectedDiscoveredEmail] = useState<string>('');
  const [savingSupplierEmail, setSavingSupplierEmail] = useState(false);

  const editorRef = useRef<HTMLDivElement>(null);
  const bodyEditedRef = useRef(false);
  const toEditedRef = useRef(false);
  const ccEditedRef = useRef(false);
  const bccEditedRef = useRef(false);

  const pdfFileName = useMemo(() => formatPoPdfFilename(po.po_number), [po.po_number]);

  // Build one Blob URL from the exact validated PDF bytes so Preview, Open, Download, and Email Attachment are 100% identical
  const pdfBlobUrl = useMemo(() => {
    if (!pdfValidation.valid || !pdfValidation.bytes) return null;
    try {
      const copy = new Uint8Array(pdfValidation.bytes.length);
      copy.set(pdfValidation.bytes);
      const blob = new Blob([copy], { type: 'application/pdf' });
      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  }, [pdfValidation]);

  useEffect(() => {
    return () => {
      if (pdfBlobUrl) URL.revokeObjectURL(pdfBlobUrl);
    };
  }, [pdfBlobUrl]);

  // Load PO recipients, CRM sender display name, company snapshot, and verify Gmail connection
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
            .then(({ data }) => (data ? (data as unknown as CompanySnapshot) : FALLBACK_COMPANY), () => FALLBACK_COMPANY),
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
      .then(({ data, error }) => {
        if (!active) return;
        setGmailStatus(!error && data?.is_connected ? 'connected' : 'disconnected');
      }, () => {
        if (active) setGmailStatus('disconnected');
      });

    // Discover verified supplier emails ONLY when supplier master email is blank,
    // using CRM contacts & linked PO->CRM inquiry email history (never offered_make).
    if (!existingSupplierEmail && (supplierName || po.id)) {
      const safeName = supplierName.replace(/[%_,()]/g, ' ').trim();
      void (async () => {
        const rawList: string[] = [];
        if (safeName.length >= 3) {
          const { data: contacts } = await supabase
            .from('crm_contacts')
            .select('email')
            .ilike('company_name', `%${safeName}%`)
            .not('email', 'is', null)
            .limit(10);
          for (const row of (contacts || []) as Array<{ email?: string | null }>) {
            if (row.email) rawList.push(...row.email.split(/[,;\n]+/));
          }
        }

        const { data: allocs } = await supabase
          .from('purchase_order_requirement_allocations')
          .select('crm_inquiry_id')
          .eq('po_id', po.id)
          .not('crm_inquiry_id', 'is', null);

        const inquiryIds = Array.from(
          new Set(
            ((allocs || []) as Array<{ crm_inquiry_id?: string | null }>)
              .map((a) => a.crm_inquiry_id)
              .filter((id): id is string => Boolean(id))
          )
        );
        if (inquiryIds.length > 0) {
          const { data: reviews } = await supabase
            .from('kunal_ai_email_reviews')
            .select('from_email')
            .in('matched_inquiry_id', inquiryIds)
            .not('from_email', 'is', null)
            .limit(10);
          for (const row of (reviews || []) as Array<{ from_email?: string | null }>) {
            if (row.from_email) {
              const m = row.from_email.match(/<([^>]+)>/);
              rawList.push(m ? m[1] : row.from_email);
            }
          }
        }

        if (!active) return;
        const unique = normalizeUniqueEmails(rawList);
        setDiscoveredEmails(unique);
        if (unique.length > 0) setSelectedDiscoveredEmail(unique[0]);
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

  const handleOpenPdfNewTab = () => {
    if (!pdfBlobUrl) {
      showToast({
        type: 'error',
        title: 'PDF Unavailable',
        message: pdfValidation.error || 'Could not open PDF.',
      });
      return;
    }
    window.open(pdfBlobUrl, '_blank', 'noopener,noreferrer');
  };

  const handleDownloadPdf = () => {
    if (!pdfBlobUrl) {
      showToast({
        type: 'error',
        title: 'PDF Unavailable',
        message: pdfValidation.error || 'Could not download PDF.',
      });
      return;
    }
    const a = document.createElement('a');
    a.href = pdfBlobUrl;
    a.download = pdfFileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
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
    const rawTo = normalizeUniqueEmails(toEmail.split(/[,;\n]+/));
    if (rawTo.length === 0) {
      showToast({
        type: 'error',
        title: 'Missing Recipient',
        message: 'Please enter at least one valid TO email address.',
      });
      return;
    }

    const rawCc = normalizeUniqueEmails(ccEmail.split(/[,;\n]+/));
    const rawBcc = normalizeUniqueEmails(bccEmail.split(/[,;\n]+/));
    const deduped = deduplicateRecipientsAcrossLists({ to: rawTo, cc: rawCc, bcc: rawBcc });

    if (supplierEmailMissing) {
      const hasExternalOrAddedRecipient = deduped.to.some(
        (addr) => !addr.toLowerCase().endsWith('@avira.co.id')
      );
      if (!hasExternalOrAddedRecipient) {
        showToast({
          type: 'error',
          title: 'Supplier Email Missing',
          message: 'The selected supplier has no email on file. Enter or select a verified supplier email in To before sending.',
        });
        return;
      }
    }

    if (pdfAttached && !pdfValidation.valid) {
      showToast({
        type: 'error',
        title: 'Invalid PO PDF',
        message: pdfValidation.error || 'Cannot attach an invalid PDF.',
      });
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
          attachments: pdfAttached && pdfValidation.valid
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
        message: `Sent ${pdfFileName} from ${SENDER_EMAIL}.`,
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
                <strong>Supplier email missing:</strong> {supplierName || 'This supplier'} has no email in Supplier Master. Enter or select a verified supplier email in <strong>To</strong> before sending.
              </span>
            </div>
          </div>
        )}

        {supplierEmailMissing && discoveredEmails.length > 0 && (
          <div className="px-4 py-2 bg-blue-50 border-b border-blue-200 text-xs text-blue-950 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Verified contact email(s) found for this supplier/inquiry:</span>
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

        {/* Rich Text Editor + Embedded PDF Preview Split Pane */}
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
                    disabled={!pdfBlobUrl}
                    className="inline-flex items-center gap-1 px-2 py-0.5 bg-white border border-gray-300 rounded hover:bg-gray-50 text-[11px] font-medium disabled:opacity-50"
                  >
                    <ExternalLink className="w-3 h-3" />
                    Open PDF in New Tab
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadPdf}
                    disabled={!pdfBlobUrl}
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
              {pdfBlobUrl && pdfValidation.valid ? (
                <object
                  data={pdfBlobUrl}
                  type="application/pdf"
                  aria-label={`Preview ${pdfFileName}`}
                  className="w-full flex-1 min-h-[380px] bg-white"
                >
                  <iframe
                    title={`Preview ${pdfFileName}`}
                    src={pdfBlobUrl}
                    className="w-full h-full min-h-[380px] border-0 bg-white"
                  />
                  <div className="p-4 text-xs text-gray-700 space-y-2">
                    <p>Inline PDF preview is not supported in this browser view.</p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={handleOpenPdfNewTab}
                        className="px-2.5 py-1 bg-blue-600 text-white rounded text-xs font-medium"
                      >
                        Open PDF in New Tab
                      </button>
                      <button
                        type="button"
                        onClick={handleDownloadPdf}
                        className="px-2.5 py-1 bg-white border border-gray-300 rounded text-xs font-medium"
                      >
                        Download PDF
                      </button>
                    </div>
                  </div>
                </object>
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
                disabled={!pdfBlobUrl}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-100 text-gray-700 hover:bg-gray-200 font-medium disabled:opacity-50"
              >
                <ExternalLink className="w-3 h-3" />
                Open
              </button>
              <button
                type="button"
                onClick={handleDownloadPdf}
                disabled={!pdfBlobUrl}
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
              <Send className="w-3.5 h-3.5" />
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
