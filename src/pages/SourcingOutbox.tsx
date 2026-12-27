import { useCallback, useEffect, useMemo, useState } from 'react';
import DOMPurify from 'dompurify';
import { Layout } from '../components/Layout';
import { getLocalDateString } from '../utils/dateFormat';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useNavigation } from '../contexts/NavigationContext';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  FileText,
  Mail,
  Maximize2,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { showToast } from '../components/ToastNotification';
import { sendPricingWorkflowEmail, userHasConnectedGmail } from '../services/pricingEmail';
import { TableColumn, useColumnPreferences } from '../hooks/useColumnPreferences';
import {
  loadAllRouteRecipients, recipientConfigurationError, saveRouteRecipients, type RouteRecipients, type SourcingRoute,
} from '../services/sourcingRecipients';
import { RecipientChips } from '../components/crm/RecipientChips';
import { MoneyInput } from '../components/MoneyInput';
import { FloatingField, FLOAT_INPUT, FLOAT_TEXTAREA } from '../components/finance/FloatingField';
import { SapRow } from '../components/finance/SapLayout';
import { aiImproveEmail, extractProtectedTokens } from '../services/aiEmailAssistant';
import { buildChinaRfqEmail, buildIndiaRfqEmail, buildIndiaRfqSubject } from '../utils/emailFormatting';
import { FALLBACK_COMPANY, type CompanySnapshot } from '../types/company';
import { GmailLikeComposer } from '../components/crm/GmailLikeComposer';
import { deriveSourcingRoute } from '../utils/sourcingWorkflowStatus';
import {
  calculateOriginalSourcingAgingDays,
  deriveSourcingRouteSimple,
  getAnviPriceStatus,
  hasReceivedSupplierPrice,
  isAnviDocsPending,
  isEligibleForDailyIndiaReminder,
  isInquiryClosedOrWonLost,
  type AnviPriceStatus,
} from '../utils/sourcingSheetStatus';

interface Inquiry {
  id: string;
  inquiry_number: string;
  aceerp_no: string | null;
  company_name: string;
  product_name: string;
  specification: string | null;
  quantity: string;
  delivery_date: string | null;
  supplier_name: string | null;
  source_type: string | null;
  source_status: string;
  document_status: string;
  kunal_price_status: string;
  quote_status: string | null;
  pipeline_status: string | null;
  purchase_price: number | null;
  offered_price: number | null;
  price_ready: boolean | null;
  reminder_count: number | null;
  last_sourcing_sent_at: string | null;
  last_reminder_sent_at: string | null;
  kunal_pricing_requested_at: string | null;
  kunal_pricing_note: string | null;
  remarks: string | null;
  coa_required: boolean | null;
  coa_sent_at: string | null;
  sample_required: boolean | null;
  sample_sent_at: string | null;
  price_required: boolean | null;
  price_sent_at: string | null;
  agency_letter_required: boolean | null;
  agency_letter_sent_at: string | null;
  others_required: boolean | null;
  others_sent_at: string | null;
  email_subject: string | null;
  mail_subject: string | null;
  created_at: string;
  supplier_price?: number | null;
  supplier_currency?: string | null;
  has_pricing_option_price?: boolean;
  has_coa_doc?: boolean;
  has_msds_doc?: boolean;
  last_supplier_response?: string | null;
  last_supplier_response_at?: string | null;
}

interface SourceDraft {
  offered_make: string;
  source_price: string;
  source_currency: string;
  availability: 'available' | 'partial' | 'na';
  document_status: 'pending' | 'partial' | 'received' | 'not_required';
  remark: string;
}

type TabKey = 'price_pending' | 'reminder_due' | 'waiting_reply' | 'docs_pending' | 'all';
type SectionKey = 'sheet' | 'preview';
type RouteFilter = 'all' | 'india' | 'china' | 'local';
type MissingFilter = 'all' | 'price' | 'docs';

const tabs: Array<{ key: TabKey; label: string }> = [
  { key: 'price_pending', label: 'Price Pending' },
  { key: 'reminder_due', label: 'Daily Reminder Due' },
  { key: 'waiting_reply', label: 'Waiting Supplier Reply' },
  { key: 'docs_pending', label: 'Price Received — Docs Pending' },
  { key: 'all', label: 'All Sent' },
];

const ANVI_COLUMNS: TableColumn[] = [
  { key: 'select', label: '', width: 44, minWidth: 44, required: true },
  { key: 'inquiry', label: 'Inquiry No', width: 125, minWidth: 105, required: true },
  { key: 'customer', label: 'Customer', width: 165, minWidth: 120 },
  { key: 'product', label: 'Product', width: 185, minWidth: 135, required: true },
  { key: 'spec', label: 'Specification', width: 150, minWidth: 110 },
  { key: 'qty', label: 'Qty', width: 85, minWidth: 65 },
  { key: 'preferred', label: 'Preferred Make', width: 145, minWidth: 110 },
  { key: 'route', label: 'Route', width: 80, minWidth: 70 },
  { key: 'sentAt', label: 'Original RFQ Sent', width: 155, minWidth: 135 },
  { key: 'aging', label: 'Aging (Days)', width: 115, minWidth: 105 },
  { key: 'reminder', label: 'Reminder Count', width: 130, minWidth: 115 },
  { key: 'lastReminder', label: 'Last Reminder Sent', width: 155, minWidth: 135 },
  { key: 'supplierPrice', label: 'Supplier Price', width: 125, minWidth: 105 },
  { key: 'priceStatus', label: 'Price Status', width: 220, minWidth: 170 },
  { key: 'docStatus', label: 'Document Status', width: 135, minWidth: 110 },
  { key: 'lastResponse', label: 'Last Supplier Response', width: 190, minWidth: 140 },
  { key: 'actions', label: '', width: 120, minWidth: 105, required: true },
];

function normalizeSourceRoute(route: string | null | undefined): 'india' | 'china' | 'local' {
  const source = (route || '').trim().toLowerCase();
  if (source === 'china') return 'china';
  if (source === 'local') return 'local';
  return 'india';
}

function deriveSourceType(i: Pick<Inquiry, 'source_type' | 'supplier_name'>): 'india' | 'china' | 'local' {
  const source = (i.source_type || '').trim().toLowerCase();
  if (source === 'india' || source === 'china' || source === 'local') return normalizeSourceRoute(source);
  const supplier = (i.supplier_name || '').toLowerCase();
  if (supplier.includes('china')) return 'china';
  if (supplier.includes('local')) return 'local';
  return normalizeSourceRoute(i.source_type);
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('en-GB', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function priceStatusBadgeClass(status: AnviPriceStatus): string {
  switch (status) {
    case 'Price Pending':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'Price Received — Awaiting COA':
    case 'Price Received — Awaiting MSDS':
    case 'Price Received — Other Documents Pending':
      return 'bg-orange-50 text-orange-800 border-orange-200';
    case 'Price Received — Documents Complete':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'Not Available':
      return 'bg-rose-50 text-rose-700 border-rose-200';
  }
}

export function SourcingOutbox() {
  const { profile } = useAuth();
  const { setCurrentPage, navigationData, setNavigationData } = useNavigation();
  const isManager = profile?.role === 'admin' || profile?.role === 'manager';
  const canRouteToKunal = profile?.role === 'admin' || profile?.role === 'manager' || profile?.role === 'sales';
  const [section, setSection] = useState<SectionKey>('sheet');
  const [tab, setTab] = useState<TabKey>('price_pending');
  const [inquiries, setInquiries] = useState<Inquiry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [hasGmail, setHasGmail] = useState<boolean | null>(null);
  const [sending, setSending] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [fullscreenRoute, setFullscreenRoute] = useState<'india' | 'china' | null>(null);
  const [search, setSearch] = useState('');
  const [routeFilter, setRouteFilter] = useState<RouteFilter>('all');
  const [customerFilter, setCustomerFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [agingFilter, setAgingFilter] = useState('all');
  const [missingFilter, setMissingFilter] = useState<MissingFilter>('all');
  const [sourceModalRow, setSourceModalRow] = useState<Inquiry | null>(null);
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>({
    offered_make: '',
    source_price: '',
    source_currency: 'INR',
    availability: 'available',
    document_status: 'pending',
    remark: '',
  });
  const [savingSource, setSavingSource] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const table = useColumnPreferences('anvi_sourcing_table', ANVI_COLUMNS);
  const [companyCo, setCompanyCo] = useState<CompanySnapshot>(FALLBACK_COMPANY);

  // Per-route editable recipients used by the preview modal.
  const [routeRecipients, setRouteRecipients] = useState<Record<SourcingRoute, RouteRecipients>>({
    india: { route: 'india', to: [], cc: [], bcc: [] },
    china: { route: 'china', to: [], cc: [], bcc: [] },
    local: { route: 'local', to: [], cc: [], bcc: [] },
  });
  const [savingDefaults, setSavingDefaults] = useState<SourcingRoute | null>(null);

  // CRM-consistent Gmail-like composer state for India / China actions
  const [crmComposerOpen, setCrmComposerOpen] = useState(false);
  const [crmComposerMode, setCrmComposerMode] = useState<'india' | 'china'>('india');
  const [crmComposerRows, setCrmComposerRows] = useState<Inquiry[]>([]);
  const [crmComposerDefaultTo, setCrmComposerDefaultTo] = useState('');
  const [crmComposerDefaultCc, setCrmComposerDefaultCc] = useState('');
  const [crmComposerDefaultBcc, setCrmComposerDefaultBcc] = useState('');

  useEffect(() => {
    supabase
      .from('company_profiles')
      .select('company_name, company_address, company_phone, company_email, company_tax_id, company_logo_url, pbf_license, cdob_certificate')
      .lte('effective_from', getLocalDateString())
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(({ data }) => { if (data) setCompanyCo(data as CompanySnapshot); });
  }, []);

  useEffect(() => {
    (async () => {
      const all = await loadAllRouteRecipients();
      setRouteRecipients(all);
      const missingRoutes = (['india', 'china'] as const).filter(route => all[route].to.length === 0);
      if (missingRoutes.length > 0) {
        showToast({
          type: 'error',
          title: 'Sourcing recipients not configured',
          message: missingRoutes.map(recipientConfigurationError).join(' '),
        });
      }
    })();
  }, []);

  // Per-route body override (when user edits the body or accepts an AI suggestion).
  const [bodyOverride, setBodyOverride] = useState<Record<'india' | 'china', string | null>>({
    india: null, china: null,
  });
  const [aiBusy, setAiBusy] = useState<'india' | 'china' | null>(null);
  const [aiNotes, setAiNotes] = useState<Record<'india' | 'china', string | null>>({
    india: null, china: null,
  });

  // Reset overrides whenever preview opens/closes
  useEffect(() => {
    if (!previewOpen) {
      setBodyOverride({ india: null, china: null });
      setAiNotes({ india: null, china: null });
    }
  }, [previewOpen]);

  useEffect(() => {
    const f = navigationData?.anviFilter as string | undefined;
    if (!f) return;
    setSection('sheet');
    if (f === 'india_price_pending') {
      setTab('price_pending');
      setRouteFilter('india');
    } else if (f === 'reminder_due') {
      setTab('reminder_due');
      setRouteFilter('india');
    } else if (f === 'waiting_reply') {
      setTab('waiting_reply');
      setRouteFilter('all');
    } else if (f === 'docs_pending') {
      setTab('docs_pending');
      setRouteFilter('all');
    }
  }, [navigationData]);

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from('crm_inquiries')
      .select('id,inquiry_number,aceerp_no,company_name,product_name,specification,quantity,delivery_date,delivery_date_expected,supplier_name,source_type,source_status,document_status,kunal_price_status,quote_status,pipeline_status,purchase_price,offered_price,price_ready,reminder_count,last_sourcing_sent_at,last_reminder_sent_at,kunal_pricing_requested_at,kunal_pricing_note,remarks,coa_required,coa_sent_at,sample_required,sample_sent_at,price_required,price_sent_at,agency_letter_required,agency_letter_sent_at,others_required,others_sent_at,email_subject,mail_subject,created_at')
      .not('last_sourcing_sent_at', 'is', null)
      .order('last_sourcing_sent_at', { ascending: false })
      .limit(500);

    if (error) {
      showToast({ type: 'error', title: 'Could not load sourcing rows', message: error.message });
      setInquiries([]);
      setSelected(new Set());
      setLoading(false);
      return;
    }

    const baseRows = (data as Inquiry[]) || [];
    const inqIds = baseRows.map(r => r.id);
    if (inqIds.length > 0) {
      const [optRes, docRes, revRes] = await Promise.all([
        supabase
          .from('crm_inquiry_pricing_options')
          .select('inquiry_id,source_price,source_currency,is_selected,created_at')
          .in('inquiry_id', inqIds)
          .order('created_at', { ascending: false }),
        supabase
          .from('crm_product_documents')
          .select('inquiry_id,document_type')
          .in('inquiry_id', inqIds),
        supabase
          .from('kunal_ai_email_reviews')
          .select('matched_inquiry_id,email_date,ai_type,summary')
          .in('matched_inquiry_id', inqIds)
          .order('email_date', { ascending: false }),
      ]);

      const optByInq = new Map<string, { price: number | null; currency: string | null; hasPrice: boolean; at: string | null }>();
      for (const o of (optRes.data || []) as Array<{ inquiry_id: string; source_price: number | null; source_currency: string | null; is_selected: boolean | null; created_at: string }>) {
        const prev = optByInq.get(o.inquiry_id);
        const hasP = o.source_price !== null && Number(o.source_price) > 0;
        if (!prev || (o.is_selected && hasP)) {
          optByInq.set(o.inquiry_id, {
            price: hasP ? Number(o.source_price) : prev?.price ?? null,
            currency: o.source_currency || prev?.currency || 'INR',
            hasPrice: Boolean(prev?.hasPrice || hasP),
            at: prev?.at || o.created_at,
          });
        } else if (hasP && !prev.hasPrice) {
          prev.hasPrice = true;
          prev.price = Number(o.source_price);
          prev.currency = o.source_currency || prev.currency;
        }
      }

      const docsByInq = new Map<string, Set<string>>();
      for (const d of (docRes.data || []) as Array<{ inquiry_id: string; document_type: string | null }>) {
        if (!docsByInq.has(d.inquiry_id)) docsByInq.set(d.inquiry_id, new Set());
        if (d.document_type) docsByInq.get(d.inquiry_id)!.add(d.document_type.toUpperCase());
      }

      const revByInq = new Map<string, { at: string; summary: string }>();
      for (const rv of (revRes.data || []) as Array<{ matched_inquiry_id: string; email_date: string; ai_type: string; summary: string | null }>) {
        if (!revByInq.has(rv.matched_inquiry_id)) {
          revByInq.set(rv.matched_inquiry_id, {
            at: rv.email_date,
            summary: rv.summary || rv.ai_type || 'Reply received',
          });
        }
      }

      for (const row of baseRows) {
        const opt = optByInq.get(row.id);
        const docTypes = docsByInq.get(row.id);
        const rev = revByInq.get(row.id);
        row.has_pricing_option_price = Boolean(opt?.hasPrice);
        row.supplier_price = opt?.price ?? (row.purchase_price && row.purchase_price > 0 ? row.purchase_price : null);
        row.supplier_currency = opt?.currency || (row.purchase_price && row.purchase_price > 0 ? 'USD' : null);
        row.has_coa_doc = Boolean(row.coa_sent_at || docTypes?.has('COA'));
        row.has_msds_doc = Boolean(docTypes?.has('MSDS'));
        row.last_supplier_response_at = rev?.at || opt?.at || null;
        row.last_supplier_response = rev?.summary || (opt?.hasPrice ? 'Price option recorded' : null);
      }
    }

    setInquiries(baseRows);
    setSelected(new Set());
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    (async () => {
      setHasGmail(await userHasConnectedGmail('sales@avira.co.id'));
    })();
  }, []);

  const customerOptions = useMemo(() => {
    return Array.from(new Set(inquiries.map(i => i.company_name).filter(Boolean))).sort();
  }, [inquiries]);

  const visibleRows = useMemo(() => {
    const term = search.trim().toLowerCase();
    return inquiries.filter(row => {
      const route = deriveSourcingRouteSimple(row);
      const age = calculateOriginalSourcingAgingDays(row.last_sourcing_sent_at);
      const priceStatus = getAnviPriceStatus(row);
      const priceReceived = hasReceivedSupplierPrice(row);
      const docsPending = isAnviDocsPending(row);
      const closed = isInquiryClosedOrWonLost(row);

      if (tab === 'price_pending') {
        if (closed || row.source_status === 'unavailable' || priceReceived) return false;
      } else if (tab === 'reminder_due') {
        if (!isEligibleForDailyIndiaReminder(row)) return false;
      } else if (tab === 'waiting_reply') {
        if (closed || row.source_status === 'unavailable' || priceReceived) return false;
      } else if (tab === 'docs_pending') {
        if (closed || !docsPending) return false;
      }

      if (routeFilter !== 'all' && route !== routeFilter) return false;
      if (customerFilter !== 'all' && row.company_name !== customerFilter) return false;
      if (statusFilter !== 'all' && priceStatus !== statusFilter) return false;
      if (agingFilter !== 'all' && age < Number(agingFilter)) return false;
      if (missingFilter === 'price' && priceReceived) return false;
      if (missingFilter === 'docs' && !docsPending) return false;

      if (term) {
        const haystack = [
          row.inquiry_number,
          row.aceerp_no,
          row.product_name,
          row.company_name,
          row.supplier_name,
          row.specification,
        ].filter(Boolean).join(' ').toLowerCase();
        if (!haystack.includes(term)) return false;
      }
      return true;
    });
  }, [agingFilter, customerFilter, inquiries, missingFilter, routeFilter, search, statusFilter, tab]);

  const selectedRows = useMemo(() => {
    return visibleRows.filter(row => selected.has(row.id));
  }, [selected, visibleRows]);

  const sendableRows = useMemo(() => {
    return selectedRows.filter(row => {
      const route = deriveSourcingRouteSimple(row);
      return (route === 'india' || route === 'china') && !isInquiryClosedOrWonLost(row);
    });
  }, [selectedRows]);

  const groups = useMemo(() => {
    const grouped: Record<'india' | 'china', Inquiry[]> = { india: [], china: [] };
    for (const row of sendableRows) {
      const route = deriveSourcingRouteSimple(row);
      if (route === 'india' || route === 'china') grouped[route].push(row);
    }
    return grouped;
  }, [sendableRows]);

  const toggle = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectFilteredRows = () => setSelected(new Set(visibleRows.map(row => row.id)));
  const clearSelection = () => setSelected(new Set());


  const openInquiry = (id: string) => {
    setNavigationData({ crmInquiryId: id, returnTo: 'sourcing-outbox' });
    setCurrentPage('crm');
  };

  const openSourceModal = (row: Inquiry) => {
    setSourceModalRow(row);
    setSourceDraft({
      offered_make: row.supplier_name || '',
      source_price: '',
      source_currency: 'INR',
      availability: 'available',
      document_status: row.document_status === 'received' || row.document_status === 'partial' || row.document_status === 'not_required'
        ? row.document_status
        : 'pending',
      remark: '',
    });
  };

  const saveSourceDetails = async () => {
    if (!sourceModalRow || !canRouteToKunal) return;
    const route = deriveSourceType(sourceModalRow);
    const price = sourceDraft.source_price.trim() ? parseFloat(sourceDraft.source_price) : null;
    if (price !== null && !Number.isFinite(price)) {
      showToast({ type: 'error', title: 'Invalid INR price', message: 'Enter a valid source price.' });
      return;
    }

    setSavingSource(true);
    const now = new Date().toISOString();
    const optionPatch = {
      source_type: route,
      offered_make: sourceDraft.offered_make || null,
      source_price: price,
      source_currency: sourceDraft.source_currency || 'INR',
      availability: sourceDraft.availability,
      document_status: sourceDraft.document_status,
      remark: sourceDraft.remark || null,
      updated_at: now,
    };
    const { data: existingOption, error: existingOptionError } = await supabase
      .from('crm_inquiry_pricing_options')
      .select('id')
      .eq('inquiry_id', sourceModalRow.id)
      .eq('source_type', route)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingOptionError) {
      setSavingSource(false);
      showToast({ type: 'error', title: 'Could not load source details', message: existingOptionError.message });
      return;
    }

    const { error: optionError } = existingOption?.id
      ? await supabase
        .from('crm_inquiry_pricing_options')
        .update(optionPatch)
        .eq('id', existingOption.id)
      : await supabase
        .from('crm_inquiry_pricing_options')
        .insert({
          inquiry_id: sourceModalRow.id,
          ...optionPatch,
          created_by: profile?.id || null,
        });

    if (optionError) {
      setSavingSource(false);
      showToast({ type: 'error', title: 'Could not save source details', message: optionError.message });
      return;
    }

    const nextSourceStatus = sourceDraft.availability === 'partial' ? 'partial_received' : 'received';
    const { error: inquiryError } = await supabase
      .from('crm_inquiries')
      .update({
        source_status: nextSourceStatus,
        document_status: sourceDraft.document_status,
        kunal_price_status: 'pending',
        updated_at: now,
      })
      .eq('id', sourceModalRow.id);

    if (inquiryError) {
      setSavingSource(false);
      showToast({ type: 'error', title: 'Source saved, CRM sync failed', message: inquiryError.message });
      return;
    }

    await Promise.resolve(supabase.from('crm_inquiry_timeline').insert({
      inquiry_id: sourceModalRow.id,
      event_type: 'source_reply_updated',
      actor_id: profile?.id || null,
      actor_name: profile?.full_name || profile?.username || null,
      description: `Source reply updated: ${sourceDraft.source_currency || 'INR'} ${sourceDraft.source_price || '-'}${sourceDraft.offered_make ? `, ${sourceDraft.offered_make}` : ''}`,
      metadata: {
        source_type: route,
        offered_make: sourceDraft.offered_make || null,
        source_price: price,
        source_currency: sourceDraft.source_currency || 'INR',
        availability: sourceDraft.availability,
        document_status: sourceDraft.document_status,
      },
    })).catch(() => {});

    setSavingSource(false);
    setSourceModalRow(null);
    showToast({ type: 'success', title: 'Source details saved', message: `${sourceModalRow.inquiry_number} is ready for Kunal Pricing.` });
    await load();
  };

  const buildEmailBody = (rows: Inquiry[], route: 'india' | 'china') => {
    if (route === 'india') return buildIndiaRfqEmail(rows, companyCo);
    return buildChinaRfqEmail(rows, companyCo);
  };

  const previewBodies = useMemo(() => ({
    india: groups.india.length ? buildEmailBody(groups.india, 'india') : '',
    china: groups.china.length ? buildEmailBody(groups.china, 'china') : '',
  }), [companyCo, groups]);

  const sendGroup = async (route: 'india' | 'china') => {
    const rows = groups[route];
    if (rows.length === 0) return { ok: true, skipped: true };
    const recips = routeRecipients[route];
    if (!recips || recips.to.length === 0) {
      return { ok: false, error: `No recipient email set for ${route}. Edit recipients in the preview before sending.`, route };
    }
    const hasNew = rows.some(row => row.source_status === 'not_sent');
    const subject = route === 'india'
      ? buildIndiaRfqSubject(rows)
      : hasNew
        ? `Sourcing Request - ${rows.length} item${rows.length !== 1 ? 's' : ''}`
        : `Reminder - ${rows.length} pending item${rows.length !== 1 ? 's' : ''}`;

    const result = await sendPricingWorkflowEmail({
      workflowType: hasNew ? 'sourcing_request' : 'sourcing_reminder',
      module: 'crm',
      requiredSenderEmail: 'sales@avira.co.id',
      sourceType: route,
      to: recips.to,
      cc: recips.cc,
      bcc: recips.bcc,
      subject,
      body: bodyOverride[route] ?? buildEmailBody(rows, route),
      isHtml: true,
      recordThread: false,
    });

    if (!result.success) return { ok: false, error: result.error, route };

    const now = new Date().toISOString();
    for (const row of rows) {
      const wasNew = row.source_status === 'not_sent';
      const patch: Record<string, unknown> = {
        source_status: wasNew ? 'sent' : 'waiting_reply',
        updated_at: now,
      };
      if (wasNew) patch.last_sourcing_sent_at = now;
      else {
        patch.last_reminder_sent_at = now;
        patch.reminder_count = (row.reminder_count ?? 0) + 1;
      }
      await supabase.from('crm_inquiries').update(patch).eq('id', row.id);
      await Promise.resolve(supabase.from('crm_inquiry_timeline').insert({
        inquiry_id: row.id,
        event_type: wasNew ? 'sourcing_request_sent' : 'reminder_sent',
        actor_id: profile?.id || null,
        actor_name: profile?.full_name || profile?.username || null,
        description: wasNew
          ? `Sourcing request sent to ${recips.to.join(', ')}`
          : `Reminder sent to ${recips.to.join(', ')}`,
        metadata: {
          source_type: route,
          to: recips.to,
          cc: recips.cc,
          bcc: recips.bcc,
          subject,
          sender_mode: result.senderMode,
          gmail_message_id: result.messageId,
          gmail_thread_id: result.threadId,
        },
      })).catch(() => {});
    }
    return { ok: true, route, count: rows.length, senderMode: result.senderMode };
  };

  const setRouteField = (route: SourcingRoute, field: 'to' | 'cc' | 'bcc', next: string[]) => {
    setRouteRecipients(prev => ({ ...prev, [route]: { ...prev[route], [field]: next } }));
  };

  const saveRouteDefaults = async (route: SourcingRoute) => {
    if (!isManager) return;
    setSavingDefaults(route);
    const res = await saveRouteRecipients(routeRecipients[route], profile?.id || null);
    setSavingDefaults(null);
    if (!res.ok) {
      showToast({ type: 'error', title: 'Save failed', message: res.error || 'Unknown error' });
    } else {
      showToast({ type: 'success', title: 'Defaults saved', message: `Updated ${route} recipients.` });
    }
  };

  const improveWithAi = async (route: 'india' | 'china') => {
    const rows = groups[route];
    if (rows.length === 0) return;
    const currentBody = bodyOverride[route] ?? buildEmailBody(rows, route);
    const hasNew = rows.some(row => row.source_status === 'not_sent');
    const subject = route === 'india'
      ? buildIndiaRfqSubject(rows)
      : hasNew
        ? `Sourcing Request - ${rows.length} item${rows.length !== 1 ? 's' : ''}`
        : `Reminder - ${rows.length} pending item${rows.length !== 1 ? 's' : ''}`;
    const protectedTokens = extractProtectedTokens(currentBody);

    setAiBusy(route);
    setAiNotes(prev => ({ ...prev, [route]: null }));
    const res = await aiImproveEmail({
      purpose: hasNew ? 'sourcing_request' : 'sourcing_reminder',
      subject,
      body: currentBody,
      protectedTokens,
      tone: 'professional',
    });
    setAiBusy(null);
    if (!res.success) {
      if (res.code === 'NO_OPENAI_KEY') {
        showToast({ type: 'info', title: 'AI not configured', message: 'OPENAI_API_KEY missing. Manual editor still works.' });
      } else {
        showToast({ type: 'error', title: 'AI improve failed', message: res.error || 'Unknown error' });
      }
      return;
    }
    if (res.warnings && res.warnings.length > 0) {
      showToast({
        type: 'warning',
        title: 'AI changed something protected',
        message: res.warnings.join(' · '),
      });
      return;
    }
    if (res.body) {
      setBodyOverride(prev => ({ ...prev, [route]: res.body || prev[route] }));
      setAiNotes(prev => ({ ...prev, [route]: res.notes || 'Updated by AI assistant' }));
    }
  };

  const confirmSend = async () => {
    if (!isManager) {
      showToast({ type: 'error', title: 'Not allowed', message: 'Only admin/manager can send sourcing emails.' });
      return;
    }
    if (sendableRows.length === 0) {
      showToast({ type: 'error', title: 'Nothing sendable', message: 'Select pending India/China rows that are not completed.' });
      return;
    }

    setSending(true);
    const results = [await sendGroup('india'), await sendGroup('china')];
    setSending(false);
    setPreviewOpen(false);

    const errors = results.filter(result => !result.ok);
    if (errors.length > 0) {
      showToast({ type: 'error', title: 'Some sends failed', message: errors.map(e => `${e.route}: ${e.error}`).join(' · ') });
    } else {
      const summary = results.filter(r => r.ok && !r.skipped).map(r => `${r.route}: ${r.count}`).join(' · ');
      showToast({ type: 'success', title: 'Sourcing email sent', message: summary || 'Nothing to send.' });
    }
    await load();
  };

  const handleSendToIndiaFromOutbox = async () => {
    const selected = selectedRows;
    if (selected.length === 0) {
      showToast({ type: 'error', title: 'No Selection', message: 'Select at least one inquiry row.' });
      return;
    }
    const indiaSelected = selected.filter(i => deriveSourcingRoute(i) === 'india');
    if (indiaSelected.length === 0) {
      showToast({ type: 'error', title: 'No India Route', message: 'None of the selected inquiries are routed to India.' });
      return;
    }
    const recipients = (await loadAllRouteRecipients()).india;
    if (recipients.to.length === 0) {
      showToast({ type: 'error', title: 'Send To India unavailable', message: recipientConfigurationError('india') });
      return;
    }
    setCrmComposerRows(indiaSelected);
    setCrmComposerDefaultTo(recipients.to.join(', '));
    setCrmComposerDefaultCc(recipients.cc.join(', '));
    setCrmComposerDefaultBcc(recipients.bcc.join(', '));
    setCrmComposerMode('india');
    setCrmComposerOpen(true);
  };

  const handleSendToChinaFromOutbox = async () => {
    const selected = selectedRows;
    if (selected.length === 0) {
      showToast({ type: 'error', title: 'No Selection', message: 'Select at least one inquiry row.' });
      return;
    }
    const chinaSelected = selected.filter(i => deriveSourcingRoute(i) === 'china');
    if (chinaSelected.length === 0) {
      showToast({ type: 'error', title: 'No China Route', message: 'None of the selected inquiries are routed to China.' });
      return;
    }
    const recipients = (await loadAllRouteRecipients()).china;
    if (recipients.to.length === 0) {
      showToast({ type: 'error', title: 'Send To China Team unavailable', message: recipientConfigurationError('china') });
      return;
    }
    setCrmComposerRows(chinaSelected);
    setCrmComposerDefaultTo(recipients.to.join(', '));
    setCrmComposerDefaultCc(recipients.cc.join(', '));
    setCrmComposerDefaultBcc(recipients.bcc.join(', '));
    setCrmComposerMode('china');
    setCrmComposerOpen(true);
  };

  const markSelectedForKunal = async () => {
    if (!canRouteToKunal || selectedRows.length === 0) return;
    const now = new Date().toISOString();
    const rows = selectedRows.filter(row => row.pipeline_status !== 'won' && row.pipeline_status !== 'lost');
    if (rows.length === 0) {
      showToast({ type: 'error', title: 'Nothing to send', message: 'Completed won/lost rows are skipped.' });
      return;
    }

    const ids = rows.map(row => row.id);
    const { error } = await supabase
      .from('crm_inquiries')
      .update({
        kunal_price_status: 'pending',
        price_ready: false,
        kunal_pricing_requested_at: now,
        kunal_pricing_requested_by: profile?.id || null,
        kunal_pricing_note: 'Marked for Kunal review from Sourcing Outbox',
        updated_at: now,
      })
      .in('id', ids);

    if (error) {
      showToast({ type: 'error', title: 'Could not route to Kunal', message: error.message });
      return;
    }

    await Promise.all(rows.map(row => Promise.resolve(supabase.from('crm_inquiry_timeline').insert({
      inquiry_id: row.id,
      event_type: 'sent_to_kunal_pricing',
      actor_id: profile?.id || null,
      actor_name: profile?.full_name || profile?.username || null,
      description: 'Marked for Kunal review',
      metadata: { source: 'sourcing_outbox' },
    })).catch(() => {})));

    showToast({ type: 'success', title: 'Marked for Kunal Review', message: `${rows.length} inquiry row${rows.length !== 1 ? 's' : ''} flagged. Source price/docs come from Source Details or Kunal AI Review & Save.` });
    await load();
  };

  return (
    <Layout>
      <div className="p-4 md:p-6">
        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
          <div>
            <h1 className="text-lg font-semibold text-gray-900">Supplier Sourcing</h1>
            <p className="text-xs text-gray-500 mt-0.5">Operational Sourcing Sheet for sent India and China RFQs (Jakarta time).</p>
          </div>
          <button onClick={load} className="p-1.5 rounded hover:bg-gray-100 text-gray-500" title="Refresh">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className={`mb-3 text-[11px] rounded px-2.5 py-1.5 border ${hasGmail ? 'bg-green-50 border-green-200 text-green-800' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
          {hasGmail === null ? 'Checking sender...' : hasGmail ? 'Sending from your connected Gmail.' : 'Using company fallback sender because your Gmail is not connected.'}
        </div>

        <div className="mb-3 bg-white border border-gray-200 rounded-lg px-2 py-1.5 flex flex-wrap gap-1.5">
          {[
            ['sheet', 'Sourcing Sheet'],
            ['preview', 'Preview & Send'],
          ].map(([key, label]) => (
            <button
              key={key}
              onClick={() => setSection(key as SectionKey)}
              className={`px-3 py-1.5 text-xs rounded font-medium ${section === key ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
            >
              {label}
            </button>
          ))}
        </div>

        {section === 'preview' && (
          <div className="bg-white border border-gray-200 rounded-lg p-4 mb-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h2 className="text-sm font-semibold text-gray-900">Preview & Send</h2>
                <p className="text-[11px] text-gray-500">Select rows in Sourcing Sheet first. Sending still requires the existing preview confirmation.</p>
              </div>
              <button onClick={() => setPreviewOpen(true)} disabled={sending || !isManager || sendableRows.length === 0}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50">
                <Mail className="w-3.5 h-3.5" />
                Open Email Preview
              </button>
            </div>
            <div className="mt-3 grid sm:grid-cols-3 gap-2 text-xs">
              <div className="border border-gray-200 rounded px-3 py-2">
                <p className="text-gray-500">Selected</p>
                <p className="font-semibold text-gray-900">{selectedRows.length}</p>
              </div>
              <div className="border border-gray-200 rounded px-3 py-2">
                <p className="text-gray-500">India sendable</p>
                <p className="font-semibold text-gray-900">{groups.india.length}</p>
              </div>
              <div className="border border-gray-200 rounded px-3 py-2">
                <p className="text-gray-500">China sendable</p>
                <p className="font-semibold text-gray-900">{groups.china.length}</p>
              </div>
            </div>
          </div>
        )}

        {section === 'sheet' && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <div className="border-b border-gray-200 bg-gray-50 px-3 py-2 space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {tabs.map(item => (
                <button
                  key={item.key}
                  onClick={() => setTab(item.key)}
                  className={`px-2.5 py-1 text-xs rounded font-medium ${tab === item.key ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-white border border-transparent hover:border-gray-200'}`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap gap-2 items-center">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2 top-1.5" />
                <input name="search" aria-label="Search INQ, AC ERP, product, customer, make"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Search INQ, AC ERP, product, customer, make"
                  className="pl-7 pr-2 py-1 text-xs border border-gray-200 rounded w-72 max-w-full"
                />
              </div>
              <select name="route_filter" aria-label="Route Filter" value={routeFilter} onChange={e => setRouteFilter(e.target.value as RouteFilter)} className="text-xs border border-gray-200 rounded px-2 py-1">
                <option value="all">All routes</option>
                <option value="india">India</option>
                <option value="china">China</option>
                <option value="local">Local</option>
              </select>
              <select name="customer_filter" aria-label="Customer Filter" value={customerFilter} onChange={e => setCustomerFilter(e.target.value)} className="text-xs border border-gray-200 rounded px-2 py-1 max-w-[180px]">
                <option value="all">All customers</option>
                {customerOptions.map(customer => <option key={customer} value={customer}>{customer}</option>)}
              </select>
              <select name="status_filter" aria-label="Status Filter" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="text-xs border border-gray-200 rounded px-2 py-1">
                <option value="all">All status</option>
                {[
                  'Price Pending',
                  'Price Received — Awaiting COA',
                  'Price Received — Awaiting MSDS',
                  'Price Received — Other Documents Pending',
                  'Price Received — Documents Complete',
                  'Not Available',
                ].map(status => <option key={status} value={status}>{status}</option>)}
              </select>
              <select name="aging_filter" aria-label="Aging Filter" value={agingFilter} onChange={e => setAgingFilter(e.target.value)} className="text-xs border border-gray-200 rounded px-2 py-1">
                <option value="all">Any age</option>
                <option value="3">3+ days</option>
                <option value="7">7+ days</option>
                <option value="15">15+ days</option>
                <option value="30">30+ days</option>
              </select>
              <select name="missing_filter" aria-label="Missing Filter" value={missingFilter} onChange={e => setMissingFilter(e.target.value as MissingFilter)} className="text-xs border border-gray-200 rounded px-2 py-1">
                <option value="all">Any pending</option>
                <option value="price">Missing price</option>
                <option value="docs">Missing docs</option>
              </select>
            </div>
          </div>

          <div className="px-3 py-2 border-b border-gray-200 flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-xs text-gray-700">
              <input name="selected" aria-label="Select item"
                type="checkbox"
                checked={selectedRows.length === visibleRows.length && visibleRows.length > 0}
                onChange={() => selectedRows.length === visibleRows.length ? clearSelection() : selectFilteredRows()}
                className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span>{selectedRows.length} selected · {visibleRows.length} shown · India {groups.india.length} · China {groups.china.length}</span>
              <button onClick={selectFilteredRows} className="text-blue-600 hover:underline">Select filtered</button>
              <button onClick={clearSelection} className="text-gray-500 hover:underline">Clear</button>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative">
                <button onClick={() => setColumnsOpen(open => !open)}
                  className="px-3 py-1.5 text-xs border border-gray-200 rounded hover:bg-gray-50">
                  Columns
                </button>
                {columnsOpen && (
                  <div className="absolute right-0 top-full mt-1 w-52 bg-white border border-gray-200 rounded shadow-lg z-30 p-2">
                    <button onClick={table.reset} className="text-[11px] text-blue-600 hover:underline mb-1">Reset widths</button>
                    {table.columns.map(column => (
                      <label key={column.key} className="flex items-center gap-2 px-1.5 py-1 text-xs text-gray-700">
                        <input name="column_visibility" aria-label="Toggle column visibility" type="checkbox" checked={table.isVisible(column.key)} disabled={column.required} onChange={() => table.toggleColumn(column.key)} />
                        <span>{column.label || 'Select/Actions'}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
              <button onClick={markSelectedForKunal} disabled={!canRouteToKunal || selectedRows.length === 0}
                title="Mark for Kunal review only. Source price/docs come from Source Details save or Kunal AI Review & Save."
                className="px-3 py-1.5 text-xs border border-gray-200 rounded hover:bg-gray-50 disabled:opacity-50">
                Notify Kunal Review
              </button>
              <button
                onClick={handleSendToIndiaFromOutbox}
                disabled={!isManager || selectedRows.length === 0}
                title="Open CRM email composer for selected India rows"
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50 font-medium">
                <Send className="w-3.5 h-3.5" />
                Send Email to India
              </button>
              <button
                onClick={handleSendToChinaFromOutbox}
                disabled={!isManager || selectedRows.length === 0}
                title="Open CRM email composer for selected China rows"
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50 font-medium">
                <Send className="w-3.5 h-3.5" />
                Send Email to China Team
              </button>
              <button onClick={() => setPreviewOpen(true)} disabled={sending || !isManager || sendableRows.length === 0}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-gray-300 text-gray-700 rounded hover:bg-gray-50 disabled:opacity-50">
                <Mail className="w-3.5 h-3.5" />
                Preview & Send
              </button>
            </div>
          </div>

          {loading ? (
            <div className="py-10 text-center text-sm text-gray-400">Loading...</div>
          ) : visibleRows.length === 0 ? (
            <div className="py-10 text-center">
              <CheckCircle2 className="w-7 h-7 text-green-400 mx-auto mb-2" />
              <p className="text-sm text-gray-700">No inquiry rows match this view.</p>
              <p className="text-[11px] text-gray-500 mt-1">Change the tab or filters to see more CRM inquiry rows.</p>
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[calc(100vh-330px)] overflow-y-auto">
              <table className="w-full table-fixed text-xs">
                <thead className="bg-gray-100 border-b border-gray-300 sticky top-0 z-10">
                  <tr>
                    {table.visibleColumns.map(column => (
                      <th key={column.key} style={table.getCellStyle(column.key)} className="relative px-2 py-1.5 text-left text-[10px] font-bold text-gray-700 uppercase whitespace-nowrap overflow-hidden text-ellipsis border-r border-gray-300">
                        {column.label}
                        <div className="absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-blue-400" onMouseDown={event => table.startResize(column.key, event)} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {visibleRows.map(row => {
                    const route = deriveSourcingRouteSimple(row);
                    const agingDays = calculateOriginalSourcingAgingDays(row.last_sourcing_sent_at);
                    const priceStatus = getAnviPriceStatus(row);
                    const supplierPriceText =
                      row.supplier_price !== null && row.supplier_price !== undefined && Number(row.supplier_price) > 0
                        ? `${row.supplier_currency || 'INR'} ${Number(row.supplier_price).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
                        : '-';
                    const docParts: string[] = [];
                    if (row.has_coa_doc) docParts.push('COA ✓');
                    else if (row.coa_required !== false) docParts.push('COA Pending');
                    if (row.has_msds_doc) docParts.push('MSDS ✓');
                    const docStatusText =
                      row.document_status === 'received'
                        ? 'Complete'
                        : row.document_status === 'not_required'
                          ? 'Not Required'
                          : docParts.join(' · ') || 'Pending';
                    return (
                      <tr key={row.id} className="hover:bg-gray-50">
                        {table.isVisible('select') && <td style={table.getCellStyle('select')} className="px-2 py-1 border-r border-gray-200">
                          <input name="selected" aria-label="Select item" type="checkbox" checked={selected.has(row.id)} onChange={() => toggle(row.id)}
                            className="rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                        </td>}
                        {table.isVisible('inquiry') && <td style={table.getCellStyle('inquiry')} className="px-2 py-1 text-xs font-medium whitespace-nowrap border-r border-gray-200">
                          <button onClick={() => openInquiry(row.id)} className="text-blue-700 hover:underline">{row.inquiry_number}</button>
                        </td>}
                        {table.isVisible('customer') && <td style={table.getCellStyle('customer')} className="px-2 py-1 text-xs text-gray-700 truncate border-r border-gray-200" title={row.company_name}>{row.company_name}</td>}
                        {table.isVisible('product') && <td style={table.getCellStyle('product')} className="px-2 py-1 text-xs font-medium text-gray-800 truncate border-r border-gray-200" title={row.product_name}>{row.product_name}</td>}
                        {table.isVisible('spec') && <td style={table.getCellStyle('spec')} className="px-2 py-1 text-xs text-gray-500 truncate border-r border-gray-200" title={row.specification || ''}>{row.specification || '-'}</td>}
                        {table.isVisible('qty') && <td style={table.getCellStyle('qty')} className="px-2 py-1 text-xs text-gray-600 whitespace-nowrap border-r border-gray-200">{row.quantity || '-'}</td>}
                        {table.isVisible('preferred') && <td style={table.getCellStyle('preferred')} className="px-2 py-1 text-xs text-gray-700 truncate border-r border-gray-200" title={row.supplier_name || ''}>{row.supplier_name || '-'}</td>}
                        {table.isVisible('route') && <td style={table.getCellStyle('route')} className="px-2 py-1 border-r border-gray-200">
                          <span className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-medium capitalize ${route === 'india' ? 'bg-orange-100 text-orange-700' : route === 'china' ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>{route}</span>
                        </td>}
                        {table.isVisible('sentAt') && <td style={table.getCellStyle('sentAt')} className="px-2 py-1 text-xs text-gray-600 whitespace-nowrap border-r border-gray-200">{formatDateTime(row.last_sourcing_sent_at)}</td>}
                        {table.isVisible('aging') && <td style={table.getCellStyle('aging')} className="px-2 py-1 text-xs font-semibold whitespace-nowrap border-r border-gray-200">
                          <span className={agingDays > 7 ? 'text-red-600' : agingDays > 3 ? 'text-amber-600' : 'text-emerald-700'}>
                            {agingDays}d
                          </span>
                        </td>}
                        {table.isVisible('reminder') && <td style={table.getCellStyle('reminder')} className="px-2 py-1 text-xs text-gray-700 text-center whitespace-nowrap border-r border-gray-200">{row.reminder_count ?? 0}</td>}
                        {table.isVisible('lastReminder') && <td style={table.getCellStyle('lastReminder')} className="px-2 py-1 text-xs text-gray-600 whitespace-nowrap border-r border-gray-200">{formatDateTime(row.last_reminder_sent_at)}</td>}
                        {table.isVisible('supplierPrice') && <td style={table.getCellStyle('supplierPrice')} className="px-2 py-1 text-xs font-mono text-gray-800 whitespace-nowrap border-r border-gray-200">{supplierPriceText}</td>}
                        {table.isVisible('priceStatus') && <td style={table.getCellStyle('priceStatus')} className="px-2 py-1 text-xs whitespace-nowrap border-r border-gray-200">
                          <span className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold border ${priceStatusBadgeClass(priceStatus)}`}>
                            {priceStatus}
                          </span>
                        </td>}
                        {table.isVisible('docStatus') && <td style={table.getCellStyle('docStatus')} className="px-2 py-1 text-xs text-gray-700 truncate border-r border-gray-200" title={docStatusText}>{docStatusText}</td>}
                        {table.isVisible('lastResponse') && <td style={table.getCellStyle('lastResponse')} className="px-2 py-1 text-xs text-gray-600 truncate border-r border-gray-200" title={row.last_supplier_response || ''}>
                          {row.last_supplier_response_at
                            ? `${formatDateTime(row.last_supplier_response_at)}${row.last_supplier_response ? ` · ${row.last_supplier_response}` : ''}`
                            : '-'}
                        </td>}
                        {table.isVisible('actions') && <td style={table.getCellStyle('actions')} className="px-2 py-1 text-xs whitespace-nowrap">
                          <button
                            onClick={() => openSourceModal(row)}
                            disabled={!canRouteToKunal}
                            className="px-2 py-1 border border-gray-200 rounded text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                          >
                            Source Details
                          </button>
                        </td>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        )}

        {!isManager && (
          <div className="mt-3 text-[11px] text-gray-500 flex items-center gap-1.5">
            <AlertCircle className="w-3 h-3" /> Only admin/manager can send sourcing emails. Sales can route owned rows to Kunal and update source details where permitted.
          </div>
        )}

        {previewOpen && (
          <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-lg shadow-xl max-w-5xl w-full max-h-[90vh] overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-gray-900">Email Preview</h2>
                    <span className="text-xs text-blue-700 bg-blue-50 border border-blue-200 px-2.5 py-0.5 rounded-full font-medium">Sending from: sales@avira.co.id</span>
                  </div>
                  <p className="text-[11px] text-gray-500">Completed rows and local rows are skipped. Blank routes default to India. India and China send separately.</p>
                </div>
                <button onClick={() => setPreviewOpen(false)} className="p-1 rounded hover:bg-gray-100"><X className="w-4 h-4" /></button>
              </div>
              <div className="p-4 overflow-y-auto grid md:grid-cols-2 gap-4">
                {(['india', 'china'] as const).map(route => {
                  const recips = routeRecipients[route];
                  const hasRows = groups[route].length > 0;
                  const noTo = !recips || recips.to.length === 0;
                  return (
                    <div key={route} className="border border-gray-200 rounded-lg overflow-hidden">
                      <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 text-xs font-medium text-gray-700 flex items-center justify-between">
                        <span>{route === 'india' ? 'India' : 'China'} · {groups[route].length} rows</span>
                        {isManager && hasRows && (
                          <button onClick={() => saveRouteDefaults(route)} disabled={savingDefaults === route || noTo}
                            className="text-[10px] text-blue-600 hover:underline disabled:opacity-50">
                            {savingDefaults === route ? 'Saving…' : 'Save as default'}
                          </button>
                        )}
                      </div>
                      <div className="p-3 space-y-2 bg-gray-50/40">
                        <RecipientChips label="To"
                          emails={recips?.to || []}
                          onChange={next => setRouteField(route, 'to', next)}
                          disabled={!isManager}
                          placeholder="recipient@example.com" />
                        <RecipientChips label="CC"
                          emails={recips?.cc || []}
                          onChange={next => setRouteField(route, 'cc', next)}
                          disabled={!isManager} />
                        <RecipientChips label="BCC"
                          emails={recips?.bcc || []}
                          onChange={next => setRouteField(route, 'bcc', next)}
                          disabled={!isManager} />
                        {hasRows && noTo && (
                          <p className="text-[10px] text-red-600">Add at least one recipient or this route will be skipped.</p>
                        )}
                      </div>
                      <div className="border-t border-gray-200">
                        <div className="px-3 py-1.5 bg-gray-50 flex items-center justify-between">
                          <span className="text-[10px] uppercase tracking-wide text-gray-500 font-medium">Email body</span>
                          <div className="flex items-center gap-3">
                            {hasRows && (previewBodies[route] || bodyOverride[route]) && (
                              <button
                                onClick={() => setFullscreenRoute(route)}
                                title="View full screen"
                                className="text-[11px] text-gray-600 hover:text-gray-900 flex items-center gap-1"
                              >
                                <Maximize2 className="w-3 h-3" /> Expand
                              </button>
                            )}
                            {hasRows && (
                              <button onClick={() => improveWithAi(route)} disabled={aiBusy === route || !isManager}
                                title="Only improves wording. It does not scan inbox or update pricing."
                                className="text-[11px] text-purple-600 hover:underline disabled:opacity-50 flex items-center gap-1">
                                <Sparkles className="w-3 h-3" />
                                {aiBusy === route ? 'Polishing…' : 'Polish Email Text'}
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="relative">
                          {(previewBodies[route] || bodyOverride[route]) ? (
                            <div
                              className="w-full p-3 overflow-x-auto min-h-[180px] text-[12px]"
                              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(bodyOverride[route] ?? previewBodies[route] ?? '') }}
                            />
                          ) : (
                            <div className="w-full p-3 text-[11px] text-gray-400 min-h-[180px]">No sendable rows selected for this route.</div>
                          )}
                        </div>
                        {aiNotes[route] && (
                          <p className="px-3 pb-2 text-[10px] text-purple-700 bg-purple-50 border-t border-purple-100">{aiNotes[route]}</p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="px-4 py-3 border-t border-gray-200 flex items-center justify-between bg-gray-50">
                <div className="text-[11px] text-gray-600 flex items-center gap-1.5">
                  <span className="text-xs text-blue-700 bg-blue-50 border border-blue-200 px-2.5 py-0.5 rounded-full font-medium">Sending from: sales@avira.co.id</span>
                </div>
                <button
                  onClick={confirmSend}
                  disabled={
                    sending
                    || sendableRows.length === 0
                    || (groups.india.length > 0 && routeRecipients.india.to.length === 0)
                    || (groups.china.length > 0 && routeRecipients.china.to.length === 0)
                  }
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50">
                  <Send className="w-3.5 h-3.5" /> {sending ? 'Sending...' : 'Confirm Send'}
                </button>
              </div>
            </div>
          </div>
        )}

        {fullscreenRoute && (
          <div className="fixed inset-0 bg-black/60 z-[60] flex items-center justify-center p-4">
            <div className="bg-white rounded-lg shadow-2xl max-w-5xl w-full max-h-[92vh] overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-gray-900">Email Preview — {fullscreenRoute === 'india' ? 'India' : 'China'} Full Screen</h2>
                <button onClick={() => setFullscreenRoute(null)} className="p-1 rounded hover:bg-gray-100"><X className="w-4 h-4" /></button>
              </div>
              <div className="overflow-auto p-6 flex-1">
                <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(bodyOverride[fullscreenRoute] ?? previewBodies[fullscreenRoute] ?? '') }} />
              </div>
            </div>
          </div>
        )}

        {sourceModalRow && (
          <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-lg shadow-xl max-w-lg w-full overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-gray-900">Update India Reply / Source Details</h2>
                  <p className="text-[11px] text-gray-500">{sourceModalRow.inquiry_number} · {sourceModalRow.product_name}</p>
                </div>
                <button onClick={() => setSourceModalRow(null)} className="p-1 rounded hover:bg-gray-100">
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="p-4 space-y-3">
                <SapRow>
                  <FloatingField label="Offered Make / Manufacturer" span={8} filled={!!sourceDraft.offered_make}>
                    <input name="source_draft" aria-label="Source Draft" value={sourceDraft.offered_make} onChange={e => setSourceDraft(d => ({ ...d, offered_make: e.target.value }))}
                      className={FLOAT_INPUT} />
                  </FloatingField>
                  <FloatingField label="INR Price" span={4} filled={sourceDraft.source_price !== '' && sourceDraft.source_price !== undefined && sourceDraft.source_price !== null}>
                    <MoneyInput value={Number(sourceDraft.source_price) || 0} onChange={amount => setSourceDraft(d => ({ ...d, source_price: String(amount) }))}
                      className={FLOAT_INPUT} placeholder="0.00" />
                  </FloatingField>
                  <FloatingField label="Currency" span={4} filled={!!sourceDraft.source_currency}>
                    <select name="source_draft" aria-label="Source Draft" value={sourceDraft.source_currency} onChange={e => setSourceDraft(d => ({ ...d, source_currency: e.target.value }))}
                      className={FLOAT_INPUT}>
                      {['INR', 'USD', 'CNY', 'IDR'].map(currency => <option key={currency}>{currency}</option>)}
                    </select>
                  </FloatingField>
                  <FloatingField label="Availability" span={4} filled={!!sourceDraft.availability}>
                    <select name="source_draft" aria-label="Source Draft" value={sourceDraft.availability} onChange={e => setSourceDraft(d => ({ ...d, availability: e.target.value as SourceDraft['availability'] }))}
                      className={FLOAT_INPUT}>
                      {['available', 'partial', 'na'].map(value => <option key={value}>{value}</option>)}
                    </select>
                  </FloatingField>
                  <FloatingField label="Document Status" span={4} filled={!!sourceDraft.document_status}>
                    <select name="source_draft" aria-label="Source Draft" value={sourceDraft.document_status} onChange={e => setSourceDraft(d => ({ ...d, document_status: e.target.value as SourceDraft['document_status'] }))}
                      className={FLOAT_INPUT}>
                      {['pending', 'partial', 'received', 'not_required'].map(value => <option key={value}>{value}</option>)}
                    </select>
                  </FloatingField>
                  <FloatingField label="Remark" span={12} textarea filled={!!sourceDraft.remark}>
                    <textarea name="source_draft" aria-label="Source Draft" value={sourceDraft.remark} onChange={e => setSourceDraft(d => ({ ...d, remark: e.target.value }))}
                      className={FLOAT_TEXTAREA} />
                  </FloatingField>
                </SapRow>
              </div>
              <div className="px-4 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-end gap-2">
                <button onClick={() => setSourceModalRow(null)} className="px-3 py-1.5 text-xs border border-gray-200 rounded hover:bg-white">Cancel</button>
                <button onClick={saveSourceDetails} disabled={savingSource || !canRouteToKunal}
                  className="px-3 py-1.5 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50">
                  {savingSource ? 'Saving...' : 'Save Source Details'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* CRM-consistent Gmail-like Email Composer Modal for India / China */}
        {crmComposerOpen && crmComposerRows.length > 0 && (
          <GmailLikeComposer
            isOpen={crmComposerOpen}
            onClose={() => {
              setCrmComposerOpen(false);
              setCrmComposerRows([]);
              load();
            }}
            inquiry={crmComposerRows[0] as any}
            inquiries={crmComposerRows as any}
            mode={crmComposerMode}
            defaultTo={crmComposerDefaultTo}
            defaultCc={crmComposerDefaultCc}
            defaultBcc={crmComposerDefaultBcc}
          />
        )}
      </div>
    </Layout>
  );
}
