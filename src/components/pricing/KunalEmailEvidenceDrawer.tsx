import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { supabase } from '../../lib/supabase';
import { showToast } from '../ToastNotification';
import {
  calculateCanonicalPricing,
  isProductMatch,
  type UnifiedPricingRow,
} from '../../pages/PricingWorksheet';
import { type PricingConfig } from '../../services/pricingService';
import {
  evaluateProductMatchVerification,
  evaluateQuotationFreshness,
} from '../../utils/pricingVerificationHelpers';
import { getSignedUrlCached, openDocumentUrlSafely } from '../../utils/signedUrlCache';
import {
  X,
  Mail,
  FileText,
  Download,
  Eye,
  CheckCircle2,
  Save,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Paperclip,
  Check,
  Database,
  RefreshCw,
  PanelLeftClose,
  PanelLeftOpen,
  GripVertical,
} from 'lucide-react';

interface WorkspaceOfferDraft {
  id?: string;
  offered_make: string;
  source_price: string;
  source_currency: 'INR' | 'USD';
  freight_usd_per_kg: string;
  selling_price: string;
  is_selected: boolean;
  isAiOriginal: boolean;
  dirty: boolean;
  packing?: string;
  moq?: string;
  lead_time?: string;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  row: UnifiedPricingRow | null;
  allInquiries: Array<{
    id: string;
    inquiry_number: string;
    aceerp_no: string | null;
    company_name: string;
    product_name: string;
  }>;
  makeOptions: string[];
  pricingConfig?: PricingConfig;
  onAccept: (rowId: string) => void | Promise<void>;
  onSaveCorrection: (rowId: string, correction: {
    inquiryId?: string;
    productName?: string;
    offeredMake?: string;
    supplierName?: string;
    sourcePrice?: number | null;
    sourceCurrency?: 'INR' | 'USD';
    unit?: string;
    quotePrice?: number | null;
  }) => Promise<void>;
  onSaveOffers?: (
    rowId: string,
    payload: {
      inquiryId?: string | null;
      offers: Array<{
        id?: string;
        offered_make: string;
        source_price: number | null;
        source_currency: 'INR' | 'USD';
        selling_price: number | null;
        landed_cost_usd: number | null;
        suggested_quote_usd?: number | null;
        margin_pct?: number | null;
        is_selected: boolean;
      }>;
      freightUsdPerKg?: number;
      indiaMarginPct?: number;
      indonesiaMarginPct?: number;
    },
  ) => Promise<void>;
}

export interface GmailAttachment {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId?: string;
  storagePath?: string | null;
  storageBucket?: string;
  documentType?: string;
  matchStatus?: string;
}

export interface GmailThreadMessage {
  messageId: string;
  threadId: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date: string | null;
  snippet: string;
  body: string;
  bodyHtml?: string;
  bodyText?: string;
  attachments: GmailAttachment[];
  hasAttachments: boolean;
  labels?: string[];
}

function formatBytes(bytes: number, decimals = 1): string {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

function getInitials(fromStr = ''): string {
  const clean = fromStr.replace(/<.*>/, '').trim();
  if (!clean) return 'G';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function parsePositiveNumber(val: string): number | null {
  const n = parseFloat(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function renderSafeEmailContent(bodyText?: string | null, bodyHtml?: string | null) {
  const rawHtml = bodyHtml || '';
  const rawText = bodyText || '';
  const hasHtml = Boolean(rawHtml && /<[a-z][\s\S]*>/i.test(rawHtml)) || /<[a-z][\s\S]*>/i.test(rawText);
  const contentToRender = rawHtml || (hasHtml ? rawText : '');

  if (hasHtml && contentToRender) {
    const sanitized = DOMPurify.sanitize(contentToRender, {
      ADD_TAGS: [
        'style', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
        'div', 'span', 'p', 'b', 'strong', 'i', 'em', 'u',
        'br', 'hr', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3',
        'h4', 'h5', 'h6', 'font', 'blockquote', 'pre', 'code'
      ],
      ADD_ATTR: [
        'target', 'style', 'class', 'href', 'cellpadding', 'cellspacing',
        'border', 'align', 'valign', 'width', 'color', 'colspan', 'rowspan'
      ],
    });
    return (
      <div
        className="email-rendered-html text-xs text-gray-800 leading-relaxed font-sans max-h-[380px] overflow-y-auto overflow-x-auto p-2.5 bg-white rounded border border-gray-200 select-text [&_table]:border-collapse [&_table]:w-auto [&_table]:max-w-full [&_table]:my-2 [&_table]:text-[11px] [&_th]:border [&_th]:border-gray-300 [&_th]:p-1.5 [&_th]:bg-gray-50 [&_th]:font-semibold [&_td]:border [&_td]:border-gray-300 [&_td]:p-1.5"
        dangerouslySetInnerHTML={{ __html: sanitized }}
      />
    );
  }

  return (
    <div className="text-xs text-gray-800 leading-relaxed whitespace-pre-wrap font-sans select-text p-2.5 bg-white rounded border border-gray-200 max-h-[380px] overflow-y-auto">
      {rawText || rawHtml || 'No text content available in this message.'}
    </div>
  );
}

export function KunalEmailEvidenceDrawer({
  isOpen,
  onClose,
  row,
  allInquiries,
  makeOptions,
  pricingConfig,
  onAccept,
  onSaveCorrection,
  onSaveOffers,
}: Props) {
  // Single-screen split workspace controls
  const [emailPanelPct, setEmailPanelPct] = useState(35);
  const [emailCollapsed, setEmailCollapsed] = useState(false);
  const [mobilePane, setMobilePane] = useState<'pricing' | 'email'>('pricing');
  const [showRawBlocks, setShowRawBlocks] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const [isSaving, setIsSaving] = useState(false);
  const [extractionDirty, setExtractionDirty] = useState(false);
  const [manualFields, setManualFields] = useState<Record<string, boolean>>({});

  // Live Gmail thread state
  const [threadMessages, setThreadMessages] = useState<GmailThreadMessage[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [connectedEmail, setConnectedEmail] = useState<string | null>(null);
  const [expandedMsgIds, setExpandedMsgIds] = useState<Record<string, boolean>>({});
  const [drawerPreview, setDrawerPreview] = useState<{
    open: boolean;
    loading: boolean;
    error: string | null;
    filename: string;
    mimeType: string;
    url: string | null;
    isBlobUrl: boolean;
  }>({
    open: false,
    loading: false,
    error: null,
    filename: '',
    mimeType: 'application/pdf',
    url: null,
    isBlobUrl: false,
  });

  const closeDrawerPreview = () => {
    setDrawerPreview((prev) => {
      if (prev.isBlobUrl && prev.url) URL.revokeObjectURL(prev.url);
      return { open: false, loading: false, error: null, filename: '', mimeType: 'application/pdf', url: null, isBlobUrl: false };
    });
  };
  const [streamingAttachmentId, setStreamingAttachmentId] = useState<string | null>(null);

  // Editable AI extraction fields (strictly separate from Requested Make; no Supplier field)
  const [editInquiryId, setEditInquiryId] = useState('');
  const [editProductName, setEditProductName] = useState('');
  const [editOfferedMake, setEditOfferedMake] = useState('');
  const [editPrice, setEditPrice] = useState('');
  const [editCurrency, setEditCurrency] = useState<'INR' | 'USD'>('INR');
  const [editUnit, setEditUnit] = useState('KG');
  const [editQuotePrice, setEditQuotePrice] = useState('');

  // Side-by-side manufacturer offers comparison drafts
  const [offerDrafts, setOfferDrafts] = useState<WorkspaceOfferDraft[]>([]);
  const syncedRowKeyRef = useRef<string | null>(null);

  // Initialize edit state only when switching to a different row (never wipe unsaved edits on preview)
  useEffect(() => {
    if (!isOpen || !row) {
      syncedRowKeyRef.current = null;
      return;
    }
    const rowKey = `${row.id}:${row.inquiryId || ''}`;
    if (syncedRowKeyRef.current === rowKey) return;
    syncedRowKeyRef.current = rowKey;

    setEditInquiryId(row.inquiryId || '');
    setEditProductName(row.productName || '');
    setEditOfferedMake(row.offeredMake || '');
    setEditPrice(row.sourcePrice != null ? String(row.sourcePrice) : '');
    setEditCurrency(row.sourceCurrency || 'INR');
    setEditUnit(row.unit || 'KG');
    setEditQuotePrice(row.quotePrice != null ? String(row.quotePrice) : '');
    setExtractionDirty(false);
    setManualFields({});

    const opts = row.allPricingOptions || [];
    if (opts.length > 0) {
      setOfferDrafts(
        opts.map((opt, idx) => ({
          id: opt.id,
          offered_make: opt.offered_make || '',
          source_price: opt.source_price != null ? String(opt.source_price) : '',
          source_currency: opt.source_currency === 'USD' ? 'USD' : 'INR',
          freight_usd_per_kg: String(row.freightUsdPerKg ?? 0.08),
          selling_price: opt.selling_price != null ? String(opt.selling_price) : '',
          is_selected: Boolean(opt.is_selected || (opts.every(o => !o.is_selected) && idx === 0)),
          isAiOriginal: Boolean(String(opt.id || '').startsWith('ai-offer-') || row.isAiPrepared),
          dirty: false,
          packing: opt.packing || '',
          moq: opt.moq || '',
          lead_time: opt.lead_time || '',
        })),
      );
    } else {
      setOfferDrafts([
        {
          id: undefined,
          offered_make: row.offeredMake || '',
          source_price: row.sourcePrice != null ? String(row.sourcePrice) : '',
          source_currency: row.sourceCurrency || 'INR',
          freight_usd_per_kg: String(row.freightUsdPerKg ?? 0.08),
          selling_price: row.quotePrice != null ? String(row.quotePrice) : '',
          is_selected: true,
          isAiOriginal: Boolean(row.isAiPrepared),
          dirty: false,
          packing: row.packing || '',
          moq: row.moq || '',
          lead_time: row.leadTime || '',
        },
      ]);
    }
  }, [isOpen, row]);

  // Drag-resize handler for the 35%/65% split divider
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current || !splitContainerRef.current) return;
      const rect = splitContainerRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((e.clientX - rect.left) / rect.width) * 100;
      setEmailPanelPct(Math.max(22, Math.min(55, Math.round(pct))));
    };
    const onUp = () => {
      draggingRef.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  // Keyboard Escape closes preview first, then workspace
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (drawerPreview.open) closeDrawerPreview();
        else onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, drawerPreview.open, onClose]);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    draggingRef.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  // Fetch full Gmail thread from edge function
  const fetchThread = async (tId?: string | null, mId?: string | null) => {
    if (!tId && !mId) return;
    setLoadingThread(true);
    setThreadError(null);
    try {
      const { data, error } = await supabase.functions.invoke('gmail-inbox-message', {
        body: {
          threadId: tId || undefined,
          messageId: mId || undefined,
          includeThread: true,
        },
      });

      if (error) throw new Error(error.message || 'Failed to fetch thread from Gmail connection');
      if (!data?.success) throw new Error(data?.error || data?.code || 'Thread could not be retrieved from connected Gmail accounts');

      const msgs = (data.thread_messages || []) as GmailThreadMessage[];
      setThreadMessages(msgs);
      setConnectedEmail(data.emailAddress || null);

      const initialExpanded: Record<string, boolean> = {};
      const targetMsgId = mId || (msgs.length > 0 ? msgs[msgs.length - 1].messageId : null);
      msgs.forEach((m, idx) => {
        if (m.messageId === targetMsgId || idx === msgs.length - 1 || msgs.length <= 2) {
          initialExpanded[m.messageId] = true;
        }
      });
      setExpandedMsgIds(initialExpanded);
    } catch (err: any) {
      console.error('[KunalEmailEvidenceDrawer] Error loading thread:', err);
      setThreadError(err.message || 'Failed to retrieve complete Gmail thread from connected account.');
    } finally {
      setLoadingThread(false);
    }
  };

  useEffect(() => {
    if (isOpen && row?.evidence?.hasRealGmail) {
      const tId = row.evidence.threadId;
      const mId = row.evidence.messageId;
      if (tId || mId) {
        fetchThread(tId, mId);
      } else {
        setThreadMessages([]);
        setThreadError('No Gmail thread or message ID associated with this review.');
      }
    } else {
      setThreadMessages([]);
      setThreadError(null);
      setConnectedEmail(null);
      setExpandedMsgIds({});
    }
  }, [isOpen, row?.id, row?.evidence?.hasRealGmail, row?.evidence?.threadId, row?.evidence?.messageId]);

  const toggleMessage = (msgId: string) => {
    setExpandedMsgIds(prev => ({ ...prev, [msgId]: !prev[msgId] }));
  };

  const handleExpandAll = () => {
    const allExp: Record<string, boolean> = {};
    threadMessages.forEach(m => { allExp[m.messageId] = true; });
    setExpandedMsgIds(allExp);
  };

  const handleCollapseAll = () => {
    const targetMsgId = row?.evidence?.messageId;
    const collapsed: Record<string, boolean> = {};
    if (targetMsgId) collapsed[targetMsgId] = true;
    setExpandedMsgIds(collapsed);
  };

  const handleOpenDocument = async (storagePath?: string, filename?: string, isDownload = false) => {
    if (!storagePath) {
      showToast({
        type: 'warning',
        title: 'File Missing',
        message: 'No file storage path recorded for this document.',
      });
      return;
    }
    if (!isDownload) {
      setDrawerPreview((prev) => {
        if (prev.isBlobUrl && prev.url) URL.revokeObjectURL(prev.url);
        return {
          open: true,
          loading: true,
          error: null,
          filename: filename || storagePath.split('/').pop() || 'Document',
          mimeType: /\.png|\.jpe?g|\.webp|\.gif/i.test(filename || storagePath) ? 'image/*' : 'application/pdf',
          url: null,
          isBlobUrl: false,
        };
      });
    }
    try {
      const url = await getSignedUrlCached('crm-documents', storagePath, 600, {
        download: isDownload ? filename : undefined,
      });
      if (url) {
        if (isDownload) {
          openDocumentUrlSafely(url);
        } else {
          setDrawerPreview((prev) => ({ ...prev, loading: false, url, isBlobUrl: false }));
        }
      } else if (!isDownload) {
        setDrawerPreview((prev) => ({ ...prev, loading: false, error: 'Could not generate signed document URL.' }));
      } else {
        showToast({ type: 'error', title: 'Open Failed', message: 'Could not generate signed document URL.' });
      }
    } catch (err: any) {
      if (!isDownload) {
        setDrawerPreview((prev) => ({ ...prev, loading: false, error: err.message || 'Could not open document' }));
      } else {
        showToast({ type: 'error', title: 'Document Error', message: err.message || 'Could not open document' });
      }
    }
  };

  const handleStreamGmailAttachment = async (
    messageId: string,
    attachmentId: string,
    filename: string,
    mimeType?: string,
    isDownload = false
  ) => {
    setStreamingAttachmentId(`${messageId}-${attachmentId}`);
    if (!isDownload) {
      setDrawerPreview((prev) => {
        if (prev.isBlobUrl && prev.url) URL.revokeObjectURL(prev.url);
        return {
          open: true,
          loading: true,
          error: null,
          filename,
          mimeType: mimeType || 'application/pdf',
          url: null,
          isBlobUrl: false,
        };
      });
    }
    try {
      const { data, error } = await supabase.functions.invoke('gmail-attachment-view', {
        body: {
          messageId,
          attachmentId,
          filename,
          mimeType,
          disposition: isDownload ? 'attachment' : 'inline',
        },
      });
      if (error) throw new Error(error.message || 'Could not fetch attachment bytes from Gmail');

      const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType || 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      if (isDownload) {
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      } else {
        setDrawerPreview((prev) => ({ ...prev, loading: false, url: blobUrl, isBlobUrl: true }));
      }
    } catch (err: any) {
      if (!isDownload) {
        setDrawerPreview((prev) => ({ ...prev, loading: false, error: err.message || 'Failed to load attachment preview' }));
      } else {
        showToast({ type: 'error', title: 'Attachment Retrieval Failed', message: err.message || 'Failed to download attachment' });
      }
    } finally {
      setStreamingAttachmentId(null);
    }
  };

  // Immediate live canonical recalculation for every offer row in the comparison table
  const computedOffers = useMemo(() => {
    if (!row) return [];
    return offerDrafts.map((off) => {
      const srcPrice = parsePositiveNumber(off.source_price);
      const freight = parseFloat(off.freight_usd_per_kg);
      const validFreight = Number.isFinite(freight) && freight >= 0 ? freight : row.freightUsdPerKg;
      const sellingOverride = parsePositiveNumber(off.selling_price);

      const calc = pricingConfig
        ? calculateCanonicalPricing(srcPrice, off.source_currency, row.quantity, pricingConfig, {
            containerType: row.containerType,
            packingType: row.packingType,
            effectiveInrRate: row.effectiveInrRate,
            indiaMarginPct: row.indiaMarginPct,
            freightUsdPerKg: validFreight,
            dutyPct: row.dutyPct,
            insurancePct: row.insurancePct,
            clearanceUsd: row.clearanceUsd,
            indonesiaMarginPct: row.indonesiaMarginPct,
            quotePriceOverride: sellingOverride,
          })
        : {
            purchasePriceUsdPerKg: null,
            landedCostUsd: row.landedCostUsd,
            suggestedQuoteUsd: row.suggestedQuoteUsd,
            quotePrice: sellingOverride,
            totalQuoteAmount: null,
            calcBreakdown: null,
          };

      const landed = calc.landedCostUsd;
      const selling = sellingOverride ?? calc.suggestedQuoteUsd;
      const marginPct =
        landed != null && landed > 0 && selling != null && selling > 0
          ? ((selling - landed) / landed) * 100
          : null;

      return {
        ...off,
        srcPrice,
        validFreight,
        landedCostUsd: landed,
        suggestedQuoteUsd: calc.suggestedQuoteUsd,
        effectiveSellingPrice: sellingOverride,
        marginPct,
      };
    });
  }, [offerDrafts, pricingConfig, row]);

  if (!isOpen || !row) return null;

  const evidence = row.evidence;
  const hasRealGmail = Boolean(evidence?.hasRealGmail && (evidence?.messageId || evidence?.threadId));
  const hasDirtyOffers = offerDrafts.some(o => o.dirty);
  const hasUnsavedChanges = extractionDirty || hasDirtyOffers;

  const updateExtractionField = (field: string, setter: (v: any) => void, val: any) => {
    setter(val);
    setExtractionDirty(true);
    setManualFields(prev => ({ ...prev, [field]: true }));
  };

  // Keep selected offer and top extraction inputs synchronized
  const updateOfferDraft = (idx: number, patch: Partial<WorkspaceOfferDraft>) => {
    setOfferDrafts(prev => {
      const next = prev.map((o, i) => {
        if (patch.is_selected === true) {
          if (i === idx) return { ...o, ...patch, is_selected: true, dirty: true };
          return { ...o, is_selected: false, dirty: o.is_selected ? true : o.dirty };
        }
        return i === idx ? { ...o, ...patch, dirty: true } : o;
      });
      const updated = next[idx];
      if (updated && (updated.is_selected || patch.is_selected)) {
        if (patch.offered_make !== undefined) {
          setEditOfferedMake(patch.offered_make);
          setManualFields(m => ({ ...m, offeredMake: true }));
        }
        if (patch.source_price !== undefined) {
          setEditPrice(patch.source_price);
          setManualFields(m => ({ ...m, sourcePrice: true }));
        }
        if (patch.source_currency !== undefined) {
          setEditCurrency(patch.source_currency);
          setManualFields(m => ({ ...m, sourceCurrency: true }));
        }
        if (patch.selling_price !== undefined) {
          setEditQuotePrice(patch.selling_price);
          setManualFields(m => ({ ...m, quotePrice: true }));
        }
        setExtractionDirty(true);
      }
      return next;
    });
  };

  const handleSaveAll = async (closeAfterApprove = false) => {
    setIsSaving(true);
    try {
      const validPrice = parsePositiveNumber(editPrice);
      const validQuotePrice = parsePositiveNumber(editQuotePrice);

      // Persist extraction correction (Offered Make only — Requested Make untouched)
      if (extractionDirty || closeAfterApprove) {
        await onSaveCorrection(row.id, {
          inquiryId: editInquiryId || undefined,
          productName: editProductName || undefined,
          offeredMake: editOfferedMake,
          sourcePrice: validPrice,
          sourceCurrency: editCurrency,
          unit: editUnit,
          quotePrice: validQuotePrice,
        });
      }

      // Persist any edited manufacturer offers independently (preserving COA links)
      if (onSaveOffers && hasDirtyOffers) {
        const selectedOffer = computedOffers.find(o => o.is_selected) || computedOffers[0];
        await onSaveOffers(row.id, {
          inquiryId: editInquiryId || row.inquiryId,
          freightUsdPerKg: selectedOffer?.validFreight,
          offers: computedOffers.map(o => ({
            id: o.id,
            offered_make: o.offered_make,
            source_price: o.srcPrice,
            source_currency: o.source_currency,
            selling_price: o.effectiveSellingPrice,
            landed_cost_usd: o.landedCostUsd,
            suggested_quote_usd: o.suggestedQuoteUsd,
            margin_pct: o.marginPct != null ? Number(o.marginPct.toFixed(2)) : null,
            is_selected: o.is_selected,
          })),
        });
      }

      setExtractionDirty(false);
      setOfferDrafts(prev => prev.map(o => ({ ...o, dirty: false })));

      if (closeAfterApprove) {
        await onAccept(row.id);
        onClose();
      } else {
        showToast({ type: 'success', title: 'Saved', message: 'Pricing & Offered Make updated successfully.' });
      }
    } catch (err: any) {
      showToast({ type: 'error', title: 'Save Failed', message: err.message || 'Could not save changes' });
    } finally {
      setIsSaving(false);
    }
  };

  const getOriginBadge = (fieldKey: string, isAiSource: boolean) => {
    const isManual = Boolean(manualFields[fieldKey]);
    if (isManual) {
      return (
        <span className="text-[9px] font-semibold px-1 py-0.2 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
          Manual
        </span>
      );
    }
    if (isAiSource) {
      return (
        <span className="text-[9px] font-semibold px-1 py-0.2 rounded bg-indigo-100 text-indigo-800 border border-indigo-200">
          AI
        </span>
      );
    }
    return (
      <span className="text-[9px] font-semibold px-1 py-0.2 rounded bg-gray-100 text-gray-600">
        CRM
      </span>
    );
  };

  const getDocsForOffer = (offerId?: string, offerMake?: string) => {
    const allDocs = row.documents || [];
    if (offerId && !String(offerId).startsWith('ai-offer-')) {
      const exact = allDocs.filter(d => d.pricingOptionId === offerId);
      if (exact.length > 0) return exact;
    }
    if (offerMake) {
      const norm = offerMake.trim().toLowerCase();
      if (norm) {
        const byMake = allDocs.filter(d => (d.make || '').trim().toLowerCase() === norm);
        if (byMake.length > 0) return byMake;
      }
    }
    return offerDrafts.length === 1 ? allDocs : [];
  };

  const statusBadgeClass =
    row.status === 'Completed'
      ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
      : row.status === 'Needs Review'
        ? 'bg-amber-100 text-amber-800 border-amber-200'
        : 'bg-slate-100 text-slate-700 border-slate-200';

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-white overflow-hidden">
      {/* ================================================================ */}
      {/* COMPACT SINGLE-SCREEN HEADER                                     */}
      {/* ================================================================ */}
      <header className="shrink-0 border-b border-gray-200 bg-gray-50 px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <div className={`p-1 rounded ${hasRealGmail ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-800'}`}>
            {hasRealGmail ? <Mail className="w-3.5 h-3.5" /> : <Database className="w-3.5 h-3.5" />}
          </div>
          <span className="text-[12px] font-bold text-gray-900 truncate max-w-[200px]" title={row.customerName}>
            {row.customerName}
          </span>
          <span className="text-[11px] font-mono font-semibold text-blue-700 bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded">
            {row.inquiryNumber}
          </span>
          {row.aceerpNo && row.aceerpNo !== '-' && (
            <span className="text-[10px] font-mono text-gray-600 bg-white border border-gray-200 px-1.5 py-0.5 rounded">
              ACE: {row.aceerpNo}
            </span>
          )}
          <span className="text-[12px] font-semibold text-gray-900 truncate max-w-[220px]" title={row.productName}>
            {row.productName}
          </span>
          <span className="text-[11px] text-gray-600 bg-white border border-gray-200 px-1.5 py-0.5 rounded">
            Qty: <strong className="text-gray-900">{row.quantity || '—'}</strong>
          </span>
          <span className="text-[11px] text-gray-700 bg-slate-100 border border-slate-300 px-1.5 py-0.5 rounded">
            Req. Make: <strong className="text-gray-950">{row.requestedMake || 'Any'}</strong>
          </span>
          <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${statusBadgeClass}`}>
            {row.status}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Mobile Pane Switcher */}
          <div className="flex lg:hidden bg-gray-200 p-0.5 rounded text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => setMobilePane('pricing')}
              className={`px-2 py-0.5 rounded cursor-pointer ${mobilePane === 'pricing' ? 'bg-white text-gray-900 shadow-2xs' : 'text-gray-600'}`}
            >
              Pricing
            </button>
            <button
              type="button"
              onClick={() => setMobilePane('email')}
              className={`px-2 py-0.5 rounded cursor-pointer ${mobilePane === 'email' ? 'bg-white text-gray-900 shadow-2xs' : 'text-gray-600'}`}
            >
              Email ({threadMessages.length || (hasRealGmail ? 1 : 0)})
            </button>
          </div>

          {/* Desktop Collapse / Expand Email Panel */}
          <button
            type="button"
            onClick={() => setEmailCollapsed(v => !v)}
            className="hidden lg:inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-gray-700 bg-white border border-gray-300 rounded hover:bg-gray-100 cursor-pointer"
            title={emailCollapsed ? 'Show email panel' : 'Collapse email panel to maximize pricing workspace'}
          >
            {emailCollapsed ? <PanelLeftOpen className="w-3.5 h-3.5" /> : <PanelLeftClose className="w-3.5 h-3.5" />}
            <span>{emailCollapsed ? 'Show Email' : 'Hide Email'}</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="p-1 text-gray-500 hover:text-gray-800 rounded hover:bg-gray-200 cursor-pointer"
            title="Close workspace (Esc)"
            aria-label="Close panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* ================================================================ */}
      {/* RESIZABLE 35% EMAIL / 65% PRICING SPLIT BODY                     */}
      {/* ================================================================ */}
      <div ref={splitContainerRef} className="flex-1 flex flex-col lg:flex-row min-h-0 overflow-hidden">
        {/* LEFT PANEL (35% default, collapsible, resizable) */}
        {!emailCollapsed && (
          <aside
            style={{ width: undefined }}
            className={`${mobilePane === 'email' ? 'flex' : 'hidden'} lg:flex flex-col min-h-0 border-r border-gray-200 bg-gray-50/70 overflow-hidden shrink-0 lg:shrink-0 w-full`}
            data-email-panel-width={emailPanelPct}
          >
            <style>{`@media (min-width: 1024px) { aside[data-email-panel-width="${emailPanelPct}"] { width: ${emailPanelPct}% !important; } }`}</style>

            <div className="shrink-0 px-3 py-2 border-b border-gray-200 bg-white flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-bold text-gray-900 uppercase tracking-wide text-[11px]">
                  {hasRealGmail ? `Source Email (${threadMessages.length || 1})` : 'CRM Source'}
                </span>
                {hasRealGmail ? (
                  <span className="text-[10px] bg-green-100 text-green-800 border border-green-200 px-1.5 py-0.2 rounded font-semibold">
                    Gmail
                  </span>
                ) : (
                  <span className="text-[10px] bg-amber-100 text-amber-900 border border-amber-300 px-1.5 py-0.2 rounded font-semibold">
                    No Email
                  </span>
                )}
              </div>

              {hasRealGmail && (
                <div className="flex items-center gap-1.5 text-[10px]">
                  {threadMessages.length > 1 && (
                    <>
                      <button type="button" onClick={handleExpandAll} className="text-blue-600 hover:underline cursor-pointer">Expand</button>
                      <span className="text-gray-300">|</span>
                      <button type="button" onClick={handleCollapseAll} className="text-blue-600 hover:underline cursor-pointer">Collapse</button>
                      <span className="text-gray-300">|</span>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => fetchThread(row.evidence?.threadId, row.evidence?.messageId)}
                    disabled={loadingThread}
                    className="text-gray-600 hover:text-gray-900 inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-2.5 h-2.5 ${loadingThread ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-2 text-[12px]">
              {hasRealGmail ? (
                <>
                  {loadingThread && threadMessages.length === 0 && (
                    <div className="p-6 flex flex-col items-center gap-2 text-gray-500 bg-white rounded border border-gray-200">
                      <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                      <span className="text-[11px]">Loading email thread...</span>
                    </div>
                  )}

                  {threadError && (
                    <div className="p-2.5 bg-red-50 border border-red-200 rounded text-[11px] space-y-1.5">
                      <div className="font-semibold text-red-900 flex items-center gap-1">
                        <AlertTriangle className="w-3.5 h-3.5 text-red-600" />
                        Gmail Retrieval Notice
                      </div>
                      <div className="text-red-700">{threadError}</div>
                      <button
                        type="button"
                        onClick={() => fetchThread(row.evidence?.threadId, row.evidence?.messageId)}
                        className="px-2 py-0.5 bg-red-600 text-white rounded text-[10px] font-medium cursor-pointer"
                      >
                        Retry
                      </button>
                    </div>
                  )}

                  {!loadingThread && threadMessages.length === 0 && !threadError && (row.evidence?.bodyText || row.evidence?.bodyHtml) && (
                    <div className="rounded border border-indigo-200 bg-white p-2.5 space-y-2">
                      <div className="text-[11px] text-gray-700 space-y-0.5 border-b border-gray-100 pb-1.5">
                        {row.evidence.subject && <div className="font-semibold text-gray-900">{row.evidence.subject}</div>}
                        {row.evidence.from && <div><strong>From:</strong> {row.evidence.from}</div>}
                        {row.evidence.date && <div className="text-[10px] text-gray-500">{new Date(row.evidence.date).toLocaleString()}</div>}
                      </div>
                      {renderSafeEmailContent(row.evidence.bodyText, row.evidence.bodyHtml)}
                    </div>
                  )}

                  {threadMessages.map((msg, idx) => {
                    const isTargetExtracted = msg.messageId === row.evidence?.messageId;
                    const isExpanded = Boolean(expandedMsgIds[msg.messageId]);
                    const hasAtts = msg.attachments && msg.attachments.length > 0;

                    return (
                      <div
                        key={msg.messageId || idx}
                        className={`rounded border overflow-hidden ${
                          isTargetExtracted ? 'border-indigo-400 bg-indigo-50/20' : 'border-gray-200 bg-white'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => toggleMessage(msg.messageId)}
                          className="w-full text-left p-2 flex items-center justify-between gap-2 hover:bg-gray-50 cursor-pointer"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className={`w-6 h-6 rounded-full flex items-center justify-center font-bold text-[10px] shrink-0 ${
                              isTargetExtracted ? 'bg-indigo-600 text-white' : 'bg-gray-200 text-gray-700'
                            }`}>
                              {getInitials(msg.from)}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1 flex-wrap">
                                <span className="font-semibold text-[11px] text-gray-900 truncate max-w-[180px]">
                                  {msg.from || 'Unknown Sender'}
                                </span>
                                {isTargetExtracted && (
                                  <span className="text-[9px] font-bold px-1 rounded bg-indigo-100 text-indigo-800">SOURCE</span>
                                )}
                                {hasAtts && (
                                  <span className="inline-flex items-center gap-0.5 text-[9px] font-semibold px-1 rounded bg-gray-100 text-gray-600">
                                    <Paperclip className="w-2.5 h-2.5" />{msg.attachments.length}
                                  </span>
                                )}
                              </div>
                              {!isExpanded && (
                                <div className="text-[10px] text-gray-500 truncate max-w-[240px]">
                                  {msg.snippet || msg.body?.slice(0, 80)}
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0 text-[10px] text-gray-400">
                            <span>{msg.date ? new Date(msg.date).toLocaleDateString([], { month: 'short', day: 'numeric' }) : ''}</span>
                            {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          </div>
                        </button>

                        {isExpanded && (
                          <div className="border-t border-gray-100 p-2 space-y-2 bg-white">
                            <div className="text-[10.5px] text-gray-600 bg-gray-50 rounded p-1.5 space-y-0.5 border border-gray-200/70">
                              <div className="truncate"><strong>From:</strong> {msg.from}</div>
                              {msg.to && <div className="truncate"><strong>To:</strong> {msg.to}</div>}
                              {msg.cc && <div className="truncate"><strong>CC:</strong> {msg.cc}</div>}
                              <div><strong>Subject:</strong> {msg.subject}</div>
                              {connectedEmail && <div className="text-[9.5px] text-gray-400">Mailbox: {connectedEmail}</div>}
                            </div>
                            {renderSafeEmailContent(msg.bodyText || msg.body, msg.bodyHtml)}

                            {hasAtts && (
                              <div className="space-y-1 pt-0.5">
                                <div className="text-[10px] font-bold text-gray-600 uppercase flex items-center gap-1">
                                  <Paperclip className="w-3 h-3" /> Attachments ({msg.attachments.length})
                                </div>
                                {msg.attachments.map((att, aIdx) => {
                                  const isBusy = streamingAttachmentId === `${msg.messageId}-${att.attachmentId}`;
                                  return (
                                    <div key={att.attachmentId || aIdx} className="bg-gray-50 border border-gray-200 rounded px-2 py-1 flex items-center justify-between gap-2">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <FileText className="w-3 h-3 text-blue-600 shrink-0" />
                                        <span className="text-[11px] font-medium text-gray-800 truncate" title={att.filename}>{att.filename}</span>
                                        {att.size > 0 && <span className="text-[9px] text-gray-400 font-mono">({formatBytes(att.size)})</span>}
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        <button
                                          type="button"
                                          disabled={isBusy || (!att.storagePath && !att.attachmentId)}
                                          onClick={() => att.storagePath
                                            ? handleOpenDocument(att.storagePath, att.filename, false)
                                            : att.attachmentId && handleStreamGmailAttachment(msg.messageId, att.attachmentId, att.filename, att.mimeType, false)}
                                          className="px-1.5 py-0.5 bg-white border border-gray-300 hover:bg-gray-100 rounded text-[10px] inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-40"
                                        >
                                          <Eye className="w-2.5 h-2.5" /> Preview
                                        </button>
                                        <button
                                          type="button"
                                          disabled={isBusy || (!att.storagePath && !att.attachmentId)}
                                          onClick={() => att.storagePath
                                            ? handleOpenDocument(att.storagePath, att.filename, true)
                                            : att.attachmentId && handleStreamGmailAttachment(msg.messageId, att.attachmentId, att.filename, att.mimeType, true)}
                                          className="px-1.5 py-0.5 bg-white border border-gray-300 hover:bg-gray-100 rounded text-[10px] inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-40"
                                        >
                                          <Download className="w-2.5 h-2.5" />
                                        </button>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              ) : (
                <div className="space-y-2.5">
                  <div className="bg-amber-50/70 border border-amber-200 rounded p-2.5 text-[11px] space-y-1.5">
                    <div className="font-semibold text-amber-950 flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-700" />
                      CRM Source — No Gmail Message Linked
                    </div>
                    <div className="bg-white border border-amber-200 rounded p-2 space-y-1 text-[11px] text-gray-800">
                      <div><strong>Inquiry:</strong> {row.inquiryNumber}</div>
                      <div><strong>Customer:</strong> {row.customerName}</div>
                      <div><strong>Product:</strong> {row.productName}</div>
                      <div><strong>Requested Make:</strong> {row.requestedMake || '—'}</div>
                      <div><strong>Offered Make:</strong> {row.offeredMake || 'Make not provided'}</div>
                      {row.remarks && <div><strong>Remarks:</strong> {row.remarks}</div>}
                    </div>
                  </div>
                </div>
              )}

              {/* Always-visible Inquiry Documents / Attachments Section */}
              <div className="pt-1 border-t border-gray-200 space-y-1.5">
                <div className="text-[10px] font-bold text-gray-600 uppercase flex items-center gap-1">
                  <FileText className="w-3 h-3 text-blue-600" />
                  <span>Documents & COAs ({row.documents.length})</span>
                </div>
                {row.documents.length === 0 ? (
                  <div className="text-[11px] text-gray-400 italic px-1">No documents attached.</div>
                ) : (
                  row.documents.map((doc, idx) => (
                    <div key={doc.id || idx} className="bg-white border border-gray-200 rounded px-2 py-1 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[9px] font-bold bg-blue-50 text-blue-700 border border-blue-200 px-1 rounded shrink-0">
                          {doc.documentType}
                        </span>
                        <span className="text-[11px] text-gray-800 truncate" title={doc.filename}>{doc.filename}</span>
                        {doc.make && <span className="text-[9px] text-gray-500 truncate">({doc.make})</span>}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleOpenDocument(doc.storagePath, doc.filename, false)}
                          disabled={!doc.storagePath}
                          className="px-1.5 py-0.5 bg-gray-100 hover:bg-gray-200 rounded text-[10px] inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-40"
                        >
                          <Eye className="w-2.5 h-2.5" /> View
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenDocument(doc.storagePath, doc.filename, true)}
                          disabled={!doc.storagePath}
                          className="px-1.5 py-0.5 bg-gray-100 hover:bg-gray-200 rounded text-[10px] inline-flex items-center cursor-pointer disabled:opacity-40"
                        >
                          <Download className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </aside>
        )}

        {/* VERTICAL DRAG RESIZER (Desktop only) */}
        {!emailCollapsed && (
          <div
            onMouseDown={startResize}
            onDoubleClick={() => setEmailPanelPct(35)}
            className="hidden lg:flex w-1.5 bg-gray-100 hover:bg-blue-200 border-r border-gray-200 cursor-col-resize items-center justify-center shrink-0 transition-colors"
            title="Drag to resize email panel (double-click to reset to 35%)"
          >
            <GripVertical className="w-3 h-3 text-gray-400" />
          </div>
        )}

        {/* RIGHT PANEL (65% default, expands to 100% when email panel collapsed) */}
        <main className={`${mobilePane === 'pricing' ? 'flex' : 'hidden'} lg:flex flex-1 flex-col min-w-0 min-h-0 overflow-y-auto p-3 space-y-3 bg-white`}>
          {/* Concise Action / Alt-Make Banner */}
          {(row.status === 'Needs Review' || row.alternativeMakeDetected) && (
            <div className="bg-amber-50 border border-amber-200 rounded px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] flex-wrap">
              <div className="flex items-center gap-1.5 text-amber-900 min-w-0">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span className="font-semibold">
                  {row.alternativeMakeDetected
                    ? `Alternative Make: Req. ${row.requestedMake || 'Any'} vs Offered ${editOfferedMake || 'Make not provided'}`
                    : (row.actionReason || 'Review extracted values against source email.')}
                </span>
              </div>
              {evidence?.from && (
                <span className="text-[10px] text-amber-800 truncate max-w-[260px]" title={evidence.from}>
                  Sender (evidence): <strong>{evidence.from}</strong>
                </span>
              )}
            </div>
          )}

          {/* SECTION 1: Editable AI Extraction Summary (NO Supplier Field!) */}
          <section className="border border-gray-200 rounded-md overflow-hidden">
            <div className="px-3 py-1.5 bg-slate-50 border-b border-gray-200 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
                <span className="text-[11px] font-bold uppercase tracking-wide text-gray-800">
                  Editable AI Extraction
                </span>
              </div>
              <div className="flex items-center gap-2 text-[10px] text-gray-500">
                <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-indigo-500" /> AI</span>
                <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-emerald-500" /> Manual</span>
              </div>
            </div>

            <div className="p-2.5 grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-6 gap-2 text-[12px]">
              <div className="col-span-2">
                <div className="flex items-center justify-between mb-0.5">
                  <label className="text-[10px] font-semibold text-gray-500 uppercase">Link to Inquiry</label>
                </div>
                <select
                  value={editInquiryId}
                  onChange={e => updateExtractionField('inquiryId', setEditInquiryId, e.target.value)}
                  className="w-full h-7 px-2 text-[12px] border border-gray-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                >
                  <option value="">Select Inquiry</option>
                  {allInquiries.map(i => (
                    <option key={i.id} value={i.id}>
                      {i.inquiry_number}{i.aceerp_no ? ` (${i.aceerp_no})` : ''} — {i.product_name.slice(0, 26)}
                    </option>
                  ))}
                </select>
              </div>

              <div className="col-span-2">
                <div className="flex items-center justify-between mb-0.5">
                  <label className="text-[10px] font-semibold text-gray-500 uppercase">Product</label>
                  {getOriginBadge('productName', row.isAiPrepared)}
                </div>
                <input
                  value={editProductName}
                  onChange={e => updateExtractionField('productName', setEditProductName, e.target.value)}
                  className="w-full h-7 px-2 text-[12px] border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>

              <div className="col-span-2">
                <div className="flex items-center justify-between mb-0.5">
                  <label className="text-[10px] font-semibold text-gray-500 uppercase">Offered Make</label>
                  {getOriginBadge('offeredMake', row.isAiPrepared)}
                </div>
                <input
                  list="make-drawer-options"
                  value={editOfferedMake}
                  onChange={e => updateExtractionField('offeredMake', setEditOfferedMake, e.target.value)}
                  placeholder="Make not provided"
                  className="w-full h-7 px-2 text-[12px] font-medium border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <datalist id="make-drawer-options">
                  {makeOptions.map(m => <option key={m} value={m} />)}
                </datalist>
              </div>

              <div>
                <div className="flex items-center justify-between mb-0.5">
                  <label className="text-[10px] font-semibold text-gray-500 uppercase">Source Rate</label>
                  {getOriginBadge('sourcePrice', row.isAiPrepared)}
                </div>
                <input
                  type="text"
                  inputMode="decimal"
                  value={editPrice}
                  onChange={e => updateExtractionField('sourcePrice', setEditPrice, e.target.value)}
                  placeholder="0.00"
                  className="w-full h-7 px-2 text-[12px] font-mono border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>

              <div>
                <label className="block text-[10px] font-semibold text-gray-500 uppercase mb-0.5">Currency</label>
                <select
                  value={editCurrency}
                  onChange={e => updateExtractionField('sourceCurrency', setEditCurrency, e.target.value as 'INR' | 'USD')}
                  className="w-full h-7 px-1.5 text-[12px] border border-gray-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                >
                  <option value="INR">INR</option>
                  <option value="USD">USD</option>
                </select>
              </div>

              <div>
                <label className="block text-[10px] font-semibold text-gray-500 uppercase mb-0.5">Unit</label>
                <select
                  value={editUnit}
                  onChange={e => updateExtractionField('unit', setEditUnit, e.target.value)}
                  className="w-full h-7 px-1.5 text-[12px] border border-gray-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                >
                  <option value="KG">KG</option>
                  <option value="MT">MT</option>
                </select>
              </div>

              <div className="col-span-2 sm:col-span-3">
                <div className="flex items-center justify-between mb-0.5">
                  <label className="text-[10px] font-semibold text-gray-500 uppercase">Selling / Quote Price ($/kg)</label>
                  {row.suggestedQuoteUsd != null && (
                    <button
                      type="button"
                      onClick={() => updateExtractionField('quotePrice', setEditQuotePrice, row.suggestedQuoteUsd!.toFixed(2))}
                      className="text-[10px] text-blue-700 hover:underline font-semibold cursor-pointer"
                    >
                      Use Suggested (${row.suggestedQuoteUsd.toFixed(2)})
                    </button>
                  )}
                </div>
                <input
                  type="text"
                  inputMode="decimal"
                  value={editQuotePrice}
                  onChange={e => updateExtractionField('quotePrice', setEditQuotePrice, e.target.value)}
                  placeholder="Approved customer quote ($/kg)"
                  className="w-full h-7 px-2 text-[12px] font-mono border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
              </div>
            </div>
          </section>

          {/* SECTION 2: Side-by-Side Manufacturer Offers Comparison Table */}
          <section className="border border-gray-200 rounded-md overflow-hidden">
            <div className="px-3 py-1.5 bg-slate-50 border-b border-gray-200 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wide text-gray-800">
                  Manufacturer Offers Comparison ({computedOffers.length})
                </span>
                <span className="text-[10px] text-gray-500">
                  Req. Make: <strong className="text-gray-800">{row.requestedMake || 'Any'}</strong> (locked)
                </span>
              </div>
              <span className="text-[10px] text-gray-500">
                Inline edits recalculate landed cost &amp; margin instantly
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-gray-50 border-b border-gray-200 text-[9.5px] uppercase tracking-wide text-gray-600">
                  <tr>
                    <th className="py-1.5 px-1 text-center w-7">Sel</th>
                    <th className="py-1.5 px-1.5 min-w-[130px]">Offered Make</th>
                    <th className="py-1.5 px-1 w-16 text-right">Source</th>
                    <th className="py-1.5 px-1 w-14 text-center">Curr</th>
                    <th className="py-1.5 px-1 w-16 text-right">Qty</th>
                    <th className="py-1.5 px-1 w-16 text-right">Freight</th>
                    <th className="py-1.5 px-1.5 w-16 text-right bg-blue-50/50 text-blue-950">Landed</th>
                    <th className="py-1.5 px-1 w-12 text-right">Margin</th>
                    <th className="py-1.5 px-1.5 w-16 text-right bg-emerald-50/50 text-emerald-950">Selling</th>
                    <th className="py-1.5 px-1 w-12 text-center">Origin</th>
                    <th className="py-1.5 px-1.5 w-16">COA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {computedOffers.map((off, idx) => {
                    const docs = getDocsForOffer(off.id, off.offered_make);
                    const isAlt =
                      Boolean(row.requestedMake) &&
                      Boolean(off.offered_make) &&
                      off.offered_make.trim().toLowerCase() !== row.requestedMake.trim().toLowerCase();

                    return (
                      <tr
                        key={off.id || `draft-${idx}`}
                        className={off.is_selected ? 'bg-blue-50/30' : 'hover:bg-gray-50/70'}
                      >
                        <td className="py-1 px-1 text-center">
                          <input
                            type="radio"
                            name="selected-offer"
                            checked={off.is_selected}
                            onChange={() => updateOfferDraft(idx, { is_selected: true })}
                            className="cursor-pointer accent-blue-600"
                            aria-label={`Select offer ${off.offered_make || idx + 1}`}
                          />
                        </td>
                        <td className="py-1 px-1.5">
                          <div className="flex items-center gap-1">
                            <input
                              list="make-drawer-options"
                              value={off.offered_make}
                              onChange={e => updateOfferDraft(idx, { offered_make: e.target.value })}
                              placeholder="Make not provided"
                              className="w-full min-w-[105px] h-6 px-1.5 text-[11px] font-medium border border-gray-200 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                            />
                            {isAlt && (
                              <span className="text-[8.5px] font-bold px-1 rounded bg-purple-100 text-purple-700 shrink-0" title="Different from Requested Make">
                                ALT
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-1 px-1 text-right">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={off.source_price}
                            onChange={e => updateOfferDraft(idx, { source_price: e.target.value })}
                            placeholder="0.00"
                            className="w-14 h-6 px-1 text-right text-[11px] font-mono border border-gray-200 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                          />
                        </td>
                        <td className="py-1 px-1 text-center">
                          <select
                            value={off.source_currency}
                            onChange={e => updateOfferDraft(idx, { source_currency: e.target.value as 'INR' | 'USD' })}
                            className="h-6 px-0.5 text-[10.5px] border border-gray-200 rounded bg-white"
                          >
                            <option value="INR">INR</option>
                            <option value="USD">USD</option>
                          </select>
                        </td>
                        <td className="py-1 px-1 text-right text-[10.5px] text-gray-600 whitespace-nowrap">
                          {row.quantity || '—'}
                        </td>
                        <td className="py-1 px-1 text-right">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={off.freight_usd_per_kg}
                            onChange={e => updateOfferDraft(idx, { freight_usd_per_kg: e.target.value })}
                            className="w-12 h-6 px-1 text-right text-[10.5px] font-mono border border-gray-200 rounded bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                          />
                        </td>
                        <td className="py-1 px-1.5 text-right font-mono font-semibold text-blue-950 bg-blue-50/30 whitespace-nowrap">
                          {off.landedCostUsd != null ? `$${off.landedCostUsd.toFixed(2)}` : '—'}
                        </td>
                        <td className="py-1 px-1 text-right font-mono text-[10.5px] text-gray-700 whitespace-nowrap">
                          {off.marginPct != null ? `${off.marginPct.toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-1 px-1 text-right bg-emerald-50/30">
                          <input
                            type="text"
                            inputMode="decimal"
                            value={off.selling_price}
                            onChange={e => updateOfferDraft(idx, { selling_price: e.target.value })}
                            placeholder={off.suggestedQuoteUsd != null ? off.suggestedQuoteUsd.toFixed(2) : '0.00'}
                            className="w-14 h-6 px-1 text-right text-[11px] font-mono border border-emerald-300 rounded bg-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
                          />
                        </td>
                        <td className="py-1 px-1 text-center">
                          {off.dirty ? (
                            <span className="text-[9px] font-semibold px-1 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                              Manual
                            </span>
                          ) : off.isAiOriginal ? (
                            <span className="text-[9px] font-semibold px-1 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-200">
                              AI
                            </span>
                          ) : (
                            <span className="text-[9px] font-semibold px-1 py-0.5 rounded bg-gray-100 text-gray-600">
                              Saved
                            </span>
                          )}
                        </td>
                        <td className="py-1 px-1.5">
                          {docs.length === 0 ? (
                            <span className="text-[10px] text-gray-400">None</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {docs.map((doc, dIdx) => (
                                <button
                                  key={doc.id || dIdx}
                                  type="button"
                                  onClick={() => handleOpenDocument(doc.storagePath, doc.filename, false)}
                                  disabled={!doc.storagePath}
                                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-medium bg-blue-50 text-blue-700 border border-blue-200 rounded hover:bg-blue-100 cursor-pointer disabled:opacity-40"
                                  title={`Preview ${doc.filename} without losing unsaved changes`}
                                >
                                  <Eye className="w-2.5 h-2.5" />
                                  <span>{doc.documentType}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* SECTION 3: Collapsible Raw AI Extracted Blocks (Verification Audit) */}
          {row.rawExtractionRows && row.rawExtractionRows.length > 0 && (
            <section className="border border-gray-200 rounded-md overflow-hidden">
              <button
                type="button"
                onClick={() => setShowRawBlocks(v => !v)}
                className="w-full px-3 py-1.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-[11px] font-semibold text-gray-700 cursor-pointer"
              >
                <span>Raw AI Extracted Offer Blocks ({row.rawExtractionRows.length})</span>
                {showRawBlocks ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
              {showRawBlocks && (
                <div className="p-2 space-y-1.5 bg-white border-t border-gray-200">
                  {row.rawExtractionRows.map((offer: any, idx: number) => {
                    const isMatchedProduct = isProductMatch(row.productName, offer.product_name);
                    const verif = evaluateProductMatchVerification({
                      crmProductName: row.productName,
                      crmSpecification: row.crmSpecification || row.specification,
                      offerProductName: offer.product_name,
                      offerProductCode: offer.product_code || offer.item_code || offer.sku,
                      offerSpecification: offer.specification || offer.grade,
                      isLinkedInquiry: Boolean(row.inquiryId),
                      aiNeedsManualLink: row.needsManualLink,
                    });
                    const freshness =
                      row.inquiryReceivedDate && (row.evidence?.date || row.emailDate)
                        ? evaluateQuotationFreshness({
                            inquiryDate: row.inquiryReceivedDate,
                            supplierEmailDate: row.evidence?.date || row.emailDate,
                          })
                        : null;
                    return (
                      <div
                        key={idx}
                        className={`rounded border p-2 text-[11px] ${
                          isMatchedProduct ? 'border-emerald-200 bg-emerald-50/40' : 'border-gray-200 bg-gray-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="font-semibold text-gray-900">{offer.product_name || 'Unnamed Product'}</span>
                          <span className="font-mono font-bold text-gray-900">
                            {offer.source_price != null ? `${offer.source_currency || 'INR'} ${offer.source_price} / ${offer.unit || 'KG'}` : '—'}
                          </span>
                        </div>
                        <div className="text-[10px] text-gray-600 mt-0.5 flex items-center gap-3 flex-wrap">
                          <span>Offered Make: <strong className="text-gray-800">{offer.offered_make || offer.make || 'Make not provided'}</strong></span>
                          {offer.packing && <span>Pack: {offer.packing}</span>}
                          {verif.tier === 'possible_needs_review' && <span className="text-amber-800">{verif.reason}</span>}
                          {freshness?.isStale && <span className="text-amber-800">{freshness.warningText || 'Outdated quote'}</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </main>
      </div>

      {/* ================================================================ */}
      {/* STICKY BOTTOM ACTION BAR                                         */}
      {/* ================================================================ */}
      <footer className="shrink-0 border-t border-gray-200 bg-gray-50 px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 text-[11px]">
          {hasUnsavedChanges ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-200 font-semibold">
              Unsaved changes
            </span>
          ) : (
            <span className="text-gray-500">All changes saved</span>
          )}
          <span className="hidden sm:inline text-gray-400">|</span>
          <span className="hidden sm:inline text-[10px] text-gray-500">
            Previewing COA or email attachments keeps unsaved edits intact.
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => handleSaveAll(false)}
            disabled={isSaving}
            className="h-7 px-3 bg-blue-600 hover:bg-blue-700 text-white rounded text-[12px] font-semibold inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{isSaving ? 'Saving...' : 'Save'}</span>
          </button>

          <button
            type="button"
            onClick={() => { void onAccept(row.id); }}
            disabled={isSaving}
            className="h-7 px-3 bg-white border border-amber-300 text-amber-900 hover:bg-amber-50 rounded text-[12px] font-semibold inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            <span>Review</span>
          </button>

          <button
            type="button"
            onClick={() => handleSaveAll(true)}
            disabled={isSaving}
            className="h-7 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[12px] font-semibold inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>Approve</span>
          </button>
        </div>
      </footer>

      {/* ================================================================ */}
      {/* IN-WORKSPACE ATTACHMENT / COA PREVIEW (keeps unsaved edits)      */}
      {/* ================================================================ */}
      {drawerPreview.open && (
        <div className="fixed inset-0 z-[70] bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg shadow-2xl border border-gray-200 w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden">
            <div className="px-4 py-2 border-b border-gray-200 flex items-center justify-between gap-3 bg-gray-50">
              <div className="flex items-center gap-2 min-w-0">
                <Paperclip className="w-4 h-4 text-gray-500 shrink-0" />
                <span className="text-[12px] font-semibold text-gray-900 truncate">{drawerPreview.filename}</span>
              </div>
              <button
                type="button"
                onClick={closeDrawerPreview}
                className="h-7 px-2.5 text-[11px] font-medium border border-gray-300 rounded bg-white hover:bg-gray-100 inline-flex items-center gap-1 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" /> Close Preview
              </button>
            </div>
            <div className="flex-1 bg-gray-100 flex items-center justify-center overflow-auto p-3">
              {drawerPreview.loading ? (
                <div className="text-xs text-gray-600">Loading preview...</div>
              ) : drawerPreview.error ? (
                <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded p-4 max-w-md text-center">
                  {drawerPreview.error}
                </div>
              ) : drawerPreview.url && drawerPreview.mimeType.startsWith('image/') ? (
                <img src={drawerPreview.url} alt={drawerPreview.filename} className="max-w-full max-h-full object-contain rounded shadow" />
              ) : drawerPreview.url ? (
                <iframe src={drawerPreview.url} title={drawerPreview.filename} className="w-full h-full bg-white rounded border border-gray-200" />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default KunalEmailEvidenceDrawer;
