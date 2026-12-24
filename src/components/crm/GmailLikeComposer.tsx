import { lazy, Suspense, useState, useEffect, useMemo, useRef } from 'react';
import type ReactQuillType from 'react-quill-new';
import { supabase } from '../../lib/supabase';
import { isInternalGroupEmail } from '../../utils/duplicateQuoteDetection';
import { Send, Paperclip, X, ChevronDown, ChevronRight, Loader, Minimize2, Maximize2, AlertCircle, FileText, Check, ExternalLink, Mail } from 'lucide-react';
const ReactQuill = lazy(async () => {
  await import('react-quill-new/dist/quill.snow.css');
  return import('react-quill-new');
});
import DOMPurify from 'dompurify';
import {
  pasteSanitizedHtmlIntoQuill,
  sanitizeQuillHtml,
} from '../../utils/quillPasteSanitizer';
import { openGmailReconnectPopup } from './gmailReconnect';
import { EmailRecipientAutocompleteInput } from './EmailRecipientAutocompleteInput';
import { applyEmailTemplateVariables, getDisplayContactName, getSalutation } from '../../utils/crmEmailPersonalization';
import { buildNormalizedBaseKey, buildUniqueDocumentNames } from '../../utils/documentNaming';
import {
  escapeHtml,
  buildCompanySignature,
  buildCustomerQuotationTableHtml,
  buildConsolidatedQuotationTablesHtml,
  deduplicateCustomerQuoteDocs,
  isInquiryQuotationReady,
  partitionConsolidatedInquiries,
  resolveCustomerQuoteMake,
  selectDefaultCustomerQuoteDocIds,
  buildIndiaRfqEmail,
  buildIndiaRfqSubject,
  buildChinaRfqEmail,
  buildChinaRfqSubject,
  isPreloadedQuoteOptionsComplete,
  mergePreloadedAndRpcQuoteOptions,
  type CustomerQuoteOptionInput,
} from '../../utils/emailFormatting';
import { analyzeConsolidatedThreadConsistency } from '../../utils/consolidatedQuotation';
import { type CompanySnapshot, FALLBACK_COMPANY } from '../../types/company';
import { uploadOptimizedFile } from '../../services/storage/uploadOptimizationService';
import {
  resolveInquiryReplyContext,
  resolveCustomerQuotationFollowUpContext,
  isAutomatedSystemAddress,
  type ReplyContextLookupReason,
  type ResolvedThreadMessage,
  type SmartReplyCandidate,
} from '../../utils/resolveInquiryReplyContext';
import { formatJakartaDateTime } from '../../utils/gmailInboxFormatting';
import {
  DEFAULT_COMPANY_SELF_EMAILS,
  deduplicateRecipientsAcrossLists,
  mergeCustomerDefaultCc,
  normalizeReplySubject,
} from '../../utils/gmailReplyAll';
import {
  DEFAULT_SENDER_DISPLAY_NAMES,
  loadCustomerDefaultCc,
  loadSenderDisplayNames,
  type SenderDisplayNames,
} from '../../services/sourcingRecipients';
import { useAuth } from '../../contexts/AuthContext';
import { canSeeInternalPricing } from '../../utils/permissions';
import {
  buildEmailPayloadFingerprint,
  resolveSendAttemptId,
  isAttemptBlockedByUncertainty,
  shouldConfirmDuplicateResend,
  executePostDeliveryCrmLogging,
  type SendAttemptState,
} from '../../utils/emailSendAttempt';
import {
  enqueuePostDeliveryLogging,
} from '../../services/crm/postDeliveryLoggingService';
import {
  evaluateInquiryQuotationAuthorization,
  parseRecipientEmailList,
} from '../../utils/quotationRecipientValidation';
import { showToast } from '../ToastNotification';

interface Inquiry {
  id: string;
  inquiryItemId?: string | null;
  inquiry_number: string;
  company_name: string;
  contact_person: string | null;
  contact_email: string | null;
  product_name: string;
  specification?: string | null;
  quantity: string;
  supplier_name?: string | null;
  supplier_country?: string | null;
  email_subject?: string | null;
  source_email_id?: string | null;
  mail_subject?: string | null;
  inquiry_date?: string | null;
  created_at?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string;
  purchase_price?: number | null;
  purchase_price_currency?: string;
  price_ready?: boolean | null;
  offered_make?: string | null;
  requested_make?: string | null;
  required_make?: string | null;
  accepted_pricing_option_id?: string | null;
  quote_status?: string | null;
  kunal_price_status?: string | null;
  remarks?: string | null;
  aceerp_no?: string | null;
  delivery_date?: string | null;
  coa_required?: boolean | null;
  sample_required?: boolean | null;
  agency_letter_required?: boolean | null;
  others_required?: boolean | null;
  source_status?: string | null;
}

interface EmailTemplate {
  id: string;
  template_name: string;
  subject: string;
  body: string;
  category: string;
  variables: string[];
  use_count?: number;
  last_used?: string | null;
}

interface CrmDoc {
  id: string;
  inquiry_id: string | null;
  product_name: string | null;
  make: string | null;
  document_type: string;
  display_file_name: string | null;
  original_file_name: string | null;
  storage_path: string;
  created_at: string;
}

interface GmailLikeComposerProps {
  isOpen: boolean;
  onClose: () => void;
  onSentSuccess?: () => void;
  inquiry: Inquiry;
  inquiries?: Inquiry[]; // multiple for multi-product email
  mode?: 'price' | 'followup' | 'coa' | 'general' | 'india' | 'china';
  defaultTo?: string;   // overrides inquiry.contact_email (used by india / china mode)
  defaultCc?: string;   // pre-fills CC field (used by india mode)
  defaultBcc?: string;  // pre-fills BCC field (used by india / china mode)
  initialOptionsMap?: Record<string, CustomerQuoteOptionInput[]>;
  openedAtPerfMs?: number;
  replyTo?: {
    email_id: string;
    subject: string;
    from_email: string;
    body: string;
    threadId?: string;
    inReplyTo?: string;
    references?: string;
  };
}

// Short-lived in-memory caches so Send Price opens immediately without re-fetching static settings
const COMPOSER_STATIC_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedCompanyProfile: { data: CompanySnapshot; ts: number } | null = null;
let cachedTemplatesList: { data: EmailTemplate[]; ts: number } | null = null;
let cachedDefaultCcList: { data: string[]; ts: number } | null = null;

interface AttachedFile {
  file: File;
  name: string;
  size: number;
}

interface AttachmentUrlPayload {
  url: string;
  filename: string;
  source: 'crm_document' | 'local_upload';
  documentId?: string;
  storagePath: string;
}

interface WorkflowEvidenceRow {
  id: string;
  inquiry_number: string;
  status: string | null;
  pipeline_status: string | null;
  price_quoted: boolean | null;
  price_sent_at: string | null;
  quote_status: string | null;
  quote_sent_at: string | null;
  coa_sent: boolean | null;
  coa_sent_at: string | null;
}

function parseEmailRecipients(raw: string): string[] {
  return raw
    .split(/[;,]/)
    .map(email => email.trim())
    .filter(Boolean);
}

function getCrmDocFilename(doc: CrmDoc): string {
  return doc.display_file_name || doc.original_file_name || doc.storage_path.split('/').pop() || 'attachment';
}

function isCoaDocument(doc: CrmDoc): boolean {
  const haystack = `${doc.document_type || ''} ${getCrmDocFilename(doc)}`.toLowerCase();
  return haystack.includes('coa');
}

function inferDocumentType(fileName: string, mode: 'price' | 'followup' | 'coa' | 'general' | 'india' | 'china'): 'COA' | 'MSDS' | 'MHD' | 'TDS' | 'SPEC' | 'OTHER' {
  const normalized = fileName.toLowerCase();
  if (normalized.includes('coa')) return 'COA';
  if (normalized.includes('msds') || normalized.includes('sds')) return 'MSDS';
  if (normalized.includes('mhd') || normalized.includes('expiry')) return 'MHD';
  if (normalized.includes('tds')) return 'TDS';
  if (normalized.includes('spec')) return 'SPEC';
  if (mode === 'coa') return 'COA';
  return 'OTHER';
}

const quillModules = {
  toolbar: [
    ['bold', 'italic', 'underline'],
    [{ list: 'ordered' }, { list: 'bullet' }],
    ['link'],
    ['clean'],
  ],
};

const quillFormats = ['bold', 'italic', 'underline', 'list', 'bullet', 'link'];

function logEmailHtmlEvidence(_label: string, _html: string, _extra?: Record<string, unknown>) {
}

function buildSubject(inquiry: Inquiry, mode: 'price' | 'followup' | 'coa' | 'general', replyTo?: GmailLikeComposerProps['replyTo']): string {
  if (replyTo?.subject) {
    return normalizeReplySubject(replyTo.subject) || `${inquiry.product_name} – ${inquiry.inquiry_number}`;
  }
  const companyPart = inquiry.company_name ? `${inquiry.company_name} – ` : '';
  if (mode === 'price') {
    return `Quotation – ${companyPart}${inquiry.product_name} – ${inquiry.inquiry_number}`;
  }
  if (mode === 'coa') {
    return `COA – ${companyPart}${inquiry.product_name} – ${inquiry.inquiry_number}`;
  }
  return `${inquiry.product_name} – ${inquiry.inquiry_number}`;
}


const normalizeDocTypeLabel = (type: string): string => {
  if (type === 'SPEC') return 'Specification';
  return type;
};

const extractQuantityUnit = (quantity?: string | null): string => {
  const normalized = (quantity || '').toLowerCase();
  const match = normalized.match(/(?:^|\d|\s)(gm|gram|grams|kg|kilogram|kilograms|pcs|pieces)\b/);
  const unit = match?.[1] || '';
  if (['gm', 'gram', 'grams'].includes(unit)) return 'gm';
  if (['kg', 'kilogram', 'kilograms'].includes(unit)) return 'kg';
  if (['pcs', 'pieces'].includes(unit)) return 'pcs';
  return '';
};

const formatOfferPrice = (inq: Inquiry): string => {
  const currency = inq.offered_price_currency || 'USD';
  if (!inq.offered_price || inq.offered_price <= 0) return 'To be confirmed';
  const amount = Number(inq.offered_price).toLocaleString(undefined, { maximumFractionDigits: 4 });
  const unit = extractQuantityUnit(inq.quantity);
  return `${currency} ${amount}${unit ? `/${unit}` : ''}`;
};

const extractMakeFromRemarks = (remarks?: string | null): string => {
  const text = remarks?.trim() || '';
  const match = text.match(/make\s*:\s*([^,;\n|]+)/i);
  return (match?.[1] || '').trim();
};


function buildSupportingDocsHtml(docs: CrmDoc[]): string {
  const types = Array.from(new Set(docs.map(d => d.document_type))).filter(Boolean);
  if (types.length === 0) return '';
  const lines = types.map(type => `<div style="margin:2px 0;">&#10003; ${escapeHtml(normalizeDocTypeLabel(type))}</div>`).join('');
  return `<p style="margin:16px 0 6px 0;">Supporting documents attached:</p><div style="margin:0 0 14px 0;">${lines}</div>`;
}

// Build a Gmail/Outlook compatible HTML table for selected inquiry rows,
// using approved customer-facing pricing options and strictly excluding internal remarks.
function buildPriceTable(
  items: Inquiry[],
  optionsByInquiryId: Record<string, CustomerQuoteOptionInput[]> = {}
): string {
  return buildCustomerQuotationTableHtml(items, optionsByInquiryId);
}

export function GmailLikeComposer({ isOpen, onClose, onSentSuccess, inquiry, inquiries, mode = 'general', defaultTo, defaultCc, defaultBcc, initialOptionsMap, openedAtPerfMs, replyTo }: GmailLikeComposerProps) {
  // All inquiries to include (multi-product support)
  const allInquiries = inquiries && inquiries.length > 0 ? inquiries : [inquiry];

  const [toEmail, setToEmail] = useState(defaultTo ?? inquiry.contact_email ?? '');
  const [ccEmail, setCcEmail] = useState(defaultCc ?? '');
  const [bccEmail, setBccEmail] = useState('');
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [attachments, setAttachments] = useState<AttachedFile[]>([]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const deliveredFingerprintRef = useRef<string | null>(null);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [showTemplates, setShowTemplates] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [currentUserName, setCurrentUserName] = useState('');
  const { hasPermission } = useAuth();
  const isAdminOrOwner = hasPermission('sensitive.crm.internal_pricing');
  const [gmailConnected, setGmailConnected] = useState<boolean | null>(null);
  const [sendAttempt, setSendAttempt] = useState<SendAttemptState | null>(null);
  const [lastDelivery, setLastDelivery] = useState<SendAttemptState | null>(null);
  const [retryingLogging, setRetryingLogging] = useState(false);
  const [sentInspection, setSentInspection] = useState<{
    loading: boolean;
    inspected: boolean;
    error: string | null;
    messages: Array<{ messageId: string; threadId: string; subject: string; to: string; date: string }>;
  }>({ loading: false, inspected: false, error: null, messages: [] });
  const [reconcilingAttempt, setReconcilingAttempt] = useState(false);
  const [linkedSourceSendersByInquiryId, setLinkedSourceSendersByInquiryId] = useState<
    Record<string, { email: string; name?: string | null }>
  >({});
  const pendingLoggingContextRef = useRef<{
    userId: string;
    senderMailbox: string;
    toList: string[];
    ccList: string[];
    bccList: string[];
    finalRecipientList: string[];
    subject: string;
    body: string;
    allAttachmentPaths: string[];
    attachmentUrlsCount: number;
    uploadedFiles: Array<{ storagePath: string; fileName: string }>;
    beforeWorkflowRows: Array<{ id: string; quote_status?: string | null }>;
    shouldMarkCoaSent: boolean;
    quotedInquiryIds: string[];
    pendingInquiryIds: string[];
  } | null>(null);
  const [companyCo, setCompanyCo] = useState<CompanySnapshot>(() => cachedCompanyProfile?.data ?? FALLBACK_COMPANY);
  const [senderDisplayNames, setSenderDisplayNames] = useState<SenderDisplayNames>(DEFAULT_SENDER_DISPLAY_NAMES);
  const [replyThreadMeta, setReplyThreadMeta] = useState<{
    threadId?: string;
    inReplyTo?: string;
    references?: string;
  }>({});
  const [replyLookupReason, setReplyLookupReason] = useState<ReplyContextLookupReason | null>(null);
  const [threadResolving, setThreadResolving] = useState(false);
  const [followupResolutionError, setFollowupResolutionError] = useState<string | null>(null);
  const [confirmUnthreadedSend, setConfirmUnthreadedSend] = useState(false);
  const [ambiguousCandidates, setAmbiguousCandidates] = useState<SmartReplyCandidate[]>([]);
  const [conversationMessages, setConversationMessages] = useState<ResolvedThreadMessage[]>([]);
  const [conversationSubject, setConversationSubject] = useState<string>('');
  const [conversationMailbox, setConversationMailbox] = useState<string>('');
  const [expandedMsgIds, setExpandedMsgIds] = useState<Set<string>>(new Set());
  const [conversationPanelOpen, setConversationPanelOpen] = useState(true);
  const [cachedDefaultCc, setCachedDefaultCc] = useState<string[]>(() => cachedDefaultCcList?.data ?? []);

  // CRM docs panel
  const [crmDocs, setCrmDocs] = useState<CrmDoc[]>([]);
  const [crmDocsLoading, setCrmDocsLoading] = useState(false);
  const [selectedCrmDocs, setSelectedCrmDocs] = useState<Set<string>>(new Set());
  const [showDocPanel, setShowDocPanel] = useState(false);
  const [quoteOptionsSummary, setQuoteOptionsSummary] = useState<{ saved: number; included: number } | null>(null);
  const [loadedQuoteOptionsMap, setLoadedQuoteOptionsMap] = useState<Record<string, CustomerQuoteOptionInput[]>>(
    () => initialOptionsMap ?? {}
  );

  const fileInputRef = useRef<HTMLInputElement>(null);
  const htmlPreviewRef = useRef<HTMLDivElement>(null);
  const toManuallyEditedRef = useRef(false);
  const ccManuallyEditedRef = useRef(false);
  const bccManuallyEditedRef = useRef(false);
  const subjectManuallyEditedRef = useRef(false);
  const generatedFallbackSubjectRef = useRef('');
  const bodyManuallyEditedRef = useRef(false);
  const initGenRef = useRef(0);
  const perfStartRef = useRef<number>(openedAtPerfMs ?? performance.now());

  const supplierInquiriesKey = allInquiries
    .map(i => `${i.id}:${i.aceerp_no ?? ''}:${i.company_name ?? ''}:${i.product_name ?? ''}:${i.inquiry_number ?? ''}`)
    .join('|');
  const pricePartition = useMemo(
    () => partitionConsolidatedInquiries(allInquiries, loadedQuoteOptionsMap),
    [allInquiries, loadedQuoteOptionsMap]
  );
  const quillWrapRef = useRef<HTMLDivElement>(null);
  const reactQuillRef = useRef<ReactQuillType>(null);

  useEffect(() => {
    if (cachedCompanyProfile && Date.now() - cachedCompanyProfile.ts < COMPOSER_STATIC_CACHE_TTL_MS) {
      setCompanyCo(cachedCompanyProfile.data);
      return;
    }
    supabase
      .from('company_profiles')
      .select('company_name, company_address, company_phone, company_email, company_tax_id, company_logo_url, pbf_license, cdob_certificate')
      .lte('effective_from', new Date().toISOString().split('T')[0])
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(({ data }) => {
        if (data) {
          cachedCompanyProfile = { data: data as CompanySnapshot, ts: Date.now() };
          setCompanyCo(data as CompanySnapshot);
        }
      });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const gen = ++initGenRef.current;
    loadTemplates();
    setToEmail(defaultTo ?? inquiry.contact_email ?? '');
    setCcEmail(defaultCc ?? '');
    setBccEmail(defaultBcc ?? '');
    setShowCc(Boolean(defaultCc));
    setShowBcc(Boolean(defaultBcc));
    setSelectedCrmDocs(new Set());
    setAttachments([]);
    setSendAttempt(null);
    setLastDelivery(null);
    pendingLoggingContextRef.current = null;
    toManuallyEditedRef.current = false;
    ccManuallyEditedRef.current = false;
    bccManuallyEditedRef.current = false;
    subjectManuallyEditedRef.current = false;
    setConfirmUnthreadedSend(false);
    setConversationMessages([]);
    setConversationSubject('');
    setConversationMailbox(mode === 'india' || mode === 'china' ? 'kunal@avira.co.id' : 'sales@avira.co.id');
    setExpandedMsgIds(new Set());
    setConversationPanelOpen(true);

    if (mode === 'india') {
      const s = buildIndiaRfqSubject(allInquiries);
      generatedFallbackSubjectRef.current = s;
      setSubject(s);
    } else if (mode === 'china') {
      const s = buildChinaRfqSubject(allInquiries);
      generatedFallbackSubjectRef.current = s;
      setSubject(s);
    } else {
      const s = buildSubject(inquiry, mode, replyTo);
      generatedFallbackSubjectRef.current = s;
      setSubject(s);
    }

    setReplyThreadMeta({
      threadId: replyTo?.threadId || undefined,
      inReplyTo: replyTo?.inReplyTo || undefined,
      references: replyTo?.references || undefined,
    });
    setReplyLookupReason(replyTo?.threadId ? 'found' : null);
    setAmbiguousCandidates([]);

    const loadApprovedQuoteOptions = async (): Promise<Record<string, CustomerQuoteOptionInput[]>> => {
      if (mode !== 'price') {
        setQuoteOptionsSummary(null);
        return {};
      }
      const ids = allInquiries.map(i => i.id).filter(Boolean);
      if (ids.length === 0) {
        setQuoteOptionsSummary(null);
        return {};
      }
      // Avoid RPC roundtrip only when preloaded options exist for every inquiry AND include packing + lead_time
      const preloaded = initialOptionsMap || {};
      if (isPreloadedQuoteOptionsComplete(ids, preloaded)) {
        const savedCount = Object.values(preloaded).reduce((acc, arr) => acc + arr.length, 0);
        const includedCount = Object.values(preloaded).reduce(
          (acc, arr) => acc + arr.filter(r => r.include_in_customer_quote !== false && r.selling_price != null && Number(r.selling_price) > 0).length,
          0
        );
        setQuoteOptionsSummary(savedCount > 0 ? { saved: savedCount, included: includedCount } : null);
        setLoadedQuoteOptionsMap(preloaded);
        return preloaded;
      }

      const { data } = await supabase.rpc('get_approved_customer_quote_options', {
        p_inquiry_ids: ids,
      });
      const map = mergePreloadedAndRpcQuoteOptions(preloaded, (data || []) as any[]);
      let savedCount = 0;
      let includedCount = 0;
      for (const arr of Object.values(map)) {
        for (const row of arr) {
          savedCount += 1;
          if (row.include_in_customer_quote !== false && row.selling_price != null && Number(row.selling_price) > 0) {
            includedCount += 1;
          }
        }
      }
      setQuoteOptionsSummary(savedCount > 0 ? { saved: savedCount, included: includedCount } : null);
      setLoadedQuoteOptionsMap(map);
      return map;
    };

    const recordPerf = (key: string) => {
      const elapsed = Math.round((performance.now() - perfStartRef.current) * 10) / 10;
      const w = window as unknown as { __sendPricePerf?: Record<string, number> };
      w.__sendPricePerf = { ...(w.__sendPricePerf || {}), [key]: elapsed };
    };

    const initialiseComposer = async () => {
      perfStartRef.current = openedAtPerfMs ?? performance.now();
      bodyManuallyEditedRef.current = false;
      setFollowupResolutionError(null);
      recordPerf('shellVisibleMs');

      if (mode === 'followup' && !replyTo) {
        setToEmail('');
        setCcEmail('');
        setBccEmail('');
        setThreadResolving(true);
        const [userName, docs, quoteOptsMap, followUpResolved] = await Promise.all([
          loadUserInfo(),
          loadCrmDocs(),
          loadApprovedQuoteOptions().catch(() => ({} as Record<string, CustomerQuoteOptionInput[]>)),
          resolveCustomerQuotationFollowUpContext({
            inquiryId: inquiry.id,
            selfEmails: DEFAULT_COMPANY_SELF_EMAILS,
            senderEmail: 'sales@avira.co.id',
          }).catch(() => null),
        ]);
        if (cancelled) return;
        setThreadResolving(false);
        recordPerf('threadResolvedMs');

        if (followUpResolved?.found) {
          setToEmail(followUpResolved.to.join(', '));
          if (followUpResolved.cc.length > 0) {
            setCcEmail(followUpResolved.cc.join(', '));
            setShowCc(true);
          }
          if (followUpResolved.bcc.length > 0) {
            setBccEmail(followUpResolved.bcc.join(', '));
            setShowBcc(true);
          }
          setSubject(followUpResolved.subject);
          setReplyThreadMeta({
            threadId: followUpResolved.threadId,
            inReplyTo: followUpResolved.inReplyTo,
            references: followUpResolved.references,
          });
          setReplyLookupReason('found');
        } else {
          setFollowupResolutionError(
            followUpResolved?.errorMessage ||
              'Original customer quotation thread could not be identified confidently. Stopped — please verify recipients and original quotation before sending.'
          );
          setReplyLookupReason('not_found');
        }
        generateBody('followup', userName, docs, quoteOptsMap);
        recordPerf('bodyReadyMs');
        return;
      }

      // 1. Render draft body & summary IMMEDIATELY using in-memory data (zero blank screen)
      const initialOpts = initialOptionsMap ?? {};
      if (replyTo) {
        const quotedBody = `<br><br><div style="border-left:3px solid #e2e8f0;padding-left:12px;margin-left:8px;color:#64748b"><p><strong>${replyTo.from_email} wrote:</strong></p>${replyTo.body}</div>`;
        setBody(quotedBody);
      } else {
        generateBody(mode, undefined, crmDocs, initialOpts);
      }
      recordPerf('summaryReadyMs');
      recordPerf('bodyReadyMs');

      // 2. Run independent enrichments in parallel WITHOUT blocking the visible draft
      let latestUserName: string | undefined;
      let latestDocs: CrmDoc[] = crmDocs;
      let latestOpts: Record<string, CustomerQuoteOptionInput[]> = initialOpts;

      const refreshDraftIfUnedited = () => {
        if (!cancelled && !replyTo && !bodyManuallyEditedRef.current) {
          generateBody(mode, latestUserName, latestDocs, latestOpts);
        }
      };

      const optionsPromise = loadApprovedQuoteOptions()
        .then((opts) => {
          latestOpts = opts;
          recordPerf('optionsLoadedMs');
          refreshDraftIfUnedited();
          return opts;
        })
        .catch(() => initialOpts);

      const userPromise = loadUserInfo().then((uName) => {
        latestUserName = uName || undefined;
        refreshDraftIfUnedited();
        return uName;
      });

      const docsPromise = loadCrmDocs().then((docs) => {
        latestDocs = docs;
        recordPerf('docsLoadedMs');
        refreshDraftIfUnedited();
        return docs;
      });

      const defaultCcPromise: Promise<string[]> = !replyTo && (mode === 'price' || mode === 'followup' || mode === 'coa')
        ? (cachedDefaultCcList && Date.now() - cachedDefaultCcList.ts < COMPOSER_STATIC_CACHE_TTL_MS
            ? Promise.resolve(cachedDefaultCcList.data)
            : loadCustomerDefaultCc()
                .then((list) => {
                  cachedDefaultCcList = { data: list, ts: Date.now() };
                  return list;
                })
                .catch(() => [] as string[]))
        : Promise.resolve([] as string[]);

      const isSourcingMode = mode === 'india' || mode === 'china';
      const needsThreadLookup =
        !replyTo && (mode === 'price' || mode === 'coa' || isSourcingMode);
      if (needsThreadLookup) setThreadResolving(true);

      const replyPromise = needsThreadLookup
        ? resolveInquiryReplyContext({
            inquiryId: inquiry.id,
            sourceEmailId: inquiry.source_email_id,
            fallbackSubject: isSourcingMode
              ? (inquiry.mail_subject || inquiry.email_subject || '')
              : buildSubject(inquiry, mode as 'price' | 'followup' | 'coa' | 'general', replyTo),
            subjectHint: inquiry.mail_subject || inquiry.email_subject,
            contactEmail: inquiry.contact_email,
            productName: inquiry.product_name,
            companyName: inquiry.company_name,
            inquiryNumber: inquiry.inquiry_number,
            inquiryDate: inquiry.inquiry_date || inquiry.created_at,
            selfEmails: DEFAULT_COMPANY_SELF_EMAILS,
            senderEmail: isSourcingMode ? 'kunal@avira.co.id' : 'sales@avira.co.id',
            conversationScope: isSourcingMode ? 'sourcing' : 'customer',
          }).catch(() => null)
        : Promise.resolve(null);

      const multiLinksPromise = !replyTo && mode === 'price' && allInquiries.length > 1
        ? supabase
            .from('email_inquiry_links')
            .select('inquiry_id, gmail_thread_id, gmail_message_id, link_type')
            .in('inquiry_id', allInquiries.map(i => i.id))
            .in('link_type', ['customer_inquiry', 'customer_quote', 'generic'])
            .then(({ data }) => data || [], () => [])
        : Promise.resolve([] as any[]);

      const sourceSendersPromise: Promise<Record<string, { email: string; name?: string | null }>> =
        mode === 'price' || mode === 'followup' || mode === 'coa'
          ? (async () => {
              const out: Record<string, { email: string; name?: string | null }> = {};
              try {
                const sourceEmailIds = Array.from(
                  new Set(allInquiries.map(i => i.source_email_id).filter((id): id is string => Boolean(id)))
                );
                if (sourceEmailIds.length > 0) {
                  const { data: inboxRows } = await supabase
                    .from('crm_email_inbox')
                    .select('id, from_email, from_name')
                    .in('id', sourceEmailIds);
                  const byInboxId = new Map<string, { email: string; name?: string | null }>();
                  for (const row of inboxRows || []) {
                    if (row.from_email) {
                      byInboxId.set(row.id, { email: row.from_email, name: row.from_name || null });
                    }
                  }
                  for (const inqItem of allInquiries) {
                    if (inqItem.source_email_id && byInboxId.has(inqItem.source_email_id)) {
                      out[inqItem.id] = byInboxId.get(inqItem.source_email_id)!;
                    }
                  }
                }
                const missingIds = allInquiries.filter(i => !out[i.id]).map(i => i.id);
                if (missingIds.length > 0) {
                  const { data: inqLinks } = await supabase
                    .from('email_inquiry_links')
                    .select('inquiry_id, gmail_message_id')
                    .in('inquiry_id', missingIds)
                    .eq('link_type', 'customer_inquiry');
                  const msgIds = Array.from(
                    new Set((inqLinks || []).map((l: any) => l.gmail_message_id).filter(Boolean))
                  );
                  if (msgIds.length > 0) {
                    const { data: linkedInbox } = await supabase
                      .from('crm_email_inbox')
                      .select('message_id, from_email, from_name')
                      .in('message_id', msgIds);
                    const byMsgId = new Map<string, { email: string; name?: string | null }>();
                    for (const row of linkedInbox || []) {
                      if (row.message_id && row.from_email) {
                        byMsgId.set(row.message_id, { email: row.from_email, name: row.from_name || null });
                      }
                    }
                    for (const link of inqLinks || []) {
                      if (!out[link.inquiry_id] && link.gmail_message_id && byMsgId.has(link.gmail_message_id)) {
                        out[link.inquiry_id] = byMsgId.get(link.gmail_message_id)!;
                      }
                    }
                  }
                }
              } catch {
                // Non-fatal
              }
              return out;
            })()
          : Promise.resolve({});

      const [resolvedReply, customerDefaultCc, allThreadLinks, resolvedSourceSenders] = await Promise.all([
        replyPromise,
        defaultCcPromise,
        multiLinksPromise,
        sourceSendersPromise,
        optionsPromise,
        userPromise,
        docsPromise,
      ]);

      if (!cancelled && gen === initGenRef.current) {
        if (resolvedReply?.sourceSenderEmail && !resolvedSourceSenders[inquiry.id]) {
          resolvedSourceSenders[inquiry.id] = {
            email: resolvedReply.sourceSenderEmail,
            name: resolvedReply.sourceSenderName || null,
          };
        }
        setLinkedSourceSendersByInquiryId(resolvedSourceSenders);
        if (!resolvedReply?.found && !defaultTo && !toManuallyEditedRef.current && !inquiry.contact_email && resolvedSourceSenders[inquiry.id]?.email) {
          setToEmail(resolvedSourceSenders[inquiry.id].email);
        }
      }

      if (cancelled || gen !== initGenRef.current) return;
      if (needsThreadLookup) setThreadResolving(false);
      recordPerf('threadResolvedMs');
      recordPerf('sendEnabledMs');

      setCachedDefaultCc(customerDefaultCc);

      let threadConflictDetected = false;
      if (!replyTo && mode === 'price' && allInquiries.length > 1) {
        const threadByInq: Record<string, string> = {};
        for (const l of allThreadLinks as any[]) {
          if (l.inquiry_id && l.gmail_thread_id && !threadByInq[l.inquiry_id]) {
            threadByInq[l.inquiry_id] = l.gmail_thread_id;
          }
        }
        const consistency = analyzeConsolidatedThreadConsistency(
          allInquiries.map(i => i.id),
          threadByInq
        );
        if (consistency.status === 'multiple_threads') {
          threadConflictDetected = true;
          setReplyThreadMeta({});
          setReplyLookupReason('ambiguous');
          setAmbiguousCandidates(
            resolvedReply?.candidates?.length
              ? resolvedReply.candidates
              : consistency.distinctThreadIds.map((tId) => ({
                  messageId: tId,
                  threadId: tId,
                  subject: buildSubject(inquiry, mode, replyTo),
                  replySubject: buildSubject(inquiry, mode, replyTo),
                  from: inquiry.contact_email || '',
                  to: parseEmailRecipients(inquiry.contact_email ?? ''),
                  cc: [],
                  date: inquiry.inquiry_date || inquiry.created_at || new Date().toISOString(),
                  snippet: `Linked customer thread (${tId})`,
                  inReplyTo: undefined,
                  references: undefined,
                  score: 100,
                  matchReasons: ['Consolidated inquiry thread'],
                }))
          );
        }
      }

      if (resolvedReply?.found && !threadConflictDetected) {
        if (!isSourcingMode) {
          const finalTo = !defaultTo && resolvedReply.to.length > 0
            ? resolvedReply.to
            : parseEmailRecipients(defaultTo ?? inquiry.contact_email ?? '');
          const baseCc = !defaultCc ? resolvedReply.cc : parseEmailRecipients(defaultCc);
          const mergedCc = mergeCustomerDefaultCc(finalTo, baseCc, customerDefaultCc, [...DEFAULT_COMPANY_SELF_EMAILS]);

          if (resolvedReply.to.length > 0 && !defaultTo && !toManuallyEditedRef.current) {
            setToEmail(resolvedReply.to.join(', '));
          }
          if (mergedCc.length > 0 && !defaultCc && !ccManuallyEditedRef.current) {
            setCcEmail(mergedCc.join(', '));
            setShowCc(true);
          }
          if (resolvedReply.subject && !subjectManuallyEditedRef.current) {
            setSubject(resolvedReply.subject);
          }
        }
        setReplyThreadMeta({
          threadId: resolvedReply.threadId,
          inReplyTo: resolvedReply.inReplyTo,
          references: resolvedReply.references,
        });
        setReplyLookupReason('found');
        setAmbiguousCandidates([]);
        const msgs = resolvedReply.threadMessages || [];
        setConversationMessages(msgs);
        setConversationSubject(resolvedReply.conversationSubject || resolvedReply.subject || '');
        if (resolvedReply.mailbox) setConversationMailbox(resolvedReply.mailbox);
        if (msgs.length > 0) {
          setExpandedMsgIds(new Set([msgs[msgs.length - 1].messageId]));
        }
      } else if (!replyTo && (mode === 'price' || mode === 'followup' || mode === 'coa')) {
        setReplyLookupReason(resolvedReply?.reason || 'not_found');
        setAmbiguousCandidates(resolvedReply?.candidates || []);
        if (customerDefaultCc.length > 0 && !defaultCc && !ccManuallyEditedRef.current) {
          const manualTo = parseEmailRecipients(defaultTo ?? inquiry.contact_email ?? '');
          const mergedManualCc = mergeCustomerDefaultCc(manualTo, [], customerDefaultCc, [...DEFAULT_COMPANY_SELF_EMAILS]);
          if (mergedManualCc.length > 0) {
            setCcEmail(mergedManualCc.join(', '));
            setShowCc(true);
          }
        }
      } else if (!replyTo && isSourcingMode && resolvedReply?.reason === 'ambiguous') {
        setReplyLookupReason('ambiguous');
        setAmbiguousCandidates(resolvedReply.candidates || []);
      }
    };

    initialiseComposer();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, inquiry.id, supplierInquiriesKey, mode]);

  useEffect(() => {
    if (!isOpen || subjectManuallyEditedRef.current) return;
    if (mode === 'india') {
      setSubject(buildIndiaRfqSubject(allInquiries));
    } else if (mode === 'china') {
      setSubject(buildChinaRfqSubject(allInquiries));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, mode, supplierInquiriesKey]);

  useEffect(() => {
    if (!isOpen || !body) return;
    window.setTimeout(() => {
      const isHtmlSurface = mode === 'price' || mode === 'followup' || mode === 'india' || mode === 'china';
      const insertedHtml = isHtmlSurface
        ? htmlPreviewRef.current?.innerHTML || ''
        : quillWrapRef.current?.querySelector('.ql-editor')?.innerHTML || '';
      logEmailHtmlEvidence('Editor value after insertion', insertedHtml, {
        mode,
        editor: isHtmlSurface ? 'HTML preview surface' : 'ReactQuill',
        stateMatchesInsertedDom: insertedHtml === body,
      });
    }, 0);
  }, [isOpen, body, mode]);

  const loadUserInfo = async () => {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return '';
      const isSupplierRoute = mode === 'india' || mode === 'china';
      const targetMailbox = isSupplierRoute ? 'kunal@avira.co.id' : 'sales@avira.co.id';

      // Fire Gmail connection check in background so it never blocks draft rendering
      void supabase.functions.invoke('send-bulk-email', {
        body: {
          checkConnectionOnly: true,
          requiredSenderEmail: targetMailbox,
          senderEmail: targetMailbox,
          workflowType: isSupplierRoute ? 'india_pricing' : 'customer_quote',
        },
      }).then(
        ({ data: statusData, error: statusErr }) => {
          if (!statusErr && statusData && typeof statusData.connected === 'boolean') {
            setGmailConnected(statusData.connected);
          } else if (statusData && statusData.connected === false) {
            setGmailConnected(false);
          }
        },
        () => {}
      );

      const [profileRes, displayNames] = await Promise.all([
        supabase.from('user_profiles').select('full_name').eq('id', user.id).maybeSingle(),
        loadSenderDisplayNames(),
      ]);
      const fullName = profileRes.data?.full_name || '';
      setCurrentUserName(fullName);
      setSenderDisplayNames(displayNames);
      return isSupplierRoute ? displayNames.kunal : displayNames.sales;
    } catch (err) {
      console.error('Error loading user info:', err);
      return '';
    }
  };

  const loadCrmDocs = async () => {
    const ids = allInquiries.map(i => i.id);
    if (ids.length === 0) return [] as CrmDoc[];
    setCrmDocsLoading(true);
    const { data } = await supabase
      .from('crm_product_documents')
      .select('id,inquiry_id,product_name,make,document_type,display_file_name,original_file_name,storage_bucket,storage_path,created_at')
      .in('inquiry_id', ids)
      .order('created_at', { ascending: false });
    const rawDocs = (data || []) as unknown as Array<CrmDoc & { inquiry_id?: string | null; storage_bucket?: string | null }>;
    const uniqueDocs = deduplicateCustomerQuoteDocs(rawDocs);
    setCrmDocs(uniqueDocs);
    if (mode === 'price') {
      const quotedIds = new Set(
        allInquiries
          .filter(inq => isInquiryQuotationReady(inq, loadedQuoteOptionsMap))
          .map(inq => inq.id)
      );
      setSelectedCrmDocs(selectDefaultCustomerQuoteDocIds(rawDocs, quotedIds));
    } else if (mode === 'followup' || mode === 'coa' || mode === 'india' || mode === 'china') {
      setSelectedCrmDocs(new Set(uniqueDocs.map(doc => doc.id)));
    }
    setCrmDocsLoading(false);
    return uniqueDocs;
  };

  const loadTemplates = async () => {
    try {
      if (cachedTemplatesList && Date.now() - cachedTemplatesList.ts < COMPOSER_STATIC_CACHE_TTL_MS) {
        setTemplates(cachedTemplatesList.data);
        return;
      }
      const { data } = await supabase.from('crm_email_templates').select('*').eq('is_active', true).order('template_name');
      const rows = data || [];
      cachedTemplatesList = { data: rows, ts: Date.now() };
      setTemplates(rows);
    } catch (err) {
      console.error('Error loading templates:', err);
    }
  };

  const generateBody = (
    emailMode: 'price' | 'followup' | 'coa' | 'general' | 'india' | 'china',
    userName?: string,
    docs: CrmDoc[] = crmDocs,
    quoteOptsMap: Record<string, CustomerQuoteOptionInput[]> = {}
  ) => {
    const salutation = `<p>${escapeHtml(getSalutation(inquiry.contact_person))}</p>`;
    const isSupplier = emailMode === 'india' || emailMode === 'china';
    const mailboxDisplayName = userName || (isSupplier ? senderDisplayNames.kunal : senderDisplayNames.sales);
    const signature = buildCompanySignature(mailboxDisplayName, companyCo);

    if (emailMode === 'india') {
      const html = buildIndiaRfqEmail(allInquiries, companyCo, mailboxDisplayName);
      logEmailHtmlEvidence('Generated India email HTML', html, { mode: emailMode, inquiryIds: allInquiries.map(i => i.id) });
      setBody(html);
      return;
    }

    if (emailMode === 'china') {
      const html = buildChinaRfqEmail(allInquiries, companyCo, mailboxDisplayName);
      logEmailHtmlEvidence('Generated China email HTML', html, { mode: emailMode, inquiryIds: allInquiries.map(i => i.id) });
      setBody(html);
      return;
    }

    if (emailMode === 'price') {
      const { quotedItems, pendingItems } = partitionConsolidatedInquiries(allInquiries, quoteOptsMap);
      let html = salutation;
      html += `<p>Thank you for your inquiry.</p>`;
      if (quotedItems.length > 0) {
        html += `<p>Please find our quotation below:</p>`;
        html += buildConsolidatedQuotationTablesHtml(allInquiries, quoteOptsMap);
      } else {
        html += `<p>All selected items are currently pending pricing.</p>`;
      }
      html += buildSupportingDocsHtml(docs);
      html += `<p>${pendingItems.length > 0 ? 'Please let us know if you require additional information while we finalize the remaining items.' : 'Please let us know if you require additional information.'}</p>`;
      html += signature;
      logEmailHtmlEvidence('Generated HTML before inserting into editor', html, { mode: emailMode, inquiryIds: allInquiries.map(i => i.id) });
      setBody(html);
    } else if (emailMode === 'followup') {
      const contactDisplay = escapeHtml(getDisplayContactName(inquiry.contact_person) || 'Customer');
      let html = `<p>Yth. Bapak/Ibu ${contactDisplay},</p>`;
      html += `<p>Semoga Bapak/Ibu dalam keadaan baik.</p>`;
      html += `<p>Kami ingin menindaklanjuti penawaran harga yang sebelumnya telah kami kirimkan untuk produk-produk di bawah ini.</p>`;
      html += `<p>Mohon informasinya apakah penawaran kami sudah sempat ditinjau.</p>`;
      html += `<p>Apabila memungkinkan, kami juga ingin mengetahui perkiraan kebutuhan serta rencana waktu pembelian dari pihak Bapak/Ibu, sehingga kami dapat membantu mempersiapkan ketersediaan produk dan mendukung kebutuhan perusahaan.</p>`;
      html += `<p>Apabila terdapat pertanyaan, klarifikasi atau penyesuaian yang diperlukan, silakan menghubungi kami.</p>`;
      html += buildPriceTable(allInquiries, quoteOptsMap);
      html += `<p>Kami menantikan kabar baik dari Bapak/Ibu.</p>`;
      html += `<p>Terima kasih.</p>`;
      html += `<p>Hormat kami,<br/><strong>${escapeHtml(mailboxDisplayName)}</strong></p>`;
      logEmailHtmlEvidence('Generated HTML before inserting into editor', html, { mode: emailMode, inquiryIds: allInquiries.map(i => i.id) });
      setBody(html);
    } else if (emailMode === 'coa') {
      let html = salutation;
      const productList = allInquiries.map(i => `<strong>${escapeHtml(i.product_name)}</strong>`).join(', ');
      html += `<p>Further to your inquiry for ${productList}, please find attached the requested documents (COA / MSDS).</p>`;
      html += buildSupportingDocsHtml(docs);
      html += `<p>Kindly review the documents and let us know if you require any further information or alternative grades.</p>`;
      html += signature;
      logEmailHtmlEvidence('Generated HTML before inserting into editor', html, { mode: emailMode, inquiryIds: allInquiries.map(i => i.id) });
      setBody(html);
    } else {
      let html = salutation;
      html += `<p>Thank you for your inquiry regarding <strong>${escapeHtml(inquiry.product_name)}</strong>.</p>`;
      if (inquiry.specification) html += `<p><strong>Specification:</strong> ${escapeHtml(inquiry.specification)}</p>`;
      html += `<p><strong>Quantity:</strong> ${escapeHtml(inquiry.quantity)}</p>`;
      html += `<p>Please find the attached documents for your reference.</p>`;
      html += signature;
      logEmailHtmlEvidence('Generated HTML before inserting into editor', html, { mode: emailMode, inquiryIds: allInquiries.map(i => i.id) });
      setBody(html);
    }
  };

  const applyTemplate = (template: EmailTemplate) => {
    const offeredPriceText = inquiry.offered_price
      ? `${inquiry.offered_price_currency || 'USD'} ${inquiry.offered_price.toLocaleString()}`
      : 'To be confirmed';
    const templateSenderName = (mode === 'india' || mode === 'china')
      ? senderDisplayNames.kunal
      : senderDisplayNames.sales;
    setSubject(applyEmailTemplateVariables(template.subject, {
      ...inquiry, contact_person: getDisplayContactName(inquiry.contact_person),
      user_name: templateSenderName, offered_price: offeredPriceText,
    }));
    const templatedBody = applyEmailTemplateVariables(template.body, {
      ...inquiry, contact_person: getDisplayContactName(inquiry.contact_person),
      user_name: templateSenderName, offered_price: offeredPriceText,
    });
    logEmailHtmlEvidence('Template HTML before inserting into editor', templatedBody, { templateName: template.template_name });
    setBody(templatedBody);
    setShowTemplates(false);
    const currentUseCount = typeof template.use_count === 'number' ? template.use_count : 0;
    supabase.from('crm_email_templates')
      .update({ use_count: currentUseCount + 1, last_used: new Date().toISOString() })
      .eq('id', template.id).then(() => {});
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    const newFiles: AttachedFile[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (f.size > 25 * 1024 * 1024) { alert(`${f.name} exceeds 25MB limit.`); continue; }
      newFiles.push({ file: f, name: f.name, size: f.size });
    }
    setAttachments(prev => [...prev, ...newFiles]);
  };

  const toggleCrmDoc = (docId: string) => {
    setSelectedCrmDocs(prev => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });
  };

  const formatSize = (b: number) => {
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(1) + ' MB';
  };

  const DOC_TYPE_COLOR: Record<string, string> = {
    COA: 'bg-green-100 text-green-700',
    MSDS: 'bg-red-100 text-red-700',
    TDS: 'bg-blue-100 text-blue-700',
    SPEC: 'bg-amber-100 text-amber-700',
  };

  const sendEmail = async () => {
    if (sendingRef.current) return;
    if (isAttemptBlockedByUncertainty(sendAttempt)) return;
    const sanitizedBody = DOMPurify.sanitize(body, { ADD_ATTR: ['target'] });
    if (!toEmail.trim() || !subject.trim() || !sanitizedBody.trim()) {
      alert('Please fill in To, Subject, and Body.');
      return;
    }
    if (gmailConnected === false) {
      alert(`Gmail is not connected for ${displaySender}. Please connect ${displaySender} in Settings > Gmail Settings.`);
      return;
    }

    const toPreview = parseEmailRecipients(toEmail);
    const ccPreview = parseEmailRecipients(ccEmail);
    const bccPreview = parseEmailRecipients(bccEmail);
    const currentFingerprint = buildEmailPayloadFingerprint({
      to: toPreview,
      cc: ccPreview,
      bcc: bccPreview,
      subject,
      body: sanitizedBody,
    });
    if (
      shouldConfirmDuplicateResend({
        lastDelivery,
        deliveredFingerprint: deliveredFingerprintRef.current,
        currentFingerprint,
      })
    ) {
      const ok = window.confirm(
        `This exact email ("${subject}") was already sent to ${toPreview.join(', ')}.\n\nAre you sure you want to send another copy?`
      );
      if (!ok) return;
    }

    sendingRef.current = true;
    setSending(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');
      const inquiryIds = allInquiries.map(inq => inq.id);
      const readWorkflowEvidence = async () => {
        const { data, error } = await supabase
          .from('crm_inquiries')
          .select('id,inquiry_number,status,pipeline_status,price_quoted,price_sent_at,quote_status,quote_sent_at,coa_sent,coa_sent_at')
          .in('id', inquiryIds);
        if (error) {
          return [] as WorkflowEvidenceRow[];
        }
        return (data || []) as WorkflowEvidenceRow[];
      };

      // 1. Upload new file attachments
      const uploadedFiles: { storagePath: string; fileName: string }[] = [];
      const attachmentFolder = `email-attachments/${user.id}`;
      const { data: existingObjects } = await supabase.storage.from('crm-documents').list(attachmentFolder, { limit: 1000 });
      const existingStoragePaths = (existingObjects || []).map(obj => `${attachmentFolder}/${obj.name}`);
      const normalizedDocType = mode === 'coa' ? 'coa' : (mode === 'price' || mode === 'followup') ? 'quotation' : mode === 'india' ? 'india_pricing' : 'attachment';
      const normalizedBaseKey = buildNormalizedBaseKey(inquiry.product_name || 'product', inquiry.supplier_name || inquiry.company_name || 'supplier', normalizedDocType);

      for (const att of attachments) {
        const fileNaming = buildUniqueDocumentNames({
          product: inquiry.product_name || 'product',
          supplier: inquiry.supplier_name || inquiry.company_name || 'supplier',
          docType: normalizedDocType,
          originalFilename: att.name,
          existingStoragePaths: existingStoragePaths.filter(p => p.split('/').pop()?.startsWith(normalizedBaseKey)),
        });
        const filePath = `${attachmentFolder}/${fileNaming.fileName}`;
        const { error: upErr } = await uploadOptimizedFile(supabase, 'crm-documents', filePath, att.file);
        if (upErr) throw new Error(`Failed to upload attachment ${att.name}: ${upErr.message}`);
        uploadedFiles.push({ storagePath: filePath, fileName: fileNaming.fileName });
        existingStoragePaths.push(filePath);
      }

      // 2. Get signed URLs for selected CRM docs (deduplicated by physical storage identity) and newly uploaded files
      const selectedDocList = deduplicateCustomerQuoteDocs(crmDocs.filter(d => selectedCrmDocs.has(d.id)));
      const attachmentUrls: AttachmentUrlPayload[] = [];
      for (const doc of selectedDocList) {
        const { data: signed, error: signedErr } = await supabase.storage.from('crm-documents').createSignedUrl(doc.storage_path, 3600);
        if (signedErr || !signed?.signedUrl) throw new Error(`Failed to generate signed URL for ${getCrmDocFilename(doc)}.`);
        if (signed?.signedUrl) {
          attachmentUrls.push({
            url: signed.signedUrl,
            filename: getCrmDocFilename(doc),
            source: 'crm_document',
            documentId: doc.id,
            storagePath: doc.storage_path,
          });
        }
      }

      for (const uploaded of uploadedFiles) {
        const { data: signed, error: signedErr } = await supabase.storage.from('crm-documents').createSignedUrl(uploaded.storagePath, 3600);
        if (signedErr || !signed?.signedUrl) throw new Error(`Failed to generate signed URL for ${uploaded.fileName}.`);
        if (signed?.signedUrl) {
          attachmentUrls.push({
            url: signed.signedUrl,
            filename: uploaded.fileName,
            source: 'local_upload',
            storagePath: uploaded.storagePath,
          });
        }
      }

      const toList = parseEmailRecipients(toEmail);
      const ccList = parseEmailRecipients(ccEmail);
      const bccList = parseEmailRecipients(bccEmail);
      const finalRecipientList = [...toList, ...ccList, ...bccList];
      const selectedContainsCoa = selectedDocList.some(isCoaDocument);
      const shouldMarkCoaSent = mode === 'coa' || selectedContainsCoa;

      if (toList.length === 0) throw new Error('At least one TO recipient is required.');

      const { quotedItems: sendQuotedItems, pendingItems: sendPendingItems } =
        mode === 'price'
          ? partitionConsolidatedInquiries(allInquiries, loadedQuoteOptionsMap)
          : { quotedItems: allInquiries, pendingItems: [] as Inquiry[] };

      if (mode === 'price' && sendQuotedItems.length === 0) {
        throw new Error('Cannot send an empty quotation. At least one product must have an approved customer price.');
      }

      const quotedInquiryIds = sendQuotedItems.map(i => i.id);
      const pendingInquiryIds = sendPendingItems.map(i => i.id);

      const hasAuthorizedRecipient = sendQuotedItems.some((inqItem) => {
        const linkedSender = linkedSourceSendersByInquiryId[inqItem.id];
        return evaluateInquiryQuotationAuthorization(toList, {
          ...inqItem,
          source_email_from: linkedSender?.email || null,
          source_email_from_name: linkedSender?.name || null,
        }).authorized;
      });
      let isRevisedQuoteSend = false;
      if (mode === 'price') {
        if (!hasAuthorizedRecipient) {
          const proceedInternal = window.confirm(
            'Warning: No recipient matches a verified customer contact or linked inquiry handler. Sending this email will NOT mark the customer quotation as sent. Continue anyway?'
          );
          if (!proceedInternal) {
            setSending(false);
            return;
          }
        }
        const targetIds = allInquiries.map(i => i.id);
        const { data: canonCheck } = await supabase
          .from('crm_inquiries')
          .select('id, inquiry_number, quote_status, canonical_inquiry_id')
          .in('id', targetIds);
        const alreadyQuotedOrLinked = (canonCheck || []).find(
          (r: any) => r.quote_status === 'sent' || Boolean(r.canonical_inquiry_id)
        );
        if (alreadyQuotedOrLinked && hasAuthorizedRecipient) {
          const confirmRevision = window.confirm(
            `Inquiry ${alreadyQuotedOrLinked.inquiry_number} ${alreadyQuotedOrLinked.canonical_inquiry_id ? 'is linked to a canonical inquiry' : 'already has a sent customer quotation'}. Send as a Revised Quotation?`
          );
          if (!confirmRevision) {
            setSending(false);
            return;
          }
          isRevisedQuoteSend = true;
        }
      }
      if (isRevisedQuoteSend) {
        await supabase
          .from('crm_inquiries')
          .update({ is_revised_quotation: true })
          .in('id', allInquiries.map(i => i.id));
      }

      const beforeWorkflowRows = await readWorkflowEvidence();

      logEmailHtmlEvidence('Actual HTML submitted to send-bulk-email', body, {
        mode,
        subject,
        toEmails: toList,
        cc: ccList,
        bcc: bccList,
        selectedCrmDocCount: selectedDocList.length,
        selectedCrmDocIds: selectedDocList.map(doc => doc.id),
      });

      // 3. Send via Gmail — fixed sender based on module purpose:
      // Customer: sales@avira.co.id
      // Supplier: kunal@avira.co.id
      const isSupplierRoute = mode === 'india' || mode === 'china';
      const senderMailbox = isSupplierRoute ? 'kunal@avira.co.id' : 'sales@avira.co.id';

      // Explicit send-attempt tracking:
      // - Retry of an undelivered attempt reuses the same sendAttemptId.
      // - A deliberate new send or resend after delivery always gets a fresh sendAttemptId.
      const attemptId = resolveSendAttemptId(sendAttempt);
      const pendingAttempt: SendAttemptState = {
        sendAttemptId: attemptId,
        delivered: false,
        sentAt: new Date().toISOString(),
        messageId: null,
        threadId: null,
        activityId: null,
        to: toList,
        cc: ccList,
        bcc: bccList,
        subject,
        inquiryNumbers: allInquiries.map(i => i.inquiry_number),
        failedLoggingSteps: [],
      };
      setSendAttempt(pendingAttempt);

      const { data: fnData, error: fnErr } = await supabase.functions.invoke('send-bulk-email', {
        body: {
          ...(isSupplierRoute
            ? {
                requiredSenderEmail: 'kunal@avira.co.id',
                senderEmail: 'kunal@avira.co.id',
                replyTo: 'kunal@avira.co.id',
                workflowType: mode === 'india' ? 'india_pricing' : 'supplier_pricing',
              }
            : {
                requiredSenderEmail: 'sales@avira.co.id',
                senderEmail: 'sales@avira.co.id',
                replyTo: 'sales@avira.co.id',
                workflowType: (mode === 'price' || mode === 'followup') ? 'customer_quote' : 'crm_bulk_email',
              }),
          toEmails: deduplicateRecipientsAcrossLists({ to: toList, cc: ccList, bcc: bccList }).to,
          cc: deduplicateRecipientsAcrossLists({ to: toList, cc: ccList, bcc: bccList }).cc,
          bcc: deduplicateRecipientsAcrossLists({ to: toList, cc: ccList, bcc: bccList }).bcc,
          subject:
            (replyThreadMeta.threadId || replyTo?.threadId) &&
            !subjectManuallyEditedRef.current &&
            subject === generatedFallbackSubjectRef.current &&
            conversationSubject
              ? normalizeReplySubject(conversationSubject) || subject
              : subject,
          body: sanitizedBody,
          isHtml: true,
          inquiryId: inquiry.id,
          additionalInquiryIds: allInquiries.map(i => i.id).filter(id => id && id !== inquiry.id),
          quotedInquiryIds,
          pendingInquiryIds,
          mode,
          attachmentUrls,
          sendAttemptId: attemptId,
          threadId: replyThreadMeta.threadId || replyTo?.threadId || undefined,
          inReplyTo: replyThreadMeta.inReplyTo || replyTo?.inReplyTo || undefined,
          references: replyThreadMeta.references || replyTo?.references || undefined,
        },
      });

      if (fnErr || !fnData?.success) {
        const errCode = fnData?.code || '';
        const errMsg = fnData?.error || fnErr?.message || 'Failed to send email';
        const isExplicitRejection =
          errMsg.includes('Gmail API error:') ||
          errCode === 'STRICT_ACCOUNT_ROLE_VIOLATION' ||
          errCode === 'TOKEN_REAUTH_REQUIRED' ||
          errMsg.includes('Failed to refresh access token');

        if (!isExplicitRejection) {
          // Timeout, network drop, 409 in-flight/uncertain, or 5xx after dispatch:
          // never auto-release claim or auto-resend; require Admin reconciliation.
          setSendAttempt({ ...pendingAttempt, uncertain: true });
          pendingLoggingContextRef.current = {
            userId: user.id,
            senderMailbox,
            toList,
            ccList,
            bccList,
            finalRecipientList,
            subject:
            (replyThreadMeta.threadId || replyTo?.threadId) &&
            !subjectManuallyEditedRef.current &&
            subject === generatedFallbackSubjectRef.current &&
            conversationSubject
              ? normalizeReplySubject(conversationSubject) || subject
              : subject,
            body,
            allAttachmentPaths: [
              ...uploadedFiles.map(f => f.storagePath),
              ...selectedDocList.map(d => d.storage_path),
            ],
            attachmentUrlsCount: attachmentUrls.length,
            uploadedFiles,
            beforeWorkflowRows,
            shouldMarkCoaSent,
            quotedInquiryIds,
            pendingInquiryIds,
          };
          setSentInspection({ loading: false, inspected: false, error: null, messages: [] });
          return;
        }

        const composedError = errCode ? `${errCode}: ${errMsg}` : errMsg;
        throw new Error(composedError);
      }

      const quoteSentAt = new Date().toISOString();
      const confirmedDelivery: SendAttemptState = {
        sendAttemptId: attemptId,
        delivered: true,
        sentAt: quoteSentAt,
        messageId: fnData?.messageId || null,
        threadId: fnData?.threadId || null,
        activityId: fnData?.activityId || null,
        outboxId: fnData?.outboxId || null,
        to: toList,
        cc: ccList,
        bcc: bccList,
        subject,
        inquiryNumbers: allInquiries.map(i => i.inquiry_number),
        failedLoggingSteps: [],
      };
      // Mark Gmail delivery confirmed immediately before CRM logging runs
      deliveredFingerprintRef.current = currentFingerprint;
      setSendAttempt(confirmedDelivery);
      setLastDelivery(confirmedDelivery);

      const allAttachmentPaths = [
        ...uploadedFiles.map(f => f.storagePath),
        ...selectedDocList.map(d => d.storage_path),
      ];
      pendingLoggingContextRef.current = {
        userId: user.id,
        senderMailbox,
        toList,
        ccList,
        bccList,
        finalRecipientList,
        subject,
        body,
        allAttachmentPaths,
        attachmentUrlsCount: attachmentUrls.length,
        uploadedFiles,
        beforeWorkflowRows,
        shouldMarkCoaSent,
        quotedInquiryIds,
        pendingInquiryIds,
      };

      const enrichedAllInquiries = allInquiries.map((inqItem) => {
        const linkedSender = linkedSourceSendersByInquiryId[inqItem.id];
        return {
          ...inqItem,
          source_email_from: linkedSender?.email || null,
          source_email_from_name: linkedSender?.name || null,
        };
      });
      const enrichedPrimaryInquiry = enrichedAllInquiries.find((i) => i.id === inquiry.id) || {
        ...inquiry,
        source_email_from: linkedSourceSendersByInquiryId[inquiry.id]?.email || null,
        source_email_from_name: linkedSourceSendersByInquiryId[inquiry.id]?.name || null,
      };

      const closeStart = performance.now();
      enqueuePostDeliveryLogging(confirmedDelivery, {
        mode,
        primaryInquiry: enrichedPrimaryInquiry,
        allInquiries: enrichedAllInquiries,
        userId: user.id,
        senderMailbox,
        toList,
        ccList,
        bccList,
        finalRecipientList,
        subject,
        body,
        allAttachmentPaths,
        attachmentUrlsCount: attachmentUrls.length,
        uploadedFiles,
        beforeWorkflowRows,
        shouldMarkCoaSent,
        quotedInquiryIds,
        pendingInquiryIds,
      });

      const w = window as unknown as { __sendPricePerf?: Record<string, number> };
      w.__sendPricePerf = {
        ...(w.__sendPricePerf || {}),
        composerClosedAfterDeliveryMs: Math.round((performance.now() - closeStart) * 10) / 10,
      };
      pendingLoggingContextRef.current = null;
      if (fnData?.deliveredButSyncPending) {
        showToast({
          type: 'warning',
          title: 'Email sent via Gmail',
          message: 'Delivered via Gmail. CRM outbox sync is pending background recovery.',
        });
      } else {
        showToast({ type: 'success', title: 'Email sent successfully', message: '' });
      }
      onSentSuccess?.();
      onClose();
      return;
    } catch (err: unknown) {
      console.error('Email send error:', err);
      const errorMessage = err instanceof Error ? err.message : (typeof err === 'string' ? err : 'Failed to send email. Please try again.');
      const needsReauth = errorMessage.includes('TOKEN_REAUTH_REQUIRED') || errorMessage.includes('Failed to refresh access token');
      if (needsReauth) {
        if (window.confirm(`Your Gmail connection for ${displaySender} has expired. Reconnect Gmail now?`)) openGmailReconnectPopup();
      } else {
        alert(errorMessage);
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const runPostDeliveryCrmLogging = async (
    delivery: SendAttemptState,
    ctx: NonNullable<typeof pendingLoggingContextRef.current>
  ) => {
    const quoteSentAt = delivery.sentAt;
    const activityIds: string[] = delivery.activityId ? [delivery.activityId] : [];
    const quotedSet = new Set(ctx.quotedInquiryIds || []);
    const pendingSet = new Set(ctx.pendingInquiryIds || []);
    const isInquiryAuthorized = (inqItem: Inquiry): boolean => {
      const linkedSender = linkedSourceSendersByInquiryId[inqItem.id];
      return evaluateInquiryQuotationAuthorization(ctx.toList, {
        ...inqItem,
        source_email_from: linkedSender?.email || null,
        source_email_from_name: linkedSender?.name || null,
      }).authorized;
    };
    const isInquiryQuoted = (inqItem: Inquiry): boolean =>
      !pendingSet.has(inqItem.id) && (quotedSet.size === 0 || quotedSet.has(inqItem.id));

    const steps = [
      {
        name: 'email_inquiry_links',
        run: async () => {
          if (!delivery.messageId && !delivery.threadId) return;
          const targets = mode === 'india' || mode === 'price' || mode === 'followup' ? allInquiries : [inquiry];
          for (const inq of targets) {
            const inqAuthorized = isInquiryAuthorized(inq);
            const inqQuoted = isInquiryQuoted(inq);
            const linkType = mode === 'india'
              ? 'india_rfq'
              : (mode === 'price'
                  ? (inqAuthorized && inqQuoted ? 'customer_quote' : 'customer_inquiry')
                  : mode === 'followup'
                    ? 'customer_quote'
                    : 'generic');
            const { data: existingLinks } = await supabase
              .from('email_inquiry_links')
              .select('id')
              .eq('inquiry_id', inq.id)
              .eq('gmail_message_id', delivery.messageId)
              .limit(1);
            if (!existingLinks || existingLinks.length === 0) {
              const { error } = await supabase.from('email_inquiry_links').insert({
                gmail_message_id: delivery.messageId,
                gmail_thread_id: delivery.threadId,
                inquiry_id: inq.id,
                link_type: linkType,
              });
              if (error) throw error;
            }
          }
        },
      },
      {
        name: 'bulk_email_campaigns',
        run: async () => {
          const { data: campaign, error: campaignError } = await supabase
            .from('bulk_email_campaigns')
            .insert({
              subject: ctx.subject,
              total_recipients: ctx.finalRecipientList.length,
              sent_count: ctx.finalRecipientList.length,
              failed_count: 0,
              status: 'completed',
              has_attachments: ctx.attachmentUrlsCount > 0,
              template_id: null,
              started_at: quoteSentAt,
              completed_at: quoteSentAt,
              created_by: ctx.userId,
            })
            .select('id')
            .single();
          if (campaignError || !campaign) {
            throw new Error(campaignError?.message || 'No campaign id returned');
          }
          const recipientRows = ctx.finalRecipientList.map(email => ({
            campaign_id: campaign.id,
            contact_id: null,
            company_name: inquiry.company_name || '',
            email,
            status: 'sent',
            error_message: null,
            sent_at: quoteSentAt,
          }));
          const { error: recipientsError } = await supabase.from('bulk_email_recipients').insert(recipientRows);
          if (recipientsError) throw recipientsError;
        },
      },
      {
        name: 'crm_email_activities',
        run: async () => {
          const seenInquiryIds = new Set<string>();
          for (const inq of allInquiries) {
            if (seenInquiryIds.has(inq.id)) continue;
            seenInquiryIds.add(inq.id);
            // Check if this sendAttemptId + inquiry already has a logged activity
            if (delivery.messageId) {
              const { data: existing } = await supabase
                .from('crm_email_activities')
                .select('id')
                .eq('inquiry_id', inq.id)
                .eq('gmail_message_id', delivery.messageId)
                .limit(1);
              if (existing && existing.length > 0) {
                activityIds.push(existing[0].id);
                continue;
              }
            }
            const basePayload = {
              inquiry_id: inq.id,
              email_type: 'sent',
              from_email: ctx.senderMailbox,
              to_email: ctx.toList,
              cc_email: ctx.ccList.length > 0 ? ctx.ccList : null,
              bcc_email: ctx.bccList.length > 0 ? ctx.bccList : null,
              subject: ctx.subject,
              body: ctx.body,
              attachment_urls: ctx.allAttachmentPaths.length > 0 ? ctx.allAttachmentPaths : null,
              sent_date: quoteSentAt,
              created_by: ctx.userId,
              gmail_message_id: delivery.messageId || null,
              gmail_thread_id: delivery.threadId || null,
            };
            const { data: actData, error: actErr } = await supabase
              .from('crm_email_activities')
              .insert([{ ...basePayload, send_attempt_id: delivery.sendAttemptId }])
              .select('id')
              .maybeSingle();
            if (actErr) {
              if (String(actErr.message || '').includes('send_attempt_id')) {
                const { data: retryData, error: retryErr } = await supabase
                  .from('crm_email_activities')
                  .insert([basePayload])
                  .select('id')
                  .maybeSingle();
                if (retryErr) throw retryErr;
                if (retryData?.id) activityIds.push(retryData.id);
              } else {
                throw actErr;
              }
            } else if (actData?.id) {
              activityIds.push(actData.id);
            }
          }
        },
      },
      {
        name: 'crm_product_documents',
        run: async () => {
          if (ctx.uploadedFiles.length === 0) return;
          for (const inq of allInquiries) {
            const rows = ctx.uploadedFiles.map(({ storagePath, fileName }) => ({
              inquiry_id: inq.id,
              product_name: inq.product_name,
              make: inq.supplier_name || null,
              document_type: inferDocumentType(fileName, mode),
              original_file_name: fileName,
              display_file_name: fileName,
              storage_bucket: 'crm-documents',
              storage_path: storagePath,
              is_permanent: false,
              lifecycle_status: 'TEMP',
              uploaded_by: ctx.userId,
            }));
            const { error } = await supabase.from('crm_product_documents').insert(rows);
            if (error) throw error;
          }
        },
      },
      {
        name: 'crm_inquiry_timeline',
        run: async () => {
          const timelineRows = allInquiries.map(inq => {
            const isPendingInPrice = mode === 'price' && pendingSet.has(inq.id);
            const prevQuoteStatus = ctx.beforeWorkflowRows.find(row => row.id === inq.id)?.quote_status || 'not_sent';
            return {
              inquiry_id: inq.id,
              event_type: 'email_sent',
              event_title: isPendingInPrice
                ? 'Partial quotation update sent (product pending)'
                : mode === 'price'
                  ? 'Quotation email sent'
                  : mode === 'followup'
                    ? 'Follow-up reminder email sent'
                    : mode === 'coa'
                      ? 'COA/MSDS email sent'
                      : mode === 'india'
                        ? 'Sent To India'
                        : mode === 'china'
                          ? 'Sent To China Team'
                          : 'Email sent',
              event_description: isPendingInPrice
                ? `Customer informed that pricing is pending. Subject: ${ctx.subject}`
                : `Subject: ${ctx.subject}`,
              old_value: prevQuoteStatus,
              new_value: isPendingInPrice ? prevQuoteStatus : mode === 'price' ? 'sent' : null,
              related_email_id: activityIds[0] || null,
              performed_by: ctx.userId,
              event_timestamp: quoteSentAt,
            };
          });
          const { error } = await supabase.from('crm_inquiry_timeline').insert(timelineRows);
          if (error) throw error;
        },
      },
      {
        name: 'crm_activity_logs',
        run: async () => {
          const activityLogRows = allInquiries.map(inq => {
            const isPendingInPrice = mode === 'price' && pendingSet.has(inq.id);
            return {
              inquiry_id: inq.id,
              activity_type: 'email_sent',
              activity_title: isPendingInPrice
                ? 'Partial quotation update sent (product pending)'
                : mode === 'price'
                  ? 'Quotation email sent'
                  : mode === 'followup'
                    ? 'Follow-up reminder email sent'
                    : mode === 'coa'
                      ? 'COA/MSDS email sent'
                      : mode === 'india'
                        ? 'Sent To India'
                        : mode === 'china'
                          ? 'Sent To China Team'
                          : 'Email sent',
              activity_description: isPendingInPrice
                ? `Customer informed that pricing is pending. Subject: ${ctx.subject}`
                : `Subject: ${ctx.subject}`,
              activity_date: quoteSentAt,
              attachments: ctx.allAttachmentPaths.length > 0 ? ctx.allAttachmentPaths : null,
              created_by: ctx.userId,
            };
          });
          const { error } = await supabase.from('crm_activity_logs').insert(activityLogRows);
          if (error) throw error;
        },
      },
      {
        name: 'crm_inquiries_status',
        run: async () => {
          const seenParentIds = new Set<string>();
          for (const inq of allInquiries) {
            const isPendingInPrice = mode === 'price' && pendingSet.has(inq.id);

            // Product-level update when this row represents a specific crm_inquiry_items line
            if (inq.inquiryItemId) {
              if (mode === 'price') {
                if (isPendingInPrice) {
                  // Pending items must NOT be marked sent or price_ready
                  const { error: itemErr } = await supabase
                    .from('crm_inquiry_items')
                    .update({ last_contact_date: quoteSentAt })
                    .eq('id', inq.inquiryItemId);
                  if (itemErr) throw itemErr;
                } else {
                  const { error: itemErr } = await supabase
                    .from('crm_inquiry_items')
                    .update({
                      quote_status: 'sent',
                      quote_sent_at: quoteSentAt,
                      price_sent_at: quoteSentAt,
                      status: 'price_quoted',
                      last_contact_date: quoteSentAt,
                    })
                    .eq('id', inq.inquiryItemId);
                  if (itemErr) throw itemErr;
                }
              } else if (mode === 'followup') {
                // Preserve original quote_sent_at / aging; record follow-up date separately
                const { error: itemErr } = await supabase
                  .from('crm_inquiry_items')
                  .update({
                    last_reminder_sent_at: quoteSentAt,
                    last_contact_date: quoteSentAt,
                  })
                  .eq('id', inq.inquiryItemId);
                if (itemErr) throw itemErr;
              } else if (mode === 'coa' || ctx.shouldMarkCoaSent) {
                const { error: itemErr } = await supabase
                  .from('crm_inquiry_items')
                  .update({ coa_sent_at: quoteSentAt })
                  .eq('id', inq.inquiryItemId);
                if (itemErr) throw itemErr;
              }
              if (!seenParentIds.has(inq.id)) {
                seenParentIds.add(inq.id);
                await supabase
                  .from('crm_inquiries')
                  .update({ last_contact_date: quoteSentAt })
                  .eq('id', inq.id);
              }
              continue;
            }

            if (seenParentIds.has(inq.id)) continue;
            seenParentIds.add(inq.id);

            const updateData: Record<string, unknown> = {};
            const hasExternalRecipient = evaluateInquiryQuotationAuthorization(ctx.toList, {
              ...inq,
              source_email_from: linkedSourceSendersByInquiryId[inq.id]?.email || null,
              source_email_from_name: linkedSourceSendersByInquiryId[inq.id]?.name || null,
            }).authorized;
            const isQuotedItem = isInquiryQuoted(inq);
            if (mode === 'price') {
              if (hasExternalRecipient && isQuotedItem && !isPendingInPrice) {
                updateData.price_quoted = true;
                updateData.price_quoted_date = new Date().toISOString().split('T')[0];
                updateData.status = 'price_quoted';
                const curPipeline = ((inq as any).pipeline_status || 'new').toLowerCase();
                if (!['won', 'lost', 'follow_up', 'on_hold'].includes(curPipeline)) {
                  updateData.pipeline_status = 'in_progress';
                }
                updateData.price_sent_at = quoteSentAt;
                updateData.quote_status = 'sent';
                updateData.quote_sent_at = quoteSentAt;
                updateData.last_contact_date = quoteSentAt;
              } else {
                // Pending items or internal-only emails must NOT mark customer quotation as sent
                updateData.last_contact_date = quoteSentAt;
              }
            } else if (mode === 'followup') {
              // Preserve original quotation submission date & aging; record reminder separately
              updateData.last_reminder_sent_at = quoteSentAt;
              updateData.last_contact_date = quoteSentAt;
              updateData.reminder_count = ((inq as any).reminder_count ?? 0) + 1;
            } else if (mode === 'coa') {
              updateData.coa_sent = true;
              updateData.coa_sent_date = new Date().toISOString().split('T')[0];
              updateData.coa_sent_at = quoteSentAt;
            } else if (mode === 'india') {
              const isFirstSend = !inq.source_status || inq.source_status === 'not_sent';
              updateData.sent_to_india = true;
              updateData.sent_to_india_at = quoteSentAt;
              updateData.sent_to_india_by = ctx.userId;
              if (!(inq as any).last_sourcing_sent_at) {
                updateData.last_sourcing_sent_at = quoteSentAt;
              } else {
                updateData.last_reminder_sent_at = quoteSentAt;
                updateData.reminder_count = ((inq as any).reminder_count ?? 0) + 1;
              }
              updateData.source_status = isFirstSend ? 'sent' : 'waiting_reply';
            } else if (mode === 'china') {
              const isFirstSend = !inq.source_status || inq.source_status === 'not_sent';
              if (!(inq as any).last_sourcing_sent_at) {
                updateData.last_sourcing_sent_at = quoteSentAt;
              } else {
                updateData.last_reminder_sent_at = quoteSentAt;
                updateData.reminder_count = ((inq as any).reminder_count ?? 0) + 1;
              }
              updateData.source_status = isFirstSend ? 'sent' : 'waiting_reply';
              updateData.last_contact_date = quoteSentAt;
            }
            if (ctx.shouldMarkCoaSent) {
              updateData.coa_sent = true;
              updateData.coa_sent_date = new Date().toISOString().split('T')[0];
              updateData.coa_sent_at = quoteSentAt;
            }
            if (Object.keys(updateData).length > 0) {
              const { error } = await supabase.from('crm_inquiries').update(updateData).eq('id', inq.id);
              if (error) throw error;
            }
          }
        },
      },
    ];

    return await executePostDeliveryCrmLogging(steps);
  };

  const retryCrmLogging = async () => {
    if (!lastDelivery || !pendingLoggingContextRef.current) return;
    setRetryingLogging(true);
    try {
      const { failedSteps } = await runPostDeliveryCrmLogging(lastDelivery, pendingLoggingContextRef.current);
      const updated = { ...lastDelivery, failedLoggingSteps: failedSteps };
      setSendAttempt(updated);
      setLastDelivery(updated);
      if (failedSteps.length === 0) {
        pendingLoggingContextRef.current = null;
      }
    } finally {
      setRetryingLogging(false);
    }
  };

  const inspectGmailSentForUncertainAttempt = async () => {
    const isSupplierRoute = mode === 'india' || mode === 'china';
    const mailboxEmail = isSupplierRoute ? 'kunal@avira.co.id' : 'sales@avira.co.id';
    setSentInspection({ loading: true, inspected: false, error: null, messages: [] });
    try {
      const { data, error } = await supabase.functions.invoke('gmail-inbox-list', {
        body: {
          account: isSupplierRoute ? 'pricing' : 'crm',
          emailAddress: mailboxEmail,
          query: 'in:sent',
          maxResults: 10,
        },
      });
      if (error || !data?.success) {
        throw new Error(data?.error || error?.message || 'Failed to inspect Gmail Sent mail');
      }
      const msgs = (data.messages || []).map((m: any) => ({
        messageId: m.messageId,
        threadId: m.threadId || m.messageId,
        subject: m.subject || '(No Subject)',
        to: m.to || m.toEmail || '',
        date: m.date || '',
      }));
      setSentInspection({ loading: false, inspected: true, error: null, messages: msgs });
    } catch (err: any) {
      setSentInspection({
        loading: false,
        inspected: true,
        error: err?.message || 'Could not inspect Gmail Sent mail',
        messages: [],
      });
    }
  };

  const handleReconcileUncertainAsDelivered = async (msg: { messageId: string; threadId: string }) => {
    if (!sendAttempt?.sendAttemptId) return;
    setReconcilingAttempt(true);
    try {
      const { data, error } = await supabase.functions.invoke('send-bulk-email', {
        body: {
          action: 'reconcile_attempt',
          sendAttemptId: sendAttempt.sendAttemptId,
          gmailMessageId: msg.messageId,
          gmailThreadId: msg.threadId,
        },
      });
      if (error || !data?.success) {
        throw new Error(data?.error || error?.message || 'Failed to reconcile delivery');
      }
      const confirmed: SendAttemptState = {
        ...sendAttempt,
        delivered: true,
        uncertain: false,
        messageId: data.messageId || msg.messageId,
        threadId: data.threadId || msg.threadId,
        activityId: data.activityId || null,
        failedLoggingSteps: [],
      };
      setSendAttempt(confirmed);
      setLastDelivery(confirmed);
      setSentInspection({ loading: false, inspected: false, error: null, messages: [] });
      if (pendingLoggingContextRef.current) {
        const { failedSteps } = await runPostDeliveryCrmLogging(confirmed, pendingLoggingContextRef.current);
        if (failedSteps.length > 0) {
          const withFailures = { ...confirmed, failedLoggingSteps: failedSteps };
          setSendAttempt(withFailures);
          setLastDelivery(withFailures);
        } else {
          pendingLoggingContextRef.current = null;
        }
      }
    } catch (err: any) {
      alert(err?.message || 'Failed to reconcile delivery');
    } finally {
      setReconcilingAttempt(false);
    }
  };

  const handleConfirmNotDeliveredAndUnlock = async () => {
    if (!sendAttempt?.sendAttemptId) return;
    setReconcilingAttempt(true);
    try {
      const { data, error } = await supabase.functions.invoke('send-bulk-email', {
        body: {
          action: 'confirm_not_delivered',
          sendAttemptId: sendAttempt.sendAttemptId,
        },
      });
      if (error || !data?.success) {
        throw new Error(data?.error || error?.message || 'Failed to release unconfirmed attempt');
      }
      setSendAttempt(null);
      pendingLoggingContextRef.current = null;
      setSentInspection({ loading: false, inspected: false, error: null, messages: [] });
    } catch (err: any) {
      alert(err?.message || 'Failed to unlock send attempt');
    } finally {
      setReconcilingAttempt(false);
    }
  };

  const sanitizedPreviewBody = useMemo(() => DOMPurify.sanitize(body, {
    ADD_ATTR: ['target'],
  }), [body]);

  const sanitizedQuillBody = useMemo(() => sanitizeQuillHtml(body), [body]);

  const handleQuillPasteCapture = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const html = e.clipboardData?.getData('text/html') ?? '';
    if (!html) {
      // Plain-text paste: let Quill handle natively without HTML conversion.
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    e.nativeEvent.stopImmediatePropagation?.();

    const plainText = e.clipboardData?.getData('text/plain') ?? '';
    const quill = reactQuillRef.current?.getEditor?.();
    if (quill) {
      const nextHtml = pasteSanitizedHtmlIntoQuill(quill, html, plainText);
      setBody(sanitizeQuillHtml(nextHtml));
      return;
    }

    // Fallback if editor ref is not yet ready: never pass raw HTML through.
    const sanitized = sanitizeQuillHtml(html);
    if (sanitized.trim()) {
      setBody((prev) => sanitizeQuillHtml(`${prev}${sanitized}`));
    }
  };

  if (!isOpen) return null;

  const isMulti = allInquiries.length > 1;
  const modeLabel =
    mode === 'price'
      ? 'Send Price Quotation'
      : mode === 'followup'
      ? 'Send Follow-up (Quotation)'
      : mode === 'coa'
      ? 'Send COA / MSDS'
      : mode === 'india'
      ? 'Send Email to India'
      : mode === 'china'
      ? 'Send Email to China Team'
      : 'New Message';
  const isSupplierMode = mode === 'india' || mode === 'china';
  const displaySender = isSupplierMode ? 'kunal@avira.co.id' : 'sales@avira.co.id';
  const displaySenderName = isSupplierMode ? senderDisplayNames.kunal : senderDisplayNames.sales;
  const windowCls = fullscreen
    ? 'fixed inset-2 sm:inset-4 z-50 flex flex-col min-h-0 bg-white rounded-xl shadow-2xl border border-gray-200 overflow-hidden'
    : 'fixed bottom-0 right-3 sm:right-6 z-50 flex flex-col min-h-0 bg-white rounded-t-xl shadow-2xl border border-gray-200 overflow-hidden';

  const totalAttachCount = attachments.length + selectedCrmDocs.size;

  return (
    <>
      {fullscreen && <div className="fixed inset-0 bg-black/30 z-40" onClick={onClose} />}

      <div
        className={windowCls}
        style={
          !fullscreen
            ? {
                width: 'min(620px, calc(100vw - 24px))',
                maxHeight: minimized ? 'auto' : 'calc(100dvh - 16px)',
              }
            : { maxHeight: 'calc(100dvh - 16px)' }
        }
      >
        {/* Header */}
        <div
          className="shrink-0 flex items-center justify-between px-4 py-2.5 bg-gray-800 rounded-t-xl cursor-pointer select-none"
          onClick={() => !fullscreen && setMinimized(m => !m)}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-medium text-white truncate">
              {minimized ? (subject || modeLabel) : modeLabel}
            </span>
            {!minimized && (
              <span className="shrink-0 text-xs px-1.5 py-0.5 rounded bg-gray-600 text-gray-200">
                {isMulti ? `${allInquiries.length} products` : inquiry.company_name}
              </span>
            )}
            {!minimized && (mode === 'price' || mode === 'followup') && quoteOptionsSummary && (
              <span className="shrink-0 text-[11px] px-2 py-0.5 rounded bg-indigo-600/80 text-white">
                {quoteOptionsSummary.saved} saved / {quoteOptionsSummary.included} included in quotation
              </span>
            )}
            {!minimized && threadResolving && (
              <span className="shrink-0 inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded bg-amber-500/20 text-amber-200">
                <Loader className="w-3 h-3 animate-spin" />
                Checking Gmail thread…
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0" onClick={e => e.stopPropagation()}>
            {templates.length > 0 && !minimized && (
              <button onClick={() => setShowTemplates(s => !s)}
                className="p-1 text-gray-300 hover:text-white hover:bg-gray-700 rounded transition" title="Templates">
                <ChevronDown className="w-4 h-4" />
              </button>
            )}
            <button onClick={() => { setMinimized(m => !m); setFullscreen(false); }}
              className="p-1 text-gray-300 hover:text-white hover:bg-gray-700 rounded transition"
              title={minimized ? 'Expand' : 'Minimize'}>
              <Minimize2 className="w-4 h-4" />
            </button>
            <button onClick={() => { setFullscreen(f => !f); setMinimized(false); }}
              className="p-1 text-gray-300 hover:text-white hover:bg-gray-700 rounded transition"
              title={fullscreen ? 'Restore' : 'Full Screen'}>
              <Maximize2 className="w-4 h-4" />
            </button>
            <button onClick={onClose}
              className="p-1 text-gray-300 hover:text-white hover:bg-gray-700 rounded transition" title="Close">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {!minimized && (
          <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
            <div className="flex-1 min-h-0 overflow-y-auto flex flex-col">
            {/* Gmail not connected warning */}
            {gmailConnected === false && (
              <div className="flex items-center gap-2 px-4 py-2 bg-amber-50 border-b border-amber-200 text-amber-800 text-xs">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                Gmail not connected ({displaySender}) — go to Settings &gt; Gmail Settings to connect before sending.
              </div>
            )}

            {/* Multi-product / Consolidated Quotation indicator */}
            {mode === 'price' ? (
              <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 text-xs space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-800">
                    Quotation Summary ({allInquiries.length} {allInquiries.length === 1 ? 'product' : 'products'})
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">
                      {pricePartition.quotedItems.length} Quoted
                    </span>
                    {pricePartition.pendingItems.length > 0 && (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800">
                        {pricePartition.pendingItems.length} Pending
                      </span>
                    )}
                  </div>
                </div>
                {pricePartition.quotedItems.length === 0 && (
                  <div className="text-red-700 font-medium">
                    Cannot send an empty quotation — at least one product must have an approved customer price.
                  </div>
                )}
                {(() => {
                  const toAddrs = parseRecipientEmailList(toEmail);
                  const primaryLinked = linkedSourceSendersByInquiryId[inquiry.id];
                  const primaryAuth = evaluateInquiryQuotationAuthorization(toAddrs, {
                    ...inquiry,
                    source_email_from: primaryLinked?.email || null,
                    source_email_from_name: primaryLinked?.name || null,
                  });
                  if (primaryAuth.authorized && primaryAuth.reason === 'linked_intermediary') {
                    const handlerLabel = primaryLinked?.name
                      ? `${primaryLinked.name} (${primaryAuth.matchedRecipients.join(', ')})`
                      : primaryAuth.matchedRecipients.join(', ');
                    return (
                      <div className="px-2.5 py-1.5 rounded bg-blue-50 border border-blue-200 text-blue-900 text-[11px] font-medium">
                        Replying to {handlerLabel} — handling contact for {inquiry.company_name}. Quoted products will be marked Quote Sent.
                      </div>
                    );
                  }
                  if (toAddrs.length > 0 && !primaryAuth.authorized) {
                    return (
                      <div className="px-2.5 py-1.5 rounded bg-amber-50 border border-amber-200 text-amber-900 text-[11px] font-medium">
                        Recipient ({toAddrs.join(', ')}) is not a verified customer contact or linked inquiry handler — products will NOT be marked Quote Sent.
                      </div>
                    );
                  }
                  return null;
                })()}
                {(isMulti || pricePartition.pendingItems.length > 0) && (
                  <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto pt-0.5">
                    {allInquiries.map((inq) => {
                      const opts = loadedQuoteOptionsMap[inq.id] || [];
                      const isQuoted = pricePartition.quotedItems.some(q => q.id === inq.id);
                      const makeText = resolveCustomerQuoteMake(inq, null, opts);
                      return (
                        <span
                          key={inq.id}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] ${
                            isQuoted
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                              : 'bg-amber-50 border-amber-200 text-amber-900'
                          }`}
                        >
                          <span className="font-semibold">{inq.inquiry_number}</span>
                          <span className="truncate max-w-[140px]">{inq.product_name}</span>
                          {makeText !== '-' && <span className="text-slate-600">({makeText})</span>}
                          <span className="font-semibold">{isQuoted ? '· Quoted' : '· Pending'}</span>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : isMulti && !isSupplierMode ? (
              <div className="px-4 py-2 bg-blue-50 border-b border-blue-100 text-xs text-blue-800">
                <strong>{allInquiries.length} products</strong> from the same inquiry thread:{' '}
                {allInquiries.map(i => i.product_name).join(', ')}
              </div>
            ) : null}

            {/* Templates dropdown */}
            {showTemplates && templates.length > 0 && (
              <div className="border-b border-gray-200 bg-gray-50 p-3">
                <p className="text-xs font-medium text-gray-600 mb-2">Choose template:</p>
                <div className="grid grid-cols-2 gap-1.5 max-h-40 overflow-y-auto">
                  {templates.map(t => (
                    <button key={t.id} onClick={() => applyTemplate(t)}
                      className="text-left px-2.5 py-1.5 text-xs bg-white border border-gray-200 rounded hover:bg-blue-50 hover:border-blue-300 transition">
                      <div className="font-medium text-gray-900 truncate">{t.template_name}</div>
                      <div className="text-gray-400 truncate">{t.category}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Sender identity & Gmail conversation status bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 bg-gray-50/80 border-b border-gray-100 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-gray-500 font-medium">From:</span>
                <span className="font-mono text-gray-700 bg-white border border-gray-200 px-2 py-0.5 rounded select-none text-[11px]">
                  {displaySenderName} &lt;{displaySender}&gt;
                </span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                  Gmail connection verified
                </span>
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                {threadResolving && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200">
                    <Loader className="w-3 h-3 animate-spin" /> Finding original conversation…
                  </span>
                )}
                {!threadResolving && replyLookupReason === 'found' && replyThreadMeta.threadId && (
                  <>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-medium">
                      <Check className="w-3 h-3" /> Verified Gmail conversation ({conversationMailbox || displaySender})
                    </span>
                    <a
                      href={`https://mail.google.com/mail/u/0/#all/${replyThreadMeta.threadId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-blue-600 hover:underline font-medium"
                    >
                      Open in Gmail <ExternalLink className="w-3 h-3" />
                    </a>
                  </>
                )}
                {!threadResolving && replyLookupReason === 'ambiguous' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 font-medium">
                    Suggested conversation — confirmation required
                  </span>
                )}
                {!threadResolving && replyLookupReason === 'not_found' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 font-medium">
                    New unthreaded email
                  </span>
                )}
                {!threadResolving && replyLookupReason === 'lookup_error' && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-50 text-red-700 border border-red-200 font-medium">
                    Gmail lookup failed
                  </span>
                )}
              </div>
            </div>

            {/* Gmail-like Conversation Panel (actual retrieved Gmail messages, oldest to newest) */}
            {conversationMessages.length > 0 && (
              <div className="border-b border-gray-200 bg-slate-50/70">
                <button
                  type="button"
                  onClick={() => setConversationPanelOpen(o => !o)}
                  className="w-full flex items-center justify-between px-4 py-2 text-xs hover:bg-slate-100/80 transition"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {conversationPanelOpen ? <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 text-gray-500 shrink-0" />}
                    <Mail className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                    <span className="font-semibold text-gray-800 truncate">
                      {conversationSubject || conversationMessages[0]?.subject || subject}
                    </span>
                    <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-white border border-gray-200 text-gray-600 shrink-0">
                      {conversationMessages.length} message{conversationMessages.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  <span className="text-[11px] text-gray-500 shrink-0 ml-2">
                    {conversationPanelOpen ? 'Hide thread' : 'Show thread'}
                  </span>
                </button>
                {conversationPanelOpen && (
                  <div className="px-4 pb-2.5 space-y-1.5 max-h-56 overflow-y-auto">
                    {conversationMessages.map((msg) => {
                      const isExpanded = expandedMsgIds.has(msg.messageId);
                      const toggleExpand = () => {
                        setExpandedMsgIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(msg.messageId)) next.delete(msg.messageId);
                          else next.add(msg.messageId);
                          return next;
                        });
                      };
                      return (
                        <div key={msg.messageId} className="bg-white border border-gray-200 rounded-md overflow-hidden">
                          <button
                            type="button"
                            onClick={toggleExpand}
                            className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-gray-50 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <span className="font-semibold text-gray-900 truncate block">{msg.from || 'Unknown'}</span>
                              {!isExpanded && (
                                <span className="text-[11px] text-gray-500 truncate block">{msg.snippet || msg.body}</span>
                              )}
                            </div>
                            <span className="text-[10px] text-gray-500 shrink-0">
                              {msg.date ? formatJakartaDateTime(msg.date) : ''}
                            </span>
                          </button>
                          {isExpanded && (
                            <div className="px-3 pb-2.5 pt-1 border-t border-gray-100 text-xs space-y-1.5">
                              <div className="text-[11px] text-gray-600 space-y-0.5">
                                <div><span className="font-medium text-gray-500">From:</span> {msg.from || '—'}</div>
                                <div><span className="font-medium text-gray-500">To:</span> {msg.to || '—'}</div>
                                {msg.cc && <div><span className="font-medium text-gray-500">Cc:</span> {msg.cc}</div>}
                                <div><span className="font-medium text-gray-500">Date:</span> {msg.date ? formatJakartaDateTime(msg.date) : '—'}</div>
                              </div>
                              {msg.bodyHtml ? (
                                <div
                                  className="text-xs text-gray-800 max-h-40 overflow-y-auto prose prose-sm max-w-none"
                                  dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(msg.bodyHtml, { ADD_ATTR: ['target'] }) }}
                                />
                              ) : (
                                <pre className="text-xs text-gray-800 whitespace-pre-wrap font-sans max-h-40 overflow-y-auto">
                                  {msg.body || msg.snippet || '(Empty message)'}
                                </pre>
                              )}
                              {msg.attachments && msg.attachments.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 pt-1 border-t border-gray-100">
                                  {msg.attachments.map((att, idx) => (
                                    <span key={`${msg.messageId}-att-${idx}`} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-100 text-[10px] text-gray-700">
                                      <Paperclip className="w-2.5 h-2.5" />
                                      {att.filename}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Blocking error when original customer quotation thread cannot be verified for Follow-up */}
            {mode === 'followup' && followupResolutionError && (
              <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 text-xs text-red-900 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                <div>
                  <div className="font-semibold">Follow-up stopped — manual review required</div>
                  <div className="mt-0.5">{followupResolutionError}</div>
                </div>
              </div>
            )}

            {/* Reply-All / Threading status notice & Ambiguous Conversation Picker */}
            {!replyTo &&
              (mode === 'price' || mode === 'coa' || mode === 'india' || mode === 'china') &&
              replyLookupReason &&
              replyLookupReason !== 'found' &&
              !(
                (mode === 'india' || mode === 'china') &&
                replyLookupReason === 'not_found' &&
                !inquiry.source_email_id &&
                !inquiry.mail_subject
              ) && (
              <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 space-y-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                  <span>
                    {replyLookupReason === 'ambiguous' && ambiguousCandidates.length > 0
                      ? 'Multiple matching Gmail conversations were found. Select the right conversation to reply in-thread, or confirm sending as a new email:'
                      : replyLookupReason === 'missing_mailbox_thread'
                        ? 'Original inquiry email was not found in kunal@avira.co.id\'s mailbox. Sending now will create a separate new conversation unless you confirm:'
                        : 'Original Gmail conversation could not be found. Sending as a new email (not threaded) — please verify To and CC recipients.'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                  <label className="flex items-center gap-2 text-[11px] font-medium text-amber-950 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={confirmUnthreadedSend}
                      onChange={(e) => setConfirmUnthreadedSend(e.target.checked)}
                      className="rounded border-amber-400 text-amber-700"
                    />
                    <span>I understand — send as a new unthreaded email</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setReplyThreadMeta({});
                      setConversationMessages([]);
                      setConversationSubject('');
                      setReplyLookupReason('not_found');
                      setAmbiguousCandidates([]);
                      setConfirmUnthreadedSend(true);
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium bg-white border border-amber-400 text-amber-900 rounded hover:bg-amber-100 shrink-0 cursor-pointer"
                  >
                    Send as New Email
                  </button>
                </div>
                {replyLookupReason === 'ambiguous' && ambiguousCandidates.length > 0 && (
                  <div className="space-y-1.5 pl-6 max-h-40 overflow-y-auto">
                    {ambiguousCandidates.map((cand) => (
                      <div
                        key={cand.threadId}
                        className="flex items-start justify-between gap-2 p-2 bg-white border border-amber-300 rounded"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold text-gray-900 truncate">
                            {cand.subject}
                            {cand.messageCount && cand.messageCount > 1 ? ` (${cand.messageCount} msgs)` : ''}
                          </div>
                          <div className="text-[11px] text-gray-600 truncate">
                            {cand.from} · {formatJakartaDateTime(cand.date)}
                          </div>
                          <div className="text-[10px] text-gray-500 truncate">{cand.snippet}</div>
                          {cand.matchReasons.length > 0 && (
                            <div className="text-[10px] text-blue-700 mt-0.5">
                              Matched: {cand.matchReasons.join(', ')}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            const finalTo = cand.to.length > 0 ? cand.to : parseEmailRecipients(inquiry.contact_email ?? '');
                            const mergedCc = mergeCustomerDefaultCc(finalTo, cand.cc, cachedDefaultCc, [...DEFAULT_COMPANY_SELF_EMAILS]);
                            if (finalTo.length > 0 && !toManuallyEditedRef.current) setToEmail(finalTo.join(', '));
                            if (mergedCc.length > 0 && !ccManuallyEditedRef.current) {
                              setCcEmail(mergedCc.join(', '));
                              setShowCc(true);
                            }
                            if (cand.replySubject && !subjectManuallyEditedRef.current) setSubject(cand.replySubject);
                            setReplyThreadMeta({
                              threadId: cand.threadId,
                              inReplyTo: cand.inReplyTo,
                              references: cand.references,
                            });
                            const candMsgs = cand.threadMessages || [];
                            setConversationMessages(candMsgs);
                            setConversationSubject(cand.subject || '');
                            if (cand.mailbox) setConversationMailbox(cand.mailbox);
                            if (candMsgs.length > 0) {
                              setExpandedMsgIds(new Set([candMsgs[candMsgs.length - 1].messageId]));
                            }
                            setReplyLookupReason('found');
                            setConfirmUnthreadedSend(false);
                            setAmbiguousCandidates([]);
                            // Persist confirmed link to email_inquiry_links (deduplicated)
                            const { data: existingLinks } = await supabase
                              .from('email_inquiry_links')
                              .select('id')
                              .eq('inquiry_id', inquiry.id)
                              .eq('gmail_message_id', cand.messageId)
                              .limit(1);
                            if (!existingLinks || existingLinks.length === 0) {
                              const { data: authData } = await supabase.auth.getUser().catch(() => ({ data: { user: null } }));
                              await supabase.from('email_inquiry_links').insert({
                                inquiry_id: inquiry.id,
                                gmail_message_id: cand.messageId,
                                gmail_thread_id: cand.threadId,
                                link_type: 'customer_inquiry',
                                ...(authData?.user?.id ? { created_by: authData.user.id } : {}),
                              }).then(() => {}, () => {});
                            }
                          }}
                          className="px-2.5 py-1 text-[11px] font-medium bg-blue-600 text-white rounded hover:bg-blue-700 shrink-0 cursor-pointer"
                        >
                          Use This Conversation
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Delivery status uncertain — Admin Sent Mail reconciliation */}
            {isAttemptBlockedByUncertainty(sendAttempt) && (
              <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 text-xs text-red-950 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
                    <div className="space-y-0.5">
                      <div className="font-bold text-red-900">
                        Delivery status uncertain — automatic resend paused
                      </div>
                      <p className="text-[11px] text-red-800">
                        The Gmail request timed out or its delivery result could not be confirmed for attempt{' '}
                        <span className="font-mono">{sendAttempt?.sendAttemptId?.slice(0, 8)}</span>.
                        To prevent duplicate emails, a new send is blocked until an administrator inspects Gmail Sent Mail and reconciles this attempt.
                      </p>
                    </div>
                  </div>
                  {isAdminOrOwner && (
                    <button
                      type="button"
                      disabled={sentInspection.loading || reconcilingAttempt}
                      onClick={() => void inspectGmailSentForUncertainAttempt()}
                      className="px-2.5 py-1 text-[11px] font-semibold bg-white border border-red-300 text-red-800 rounded hover:bg-red-100 shrink-0"
                    >
                      {sentInspection.loading ? 'Inspecting…' : 'Inspect Gmail Sent Mail'}
                    </button>
                  )}
                </div>

                {isAdminOrOwner && sentInspection.inspected && (
                  <div className="ml-6 p-2 bg-white border border-red-200 rounded space-y-2">
                    {sentInspection.error ? (
                      <div className="text-[11px] text-red-700">{sentInspection.error}</div>
                    ) : sentInspection.messages.length === 0 ? (
                      <div className="text-[11px] text-gray-600">No recent Sent messages found in mailbox.</div>
                    ) : (
                      <div className="space-y-1.5 max-h-40 overflow-y-auto">
                        {sentInspection.messages.map((m) => (
                          <div key={m.messageId} className="flex items-center justify-between gap-2 text-[11px] border-b border-gray-100 pb-1 last:border-b-0">
                            <div className="min-w-0">
                              <div className="font-semibold text-gray-900 truncate">{m.subject}</div>
                              <div className="text-gray-600 truncate">
                                To: {m.to || '—'} · {m.date ? formatJakartaDateTime(m.date) : ''} · <span className="font-mono">{m.messageId}</span>
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={reconcilingAttempt}
                              onClick={() => void handleReconcileUncertainAsDelivered(m)}
                              className="px-2 py-1 text-[10px] font-semibold bg-emerald-600 text-white rounded hover:bg-emerald-700 shrink-0"
                            >
                              Confirm Delivered
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center justify-between pt-1 border-t border-gray-100">
                      <span className="text-[10px] text-gray-500">
                        Only unlock if you confirmed the email is NOT in Gmail Sent Mail.
                      </span>
                      <button
                        type="button"
                        disabled={reconcilingAttempt}
                        onClick={() => void handleConfirmNotDeliveredAndUnlock()}
                        className="px-2.5 py-1 text-[11px] font-semibold bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50"
                      >
                        Confirm Not Delivered (Unlock New Send)
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Delivery Confirmation & Separated CRM Logging Recovery */}
            {lastDelivery?.delivered && (
              <div className="px-4 py-2.5 bg-emerald-50 border-b border-emerald-200 text-xs text-emerald-950 space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <Check className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                    <div className="space-y-0.5">
                      <div className="font-semibold text-emerald-900">
                        Accepted by Gmail — {formatJakartaDateTime(lastDelivery.sentAt)}
                      </div>
                      <div className="text-[11px] text-emerald-800 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span><strong>To:</strong> {lastDelivery.to.join(', ')}</span>
                        {lastDelivery.cc.length > 0 && (
                          <span><strong>CC:</strong> {lastDelivery.cc.join(', ')}</span>
                        )}
                        {lastDelivery.bcc.length > 0 && (
                          <span><strong>BCC:</strong> {lastDelivery.bcc.join(', ')}</span>
                        )}
                      </div>
                      <div className="text-[11px] text-emerald-700 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono">
                        <span>Inquiry: {lastDelivery.inquiryNumbers.join(', ')}</span>
                        <span>Message ID: {lastDelivery.messageId || 'sent'}</span>
                        {lastDelivery.threadId && <span>Thread ID: {lastDelivery.threadId}</span>}
                        {(lastDelivery.threadId || lastDelivery.messageId) && (
                          <a
                            href={`https://mail.google.com/mail/u/0/#all/${lastDelivery.threadId || lastDelivery.messageId}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-sans text-blue-700 hover:underline font-medium"
                          >
                            Open in Gmail <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-2.5 py-1 text-[11px] font-medium bg-white border border-emerald-300 text-emerald-800 rounded hover:bg-emerald-100 shrink-0"
                  >
                    Done
                  </button>
                </div>
                {lastDelivery.failedLoggingSteps.length > 0 && (
                  <div className="ml-6 p-2 rounded bg-amber-50 border border-amber-300 text-amber-900 flex items-center justify-between gap-2">
                    <span className="text-[11px]">
                      <strong>Delivery/reconciliation pending</strong> — Gmail accepted the message, but CRM logging needs sync for:{' '}
                      <span className="font-mono">{lastDelivery.failedLoggingSteps.join(', ')}</span>.
                      Retry logging without resending the email.
                    </span>
                    <button
                      type="button"
                      disabled={retryingLogging}
                      onClick={() => void retryCrmLogging()}
                      className="px-2.5 py-1 text-[11px] font-semibold bg-amber-600 text-white rounded hover:bg-amber-700 disabled:opacity-50 shrink-0"
                    >
                      {retryingLogging ? 'Retrying…' : 'Retry CRM Logging'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Fields */}
            <div className="border-b border-gray-100">
              <div className="flex items-center px-4 py-1 border-b border-gray-100">
                <span className="text-xs text-gray-500 w-8 shrink-0">To</span>
                <EmailRecipientAutocompleteInput
                  name="to_email"
                  ariaLabel="Recipients"
                  value={toEmail}
                  onChange={(val) => { toManuallyEditedRef.current = true; setToEmail(val); }}
                  placeholder="Recipients (name, company, or email)"
                />
                <div className="flex gap-2 ml-2 shrink-0">
                  <button onClick={() => setShowCc(s => !s)} className="text-xs text-gray-500 hover:text-gray-700">Cc</button>
                  <button onClick={() => setShowBcc(s => !s)} className="text-xs text-gray-500 hover:text-gray-700">Bcc</button>
                </div>
              </div>
              {showCc && (
                <div className="flex items-center px-4 py-1 border-b border-gray-100">
                  <span className="text-xs text-gray-500 w-8 shrink-0">Cc</span>
                  <EmailRecipientAutocompleteInput
                    name="cc_email"
                    ariaLabel="Cc (comma-separated)"
                    value={ccEmail}
                    onChange={(val) => { ccManuallyEditedRef.current = true; setCcEmail(val); }}
                    placeholder="Cc (name, company, or email)"
                  />
                </div>
              )}
              {showBcc && (
                <div className="flex items-center px-4 py-1 border-b border-gray-100">
                  <span className="text-xs text-gray-500 w-8 shrink-0">Bcc</span>
                  <EmailRecipientAutocompleteInput
                    name="bcc_email"
                    ariaLabel="Bcc (comma-separated)"
                    value={bccEmail}
                    onChange={(val) => { bccManuallyEditedRef.current = true; setBccEmail(val); }}
                    placeholder="Bcc (name, company, or email)"
                  />
                </div>
              )}
              <div className="flex items-center px-4 py-1.5">
                <input name="subject" aria-label="Subject" type="text" value={subject} onChange={e => { subjectManuallyEditedRef.current = true; setSubject(e.target.value); }}
                  className="flex-1 text-sm outline-none py-1 text-gray-900 placeholder-gray-400 font-medium" placeholder="Subject" />
              </div>
            </div>

            {/* Rich text body */}
            <div className="flex-1 min-h-[160px]" style={{ minHeight: fullscreen ? 300 : 160 }}>
              {(mode === 'price' || mode === 'followup' || mode === 'india' || mode === 'china') ? (
                <div className="crm-html-composer">
                  <div
                    ref={htmlPreviewRef}
                    contentEditable
                    suppressContentEditableWarning
                    onInput={() => { bodyManuallyEditedRef.current = true; }}
                    onBlur={(event) => setBody(DOMPurify.sanitize(event.currentTarget.innerHTML, { ADD_ATTR: ['target'] }))}
                    dangerouslySetInnerHTML={{ __html: sanitizedPreviewBody }}
                    className="crm-html-editor"
                    style={{ minHeight: fullscreen ? 300 : 160 }}
                  />
                </div>
              ) : (
                <div ref={quillWrapRef} onPasteCapture={handleQuillPasteCapture}>
                  <Suspense fallback={<div className="p-4 text-xs text-gray-500">Loading editor...</div>}>
                  <ReactQuill ref={reactQuillRef} theme="snow" value={sanitizedQuillBody} onChange={(val: string) => { bodyManuallyEditedRef.current = true; setBody(val); }}
                    modules={quillModules} formats={quillFormats}
                    style={{ height: fullscreen ? '100%' : 220, border: 'none' }}
                    className="crm-quill-composer" />
                  </Suspense>
                </div>
              )}
            </div>
            </div>

            {/* CRM Documents panel */}
            {showDocPanel && (
              <div className="shrink-0 border-t border-gray-100 bg-gray-50 px-4 py-3 max-h-48 overflow-y-auto">
                <p className="text-xs font-semibold text-gray-700 mb-2">
                  Attach documents from CRM
                  {crmDocsLoading && <span className="ml-2 text-gray-400">Loading…</span>}
                  {!crmDocsLoading && crmDocs.length === 0 && <span className="ml-2 text-gray-400 font-normal">— No documents uploaded yet for this inquiry</span>}
                </p>
                {crmDocs.map(doc => (
                  <label key={doc.id} className={`flex items-center gap-2 py-1.5 px-2 rounded cursor-pointer hover:bg-white transition mb-0.5 ${selectedCrmDocs.has(doc.id) ? 'bg-white border border-blue-200' : ''}`}>
                    <input name="selected" aria-label="Select item" type="checkbox" checked={selectedCrmDocs.has(doc.id)} onChange={() => toggleCrmDoc(doc.id)} className="w-3.5 h-3.5" />
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold flex-shrink-0 ${DOC_TYPE_COLOR[doc.document_type] || 'bg-gray-100 text-gray-600'}`}>{doc.document_type}</span>
                    <span className="flex-1 text-xs text-gray-700 truncate">{doc.display_file_name || doc.original_file_name || doc.storage_path.split('/').pop()}</span>
                    {selectedCrmDocs.has(doc.id) && <Check className="w-3.5 h-3.5 text-blue-600 shrink-0" />}
                  </label>
                ))}
              </div>
            )}

            {/* Attached new files list */}
            {attachments.length > 0 && (
              <div className="shrink-0 px-4 py-2 border-t border-gray-100 flex flex-wrap gap-2 max-h-24 overflow-y-auto">
                {attachments.map((a, i) => (
                  <div key={i} className="flex items-center gap-1.5 bg-gray-100 rounded-full px-3 py-1 text-xs text-gray-700">
                    <span className="truncate max-w-[120px]">{a.name}</span>
                    <span className="text-gray-400">({formatSize(a.size)})</span>
                    <button onClick={() => setAttachments(p => p.filter((_, j) => j !== i))} className="text-gray-400 hover:text-red-500 ml-1">
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Footer */}
            <div className="shrink-0 flex items-center gap-2 px-4 py-3 border-t border-gray-100 bg-white">
              <button
                onClick={sendEmail}
                disabled={
                  sending ||
                  threadResolving ||
                  isAttemptBlockedByUncertainty(sendAttempt) ||
                  !toEmail.trim() ||
                  !subject.trim() ||
                  (mode === 'price' && pricePartition.quotedItems.length === 0) ||
                  (mode === 'followup' && Boolean(followupResolutionError)) ||
                  [...parseEmailRecipients(toEmail), ...parseEmailRecipients(ccEmail), ...parseEmailRecipients(bccEmail)]
                    .some((addr) => isAutomatedSystemAddress(addr)) ||
                  (!replyTo &&
                    (mode === 'price' || mode === 'coa' || mode === 'india' || mode === 'china') &&
                    Boolean(replyLookupReason && replyLookupReason !== 'found') &&
                    !(
                      (mode === 'india' || mode === 'china') &&
                      replyLookupReason === 'not_found' &&
                      !inquiry.source_email_id &&
                      !inquiry.mail_subject
                    ) &&
                    !confirmUnthreadedSend)
                }
                className="flex items-center gap-2 px-5 py-2 bg-blue-600 text-white text-sm font-medium rounded-full hover:bg-blue-700 transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {sending ? (
                  <><Loader className="w-4 h-4 animate-spin" />Sending…</>
                ) : (
                  <><Send className="w-4 h-4" />{lastDelivery?.delivered ? 'Send Again' : 'Send'}</>
                )}
              </button>

              <input name="file_upload" aria-label="Upload file" ref={fileInputRef} type="file" multiple onChange={handleFileSelect} className="hidden" />
              <button onClick={() => fileInputRef.current?.click()}
                className="p-2 text-gray-500 hover:text-gray-700 hover:bg-gray-100 rounded-full transition" title="Attach new file">
                <Paperclip className="w-4 h-4" />
              </button>

              <button
                onClick={() => setShowDocPanel(s => !s)}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-full border transition ${showDocPanel ? 'bg-blue-600 text-white border-blue-600' : 'text-gray-600 border-gray-300 hover:bg-gray-100'}`}
                title="Attach from CRM documents"
              >
                <FileText className="w-3.5 h-3.5" />
                CRM Docs
                {selectedCrmDocs.size > 0 && (
                  <span className="ml-1 px-1.5 py-0.5 bg-white text-blue-700 rounded-full text-[10px] font-bold">{selectedCrmDocs.size}</span>
                )}
              </button>

              {totalAttachCount > 0 && (
                <span className="text-xs text-gray-500">{totalAttachCount} attachment{totalAttachCount !== 1 ? 's' : ''}</span>
              )}

              <div className="ml-auto text-xs text-gray-400 truncate">
                {isMulti ? `${allInquiries.length} products · ${inquiry.company_name}` : `${inquiry.inquiry_number} · ${inquiry.product_name}`}
              </div>
            </div>
          </div>
        )}
      </div>

      <style>{`
        .crm-quill-composer .ql-container { border: none !important; font-size: 14px; }
        .crm-quill-composer .ql-toolbar { border: none !important; border-bottom: 1px solid #f1f5f9 !important; padding: 6px 12px; }
        .crm-quill-composer .ql-editor { padding: 12px 16px; min-height: 180px; }
        .crm-quill-composer .ql-editor p { margin-bottom: 6px; }
        .crm-html-composer { min-height: 100%; background: #ffffff; overflow-x: auto; }
        .crm-html-editor { padding: 12px 16px; font-size: 14px; line-height: 1.45; outline: none; color: #111827; }
        .crm-html-editor p { margin: 0 0 6px 0; }
        .crm-html-editor table { border-collapse: collapse; margin: 8px 0 14px 0; }
        .crm-html-editor th, .crm-html-editor td { border: 1px solid #d1d5db; padding: 9px 12px; text-align: left; vertical-align: top; }
      `}</style>
    </>
  );
}
