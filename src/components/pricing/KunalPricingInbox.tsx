import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Calculator,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  Inbox,
  Link2,
  Loader2,
  Mail,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import {
  buildGmailSearchQuery,
  formatJakartaDateTime,
  mergePaginatedConversations,
  parseEmailParticipant,
} from '../../utils/gmailInboxFormatting';
import { parseSourceReplyEmail } from '../../services/sourceReplyParser';
import {
  CUSTOMER_LEAD_TIME_OPTIONS,
  DEFAULT_CUSTOMER_LEAD_TIME,
} from '../../utils/emailFormatting';
import {
  DEFAULT_CONFIG,
  getEffectiveINRRate,
  loadPricingConfig,
  type FCLPackingType,
  type PricingConfig,
} from '../../services/pricingService';
import {
  buildSupplierQuotationDrafts,
  calculateSupplierOfferPricing,
  matchProductsToInquiries,
  suggestAttachmentMapping,
  type ExtractedSupplierOffer,
  type ExtractedSupplierProduct,
  type OfferCalculatorOverrides,
  type SuggestedDocScope,
  type SuggestedDocType,
  type UnmappedPriceAmount,
} from '../../utils/supplierQuotationExtractor';
import { fetchAttachmentBlob } from '../../services/kunalIndiaPrice';
import { getSignedUrlCached } from '../../utils/signedUrlCache';

const KUNAL_PRICING_EMAIL = 'kunal@avira.co.id';
const KUNAL_GMAIL_ACCOUNT = 'pricing';

interface GmailAttachmentMeta {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
}

interface InboxListItem {
  id: string;
  gmailMessageId: string;
  threadId: string;
  from: string;
  to: string;
  cc: string;
  replyTo: string;
  subject: string;
  snippet: string;
  timestamp: string;
  isUnread: boolean;
  hasAttachments: boolean;
  attachments: GmailAttachmentMeta[];
  linkedInquiryNumbers: string[];
  hasAiReview: boolean;
  aiReviewStatus?: string;
}

interface ThreadMessage {
  messageId: string;
  threadId: string;
  from: string;
  to: string;
  cc: string;
  bcc: string;
  replyTo: string;
  subject: string;
  date: string;
  bodyText: string;
  bodyHtml: string;
  snippet: string;
  direction?: 'inbound' | 'outbound';
  attachments: GmailAttachmentMeta[];
}

interface InquirySearchRow {
  id: string;
  inquiry_number: string;
  ace_erp_no: string | null;
  product_name: string | null;
  specification: string | null;
  quantity: string | null;
  company_name: string | null;
  status: string | null;
  inquiry_date: string | null;
}

interface KunalPricingInboxProps {
  onQueueUpdated?: () => void;
}

function sanitizeEmailHtml(html: string): string {
  if (!html) return '';
  return html
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

export const KunalPricingInbox: React.FC<KunalPricingInboxProps> = ({ onQueueUpdated }) => {
  const [folder, setFolder] = useState<'inbox' | 'sent' | 'all'>('inbox');
  const [searchInput, setSearchInput] = useState('');
  const [activeSearch, setActiveSearch] = useState('');
  const [messages, setMessages] = useState<InboxListItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [threadMessages, setThreadMessages] = useState<ThreadMessage[]>([]);
  const [expandedMessageIds, setExpandedMessageIds] = useState<Set<string>>(new Set());
  const [loadingThread, setLoadingThread] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);

  const [actionBanner, setActionBanner] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [downloadingAttachmentKey, setDownloadingAttachmentKey] = useState<string | null>(null);

  // Action A: Extract to Pricing Modal (Canonical Supplier Quotation + Calculator)
  const [extracting, setExtracting] = useState(false);
  const [extractModalOpen, setExtractModalOpen] = useState(false);
  const [extractSaving, setExtractSaving] = useState(false);
  const [extractDuplicateWarning, setExtractDuplicateWarning] = useState<string | null>(null);
  const [extractSummary, setExtractSummary] = useState('');
  const [extractAiType, setExtractAiType] = useState('India Supplier Price');
  const [extractProducts, setExtractProducts] = useState<ExtractedSupplierProduct[]>([]);
  const [extractExpandedProductIds, setExtractExpandedProductIds] = useState<Set<string>>(new Set());
  const [extractUnmappedAmounts, setExtractUnmappedAmounts] = useState<UnmappedPriceAmount[]>([]);
  const [extractRequestedCount, setExtractRequestedCount] = useState<number>(0);
  const [extractCandidateInquiries, setExtractCandidateInquiries] = useState<InquirySearchRow[]>([]);
  const [extractAttachments, setExtractAttachments] = useState<Array<{
    key: string;
    messageId: string;
    attachmentId: string;
    filename: string;
    mimeType?: string;
    size?: number;
    documentType: SuggestedDocType;
    scope: SuggestedDocScope;
    selectedProductIds: string[];
    make: string;
    storagePath: string | null;
    documentIds?: string[];
    saving: boolean;
    error?: string | null;
  }>>([]);
  const [previewModal, setPreviewModal] = useState<{
    open: boolean;
    loading: boolean;
    error: string | null;
    filename: string;
    mimeType: string;
    documentType?: string;
    objectUrl: string | null;
    isBlobUrl: boolean;
    attKey: string | null;
    isSaved: boolean;
  }>({
    open: false,
    loading: false,
    error: null,
    filename: '',
    mimeType: 'application/pdf',
    objectUrl: null,
    isBlobUrl: false,
    attKey: null,
    isSaved: false,
  });
  const [pricingConfig, setPricingConfig] = useState<PricingConfig>(DEFAULT_CONFIG);
  const [calcOverrides, setCalcOverrides] = useState<Record<string, OfferCalculatorOverrides>>({});
  const [expandedCalcOfferId, setExpandedCalcOfferId] = useState<string | null>(null);

  // Action B: Link Existing Inquiry Modal
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [inquirySearch, setInquirySearch] = useState('');
  const [inquiryResults, setInquiryResults] = useState<InquirySearchRow[]>([]);
  const [loadingInquiries, setLoadingInquiries] = useState(false);
  const [selectedInquiryIds, setSelectedInquiryIds] = useState<Set<string>>(new Set());
  const [alreadyLinkedIds, setAlreadyLinkedIds] = useState<Set<string>>(new Set());
  const [linkSaving, setLinkSaving] = useState(false);

  const listRequestIdRef = useRef(0);
  const threadRequestIdRef = useRef(0);

  const selectedMessage = useMemo(
    () => messages.find((m) => m.gmailMessageId === selectedId) || null,
    [messages, selectedId]
  );

  const enrichListWithDbLinks = useCallback(async (items: InboxListItem[]): Promise<InboxListItem[]> => {
    const msgIds = items.map((i) => i.gmailMessageId).filter(Boolean);
    if (msgIds.length === 0) return items;

    const [{ data: reviews }, { data: links }] = await Promise.all([
      supabase
        .from('kunal_ai_email_reviews')
        .select('gmail_message_id, action_status, matched_inquiry_id, raw_result')
        .in('gmail_message_id', msgIds),
      supabase
        .from('email_inquiry_links')
        .select('gmail_message_id, inquiry_id, crm_inquiries:inquiry_id(inquiry_number)')
        .in('gmail_message_id', msgIds),
    ]);

    const reviewMap = new Map<string, { status: string; dismissed: boolean }>();
    for (const r of (reviews || []) as any[]) {
      reviewMap.set(r.gmail_message_id, {
        status: r.action_status || 'pending_review',
        dismissed: Boolean(r.raw_result?.dismissed),
      });
    }

    const linkMap = new Map<string, string[]>();
    for (const l of (links || []) as any[]) {
      const inqNo = l.crm_inquiries?.inquiry_number;
      if (!l.gmail_message_id || !inqNo) continue;
      const arr = linkMap.get(l.gmail_message_id) || [];
      if (!arr.includes(inqNo)) arr.push(inqNo);
      linkMap.set(l.gmail_message_id, arr);
    }

    return items.map((item) => {
      const rev = reviewMap.get(item.gmailMessageId);
      const linkedNums = linkMap.get(item.gmailMessageId) || [];
      return {
        ...item,
        hasAiReview: Boolean(rev && !rev.dismissed),
        aiReviewStatus: rev?.status,
        linkedInquiryNumbers: linkedNums,
      };
    });
  }, []);

  const fetchMessages = useCallback(
    async (opts: { pageToken?: string | null; append?: boolean } = {}) => {
      const reqId = ++listRequestIdRef.current;
      const isAppend = Boolean(opts.append && opts.pageToken);
      if (isAppend) setLoadingMore(true);
      else setLoadingList(true);
      setListError(null);

      try {
        const isSearchMode = Boolean(activeSearch.trim());
        const query =
          folder === 'all'
            ? activeSearch.trim()
            : buildGmailSearchQuery(activeSearch, folder, isSearchMode);

        const { data, error } = await supabase.functions.invoke('gmail-inbox-list', {
          body: {
            account: KUNAL_GMAIL_ACCOUNT,
            emailAddress: KUNAL_PRICING_EMAIL,
            query,
            maxResults: 30,
            pageToken: opts.pageToken || undefined,
          },
        });

        if (reqId !== listRequestIdRef.current) return;
        if (error) throw error;
        if (!data?.success) {
          throw new Error(data?.error || `Failed to load ${KUNAL_PRICING_EMAIL} mailbox.`);
        }

        const rawItems: InboxListItem[] = (data.messages || []).map((m: any) => ({
          id: m.messageId,
          gmailMessageId: m.messageId,
          threadId: m.threadId || m.messageId,
          from: m.from || '',
          to: m.to || '',
          cc: m.cc || '',
          replyTo: m.replyTo || '',
          subject: m.subject || '(No subject)',
          snippet: m.snippet || '',
          timestamp: m.date || new Date().toISOString(),
          isUnread: Boolean(m.isUnread),
          hasAttachments: Boolean(m.hasAttachments || (m.attachments && m.attachments.length > 0)),
          attachments: Array.isArray(m.attachments) ? m.attachments : [],
          linkedInquiryNumbers: [],
          hasAiReview: false,
        }));

        const enriched = await enrichListWithDbLinks(rawItems);
        if (reqId !== listRequestIdRef.current) return;

        setMessages((prev) => (isAppend ? mergePaginatedConversations(prev, enriched) : enriched));
        setNextPageToken(data.nextPageToken || null);
        if (!isAppend && enriched.length > 0) {
          setSelectedId((prev) =>
            prev && enriched.some((m) => m.gmailMessageId === prev) ? prev : enriched[0].gmailMessageId
          );
        } else if (!isAppend && enriched.length === 0) {
          setSelectedId(null);
          setThreadMessages([]);
        }
      } catch (err: any) {
        if (reqId !== listRequestIdRef.current) return;
        setListError(err?.message || 'Unable to load Kunal Pricing Gmail inbox.');
      } finally {
        if (reqId === listRequestIdRef.current) {
          setLoadingList(false);
          setLoadingMore(false);
        }
      }
    },
    [activeSearch, enrichListWithDbLinks, folder]
  );

  useEffect(() => {
    void fetchMessages();
  }, [fetchMessages]);

  const loadThread = useCallback(async (msg: InboxListItem) => {
    const reqId = ++threadRequestIdRef.current;
    setThreadMessages([]);
    setExpandedMessageIds(new Set());
    setLoadingThread(true);
    setThreadError(null);

    try {
      const { data, error } = await supabase.functions.invoke('gmail-inbox-message', {
        body: {
          account: KUNAL_GMAIL_ACCOUNT,
          emailAddress: KUNAL_PRICING_EMAIL,
          threadId: msg.threadId,
          messageId: msg.gmailMessageId,
          includeThread: true,
        },
      });

      if (reqId !== threadRequestIdRef.current) return;
      if (error) {
        let errMsg = error.message;
        if ('context' in error && error.context) {
          try {
            const errBody = await (error.context as Response).clone().json();
            errMsg = errBody?.error || errBody?.code || errMsg;
          } catch {
            /* ignore */
          }
        }
        throw new Error(errMsg);
      }
      if (!data?.success) {
        throw new Error(data?.error || data?.code || 'Failed to load email thread.');
      }

      const rawThread: any[] =
        Array.isArray(data.thread_messages) && data.thread_messages.length > 0
          ? data.thread_messages
          : Array.isArray(data.thread) && data.thread.length > 0
            ? data.thread
            : data.message
              ? [data.message]
              : [];

      const normalized: ThreadMessage[] = rawThread
        .map((m: any) => {
          const fromParsed = parseEmailParticipant(m.from || '');
          const isOutbound =
            m.direction === 'outbound' ||
            fromParsed.email.toLowerCase() === KUNAL_PRICING_EMAIL;
          return {
            messageId: m.messageId || m.id || msg.gmailMessageId,
            threadId: m.threadId || msg.threadId,
            from: m.from || '',
            to: m.to || '',
            cc: m.cc || '',
            bcc: m.bcc || '',
            replyTo: m.replyTo || '',
            subject: m.subject || msg.subject,
            date: m.date || msg.timestamp,
            bodyText: m.bodyText || m.body || m.snippet || '',
            bodyHtml: m.bodyHtml || '',
            snippet: m.snippet || '',
            direction: isOutbound ? 'outbound' : 'inbound',
            attachments: Array.isArray(m.attachments) ? m.attachments : [],
          } as ThreadMessage;
        })
        .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

      setThreadMessages(normalized);
      // Expand the clicked message and the latest message in the thread by default
      const defaultExpanded = new Set<string>();
      if (normalized.length > 0) {
        const clicked = normalized.find((m) => m.messageId === msg.gmailMessageId);
        if (clicked) defaultExpanded.add(clicked.messageId);
        defaultExpanded.add(normalized[normalized.length - 1].messageId);
      }
      setExpandedMessageIds(defaultExpanded);
    } catch (err: any) {
      if (reqId !== threadRequestIdRef.current) return;
      setThreadError(err?.message || 'Failed to load thread content.');
    } finally {
      if (reqId === threadRequestIdRef.current) {
        setLoadingThread(false);
      }
    }
  }, []);

  const toggleThreadMessage = (messageId: string) => {
    setExpandedMessageIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  };

  useEffect(() => {
    if (selectedMessage) {
      void loadThread(selectedMessage);
    }
  }, [selectedMessage, loadThread]);

  const closePreviewModal = useCallback(() => {
    setPreviewModal((prev) => {
      if (prev.isBlobUrl && prev.objectUrl) {
        URL.revokeObjectURL(prev.objectUrl);
      }
      return {
        open: false,
        loading: false,
        error: null,
        filename: '',
        mimeType: 'application/pdf',
        objectUrl: null,
        isBlobUrl: false,
        attKey: null,
        isSaved: false,
      };
    });
  }, []);

  const openInlinePreview = useCallback(async (params: {
    messageId: string;
    attachmentId: string;
    filename: string;
    mimeType?: string;
    documentType?: string;
    storagePath?: string | null;
    attKey?: string | null;
  }) => {
    setPreviewModal((prev) => {
      if (prev.isBlobUrl && prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
      return {
        open: true,
        loading: true,
        error: null,
        filename: params.filename,
        mimeType: params.mimeType || 'application/pdf',
        documentType: params.documentType,
        objectUrl: null,
        isBlobUrl: false,
        attKey: params.attKey ?? null,
        isSaved: Boolean(params.storagePath),
      };
    });
    try {
      if (params.storagePath) {
        const signedUrl = await getSignedUrlCached('crm-documents', params.storagePath, 600);
        if (!signedUrl) throw new Error('Could not load signed preview URL from Document Bank.');
        setPreviewModal((prev) => ({
          ...prev,
          loading: false,
          objectUrl: signedUrl,
          isBlobUrl: false,
        }));
        return;
      }
      const { data: previewRes, error: previewErr } = await supabase.functions.invoke('gmail-attachment-save', {
        body: {
          previewOnly: true,
          messageId: params.messageId,
          attachmentId: params.attachmentId,
          originalFileName: params.filename,
          mimeType: params.mimeType || 'application/pdf',
          mailboxEmail: KUNAL_PRICING_EMAIL,
        },
      });
      if (previewErr || !previewRes?.success || !previewRes?.base64Data) {
        const fallback = await fetchAttachmentBlob({
          messageId: params.messageId,
          attachmentId: params.attachmentId,
          filename: params.filename,
          mimeType: params.mimeType || 'application/pdf',
          disposition: 'inline',
        });
        if (!fallback.ok || !fallback.url) {
          throw new Error(previewRes?.error || previewRes?.code || fallback.error || 'Failed to load attachment preview.');
        }
        setPreviewModal((prev) => ({
          ...prev,
          loading: false,
          objectUrl: fallback.url!,
          isBlobUrl: true,
        }));
        return;
      }
      const normalized = String(previewRes.base64Data).replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(normalized);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: params.mimeType || 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      setPreviewModal((prev) => ({
        ...prev,
        loading: false,
        objectUrl: blobUrl,
        isBlobUrl: true,
      }));
    } catch (err: any) {
      setPreviewModal((prev) => ({
        ...prev,
        loading: false,
        error: err?.message || 'Failed to load attachment preview.',
      }));
    }
  }, []);

  const handleAttachmentAction = async (
    messageId: string,
    att: GmailAttachmentMeta,
    disposition: 'inline' | 'attachment',
    storagePath?: string | null,
    documentType?: string,
    attKey?: string | null
  ) => {
    if (disposition === 'inline') {
      await openInlinePreview({
        messageId,
        attachmentId: att.attachmentId,
        filename: att.filename,
        mimeType: att.mimeType,
        documentType,
        storagePath,
        attKey,
      });
      return;
    }
    const key = `${messageId}:${att.attachmentId}:${disposition}`;
    setDownloadingAttachmentKey(key);
    try {
      const res = await fetchAttachmentBlob({
        messageId,
        attachmentId: att.attachmentId,
        filename: att.filename,
        mimeType: att.mimeType,
        disposition,
      });
      if (!res.ok || !res.url) {
        throw new Error(res.error || 'Failed to fetch attachment.');
      }
      const a = document.createElement('a');
      a.href = res.url;
      a.download = att.filename || 'attachment';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(res.url!), 60_000);
    } catch (err: any) {
      setActionBanner({ type: 'error', text: err?.message || 'Attachment action failed.' });
    } finally {
      setDownloadingAttachmentKey(null);
    }
  };

  // =========================================================================
  // Action A: Extract to Pricing (Canonical Supplier Quotation + Calculator)
  // =========================================================================
  const handleStartExtractToPricing = async () => {
    if (!selectedMessage) return;
    setExtracting(true);
    setActionBanner(null);
    setExtractDuplicateWarning(null);
    setExpandedCalcOfferId(null);

    try {
      // 1. Load canonical pricing settings + check for existing non-dismissed review + thread links + saved docs
      const [loadedCfg, { data: existingReviews }, { data: recentInquiries }, { data: threadLinks }, { data: savedDocs }] = await Promise.all([
        loadPricingConfig().catch(() => DEFAULT_CONFIG),
        supabase
          .from('kunal_ai_email_reviews')
          .select('id, gmail_message_id, action_status, product_name, matched_inquiry_id, raw_result')
          .or(`gmail_message_id.eq.${selectedMessage.gmailMessageId},gmail_thread_id.eq.${selectedMessage.threadId}`),
        supabase
          .from('crm_inquiries')
          .select('id, inquiry_number, aceerp_no, product_name, specification, quantity, company_name, requested_make, status, inquiry_date, email_subject, mail_subject, is_archived')
          .eq('is_archived', false)
          .order('inquiry_date', { ascending: false })
          .limit(80),
        supabase
          .from('email_inquiry_links')
          .select('inquiry_id')
          .or(`gmail_message_id.eq.${selectedMessage.gmailMessageId},gmail_thread_id.eq.${selectedMessage.threadId}`),
        supabase
          .from('crm_product_documents')
          .select('id, inquiry_id, original_file_name, storage_path, document_type, make, ai_extraction')
          .eq('source_gmail_message_id', selectedMessage.gmailMessageId),
      ]);

      setPricingConfig(loadedCfg);

      const activeDup = (existingReviews || []).find((r: any) => !r.raw_result?.dismissed);
      if (activeDup) {
        setExtractDuplicateWarning(
          `This email/thread already has a pricing review entry (${activeDup.action_status}${
            activeDup.product_name ? ` — ${activeDup.product_name}` : ''
          }). Saving below will update that draft review instead of creating a duplicate.`
        );
      }

      // 2. Pick primary message + combine relevant thread text
      const msgs = threadMessages.length > 0 ? threadMessages : [{
        messageId: selectedMessage.gmailMessageId,
        threadId: selectedMessage.threadId,
        from: selectedMessage.from,
        to: selectedMessage.to,
        cc: selectedMessage.cc,
        bcc: '',
        replyTo: selectedMessage.replyTo,
        subject: selectedMessage.subject,
        date: selectedMessage.timestamp,
        bodyText: selectedMessage.snippet,
        bodyHtml: '',
        snippet: selectedMessage.snippet,
        attachments: selectedMessage.attachments,
      }];

      const targetMsg =
        msgs.find((m) => m.messageId === selectedMessage.gmailMessageId) || msgs[msgs.length - 1];
      const combinedText = msgs
        .map((m) => m.bodyText || m.snippet || '')
        .filter(Boolean)
        .join('\n\n---\n\n');
      const parsedFrom = parseEmailParticipant(targetMsg.from);

      // 3. Call canonical supplier reply parser (`parse-source-reply-email`)
      const parsedResult = await parseSourceReplyEmail({
        emailSubject: targetMsg.subject || selectedMessage.subject,
        emailBody: combinedText,
        fromEmail: parsedFrom.email,
        fromName: parsedFrom.name,
        receivedAt: targetMsg.date,
        gmailMessageId: selectedMessage.gmailMessageId,
        gmailThreadId: selectedMessage.threadId,
        sourceTypeHint: 'india',
      });

      // 4. Normalize & group into 1 product with multiple make/price offers
      const draft = buildSupplierQuotationDrafts({
        parsedRows: parsedResult.success ? parsedResult.rows : [],
        emailSubject: targetMsg.subject || selectedMessage.subject,
        emailBody: combinedText,
        fromEmail: parsedFrom.email,
        fromName: parsedFrom.name,
      });

      // 5. Match against existing CRM inquiries by original subject (Re:/Fwd: stripped) or inquiry number
      const normalizeSubj = (s: string | null | undefined) => {
        let out = (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
        while (/^(re|fw|fwd)\s*:\s*/i.test(out)) {
          out = out.replace(/^(re|fw|fwd)\s*:\s*/i, '').trim();
        }
        return out;
      };
      const cleanEmailSubj = normalizeSubj(selectedMessage.subject);
      const allInqRows = ((recentInquiries || []) as any[]).map((r) => ({
        id: r.id,
        inquiry_number: r.inquiry_number,
        ace_erp_no: r.aceerp_no || null,
        product_name: r.product_name || null,
        specification: r.specification || null,
        quantity: r.quantity || null,
        company_name: r.company_name || null,
        status: r.status || null,
        inquiry_date: r.inquiry_date || null,
        email_subject: r.email_subject || null,
        mail_subject: r.mail_subject || null,
      }));

      const threadLinkedIds = Array.from(
        new Set(((threadLinks || []) as any[]).map((l) => l.inquiry_id).filter(Boolean))
      ) as string[];

      if (threadLinkedIds.length > 0) {
        const { data: archivedThreadInqs } = await supabase
          .from('crm_inquiries')
          .select('id, inquiry_number, product_name')
          .in('id', threadLinkedIds)
          .eq('is_archived', true);
        if (archivedThreadInqs && archivedThreadInqs.length > 0) {
          const archivedNums = archivedThreadInqs.map((a: any) => a.inquiry_number).join(', ');
          setExtractDuplicateWarning(
            `Archived Inquiry Notice: This thread is linked to archived inquiry (${archivedNums}). New active pricing cannot be attached unless an authorized user reopens the inquiry in Archive View.`
          );
        }
      }

      const subjectMatches = cleanEmailSubj.length >= 4
        ? allInqRows.filter(
            (r) =>
              normalizeSubj(r.mail_subject) === cleanEmailSubj ||
              normalizeSubj(r.email_subject) === cleanEmailSubj
          )
        : [];
      const threadMatchedInqs = threadLinkedIds.length > 0
        ? allInqRows.filter((r) => threadLinkedIds.includes(r.id))
        : [];

      const candidateList =
        threadMatchedInqs.length > 0
          ? [...threadMatchedInqs, ...allInqRows.filter((r) => !threadLinkedIds.includes(r.id))]
          : subjectMatches.length > 0
            ? [...subjectMatches, ...allInqRows.filter((r) => !subjectMatches.some((s) => s.id === r.id))]
            : allInqRows;

      const linkedProducts = matchProductsToInquiries(
        draft.products,
        candidateList.map((c) => ({
          id: c.id,
          inquiry_number: c.inquiry_number,
          ace_erp_no: c.ace_erp_no,
          product_name: c.product_name,
          specification: c.specification,
          company_name: c.company_name,
        })),
        threadLinkedIds
      );

      setExtractCandidateInquiries(candidateList);
      setExtractUnmappedAmounts(draft.unmappedAmounts);
      const requestedBase = threadLinkedIds.length > 0 ? threadLinkedIds.length : subjectMatches.length;
      setExtractRequestedCount(Math.max(requestedBase, linkedProducts.length));

      // Initialize default calculator overrides for each offer using canonical pricing config
      const defaultInrRate = getEffectiveINRRate(loadedCfg);
      const initOverrides: Record<string, OfferCalculatorOverrides> = {};
      for (const prod of linkedProducts) {
        for (const off of prod.offers) {
          initOverrides[off.id] = {
            containerType: '20ft',
            packingType: 'mixed',
            effectiveInrRate: defaultInrRate,
            indiaMarginPct: 4.0,
            indonesiaMarginPct: 4.0,
            freightUsdPerKg: 0.08,
            dutyPct: 4.0,
            insurancePct: 0,
            clearanceUsd: loadedCfg.fcl['20ft']?.clearance || 1100,
            quotePriceOverride: null,
          };
        }
      }

      const rawAtts = (targetMsg.attachments && targetMsg.attachments.length > 0)
        ? targetMsg.attachments
        : (activeDup?.raw_result?.sourceEmail?.attachments?.length > 0
            ? activeDup!.raw_result.sourceEmail.attachments
            : selectedMessage.attachments || []);
      const reviewAtts = Array.isArray(activeDup?.raw_result?.sourceEmail?.attachments)
        ? (activeDup.raw_result.sourceEmail.attachments as any[])
        : [];
      const savedDocsList = (savedDocs || []) as any[];
      const findMatchingDocs = (att: any) => {
        const byAttId = att.attachmentId
          ? savedDocsList.filter((d) => d?.ai_extraction?.gmailAttachmentId === att.attachmentId)
          : [];
        if (byAttId.length > 0) return byAttId;
        const fname = String(att.filename || '').toLowerCase();
        return fname
          ? savedDocsList.filter((d) => String(d.original_file_name || '').toLowerCase() === fname)
          : [];
      };
      setExtractAttachments(
        rawAtts.map((att: any, idx: number) => {
          const suggestion = suggestAttachmentMapping(att.filename || `attachment-${idx + 1}.pdf`, linkedProducts);
          const matchedDocs = findMatchingDocs(att);
          const primaryDoc = matchedDocs.find((d) => d.storage_path) || matchedDocs[0];
          const reviewMeta = reviewAtts.find(
            (ra) =>
              (att.attachmentId && ra.attachmentId === att.attachmentId) ||
              (att.filename && ra.filename === att.filename)
          );
          const savedInqIds = new Set(matchedDocs.map((d) => d.inquiry_id).filter(Boolean));
          const restoredProdIds = savedInqIds.size > 0
            ? linkedProducts.filter((p) => p.matchedInquiryId && savedInqIds.has(p.matchedInquiryId)).map((p) => p.id)
            : [];
          return {
            key: `${targetMsg.messageId}:${att.attachmentId || idx}`,
            messageId: targetMsg.messageId || selectedMessage.gmailMessageId,
            attachmentId: att.attachmentId,
            filename: att.filename || `attachment-${idx + 1}.pdf`,
            mimeType: att.mimeType,
            size: att.size,
            documentType: (primaryDoc?.document_type || reviewMeta?.documentType || suggestion.documentType) as SuggestedDocType,
            scope: suggestion.scope,
            selectedProductIds: restoredProdIds.length > 0 ? restoredProdIds : suggestion.suggestedProductIds,
            make: primaryDoc?.make || suggestion.suggestedMake,
            storagePath: primaryDoc?.storage_path || reviewMeta?.storagePath || null,
            documentIds: matchedDocs.map((d) => d.id).filter(Boolean),
            saving: false,
            error: null,
          };
        })
      );

      setCalcOverrides(initOverrides);
      setExtractProducts(linkedProducts);
      // Keep cards compact by default; expand only products that need manual link
      setExtractExpandedProductIds(
        new Set(linkedProducts.filter((p) => p.matchStatus === 'needs_manual_link').map((p) => p.id))
      );
      const pricedCount = linkedProducts.filter((p) => p.offers.some((o) => (o.sourcePrice ?? 0) > 0)).length;
      setExtractSummary(
        `Email from ${parsedFrom.name || parsedFrom.email} (${pricedCount} product(s) priced)`
      );
      setExtractAiType('India Supplier Price');
      setExtractModalOpen(true);
    } catch (err: any) {
      setActionBanner({ type: 'error', text: err?.message || 'Failed to extract supplier pricing details.' });
    } finally {
      setExtracting(false);
    }
  };

  const saveSingleAttachment = async (att: typeof extractAttachments[number]): Promise<{ ok: boolean; storagePath?: string; documentIds?: string[]; error?: string }> => {
    const targets = extractProducts
      .filter((p) => att.selectedProductIds.includes(p.id) && p.matchedInquiryId)
      .map((p) => ({
        inquiryId: p.matchedInquiryId,
        productName: p.productName,
        make: att.make || p.offers[0]?.offeredMake || null,
      }));
    if (targets.length === 0) {
      const msg = `Select at least one linked product for ${att.filename} before saving.`;
      setExtractAttachments((prev) => prev.map((x) => x.key === att.key ? { ...x, saving: false, error: msg } : x));
      return { ok: false, error: msg };
    }
    setExtractAttachments((prev) => prev.map((x) => x.key === att.key ? { ...x, saving: true, error: null } : x));
    try {
      const { data: saveRes, error: saveErr } = await supabase.functions.invoke('gmail-attachment-save', {
        body: {
          messageId: att.messageId,
          threadId: selectedMessage?.threadId || null,
          attachmentId: att.attachmentId,
          originalFileName: att.filename,
          mimeType: att.mimeType,
          documentType: att.documentType,
          make: att.make || null,
          scope: att.scope,
          existingStoragePath: att.storagePath || null,
          mailboxEmail: KUNAL_PRICING_EMAIL,
          targets,
          sourceEmailSubject: selectedMessage?.subject || null,
        },
      });
      if (saveErr || !saveRes?.success || !saveRes?.storagePath) {
        throw new Error(saveRes?.error || saveRes?.code || saveErr?.message || 'Storage upload failed');
      }
      const docIds: string[] = Array.isArray(saveRes.documentIds)
        ? saveRes.documentIds
        : (Array.isArray(saveRes.documents) ? saveRes.documents.map((d: any) => d.id).filter(Boolean) : []);
      setExtractAttachments((prev) =>
        prev.map((x) =>
          x.key === att.key
            ? { ...x, saving: false, error: null, storagePath: saveRes.storagePath, documentIds: docIds }
            : x
        )
      );
      setPreviewModal((prev) =>
        prev.attKey === att.key ? { ...prev, isSaved: true } : prev
      );
      return { ok: true, storagePath: saveRes.storagePath, documentIds: docIds };
    } catch (e: any) {
      const errMsg = e?.message || `Failed to save ${att.filename}`;
      setExtractAttachments((prev) => prev.map((x) => x.key === att.key ? { ...x, saving: false, error: errMsg } : x));
      return { ok: false, error: errMsg };
    }
  };

  const handleConfirmExtractToPricing = async () => {
    if (!selectedMessage) return;
    const validProducts = extractProducts.filter((p) => p.productName.trim().length > 0);
    if (validProducts.length === 0) {
      setActionBanner({ type: 'error', text: 'Please enter a Product Name before saving.' });
      return;
    }

    setExtractSaving(true);
    try {
      // Persist any unsaved attachments that already have linked products before saving the draft
      const resolvedAttachments = [...extractAttachments];
      for (let i = 0; i < resolvedAttachments.length; i += 1) {
        const att = resolvedAttachments[i];
        if (!att.storagePath && att.selectedProductIds.some((pid) => extractProducts.find((p) => p.id === pid)?.matchedInquiryId)) {
          const res = await saveSingleAttachment(att);
          if (!res.ok) {
            setActionBanner({ type: 'error', text: res.error || `Failed to save attachment ${att.filename}` });
            setExtractSaving(false);
            return;
          }
          resolvedAttachments[i] = {
            ...att,
            storagePath: res.storagePath || att.storagePath,
            documentIds: res.documentIds || att.documentIds,
            error: null,
          };
        }
      }

      const { data: userData } = await supabase.auth.getUser();
      const actorId = userData?.user?.id || null;

      // Flatten ONLY quoted offers into canonical `extractionRows` (never create zero-price placeholders).
      // Each product uses its OWN matchedInquiryId — never a single global inquiry ID.
      const extractionRows: any[] = [];
      const unquotedProducts: any[] = [];
      const allLinkedInquiryIds = new Set<string>();

      for (const prod of validProducts) {
        const prodMatchedId = prod.matchedInquiryId || null;
        const matchedInqForProd = prodMatchedId
          ? extractCandidateInquiries.find((i) => i.id === prodMatchedId)
          : undefined;
        if (prodMatchedId) allLinkedInquiryIds.add(prodMatchedId);

        const validOffers = prod.offers.filter(
          (off) => off.sourcePrice !== null && Number.isFinite(Number(off.sourcePrice)) && Number(off.sourcePrice) > 0
        );

        if (validOffers.length === 0) {
          unquotedProducts.push({
            product_name: prod.productName.trim(),
            specification: prod.specification.trim() || null,
            matched_inquiry_id: prodMatchedId,
            inquiry_number: matchedInqForProd?.inquiry_number || prod.inquiryNumber.trim() || null,
            documents_required: prod.documentsRequired.trim() || null,
            status: 'awaiting_supplier',
          });
          continue;
        }

        for (const off of validOffers) {
          const ov = calcOverrides[off.id];
          const calc = calculateSupplierOfferPricing(off, prod.quantity, pricingConfig, ov);
          extractionRows.push({
            product_name: prod.productName.trim(),
            item_code: prod.itemCode.trim() || null,
            inquiry_number: matchedInqForProd?.inquiry_number || prod.inquiryNumber.trim() || null,
            aceerp_no: matchedInqForProd?.ace_erp_no || prod.aceerpNo.trim() || null,
            requested_make: prod.requestedMake.trim() || null,
            offered_make: off.offeredMake.trim() || null,
            alternate_make: off.alternateMake.trim() || null,
            supplier_name: null,
            supplier_contact: off.supplierContact.trim() || null,
            source_price: off.sourcePrice,
            source_currency: off.sourceCurrency,
            unit: off.priceUnit || prod.unit || 'KG',
            packing: off.packing.trim() || null,
            lead_time: (off.leadTime || DEFAULT_CUSTOMER_LEAD_TIME).trim(),
            moq: off.moq.trim() || null,
            documents_required: prod.documentsRequired.trim() || null,
            quantity: prod.quantity.trim() || null,
            specification: prod.specification.trim() || null,
            delivery: prod.deliveryDate.trim() || null,
            quotation_validity: prod.quotationValidity.trim() || null,
            remark: off.remark.trim() || null,
            matched_inquiry_id: prodMatchedId,
            landed_cost_usd: calc.landedCostUsd,
            suggested_quote_usd: calc.suggestedQuoteUsd,
            quote_price: calc.quotePrice,
            calculator_overrides: ov || null,
          });
        }
      }

      const primary = validProducts.find((p) => p.offers.some((o) => (o.sourcePrice ?? 0) > 0)) || validProducts[0];
      const primaryOffer = primary.offers[0];
      const primaryMatchedId = primary.matchedInquiryId || null;
      const matchedInq = primaryMatchedId ? extractCandidateInquiries.find((i) => i.id === primaryMatchedId) : undefined;
      const allQuotedLinked = extractionRows.length > 0 && extractionRows.every((r) => Boolean(r.matched_inquiry_id));

      // Save ONLY as a draft in kunal_ai_email_reviews (`action_status: 'pending_review'`).
      // Never auto-publish to crm_inquiries.price_ready / offered_price.
      const payload = {
        gmail_message_id: selectedMessage.gmailMessageId,
        gmail_thread_id: selectedMessage.threadId,
        from_email: selectedMessage.from,
        subject: selectedMessage.subject,
        email_date: selectedMessage.timestamp ? new Date(selectedMessage.timestamp).toISOString() : null,
        ai_type: extractAiType,
        product_name: primary.productName.trim(),
        offered_make: primaryOffer?.offeredMake?.trim() || null,
        source_price: primaryOffer?.sourcePrice ?? null,
        source_currency: primaryOffer?.sourceCurrency || 'INR',
        matched_inquiry_id: primaryMatchedId,
        confidence: 1.0,
        summary: extractSummary.trim() || null,
        suggested_action: `Review ${extractionRows.length} supplier offer(s) across ${allLinkedInquiryIds.size || 1} inquiry(s) in Kunal Pricing Queue`,
        has_attachments: resolvedAttachments.length > 0 || (selectedMessage.attachments?.length || 0) > 0 || Boolean(selectedMessage.hasAttachments),
        action_status: allQuotedLinked ? 'pending_review' : 'needs_manual_link',
        scanned_by: actorId,
        raw_result: {
          manualExtraction: true,
          mailbox: KUNAL_PRICING_EMAIL,
          matchedInquiryNumber: matchedInq?.inquiry_number || primary.inquiryNumber || null,
          aceerpNo: matchedInq?.ace_erp_no || primary.aceerpNo || null,
          extractionRows,
          unquotedProducts,
          unmappedAmounts: extractUnmappedAmounts,
          sourceEmail: {
            messageId: selectedMessage.gmailMessageId,
            threadId: selectedMessage.threadId,
            from: selectedMessage.from,
            to: selectedMessage.to,
            cc: selectedMessage.cc,
            subject: selectedMessage.subject,
            date: selectedMessage.timestamp,
            attachments: resolvedAttachments.map((a) => ({
              attachmentId: a.attachmentId,
              filename: a.filename,
              mimeType: a.mimeType,
              size: a.size,
              documentType: a.documentType,
              storageBucket: a.storagePath ? 'crm-documents' : undefined,
              storagePath: a.storagePath,
              documentIds: a.documentIds || [],
            })),
          },
          dismissed: false,
        },
      };

      const { error } = await supabase
        .from('kunal_ai_email_reviews')
        .upsert(payload, { onConflict: 'gmail_message_id' });

      if (error) throw error;

      // Preserve email_inquiry_links for EVERY linked product inquiry (multi-link)
      for (const inqId of allLinkedInquiryIds) {
        const { data: existingLink } = await supabase
          .from('email_inquiry_links')
          .select('id')
          .eq('inquiry_id', inqId)
          .eq('gmail_message_id', selectedMessage.gmailMessageId)
          .maybeSingle();
        if (!existingLink) {
          await supabase.from('email_inquiry_links').insert({
            gmail_message_id: selectedMessage.gmailMessageId,
            gmail_thread_id: selectedMessage.threadId,
            inquiry_id: inqId,
            link_type: 'source_reply',
            created_by: actorId,
          }).then(() => {}, () => {});
        }
      }

      const linkedNumbers = Array.from(allLinkedInquiryIds)
        .map((id) => extractCandidateInquiries.find((i) => i.id === id)?.inquiry_number)
        .filter((n): n is string => Boolean(n));

      setExtractModalOpen(false);
      setActionBanner({
        type: 'success',
        text: `Saved draft with ${extractionRows.length} supplier offer(s) across ${allLinkedInquiryIds.size} linked inquiry(s) to Kunal Pricing Queue.`,
      });
      setMessages((prev) =>
        prev.map((m) =>
          m.gmailMessageId === selectedMessage.gmailMessageId
            ? {
                ...m,
                hasAiReview: true,
                aiReviewStatus: allQuotedLinked ? 'pending_review' : 'needs_manual_link',
                linkedInquiryNumbers: Array.from(new Set([...m.linkedInquiryNumbers, ...linkedNumbers])),
              }
            : m
        )
      );
      onQueueUpdated?.();
    } catch (err: any) {
      setActionBanner({ type: 'error', text: err?.message || 'Failed to save supplier quotation draft.' });
    } finally {
      setExtractSaving(false);
    }
  };

  // =========================================================================
  // Action B: Link Existing Inquiry
  // =========================================================================
  const searchInquiries = useCallback(async (term: string) => {
    setLoadingInquiries(true);
    try {
      let query = supabase
        .from('crm_inquiries')
        .select('id, inquiry_number, aceerp_no, product_name, specification, quantity, company_name, status, inquiry_date')
        .eq('is_archived', false)
        .order('inquiry_date', { ascending: false })
        .limit(30);

      const q = term.trim();
      if (q) {
        const safe = q.replace(/[%_,()]/g, ' ').trim();
        query = query.or(
          `inquiry_number.ilike.%${safe}%,aceerp_no.ilike.%${safe}%,product_name.ilike.%${safe}%,company_name.ilike.%${safe}%`
        );
      }

      const { data, error } = await query;
      if (error) throw error;
      setInquiryResults(
        ((data || []) as any[]).map((r) => ({
          ...r,
          ace_erp_no: r.aceerp_no || null,
        })) as InquirySearchRow[]
      );
    } catch (err: any) {
      setActionBanner({ type: 'error', text: err?.message || 'Failed to search inquiries.' });
    } finally {
      setLoadingInquiries(false);
    }
  }, []);

  const handleOpenLinkModal = async () => {
    if (!selectedMessage) return;
    setLinkModalOpen(true);
    setSelectedInquiryIds(new Set());
    setInquirySearch('');

    // Check existing links for this gmail_message_id to prevent duplicates
    const { data: existingLinks } = await supabase
      .from('email_inquiry_links')
      .select('inquiry_id')
      .eq('gmail_message_id', selectedMessage.gmailMessageId);

    const existingSet = new Set((existingLinks || []).map((l: any) => l.inquiry_id as string));
    setAlreadyLinkedIds(existingSet);
    await searchInquiries('');
  };

  const handleConfirmLinkInquiries = async () => {
    if (!selectedMessage || selectedInquiryIds.size === 0) return;
    setLinkSaving(true);
    try {
      const { data: userData } = await supabase.auth.getUser();
      const actorId = userData?.user?.id || null;

      const toInsertIds = Array.from(selectedInquiryIds).filter((id) => !alreadyLinkedIds.has(id));
      if (toInsertIds.length === 0) {
        setActionBanner({ type: 'info', text: 'Selected inquiries are already linked to this email.' });
        setLinkModalOpen(false);
        return;
      }

      const linkRows = toInsertIds.map((inquiryId) => ({
        gmail_message_id: selectedMessage.gmailMessageId,
        gmail_thread_id: selectedMessage.threadId,
        inquiry_id: inquiryId,
        link_type: 'source_reply',
        created_by: actorId,
      }));

      const { error: linkErr } = await supabase.from('email_inquiry_links').insert(linkRows);
      if (linkErr) throw linkErr;

      // Also update kunal_ai_email_reviews.matched_inquiry_id if a review exists (or create linked review)
      const primaryInquiry = inquiryResults.find((r) => r.id === toInsertIds[0]);
      const { data: existingReview } = await supabase
        .from('kunal_ai_email_reviews')
        .select('id, raw_result')
        .eq('gmail_message_id', selectedMessage.gmailMessageId)
        .maybeSingle();

      if (existingReview) {
        const mergedRaw = {
          ...(existingReview.raw_result || {}),
          linkedInquiryIds: Array.from(new Set([...alreadyLinkedIds, ...toInsertIds])),
          matchedInquiryNumber: primaryInquiry?.inquiry_number || existingReview.raw_result?.matchedInquiryNumber,
        };
        await supabase
          .from('kunal_ai_email_reviews')
          .update({
            matched_inquiry_id: toInsertIds[0],
            action_status: 'pending_review',
            raw_result: mergedRaw,
          })
          .eq('id', existingReview.id);
      }

      const linkedNumbers = inquiryResults
        .filter((r) => toInsertIds.includes(r.id))
        .map((r) => r.inquiry_number);

      setMessages((prev) =>
        prev.map((m) =>
          m.gmailMessageId === selectedMessage.gmailMessageId
            ? {
                ...m,
                linkedInquiryNumbers: Array.from(new Set([...m.linkedInquiryNumbers, ...linkedNumbers])),
              }
            : m
        )
      );

      setLinkModalOpen(false);
      setActionBanner({
        type: 'success',
        text: `Linked ${toInsertIds.length} inquiry(s) (${linkedNumbers.join(', ')}) to this email.`,
      });
      onQueueUpdated?.();
    } catch (err: any) {
      setActionBanner({ type: 'error', text: err?.message || 'Failed to link inquiries.' });
    } finally {
      setLinkSaving(false);
    }
  };

  return (
    <div className="bg-white rounded-lg border border-gray-200 shadow-2xs overflow-hidden flex flex-col h-[calc(100vh-200px)] min-h-[620px]">
      {/* Top Toolbar */}
      <div className="px-4 py-2.5 border-b border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200">
            <Mail className="w-3.5 h-3.5" />
            {KUNAL_PRICING_EMAIL}
          </span>
          <div className="inline-flex rounded-md border border-gray-300 bg-white overflow-hidden">
            {(['inbox', 'sent', 'all'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFolder(f)}
                className={`px-2.5 py-1 text-xs font-medium flex items-center gap-1 transition-colors ${
                  folder === f
                    ? 'bg-blue-600 text-white'
                    : 'text-gray-700 hover:bg-gray-100'
                }`}
              >
                {f === 'inbox' && <Inbox className="w-3.5 h-3.5" />}
                {f === 'sent' && <Send className="w-3.5 h-3.5" />}
                {f === 'inbox' ? 'Inbox' : f === 'sent' ? 'Sent' : 'All Mail'}
              </button>
            ))}
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setActiveSearch(searchInput);
          }}
          className="flex items-center gap-1.5 flex-1 max-w-lg"
        >
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search full Gmail mailbox (sender, subject, product, archived)..."
              className="w-full pl-8 pr-7 py-1.5 text-xs border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500 bg-white"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setActiveSearch('');
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                title="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <button
            type="submit"
            className="px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded-md hover:bg-blue-700"
          >
            Search
          </button>
          <button
            type="button"
            onClick={() => void fetchMessages()}
            disabled={loadingList}
            className="p-1.5 border border-gray-300 bg-white rounded-md hover:bg-gray-100 text-gray-700 disabled:opacity-50"
            title="Refresh mailbox"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
          </button>
        </form>
      </div>

      {actionBanner && (
        <div
          className={`px-4 py-2 text-xs flex items-center justify-between border-b ${
            actionBanner.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : actionBanner.type === 'error'
                ? 'bg-red-50 text-red-800 border-red-200'
                : 'bg-blue-50 text-blue-800 border-blue-200'
          }`}
        >
          <span className="flex items-center gap-1.5 font-medium">
            {actionBanner.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <AlertCircle className="w-4 h-4" />
            )}
            {actionBanner.text}
          </span>
          <button type="button" onClick={() => setActionBanner(null)} className="hover:opacity-70">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Split Pane: 33% Left List / 67% Right Preview */}
      <div className="flex-1 flex min-h-0">
        {/* Left List (30–35% width) */}
        <div className="w-[33%] min-w-[280px] max-w-[430px] shrink-0 border-r border-gray-200 flex flex-col min-h-0 bg-white">
          {listError && (
            <div className="p-3 m-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded">
              {listError}
            </div>
          )}

          <div className="flex-1 overflow-y-auto divide-y divide-gray-100">
            {loadingList && messages.length === 0 ? (
              <div className="p-4 space-y-3">
                {[1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="animate-pulse space-y-1.5">
                    <div className="h-3 bg-gray-200 rounded w-1/2" />
                    <div className="h-3 bg-gray-100 rounded w-3/4" />
                    <div className="h-2.5 bg-gray-100 rounded w-full" />
                  </div>
                ))}
              </div>
            ) : messages.length === 0 ? (
              <div className="p-8 text-center text-xs text-gray-500">
                No emails found in {KUNAL_PRICING_EMAIL}
                {activeSearch ? ` matching "${activeSearch}"` : ''}.
              </div>
            ) : (
              messages.map((m) => {
                const isSelected = m.gmailMessageId === selectedId;
                const sender = parseEmailParticipant(folder === 'sent' ? m.to || m.from : m.from);
                return (
                  <button
                    key={m.gmailMessageId}
                    type="button"
                    onClick={() => setSelectedId(m.gmailMessageId)}
                    className={`w-full text-left px-3 py-2.5 transition-colors hover:bg-gray-50 ${
                      isSelected ? 'bg-blue-50/80 border-l-2 border-l-blue-600' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-xs truncate ${
                          m.isUnread ? 'font-bold text-gray-900' : 'font-medium text-gray-800'
                        }`}
                      >
                        {sender.name || sender.email || 'Unknown'}
                      </span>
                      <span className="text-[10px] text-gray-500 shrink-0">
                        {formatJakartaDateTime(m.timestamp)}
                      </span>
                    </div>
                    <div className="text-xs font-medium text-gray-800 truncate mt-0.5 flex items-center gap-1">
                      {m.hasAttachments && <Paperclip className="w-3 h-3 text-gray-400 shrink-0" />}
                      <span className="truncate">{m.subject}</span>
                    </div>
                    <div className="text-[11px] text-gray-500 line-clamp-2 mt-0.5">{m.snippet}</div>
                    {(m.hasAiReview || m.linkedInquiryNumbers.length > 0) && (
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        {m.hasAiReview && (
                          <span className="px-1.5 py-0.5 text-[10px] rounded bg-purple-50 text-purple-700 border border-purple-200">
                            Extracted ({m.aiReviewStatus || 'review'})
                          </span>
                        )}
                        {m.linkedInquiryNumbers.map((num) => (
                          <span
                            key={num}
                            className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-50 text-emerald-700 border border-emerald-200"
                          >
                            {num}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {nextPageToken && (
            <div className="p-2 border-t border-gray-200 bg-gray-50">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void fetchMessages({ pageToken: nextPageToken, append: true })}
                className="w-full py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-200 rounded hover:bg-blue-50 disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {loadingMore ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                Load Older Messages
              </button>
            </div>
          )}
        </div>

        {/* Right Thread View */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-gray-50/40">
          {!selectedMessage ? (
            <div className="flex-1 flex items-center justify-center text-xs text-gray-400">
              Select an email to inspect the conversation and extract or link pricing.
            </div>
          ) : (
            <>
              {/* Thread Action Header */}
              <div className="px-5 py-3 bg-white border-b border-gray-200 flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-sm font-semibold text-gray-900 break-words">
                    {selectedMessage.subject}
                  </h2>
                  <div className="text-[11px] text-gray-500 mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>From: {selectedMessage.from}</span>
                    {selectedMessage.to && <span>To: {selectedMessage.to}</span>}
                    {selectedMessage.cc && <span>CC: {selectedMessage.cc}</span>}
                    <span>{formatJakartaDateTime(selectedMessage.timestamp)}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={extracting || loadingThread}
                    onClick={() => void handleStartExtractToPricing()}
                    className="inline-flex items-center gap-1.5 h-8 px-2.5 py-1 text-xs font-medium rounded-md bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-50 shadow-2xs whitespace-nowrap"
                  >
                    {extracting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    Extract to Pricing
                  </button>
                  <button
                    type="button"
                    disabled={loadingThread}
                    onClick={() => void handleOpenLinkModal()}
                    className="inline-flex items-center gap-1.5 h-8 px-2.5 py-1 text-xs font-medium rounded-md bg-white text-gray-800 border border-gray-300 hover:bg-gray-50 disabled:opacity-50 shadow-2xs whitespace-nowrap"
                  >
                    <Link2 className="w-3.5 h-3.5 text-blue-600" />
                    Link Existing Inquiry
                  </button>
                </div>
              </div>

              {/* Thread Messages */}
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {loadingThread ? (
                  <div className="space-y-3">
                    {[1, 2].map((i) => (
                      <div
                        key={i}
                        className="bg-white border border-gray-200 rounded-lg p-4 space-y-3 animate-pulse"
                      >
                        <div className="flex items-center justify-between">
                          <div className="h-3.5 bg-gray-200 rounded w-1/3" />
                          <div className="h-3 bg-gray-100 rounded w-28" />
                        </div>
                        <div className="h-2.5 bg-gray-100 rounded w-1/2" />
                        <div className="space-y-2 pt-2 border-t border-gray-100">
                          <div className="h-3 bg-gray-100 rounded w-full" />
                          <div className="h-3 bg-gray-100 rounded w-5/6" />
                          <div className="h-3 bg-gray-100 rounded w-2/3" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : threadError ? (
                  <div className="p-4 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{threadError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadThread(selectedMessage)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white border border-red-300 text-red-700 font-medium hover:bg-red-100 shrink-0"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Retry
                    </button>
                  </div>
                ) : threadMessages.length === 0 ? (
                  <div className="p-6 text-center text-xs text-gray-500 bg-white border border-gray-200 rounded-lg">
                    No message body returned for this email.
                    <button
                      type="button"
                      onClick={() => void loadThread(selectedMessage)}
                      className="ml-2 text-blue-600 hover:underline font-medium"
                    >
                      Retry
                    </button>
                  </div>
                ) : (
                  threadMessages.map((msg) => {
                    const isExpanded = expandedMessageIds.has(msg.messageId);
                    const sender = parseEmailParticipant(msg.from);
                    const isOutbound = msg.direction === 'outbound';
                    return (
                      <div
                        key={msg.messageId}
                        className="bg-white border border-gray-200 rounded-lg shadow-2xs overflow-hidden"
                      >
                        <button
                          type="button"
                          onClick={() => toggleThreadMessage(msg.messageId)}
                          className="w-full text-left px-4 py-2.5 bg-gray-50 hover:bg-gray-100/80 border-b border-gray-100 text-xs transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {isExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                              )}
                              <span className="font-semibold text-gray-900 truncate">
                                {sender.name || sender.email || 'Unknown'}
                              </span>
                              {sender.name && sender.email && (
                                <span className="text-[11px] text-gray-500 truncate hidden sm:inline">
                                  &lt;{sender.email}&gt;
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.2 text-[10px] rounded font-medium shrink-0 ${
                                  isOutbound
                                    ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                    : 'bg-gray-100 text-gray-600 border border-gray-200'
                                }`}
                              >
                                {isOutbound ? 'Sent' : 'Received'}
                              </span>
                            </div>
                            <span className="text-[11px] text-gray-500 shrink-0">
                              {formatJakartaDateTime(msg.date)}
                            </span>
                          </div>
                          {isExpanded ? (
                            <div className="text-[11px] text-gray-600 flex flex-wrap gap-x-3 mt-1 pl-5">
                              {msg.to && <span>To: {msg.to}</span>}
                              {msg.cc && <span>CC: {msg.cc}</span>}
                              {msg.replyTo && <span>Reply-To: {msg.replyTo}</span>}
                            </div>
                          ) : (
                            <div className="text-[11px] text-gray-500 truncate mt-0.5 pl-5">
                              {msg.snippet || msg.bodyText || '(Click to expand message)'}
                            </div>
                          )}
                        </button>

                        {isExpanded && (
                          <>
                            <div className="p-4 text-xs text-gray-800 leading-relaxed overflow-x-auto">
                              {msg.bodyHtml ? (
                                <div
                                  className="prose prose-xs max-w-none"
                                  dangerouslySetInnerHTML={{ __html: sanitizeEmailHtml(msg.bodyHtml) }}
                                />
                              ) : (
                                <pre className="whitespace-pre-wrap font-sans text-xs text-gray-800">
                                  {msg.bodyText || msg.snippet}
                                </pre>
                              )}
                            </div>

                            {msg.attachments && msg.attachments.length > 0 && (
                              <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-100 flex flex-wrap gap-2">
                                {msg.attachments.map((att) => (
                                  <div
                                    key={att.attachmentId}
                                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-gray-200 bg-white text-[11px]"
                                  >
                                    <FileSpreadsheet className="w-3.5 h-3.5 text-blue-600" />
                                    <span className="font-medium text-gray-800 max-w-[180px] truncate">
                                      {att.filename}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => void handleAttachmentAction(msg.messageId, att, 'inline')}
                                disabled={
                                  downloadingAttachmentKey ===
                                  `${msg.messageId}:${att.attachmentId}:inline`
                                }
                                className="text-blue-600 hover:text-blue-800 p-0.5"
                                title="Preview attachment"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleAttachmentAction(msg.messageId, att, 'attachment')
                                }
                                disabled={
                                  downloadingAttachmentKey ===
                                  `${msg.messageId}:${att.attachmentId}:attachment`
                                }
                                className="text-gray-600 hover:text-gray-900 p-0.5"
                                title="Download attachment"
                              >
                                <Download className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                          </>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Action A Modal: Extract Supplier Quotation & Canonical Calculator */}
      {extractModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-xl border border-gray-200 w-full max-w-5xl max-h-[92vh] flex flex-col">
            <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-gray-900">
                  Extract Supplier Quotation to Kunal Pricing Queue (Draft)
                </h3>
                <p className="text-[11px] text-gray-500">
                  Review supplier prices, makes, and canonical FCL calculations. Saved as draft — Sales will only see pricing once marked Ready to Quote in Pricing Queue.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExtractModalOpen(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1">
              {extractDuplicateWarning && (
                <div className="p-2.5 text-xs bg-amber-50 text-amber-800 border border-amber-200 rounded flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{extractDuplicateWarning}</span>
                </div>
              )}

              {extractUnmappedAmounts.length > 0 && (
                <div className="p-2.5 text-xs bg-red-50 text-red-800 border border-red-200 rounded flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-semibold">Unmapped price amounts detected ({extractUnmappedAmounts.length})</span> — not auto-attached to any product:
                    <ul className="list-disc ml-4 mt-1">
                      {extractUnmappedAmounts.map((u, idx) => (
                        <li key={idx}>{u.currency} {u.price}/{u.unit} — <span className="text-gray-600">{u.rawLine}</span></li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {/* A. Supplier Reply Header */}
              {(() => {
                const pricedCount = extractProducts.filter((p) => p.offers.some((o) => (o.sourcePrice ?? 0) > 0)).length;
                const totalRequested = Math.max(extractRequestedCount, extractProducts.length);
                const awaitingCount = Math.max(0, totalRequested - pricedCount);
                const firstMatchedInq = extractProducts
                  .map((p) => extractCandidateInquiries.find((c) => c.id === p.matchedInquiryId))
                  .find(Boolean);
                return (
                  <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="space-y-0.5">
                      <div className="font-semibold text-gray-900">
                        {selectedMessage?.from || 'Supplier Reply'}
                      </div>
                      <div className="text-[11px] text-gray-600">
                        {selectedMessage?.subject} · {firstMatchedInq?.company_name ? `Customer: ${firstMatchedInq.company_name}` : 'Thread Review'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-100 text-emerald-800">
                        {pricedCount} of {totalRequested} products priced{awaitingCount > 0 ? ` · ${awaitingCount} awaiting supplier` : ''}
                      </span>
                      <select
                        value={extractAiType}
                        onChange={(e) => setExtractAiType(e.target.value)}
                        aria-label="Classification Type"
                        className="px-2 py-1 text-[11px] border border-gray-300 rounded bg-white"
                      >
                        <option value="India Supplier Price">India Supplier Price</option>
                        <option value="India Quotation">India Quotation</option>
                        <option value="India Document">India Document</option>
                        <option value="India Follow-up">India Follow-up</option>
                      </select>
                    </div>
                  </div>
                );
              })()}

              <div>
                <label className="block text-[11px] font-medium text-gray-600 mb-1">
                  Summary / Notes
                </label>
                <input
                  type="text"
                  value={extractSummary}
                  onChange={(e) => setExtractSummary(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded"
                />
              </div>

              {/* B. Compact Per-Product Cards */}
              <div className="space-y-3">
                {extractProducts.map((prod, pIdx) => {
                  const isExpanded = extractExpandedProductIds.has(prod.id);
                  const matchedInq = extractCandidateInquiries.find((c) => c.id === prod.matchedInquiryId);
                  const firstOffer = prod.offers[0];
                  const toggleExpanded = () => {
                    setExtractExpandedProductIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(prod.id)) next.delete(prod.id);
                      else next.add(prod.id);
                      return next;
                    });
                  };
                  return (
                  <div
                    key={prod.id}
                    className="border border-gray-200 rounded-lg bg-gray-50/60 p-3 space-y-2.5"
                  >
                    {/* Compact Product Summary Row */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={toggleExpanded}
                          className="text-xs font-semibold text-gray-900 hover:text-blue-700 inline-flex items-center gap-1"
                        >
                          <span>{isExpanded ? '▼' : '▶'}</span>
                          <span>#{pIdx + 1} {prod.productName || 'Unspecified Product'}</span>
                          {prod.specification && (
                            <span className="px-1.5 py-0.5 text-[10px] rounded bg-slate-200 text-slate-700 font-medium">
                              {prod.specification}
                            </span>
                          )}
                        </button>
                        {prod.offers.length === 0 ? (
                          <span className="px-1.5 py-0.5 text-[10px] rounded bg-amber-100 text-amber-800 font-medium">
                            No Price Received / Waiting Supplier
                          </span>
                        ) : (
                          <>
                            <span className="px-1.5 py-0.5 text-[10px] rounded bg-blue-100 text-blue-800 font-mono font-medium">
                              {firstOffer.sourceCurrency} {firstOffer.sourcePrice}/{firstOffer.priceUnit}
                            </span>
                            {firstOffer.offeredMake && (
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                                Make: {firstOffer.offeredMake}
                              </span>
                            )}
                            {firstOffer.packing && (
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-gray-100 text-gray-700 border border-gray-200">
                                Pack: {firstOffer.packing}
                              </span>
                            )}
                            {prod.offers.length >= 2 && (
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-purple-100 text-purple-800 font-semibold">
                                Options ({prod.offers.length})
                              </span>
                            )}
                          </>
                        )}
                        {prod.documentsRequired && (
                          <span className="px-1.5 py-0.5 text-[10px] rounded bg-teal-50 text-teal-800 border border-teal-200">
                            Docs Req: {prod.documentsRequired}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <span
                          className={`px-1.5 py-0.5 text-[10px] rounded font-medium ${
                            matchedInq
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {matchedInq ? `Linked: ${matchedInq.inquiry_number}` : 'Needs Manual Link'}
                        </span>
                        {extractProducts.length > 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              setExtractProducts((prev) => prev.filter((p) => p.id !== prod.id))
                            }
                            className="text-[11px] text-red-600 hover:underline inline-flex items-center gap-1"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Per-Product CRM Inquiry Selector (always visible for quick verification) */}
                    <div>
                      <select
                        aria-label={`Linked CRM Inquiry for ${prod.productName}`}
                        value={prod.matchedInquiryId}
                        onChange={(e) => {
                          const val = e.target.value;
                          const chosen = extractCandidateInquiries.find((c) => c.id === val);
                          setExtractProducts((prev) =>
                            prev.map((p) =>
                              p.id === prod.id
                                ? {
                                    ...p,
                                    matchedInquiryId: val,
                                    matchStatus: val ? 'auto_matched' : 'needs_manual_link',
                                    inquiryNumber: chosen?.inquiry_number || p.inquiryNumber,
                                    aceerpNo: chosen?.ace_erp_no || p.aceerpNo,
                                  }
                                : p
                            )
                          );
                        }}
                        className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                      >
                        <option value="">-- Select CRM Inquiry for {prod.productName || 'Product'} (Needs Manual Link) --</option>
                        {extractCandidateInquiries.map((inq) => (
                          <option key={inq.id} value={inq.id}>
                            {inq.inquiry_number}
                            {inq.ace_erp_no ? ` [ACE ${inq.ace_erp_no}]` : ''} — {inq.product_name || 'Product'} ({inq.company_name || 'Customer'})
                          </option>
                        ))}
                      </select>
                    </div>

                    {isExpanded && (
                    <div className="space-y-3 pt-2 border-t border-gray-200">
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                      <div className="col-span-2">
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Product Name *
                        </label>
                        <input
                          type="text"
                          value={prod.productName}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, productName: e.target.value } : p
                              )
                            )
                          }
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Specification / Grade
                        </label>
                        <input
                          type="text"
                          value={prod.specification}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, specification: e.target.value } : p
                              )
                            )
                          }
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Quantity &amp; Unit
                        </label>
                        <input
                          type="text"
                          value={prod.quantity}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, quantity: e.target.value } : p
                              )
                            )
                          }
                          placeholder="e.g. 26T or 500 KG"
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Item Code
                        </label>
                        <input
                          type="text"
                          value={prod.itemCode}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, itemCode: e.target.value } : p
                              )
                            )
                          }
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Requested Make
                        </label>
                        <input
                          type="text"
                          value={prod.requestedMake}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, requestedMake: e.target.value } : p
                              )
                            )
                          }
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Delivery / Lead Time
                        </label>
                        <input
                          type="text"
                          value={prod.deliveryDate}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, deliveryDate: e.target.value } : p
                              )
                            )
                          }
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                          Quotation Validity
                        </label>
                        <input
                          type="text"
                          value={prod.quotationValidity}
                          onChange={(e) =>
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id ? { ...p, quotationValidity: e.target.value } : p
                              )
                            )
                          }
                          className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                        />
                      </div>
                    </div>

                    {/* Supplier Make & Price Offers under this Product */}
                    <div className="space-y-2 pt-2 border-t border-gray-200">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-gray-700">
                          Supplier Make &amp; Price Offers ({prod.offers.length})
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const newOfferId = `offer-${Date.now()}`;
                            const defaultInr = getEffectiveINRRate(pricingConfig);
                            setCalcOverrides((prev) => ({
                              ...prev,
                              [newOfferId]: {
                                containerType: '20ft',
                                packingType: 'mixed',
                                effectiveInrRate: defaultInr,
                                indiaMarginPct: 4.0,
                                indonesiaMarginPct: 4.0,
                                freightUsdPerKg: 0.08,
                                dutyPct: 4.0,
                                insurancePct: 0,
                                clearanceUsd: pricingConfig.fcl['20ft']?.clearance || 1100,
                                quotePriceOverride: null,
                              },
                            }));
                            setExtractProducts((prev) =>
                              prev.map((p) =>
                                p.id === prod.id
                                  ? {
                                      ...p,
                                      offers: [
                                        ...p.offers,
                                        {
                                          id: newOfferId,
                                          offeredMake: '',
                                          alternateMake: '',
                                          supplierName: '',
                                          supplierContact: '',
                                          sourcePrice: null,
                                          sourceCurrency: 'INR',
                                          priceUnit: p.unit || 'KG',
                                          packing: '',
                                          leadTime: DEFAULT_CUSTOMER_LEAD_TIME,
                                          moq: '',
                                          availability: 'available',
                                          rawExcerpt: '',
                                          remark: '',
                                        },
                                      ],
                                    }
                                  : p
                              )
                            );
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                        >
                          <Plus className="w-3 h-3" />
                          Add Make / Price Offer
                        </button>
                      </div>

                      {prod.offers.map((offer, oIdx) => {
                        const ov = calcOverrides[offer.id] || {
                          containerType: '20ft',
                          packingType: 'mixed' as FCLPackingType,
                          effectiveInrRate: getEffectiveINRRate(pricingConfig),
                          indiaMarginPct: 4.0,
                          indonesiaMarginPct: 4.0,
                          freightUsdPerKg: 0.08,
                          dutyPct: 4.0,
                          insurancePct: 0,
                          clearanceUsd: pricingConfig.fcl['20ft']?.clearance || 1100,
                          quotePriceOverride: null,
                        };
                        const calc = calculateSupplierOfferPricing(
                          offer,
                          prod.quantity,
                          pricingConfig,
                          ov
                        );
                        const isCalcOpen = expandedCalcOfferId === offer.id;
                        const updateOffer = (patch: Partial<ExtractedSupplierOffer>) => {
                          setExtractProducts((prev) =>
                            prev.map((p) =>
                              p.id === prod.id
                                ? {
                                    ...p,
                                    offers: p.offers.map((o) =>
                                      o.id === offer.id ? { ...o, ...patch } : o
                                    ),
                                  }
                                : p
                            )
                          );
                        };
                        const updateOv = (patch: Partial<OfferCalculatorOverrides>) => {
                          setCalcOverrides((prev) => ({
                            ...prev,
                            [offer.id]: { ...ov, ...patch },
                          }));
                        };

                        return (
                          <div
                            key={offer.id}
                            className="bg-white border border-gray-200 rounded-md p-3 space-y-2.5"
                          >
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-semibold text-indigo-800">
                                Offer #{oIdx + 1}
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedCalcOfferId(isCalcOpen ? null : offer.id)
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100"
                                >
                                  <Calculator className="w-3 h-3" />
                                  {isCalcOpen ? 'Hide Calculator' : 'Price Calculator'}
                                </button>
                                {prod.offers.length > 1 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExtractProducts((prev) =>
                                        prev.map((p) =>
                                          p.id === prod.id
                                            ? {
                                                ...p,
                                                offers: p.offers.filter((o) => o.id !== offer.id),
                                              }
                                            : p
                                        )
                                      )
                                    }
                                    className="p-1 text-red-600 hover:bg-red-50 rounded"
                                    title="Remove offer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="grid grid-cols-2 md:grid-cols-6 gap-2">
                              <div>
                                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                                  Manufacturer / Make
                                </label>
                                <input
                                  type="text"
                                  value={offer.offeredMake}
                                  onChange={(e) => updateOffer({ offeredMake: e.target.value })}
                                  placeholder="Make not provided"
                                  className="w-full px-2 py-1 text-xs border border-gray-300 rounded font-medium"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                                  Standard Packing
                                </label>
                                <input
                                  type="text"
                                  value={offer.packing}
                                  onChange={(e) => updateOffer({ packing: e.target.value })}
                                  placeholder="e.g. 25 kg HMDHPE drum"
                                  className="w-full px-2 py-1 text-xs border border-gray-300 rounded"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                                  Lead Time (Customer)
                                </label>
                                <select
                                  aria-label="Lead Time (Customer)"
                                  value={offer.leadTime || DEFAULT_CUSTOMER_LEAD_TIME}
                                  onChange={(e) => updateOffer({ leadTime: e.target.value })}
                                  className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                                >
                                  {offer.leadTime &&
                                    !(CUSTOMER_LEAD_TIME_OPTIONS as readonly string[]).includes(offer.leadTime) && (
                                      <option value={offer.leadTime}>{offer.leadTime}</option>
                                    )}
                                  {CUSTOMER_LEAD_TIME_OPTIONS.map((optVal) => (
                                    <option key={optVal} value={optVal}>
                                      {optVal}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                                  Supplier Price *
                                </label>
                                <input
                                  type="number"
                                  step="0.01"
                                  value={offer.sourcePrice ?? ''}
                                  onChange={(e) => {
                                    const v = parseFloat(e.target.value);
                                    updateOffer({
                                      sourcePrice: Number.isFinite(v) ? v : null,
                                    });
                                  }}
                                  className="w-full px-2 py-1 text-xs border border-gray-300 rounded font-mono"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                                  Currency / Unit
                                </label>
                                <div className="flex gap-1">
                                  <select
                                    value={offer.sourceCurrency}
                                    onChange={(e) =>
                                      updateOffer({
                                        sourceCurrency: e.target.value === 'USD' ? 'USD' : 'INR',
                                      })
                                    }
                                    className="w-16 px-1.5 py-1 text-xs border border-gray-300 rounded bg-white"
                                  >
                                    <option value="INR">INR</option>
                                    <option value="USD">USD</option>
                                  </select>
                                  <input
                                    type="text"
                                    value={offer.priceUnit}
                                    onChange={(e) => updateOffer({ priceUnit: e.target.value })}
                                    className="w-14 px-1.5 py-1 text-xs border border-gray-300 rounded"
                                  />
                                </div>
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-gray-600 mb-0.5">
                                  Final Quoted ($/kg)
                                </label>
                                <input
                                  type="number"
                                  step="0.01"
                                  value={ov.quotePriceOverride ?? ''}
                                  onChange={(e) => {
                                    const v = parseFloat(e.target.value);
                                    updateOv({
                                      quotePriceOverride: Number.isFinite(v) ? v : null,
                                    });
                                  }}
                                  placeholder="Optional draft"
                                  className="w-full px-2 py-1 text-xs border border-gray-300 rounded font-mono"
                                />
                              </div>
                            </div>

                            {/* Canonical Calculator Readout */}
                            <div className="grid grid-cols-2 md:grid-cols-5 gap-2 bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 text-[11px]">
                              <div>
                                <span className="text-gray-500 block text-[10px]">Purchase USD/kg</span>
                                <span className="font-mono font-semibold text-gray-900">
                                  {calc.purchasePriceUsdPerKg !== null
                                    ? `$${calc.purchasePriceUsdPerKg.toFixed(2)}`
                                    : 'Needs Review'}
                                </span>
                              </div>
                              <div>
                                <span className="text-gray-500 block text-[10px]">Landed Cost</span>
                                <span className="font-mono font-semibold text-blue-800">
                                  {calc.landedCostUsd !== null
                                    ? `$${calc.landedCostUsd.toFixed(2)}/kg`
                                    : 'Needs Review'}
                                </span>
                              </div>
                              <div>
                                <span className="text-gray-500 block text-[10px]">
                                  My Margins (IN/ID)
                                </span>
                                <span className="font-mono font-medium text-gray-800">
                                  {ov.indiaMarginPct ?? 4}% / {ov.indonesiaMarginPct ?? 4}%
                                </span>
                              </div>
                              <div>
                                <span className="text-gray-500 block text-[10px]">Suggested Quote</span>
                                <span className="font-mono font-semibold text-emerald-700">
                                  {calc.suggestedQuoteUsd !== null
                                    ? `$${calc.suggestedQuoteUsd.toFixed(2)}/kg`
                                    : 'Needs Review'}
                                </span>
                              </div>
                              <div>
                                <span className="text-gray-500 block text-[10px]">Final Quote Total</span>
                                <span className="font-mono font-semibold text-gray-900">
                                  {calc.totalQuoteAmount !== null
                                    ? `$${calc.totalQuoteAmount.toLocaleString()}`
                                    : 'Draft (Unquoted)'}
                                </span>
                              </div>
                            </div>

                            {/* Expandable Calculator Assumptions */}
                            {isCalcOpen && (
                              <div className="grid grid-cols-2 md:grid-cols-6 gap-2 p-2.5 bg-blue-50/50 border border-blue-200 rounded text-[11px]">
                                <div>
                                  <label className="block text-[10px] text-gray-600 mb-0.5">
                                    INR/USD Rate
                                  </label>
                                  <input
                                    type="number"
                                    step="0.1"
                                    value={ov.effectiveInrRate ?? getEffectiveINRRate(pricingConfig)}
                                    onChange={(e) =>
                                      updateOv({ effectiveInrRate: parseFloat(e.target.value) || 91 })
                                    }
                                    className="w-full px-1.5 py-1 text-xs border border-gray-300 rounded bg-white font-mono"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] text-gray-600 mb-0.5">
                                    India Margin %
                                  </label>
                                  <input
                                    type="number"
                                    step="0.5"
                                    value={ov.indiaMarginPct ?? 4}
                                    onChange={(e) =>
                                      updateOv({ indiaMarginPct: parseFloat(e.target.value) || 0 })
                                    }
                                    className="w-full px-1.5 py-1 text-xs border border-gray-300 rounded bg-white font-mono"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] text-gray-600 mb-0.5">
                                    Indo Margin %
                                  </label>
                                  <input
                                    type="number"
                                    step="0.5"
                                    value={ov.indonesiaMarginPct ?? 4}
                                    onChange={(e) =>
                                      updateOv({
                                        indonesiaMarginPct: parseFloat(e.target.value) || 0,
                                      })
                                    }
                                    className="w-full px-1.5 py-1 text-xs border border-gray-300 rounded bg-white font-mono"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] text-gray-600 mb-0.5">
                                    Freight $/kg
                                  </label>
                                  <input
                                    type="number"
                                    step="0.01"
                                    value={ov.freightUsdPerKg ?? 0.08}
                                    onChange={(e) =>
                                      updateOv({ freightUsdPerKg: parseFloat(e.target.value) || 0 })
                                    }
                                    className="w-full px-1.5 py-1 text-xs border border-gray-300 rounded bg-white font-mono"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] text-gray-600 mb-0.5">
                                    Duty %
                                  </label>
                                  <input
                                    type="number"
                                    step="0.5"
                                    value={ov.dutyPct ?? 4}
                                    onChange={(e) =>
                                      updateOv({ dutyPct: parseFloat(e.target.value) || 0 })
                                    }
                                    className="w-full px-1.5 py-1 text-xs border border-gray-300 rounded bg-white font-mono"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] text-gray-600 mb-0.5">
                                    Container
                                  </label>
                                  <select
                                    value={ov.containerType || '20ft'}
                                    onChange={(e) =>
                                      updateOv({
                                        containerType: e.target.value === '40ft' ? '40ft' : '20ft',
                                      })
                                    }
                                    className="w-full px-1.5 py-1 text-xs border border-gray-300 rounded bg-white"
                                  >
                                    <option value="20ft">20ft FCL</option>
                                    <option value="40ft">40ft FCL</option>
                                  </select>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    </div>
                    )}
                  </div>
                  );
                })}
              </div>

              {/* D. Compact Attachments Section (Preview -> Product(s) -> Cert Type -> Make -> Save / Remove) */}
              {extractAttachments.length > 0 && (
                <div className="border border-gray-200 rounded-lg p-3 bg-white space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-gray-900">
                      {extractAttachments.length} Attachment(s) · {extractAttachments.filter((a) => !a.storagePath).length > 0 ? 'Needs classification' : 'All classified & stored'}
                    </span>
                  </div>
                  <div className="space-y-2">
                    {extractAttachments.map((att) => (
                      <div key={att.key} className="border border-gray-200 rounded p-2.5 bg-gray-50/70 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <Paperclip className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                            <span className="text-xs font-medium text-gray-900 truncate">{att.filename}</span>
                            {att.storagePath ? (
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-100 text-emerald-800 font-medium">
                                Saved to Document Bank
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-amber-100 text-amber-800 font-medium">
                                Attached in original email
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                void handleAttachmentAction(
                                  att.messageId,
                                  {
                                    attachmentId: att.attachmentId,
                                    filename: att.filename,
                                    mimeType: att.mimeType || 'application/octet-stream',
                                    size: att.size ?? 0,
                                  },
                                  'inline',
                                  att.storagePath,
                                  att.documentType,
                                  att.key
                                )
                              }
                              className="h-7 px-2 text-[11px] border border-gray-300 rounded bg-white hover:bg-gray-100 inline-flex items-center gap-1"
                            >
                              <Eye className="w-3 h-3" /> Preview
                            </button>
                            <button
                              type="button"
                              disabled={att.saving}
                              onClick={async () => {
                                const res = await saveSingleAttachment(att);
                                if (res.ok) {
                                  const count = att.selectedProductIds.filter((pid) => extractProducts.find((p) => p.id === pid)?.matchedInquiryId).length;
                                  setActionBanner({ type: 'success', text: `Saved ${att.filename} (${att.documentType}) to ${count} product(s).` });
                                }
                              }}
                              className={`h-7 px-2 text-[11px] rounded font-medium inline-flex items-center gap-1 disabled:opacity-50 ${
                                att.error
                                  ? 'bg-red-600 text-white hover:bg-red-700'
                                  : att.storagePath
                                    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                    : 'bg-blue-600 text-white hover:bg-blue-700'
                              }`}
                            >
                              {att.saving ? 'Saving...' : att.error ? 'Retry' : att.storagePath ? 'Saved ✓' : 'Save / Attach'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setExtractAttachments((prev) => prev.filter((x) => x.key !== att.key))}
                              title="Remove from this review (does not delete Gmail attachment or shared files)"
                              className="h-7 px-2 text-[11px] text-red-600 border border-red-200 rounded bg-white hover:bg-red-50"
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                        {att.error && (
                          <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1">
                            {att.error}
                          </div>
                        )}

                        <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                          <div>
                            <label className="block text-[10px] text-gray-600 mb-0.5">Certificate Type</label>
                            <select
                              value={att.documentType}
                              onChange={(e) => setExtractAttachments((prev) => prev.map((x) => x.key === att.key ? { ...x, documentType: e.target.value as SuggestedDocType } : x))}
                              className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                            >
                              {['COA','MSDS','HALAL','GMP','ISO','DMF','SPEC','TDS','MHD','COC','OTHER'].map((t) => (
                                <option key={t} value={t}>{t}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block text-[10px] text-gray-600 mb-0.5">Manufacturer / Make</label>
                            <input
                              type="text"
                              value={att.make}
                              onChange={(e) => setExtractAttachments((prev) => prev.map((x) => x.key === att.key ? { ...x, make: e.target.value } : x))}
                              placeholder="e.g. Pharcos"
                              className="w-full px-2 py-1 text-xs border border-gray-300 rounded bg-white"
                            />
                          </div>
                          <div>
                            <label className="block text-[10px] text-gray-600 mb-0.5">Product(s) Scope</label>
                            <div className="flex flex-wrap gap-1.5">
                              {extractProducts.map((p) => {
                                const checked = att.selectedProductIds.includes(p.id);
                                return (
                                  <label key={p.id} className="inline-flex items-center gap-1 text-[11px] bg-white border border-gray-300 rounded px-1.5 py-0.5 cursor-pointer">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={(e) => {
                                        const isOn = e.target.checked;
                                        setExtractAttachments((prev) => prev.map((x) => {
                                          if (x.key !== att.key) return x;
                                          const nextIds = isOn
                                            ? Array.from(new Set([...x.selectedProductIds, p.id]))
                                            : x.selectedProductIds.filter((id) => id !== p.id);
                                          return { ...x, selectedProductIds: nextIds };
                                        }));
                                      }}
                                    />
                                    <span>{p.productName}</span>
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-between gap-2">
              <span className="text-[11px] text-gray-500">
                Saves as draft in Kunal Pricing Queue. Sales only sees pricing after you mark Ready to Quote.
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setExtractModalOpen(false)}
                  className="px-3 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={extractSaving}
                  onClick={() => void handleConfirmExtractToPricing()}
                  className="px-4 py-1.5 text-xs font-medium text-white bg-purple-600 rounded hover:bg-purple-700 disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {extractSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  Save Draft to Pricing Queue
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* In-Page Quick Preview Modal (PDF / Image inline overlay without leaving screen) */}
      {previewModal.open && (
        <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl border border-gray-200 w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden">
            <div className="px-4 py-2.5 border-b border-gray-200 flex items-center justify-between gap-3 bg-gray-50">
              <div className="flex items-center gap-2 min-w-0">
                <Paperclip className="w-4 h-4 text-gray-500 shrink-0" />
                <span className="text-xs font-semibold text-gray-900 truncate">{previewModal.filename}</span>
                {previewModal.documentType && (
                  <span className="px-1.5 py-0.5 text-[10px] rounded bg-blue-100 text-blue-800 font-semibold shrink-0">
                    {previewModal.documentType}
                  </span>
                )}
                <span className={`px-1.5 py-0.5 text-[10px] rounded font-medium shrink-0 ${
                  previewModal.isSaved ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                }`}>
                  {previewModal.isSaved ? 'Saved to Document Bank' : 'Attached in original email'}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {!previewModal.isSaved && previewModal.attKey && (
                  <button
                    type="button"
                    onClick={async () => {
                      const targetAtt = extractAttachments.find((a) => a.key === previewModal.attKey);
                      if (!targetAtt) return;
                      await saveSingleAttachment(targetAtt);
                    }}
                    className="h-7 px-2.5 text-[11px] font-medium bg-blue-600 text-white rounded hover:bg-blue-700"
                  >
                    Save / Attach
                  </button>
                )}
                <button
                  type="button"
                  onClick={closePreviewModal}
                  className="h-7 px-2.5 text-[11px] font-medium border border-gray-300 rounded bg-white hover:bg-gray-100 inline-flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" /> Close
                </button>
              </div>
            </div>
            <div className="flex-1 bg-gray-100 flex items-center justify-center overflow-auto p-3">
              {previewModal.loading ? (
                <div className="flex flex-col items-center gap-2 text-gray-600 text-xs">
                  <Loader2 className="w-6 h-6 animate-spin text-purple-600" />
                  <span>Loading preview...</span>
                </div>
              ) : previewModal.error ? (
                <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded p-4 max-w-md text-center">
                  {previewModal.error}
                </div>
              ) : previewModal.objectUrl && previewModal.mimeType.startsWith('image/') ? (
                <img
                  src={previewModal.objectUrl}
                  alt={previewModal.filename}
                  className="max-w-full max-h-full object-contain rounded shadow"
                />
              ) : previewModal.objectUrl ? (
                <iframe
                  src={previewModal.objectUrl}
                  title={previewModal.filename}
                  className="w-full h-full bg-white rounded border border-gray-200"
                />
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Action B Modal: Link Existing Inquiry */}
      {linkModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-xl border border-gray-200 w-full max-w-3xl max-h-[88vh] flex flex-col">
            <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-gray-900">Link Existing Inquiry</h3>
                <p className="text-[11px] text-gray-500">
                  Search by Inquiry No., ACE ERP#, Product, or Customer. Select one or more inquiries.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLinkModalOpen(false)}
                className="text-gray-400 hover:text-gray-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 border-b border-gray-200 bg-gray-50">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void searchInquiries(inquirySearch);
                }}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  value={inquirySearch}
                  onChange={(e) => setInquirySearch(e.target.value)}
                  placeholder="Search INQ-26-..., ACE ERP#, product name, or company..."
                  className="flex-1 px-3 py-1.5 text-xs border border-gray-300 rounded bg-white"
                />
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs font-medium bg-blue-600 text-white rounded hover:bg-blue-700"
                >
                  Search
                </button>
              </form>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-gray-100">
              {loadingInquiries ? (
                <div className="p-6 text-center text-xs text-gray-500">Searching inquiries...</div>
              ) : inquiryResults.length === 0 ? (
                <div className="p-6 text-center text-xs text-gray-500">No matching inquiries found.</div>
              ) : (
                inquiryResults.map((inq) => {
                  const isAlreadyLinked = alreadyLinkedIds.has(inq.id);
                  const isChecked = isAlreadyLinked || selectedInquiryIds.has(inq.id);
                  return (
                    <label
                      key={inq.id}
                      className={`flex items-start gap-3 px-4 py-2.5 cursor-pointer hover:bg-gray-50 ${
                        isAlreadyLinked ? 'bg-emerald-50/40' : ''
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        disabled={isAlreadyLinked}
                        onChange={() => {
                          setSelectedInquiryIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(inq.id)) next.delete(inq.id);
                            else next.add(inq.id);
                            return next;
                          });
                        }}
                        className="mt-1 rounded border-gray-300"
                      />
                      <div className="flex-1 min-w-0 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-gray-900">
                            {inq.inquiry_number}
                            {inq.ace_erp_no ? ` · ACE ${inq.ace_erp_no}` : ''}
                          </span>
                          <span className="text-[11px] text-gray-500">
                            {inq.inquiry_date || ''} {inq.status ? `· ${inq.status}` : ''}
                          </span>
                        </div>
                        <div className="text-gray-800 font-medium truncate">
                          {inq.product_name || '(No product)'}
                          {inq.quantity ? ` — ${inq.quantity}` : ''}
                          {inq.specification ? ` (${inq.specification})` : ''}
                        </div>
                        <div className="text-[11px] text-gray-500 flex items-center justify-between">
                          <span>{inq.company_name || 'Unknown customer'}</span>
                          {isAlreadyLinked && (
                            <span className="text-emerald-700 font-medium inline-flex items-center gap-0.5">
                              <ExternalLink className="w-3 h-3" /> Already linked
                            </span>
                          )}
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>

            <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-between">
              <span className="text-xs text-gray-600">
                {selectedInquiryIds.size} new inquiry(s) selected
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setLinkModalOpen(false)}
                  className="px-3 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={linkSaving || selectedInquiryIds.size === 0}
                  onClick={() => void handleConfirmLinkInquiries()}
                  className="px-4 py-1.5 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {linkSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                  Link Selected
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
