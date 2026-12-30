import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../../../lib/supabase';
import {
  getJakartaDateBounds,
  INQUIRY_PAGE_SIZE,
  type InquiryDateRangePreset,
} from './inquiryDateRange';
import {
  getOperationalStatus,
  isQuotationSent,
  isCustomerFollowupDue,
  isSupplierFollowupDue,
  isInquiryClosed,
  isInquiryPriceReady,
  hasSourcingStarted,
} from '../../../utils/sourcingWorkflowStatus';

export interface Inquiry {
  id: string;
  inquiry_number: string;
  inquiry_date: string;
  product_name: string;
  specification?: string | null;
  quantity: string;
  supplier_name: string | null;
  supplier_country: string | null;
  company_name: string;
  customer_id?: string | null;
  contact_person: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  email_subject: string | null;
  mail_subject?: string | null;
  source_email_id?: string | null;
  status: string;
  pipeline_status?: string;
  assigned_to?: string | null;
  next_follow_up?: string | null;
  priority: string;
  coa_sent: boolean;
  coa_sent_date: string | null;
  msds_sent: boolean;
  msds_sent_date: string | null;
  sample_sent: boolean;
  sample_sent_date: string | null;
  price_quoted: boolean;
  price_quoted_date: string | null;
  price_required?: boolean;
  coa_required?: boolean;
  sample_required?: boolean;
  agency_letter_required?: boolean;
  price_sent_at?: string | null;
  coa_sent_at?: string | null;
  sample_sent_at?: string | null;
  agency_letter_sent_at?: string | null;
  others_required?: boolean;
  others_sent_at?: string | null;
  aceerp_no?: string | null;
  purchase_price?: number | null;
  purchase_price_currency?: string;
  offered_price?: number | null;
  offered_price_currency?: string;
  delivery_date?: string | null;
  delivery_date_expected?: string | null;
  delivery_terms?: string | null;
  lost_reason?: string | null;
  lost_at?: string | null;
  lost_reason_code?: string | null;
  competitor_name?: string | null;
  competitor_price?: number | null;
  remarks: string | null;
  internal_notes: string | null;
  created_at: string;
  updated_at?: string;
  price_ready?: boolean;
  source_type?: string | null;
  source_status?: string | null;
  document_status?: string | null;
  kunal_price_status?: string | null;
  quote_status?: string | null;
  quote_sent_at?: string | null;
  last_sourcing_sent_at?: string | null;
  last_reminder_sent_at?: string | null;
  reminder_count?: number | null;
  kunal_pricing_requested_at?: string | null;
  kunal_pricing_requested_by?: string | null;
  kunal_pricing_note?: string | null;
  is_multi_product?: boolean;
  has_items?: boolean;
  crm_contact_id?: string | null;
  sent_to_india?: boolean;
  sent_to_india_at?: string | null;
  sent_to_india_by?: string | null;
  sales_member_id?: string | null;
  target_price?: number | null;
  estimated_value?: number | null;
  quoted_price?: number | null;
  quoted_currency?: string | null;
  accepted_pricing_option_id?: string | null;
  is_archived?: boolean;
  archived_at?: string | null;
  archive_reason?: string | null;
  user_profiles?: {
    full_name: string;
  } | Array<{ full_name: string }> | null;
  [key: string]: any;
}

export interface InquiryKpiCounts {
  total: number;
  active: number;
  needsAttention: number;
  waitingIndia: number;
  waitingCustomer: number;
  priceReady: number;
  quoteSent: number;
  followupDue: number;
  closed: number;
}

export interface InquiryQueryParams {
  datePreset: InquiryDateRangePreset;
  customStartDate?: string | null;
  customEndDate?: string | null;
  page: number;
  pageSize: number;
  search: string;
  statusFilter: string;
  assignedTo: string;
  sortBy: 'inquiry_date' | 'created_at' | 'inquiry_number' | 'company_name' | 'product_name';
  sortDir: 'asc' | 'desc';
}

export const DEFAULT_INQUIRY_QUERY_PARAMS: InquiryQueryParams = {
  datePreset: 'last_1_month',
  customStartDate: null,
  customEndDate: null,
  page: 1,
  pageSize: INQUIRY_PAGE_SIZE,
  search: '',
  statusFilter: 'all',
  assignedTo: 'all',
  sortBy: 'inquiry_date',
  sortDir: 'desc',
};

export const CRM_INQUIRY_SELECT_FIELDS = `
  id, inquiry_number, inquiry_date, product_name, specification, quantity,
  company_name, customer_id, contact_person, contact_email, contact_phone,
  supplier_name, requested_make, supplier_country, status, pipeline_status, priority,
  purchase_price, purchase_price_currency, offered_price, offered_price_currency,
  delivery_date, delivery_date_expected, delivery_terms, remarks, internal_notes, assigned_to, created_at,
  updated_at, next_follow_up, last_contact_date, price_ready, source_status,
  source_type, document_status, kunal_price_status, quote_status, quote_sent_at,
  last_sourcing_sent_at, last_reminder_sent_at, reminder_count, aceerp_no,
  lost_reason, lost_at, lost_reason_code, competitor_name, competitor_price,
  coa_required, coa_sent, coa_sent_at, coa_sent_date, msds_sent, msds_sent_date,
  sample_required, sample_sent, sample_sent_at, sample_sent_date, price_required,
  price_quoted, price_quoted_date, price_sent_at, agency_letter_required,
  agency_letter_sent_at, others_required, others_sent_at, mail_subject, email_subject,
  source_email_id, is_multi_product, has_items, crm_contact_id, kunal_pricing_requested_at,
  kunal_pricing_requested_by, kunal_pricing_note, sent_to_india, sent_to_india_at,
  sent_to_india_by, sales_member_id, target_price, estimated_value, quoted_price,
  quoted_currency, accepted_pricing_option_id,
  canonical_inquiry_id, duplicate_match_status, duplicate_match_confidence,
  duplicate_match_reason, is_revised_quotation,
  user_profiles:assigned_to (full_name)
`;

const KPI_SELECT_FIELDS = `
  id, status, pipeline_status, quote_status, quote_sent_at, price_sent_at, price_quoted,
  last_sourcing_sent_at, last_reminder_sent_at, source_status, document_status,
  price_ready, kunal_price_status, supplier_name, purchase_price, offered_price,
  coa_required, coa_sent, coa_sent_at, sample_required, sample_sent, sample_sent_at,
  agency_letter_required, agency_letter_sent_at, others_required, others_sent_at,
  next_follow_up, canonical_inquiry_id, is_archived
`;

export function buildInquiryQueryKey(params: InquiryQueryParams): string {
  return JSON.stringify([
    params.datePreset,
    params.customStartDate ?? null,
    params.customEndDate ?? null,
    params.page,
    params.pageSize,
    params.search.trim().toLowerCase(),
    params.statusFilter,
    params.assignedTo,
    params.sortBy,
    params.sortDir,
  ]);
}

export const VALID_PIPELINE_STATUSES = [
  'new',
  'in_progress',
  'follow_up',
  'won',
  'lost',
  'on_hold',
] as const;

export function normalizeCrmStatusFilter(raw: string | null | undefined): string {
  const val = (raw || '').trim().toLowerCase();
  if (!val) return 'all';
  if (val === 'sourcing' || val === 'waiting_supplier') return 'waiting_india';
  if (val === 'quoted') return 'quote_sent';
  if (val === 'needs_action') return 'needs_attention';
  if (val === 'won' || val === 'lost') return 'closed';
  return val;
}

export function isInquiryNeedsAttention(
  row: Record<string, any>,
  nowMs: number = Date.now()
): boolean {
  if (isInquiryClosed(row as any)) return false;

  const opStatus = getOperationalStatus(row as any, undefined, nowMs);
  const isNeedsReview = row.kunal_price_status === 'pending' && row.source_status === 'partial_received';

  return (
    isNeedsReview ||
    opStatus.key === 'ready_to_quote' ||
    opStatus.key === 'enter_offer_price' ||
    opStatus.key === 'coa_pending' ||
    opStatus.key === 'required_docs_pending' ||
    opStatus.key === 'supplier_followup_due' ||
    opStatus.key === 'customer_followup_due' ||
    (!row.supplier_name && !row.purchase_price && !hasSourcingStarted(row as any))
  );
}

export function computeKpiCounts(rows: Array<Record<string, any>>): InquiryKpiCounts {
  const now = Date.now();
  let total = 0;
  let active = 0;
  let needsAttention = 0;
  let waitingIndia = 0;
  let waitingCustomer = 0;
  let priceReady = 0;
  let quoteSent = 0;
  let followupDue = 0;
  let closed = 0;

  for (const row of rows) {
    total++;
    const isClosed = isInquiryClosed(row as any);
    const isQuoted = isQuotationSent(row as any);
    const isPriceReady = isInquiryPriceReady(row as any);
    const hasSupplierSent = hasSourcingStarted(row as any);
    const genuinelyNeedsAction = isInquiryNeedsAttention(row, now);
    const isFollowupDue = isCustomerFollowupDue(row as any, now) || isSupplierFollowupDue(row as any, now);

    const isLinkedDuplicate = Boolean(row.canonical_inquiry_id);
    if (isClosed) {
      closed++;
    } else if (!isLinkedDuplicate) {
      active++;
      if (genuinelyNeedsAction) needsAttention++;
      if (!isQuoted && (hasSupplierSent || (!row.supplier_name && !row.purchase_price))) {
        waitingIndia++;
      }
      if (isQuoted) {
        waitingCustomer++;
        quoteSent++;
      }
      if (isPriceReady) {
        priceReady++;
      }
      if (isFollowupDue) {
        followupDue++;
      }
    }
  }

  return { total, active, needsAttention, waitingIndia, waitingCustomer, priceReady, quoteSent, followupDue, closed };
}

function applyBaseFilters(query: any, params: InquiryQueryParams) {
  query = query.eq('is_archived', false);
  const { startDate, endDate } = getJakartaDateBounds(params.datePreset, new Date(), {
    startDate: params.customStartDate,
    endDate: params.customEndDate,
  });
  if (startDate) query = query.gte('inquiry_date', startDate);
  if (endDate) query = query.lte('inquiry_date', endDate);

  const q = params.search.trim();
  if (q) {
    const safeQ = q.replace(/[%_,]/g, ' ').trim();
    if (safeQ) {
      query = query.or(
        `inquiry_number.ilike.%${safeQ}%,company_name.ilike.%${safeQ}%,product_name.ilike.%${safeQ}%,supplier_name.ilike.%${safeQ}%,contact_person.ilike.%${safeQ}%`
      );
    }
  }

  if (params.assignedTo !== 'all') {
    if (params.assignedTo === 'unassigned') {
      query = query.is('assigned_to', null);
    } else {
      query = query.eq('assigned_to', params.assignedTo);
    }
  }

  return query;
}

function applyStatusFilter(query: any, statusFilter: string) {
  const normalizedFilter = normalizeCrmStatusFilter(statusFilter);
  const tomorrowIso = new Date(Date.now() + 86400000).toISOString();
  switch (normalizedFilter) {
    case 'active':
      return query.not('pipeline_status', 'in', '(won,lost)');
    case 'closed':
      return query.in('pipeline_status', ['won', 'lost']);
    case 'price_ready':
      // Only canonical pipeline_status_enum (new,in_progress,follow_up,won,lost,on_hold)
      // and inquiry_status (new,price_quoted,coa_pending,sample_sent,negotiation,po_received,won,lost,on_hold).
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .or('status.is.null,status.not.in.(won,lost,price_quoted)')
        .is('canonical_inquiry_id', null)
        .eq('price_ready', true)
        .is('quote_sent_at', null)
        .is('price_sent_at', null)
        .or('price_quoted.is.null,price_quoted.eq.false')
        .or('quote_status.is.null,quote_status.eq.not_sent,quote_status.eq.draft');
    case 'quote_sent':
    case 'waiting_customer':
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .is('canonical_inquiry_id', null)
        .or('quote_sent_at.not.is.null,price_quoted.eq.true,quote_status.in.(sent,follow_up_due)');
    case 'waiting_india':
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .is('canonical_inquiry_id', null)
        .or('last_sourcing_sent_at.not.is.null,source_status.in.(sent,waiting_reply),and(supplier_name.is.null,purchase_price.is.null)');
    case 'needs_sourcing':
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .is('canonical_inquiry_id', null)
        .or('supplier_name.is.null,source_status.eq.not_sent');
    case 'needs_review':
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .is('canonical_inquiry_id', null)
        .eq('kunal_price_status', 'pending')
        .eq('source_status', 'partial_received');
    case 'followup_due':
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .is('canonical_inquiry_id', null)
        .or(`next_follow_up.lte.${tomorrowIso},quote_status.eq.follow_up_due`);
    case 'needs_attention':
      return query
        .not('pipeline_status', 'in', '(won,lost)')
        .is('canonical_inquiry_id', null)
        .or(`kunal_price_status.eq.pending,price_ready.eq.true,next_follow_up.lte.${tomorrowIso},and(supplier_name.is.null,purchase_price.is.null)`);
    case 'all':
    default:
      return query;
  }
}

interface QueryCacheEntry {
  rows: Inquiry[];
  totalCount: number;
  kpiCounts: InquiryKpiCounts;
  fetchedAt: number;
}

const queryCache = new Map<string, QueryCacheEntry>();
const inFlightRequests = new Map<string, Promise<Inquiry[]>>();
let activeParams: InquiryQueryParams = { ...DEFAULT_INQUIRY_QUERY_PARAMS };
let activeRows: Inquiry[] = [];
let activeTotalCount: number = 0;

export function invalidateCrmInquiriesCache(source?: string) {
  queryCache.clear();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('crm-inquiries-invalidated', { detail: { source } }));
  }
}
let activeKpiCounts: InquiryKpiCounts = computeKpiCounts([]);
let latestRequestSeq = 0;
let cachedStaffList: Array<{ id: string; full_name: string }> | null = null;
let inFlightStaffPromise: Promise<Array<{ id: string; full_name: string }>> | null = null;
let lastError: string | null = null;
const subscribers = new Set<() => void>();

function notifySubscribers() {
  subscribers.forEach((cb) => {
    try {
      cb();
    } catch (err) {
      console.error('[useCrmInquiries] subscriber notification error:', err);
    }
  });
}

export function resetInquiriesCacheForTesting(): void {
  queryCache.clear();
  inFlightRequests.clear();
  activeParams = { ...DEFAULT_INQUIRY_QUERY_PARAMS };
  activeRows = [];
  activeTotalCount = 0;
  activeKpiCounts = computeKpiCounts([]);
  latestRequestSeq = 0;
  lastError = null;
}

export function getCachedKpiCounts(): InquiryKpiCounts {
  return activeKpiCounts;
}

/**
 * Authoritative inquiry fetcher with full server-side filtering, sorting,
 * pagination, per-filter-key caching, single-flight deduplication, and stale-response protection.
 */
export async function fetchInquiries(options?: Partial<InquiryQueryParams> & { force?: boolean }): Promise<Inquiry[]> {
  const force = options?.force ?? false;
  const nextParams: InquiryQueryParams = {
    ...activeParams,
    ...(options?.datePreset !== undefined ? { datePreset: options.datePreset } : {}),
    ...(options?.page !== undefined ? { page: Math.max(1, options.page) } : {}),
    ...(options?.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
    ...(options?.search !== undefined ? { search: options.search } : {}),
    ...(options?.statusFilter !== undefined ? { statusFilter: options.statusFilter } : {}),
    ...(options?.assignedTo !== undefined ? { assignedTo: options.assignedTo } : {}),
    ...(options?.sortBy !== undefined ? { sortBy: options.sortBy } : {}),
    ...(options?.sortDir !== undefined ? { sortDir: options.sortDir } : {}),
  };

  activeParams = nextParams;
  const queryKey = buildInquiryQueryKey(nextParams);
  const now = Date.now();

  const cached = queryCache.get(queryKey);
  if (!force && cached && now - cached.fetchedAt < 30_000) {
    latestRequestSeq++;
    activeRows = cached.rows;
    activeTotalCount = cached.totalCount;
    activeKpiCounts = cached.kpiCounts;
    lastError = null;
    notifySubscribers();
    return cached.rows;
  }

  const existingInFlight = inFlightRequests.get(queryKey);
  if (existingInFlight) {
    const reuseSeq = ++latestRequestSeq;
    const rows = await existingInFlight;
    if (reuseSeq === latestRequestSeq) {
      const reused = queryCache.get(queryKey);
      if (reused) {
        activeRows = reused.rows;
        activeTotalCount = reused.totalCount;
        activeKpiCounts = reused.kpiCounts;
        lastError = null;
        notifySubscribers();
      }
    }
    return queryCache.get(queryKey)?.rows ?? rows;
  }

  const mySeq = ++latestRequestSeq;

  const from = (nextParams.page - 1) * nextParams.pageSize;
  const to = from + nextParams.pageSize - 1;

  const promise = (async () => {
    try {
      let listQuery = applyBaseFilters(
        supabase.from('crm_inquiries').select(CRM_INQUIRY_SELECT_FIELDS, { count: 'exact' }),
        nextParams
      );
      listQuery = applyStatusFilter(listQuery, nextParams.statusFilter);
      listQuery = listQuery.order(nextParams.sortBy, { ascending: nextParams.sortDir === 'asc' });
      if (nextParams.sortBy !== 'created_at') {
        listQuery = listQuery.order('created_at', { ascending: false });
      }
      listQuery = listQuery.range(from, to);

      const { data, count, error } = await listQuery;
      if (error) throw error;

      const rows = (data as unknown as Inquiry[]) || [];
      const totalCount = typeof count === 'number' ? count : rows.length;

      // Compute KPI counts across ALL matching rows in the active date/search/staff scope
      let kpiCounts: InquiryKpiCounts;
      if (totalCount <= nextParams.pageSize && nextParams.statusFilter === 'all') {
        kpiCounts = computeKpiCounts(rows);
      } else {
        const kpiQuery = applyBaseFilters(
          supabase.from('crm_inquiries').select(KPI_SELECT_FIELDS),
          nextParams
        );
        const { data: kpiRows } = await kpiQuery;
        kpiCounts = computeKpiCounts((kpiRows as Array<Record<string, any>>) || rows);
      }

      const entry: QueryCacheEntry = {
        rows,
        totalCount,
        kpiCounts,
        fetchedAt: Date.now(),
      };
      queryCache.set(queryKey, entry);
      inFlightRequests.delete(queryKey);

      // Guard against stale responses overwriting a newer filter/page selection
      if (mySeq === latestRequestSeq) {
        activeRows = rows;
        activeTotalCount = totalCount;
        activeKpiCounts = kpiCounts;
        lastError = null;
        notifySubscribers();
      }
      return rows;
    } catch (err: any) {
      inFlightRequests.delete(queryKey);
      console.error('[useCrmInquiries] Error loading inquiries:', err);
      if (mySeq === latestRequestSeq) {
        lastError = err?.message || 'Failed to load inquiries';
        notifySubscribers();
      }
      throw err;
    } finally {
      inFlightRequests.delete(queryKey);
    }
  })();

  inFlightRequests.set(queryKey, promise);
  return promise;
}

export async function fetchStaffList(options?: { force?: boolean }): Promise<Array<{ id: string; full_name: string }>> {
  if (!options?.force && cachedStaffList !== null) {
    return cachedStaffList;
  }
  if (inFlightStaffPromise) {
    return inFlightStaffPromise;
  }

  inFlightStaffPromise = (async () => {
    try {
      const { data, error } = await supabase
        .from('user_profiles')
        .select('id, full_name')
        .order('full_name', { ascending: true });

      if (error) throw error;
      cachedStaffList = Array.isArray(data) ? data : data ? [data as any] : [];
      notifySubscribers();
      return cachedStaffList;
    } catch (err) {
      console.error('[useCrmInquiries] Error loading staff list:', err);
      return cachedStaffList || [];
    } finally {
      inFlightStaffPromise = null;
    }
  })();

  return inFlightStaffPromise;
}

export function invalidateInquiriesCache(): void {
  queryCache.clear();
}

export function updateCachedInquiry(updated: Partial<Inquiry> & { id: string }): void {
  activeRows = activeRows.map((inq) => (inq.id === updated.id ? { ...inq, ...updated } : inq));
  for (const [k, entry] of queryCache.entries()) {
    queryCache.set(k, {
      ...entry,
      rows: entry.rows.map((inq) => (inq.id === updated.id ? { ...inq, ...updated } : inq)),
    });
  }
  notifySubscribers();
}

export function useCrmInquiries() {
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState<boolean>(activeRows.length === 0);

  useEffect(() => {
    let isMounted = true;
    const onChange = () => {
      if (isMounted) {
        setLoading(inFlightRequests.size > 0);
        setTick((t) => t + 1);
      }
    };

    subscribers.add(onChange);

    const onInvalidated = () => {
      if (isMounted) {
        void fetchInquiries({ force: true });
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('crm-inquiries-invalidated', onInvalidated);
    }

    const activeKey = buildInquiryQueryKey(activeParams);
    if (!queryCache.has(activeKey)) {
      setLoading(true);
      fetchInquiries()
        .catch(() => {})
        .finally(() => {
          if (isMounted) setLoading(false);
        });
    } else if (inFlightRequests.has(activeKey)) {
      setLoading(true);
      inFlightRequests
        .get(activeKey)!
        .catch(() => {})
        .finally(() => {
          if (isMounted) setLoading(false);
        });
    }

    if (!cachedStaffList) {
      fetchStaffList().catch(() => {});
    }

    return () => {
      isMounted = false;
      subscribers.delete(onChange);
      if (typeof window !== 'undefined') {
        window.removeEventListener('crm-inquiries-invalidated', onInvalidated);
      }
    };
  }, []);

  const refresh = useCallback(async (opts?: Partial<InquiryQueryParams> & { force?: boolean }) => {
    setLoading(true);
    try {
      await Promise.allSettled([
        fetchInquiries({ force: opts?.force ?? true, ...opts }),
        fetchStaffList({ force: opts?.force ?? false }),
      ]);
    } finally {
      setLoading(false);
    }
  }, []);

  const setDatePreset = useCallback(async (datePreset: InquiryDateRangePreset) => {
    setLoading(true);
    try {
      await fetchInquiries({ force: true, datePreset, customStartDate: null, customEndDate: null, page: 1 });
    } finally {
      setLoading(false);
    }
  }, []);

  const setCustomDateRange = useCallback(async (customStartDate: string | null, customEndDate: string | null) => {
    setLoading(true);
    try {
      await fetchInquiries({ force: true, datePreset: 'custom', customStartDate, customEndDate, page: 1 });
    } finally {
      setLoading(false);
    }
  }, []);

  const setPage = useCallback(async (page: number) => {
    setLoading(true);
    try {
      await fetchInquiries({ force: true, page });
    } finally {
      setLoading(false);
    }
  }, []);

  const setQueryFilters = useCallback(
    async (partial: Partial<Omit<InquiryQueryParams, 'pageSize'>>) => {
      setLoading(true);
      try {
        await fetchInquiries({ force: true, page: 1, ...partial });
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const totalPages = Math.max(1, Math.ceil(activeTotalCount / activeParams.pageSize));

  return {
    inquiries: activeRows,
    totalCount: activeTotalCount,
    kpiCounts: activeKpiCounts,
    page: activeParams.page,
    pageSize: activeParams.pageSize,
    totalPages,
    datePreset: activeParams.datePreset,
    customStartDate: activeParams.customStartDate ?? null,
    customEndDate: activeParams.customEndDate ?? null,
    queryParams: activeParams,
    setDatePreset,
    setCustomDateRange,
    setPage,
    setQueryFilters,
    staffList: cachedStaffList || [],
    loading,
    error: lastError,
    refresh,
    updateInquiry: updateCachedInquiry,
  };
}
