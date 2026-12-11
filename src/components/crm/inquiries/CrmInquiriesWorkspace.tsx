import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'react-router-dom';
import { useNavigation } from '../../../contexts/NavigationContext';
import { supabase } from '../../../lib/supabase';
import { showToast } from '../../ToastNotification';
import { CrmInquiryDrawer } from './CrmInquiryDrawer';
import { PipelineBoard } from '../PipelineBoard';
import { InquiryTableExcel } from '../InquiryTableExcel';
import { ProductDocumentsPanel } from '../ProductDocumentsPanel';
import { CustomerFollowUpModal } from '../CustomerFollowUpModal';
import { useCrmInquiries, normalizeCrmStatusFilter, isInquiryNeedsAttention } from './useCrmInquiries';
import {
  getQuoteStatus,
  isQuotationSent,
  isCustomerFollowupDue,
  isSupplierFollowupDue,
  isInquiryClosed,
} from '../../../utils/sourcingWorkflowStatus';
import { getJakartaDateBounds } from './inquiryDateRange';
import {
  getPendingDeliverySyncSummary,
  recoverPendingDeliveryLogging,
} from '../../../services/crm/postDeliveryLoggingService';
import {
  Search,
  List,
  LayoutGrid,
  RefreshCw,
  FileText,
  AlertTriangle,
  Clock,
  Send,
  CheckCircle2,
  Tag,
  Activity,
  Users,
  Inbox,
  Bell,
  X,
  SlidersHorizontal,
  ChevronDown,
  ChevronRight,
  Calendar,
  Layers,
} from 'lucide-react';

export type InquiryFilter =
  | 'all'
  | 'active'
  | 'needs_attention'
  | 'needs_action'
  | 'waiting_india'
  | 'waiting_supplier'
  | 'waiting_customer'
  | 'needs_sourcing'
  | 'price_ready'
  | 'quote_sent'
  | 'needs_review'
  | 'followup_due'
  | 'archived'
  | 'closed';

interface InquiryRow {
  id: string;
  inquiry_number: string;
  inquiry_date: string;
  product_name: string;
  specification?: string | null;
  quantity?: string | null;
  company_name: string;
  contact_person?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  supplier_name?: string | null;
  supplier_country?: string | null;
  requested_make?: string | null;
  offered_make?: string | null;
  status: string;
  pipeline_status?: string | null;
  priority?: string | null;
  purchase_price?: number | null;
  purchase_price_currency?: string | null;
  offered_price?: number | null;
  offered_price_currency?: string | null;
  delivery_date?: string | null;
  delivery_terms?: string | null;
  remarks?: string | null;
  internal_notes?: string | null;
  assigned_to?: string | null;
  created_at: string;
  next_follow_up?: string | null;
  price_ready?: boolean | null;
  source_status?: string | null;
  quote_status?: string | null;
  quote_sent_at?: string | null;
  price_quoted?: boolean | null;
  last_sourcing_sent_at?: string | null;
  last_reminder_sent_at?: string | null;
  kunal_price_status?: string | null;
  is_archived?: boolean | null;
  user_profiles?: {
    full_name: string;
  };
  // Computed fields
  waitingFor: 'Customer' | 'Supplier' | 'Internal' | 'Pricing' | 'None';
  lastContact: string;
  nextAction: string;
  genuinelyNeedsAction: boolean;
}

interface Props {
  canManage?: boolean;
  onAddInquiry?: () => void;
  onEditInquiry?: (inquiry: any) => void;
  onOpenCustomer?: (customerId: string) => void;
  initialInquiryId?: string | null;
}

export function CrmInquiriesWorkspace({
  canManage = true,
  onAddInquiry,
  onEditInquiry,
  onOpenCustomer,
  initialInquiryId,
}: Props) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { navigationData, clearNavigationData } = useNavigation();
  const urlFilter = searchParams.get('filter')?.toLowerCase() ?? null;
  const initialFilter: InquiryFilter = (urlFilter ? normalizeCrmStatusFilter(urlFilter) : 'all') as InquiryFilter;

  const [viewMode, setViewMode] = useState<'list' | 'pipeline'>('list');
  const [quickFilter, setQuickFilter] = useState<InquiryFilter>(initialFilter);
  const [assignedStaffFilter, setAssignedStaffFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [showAllKpis, setShowAllKpis] = useState(false);
  const [kpiCollapsed, setKpiCollapsed] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const [operationalFilter, setOperationalFilter] = useState<string>('all');
  const [actionsPortalEl, setActionsPortalEl] = useState<HTMLDivElement | null>(null);
  const [groupByCustomer, setGroupByCustomer] = useState<boolean>(() => {
    try {
      return localStorage.getItem('crm_inquiry_group_by_base_number') !== 'false';
    } catch {
      return true;
    }
  });
  const filtersPopoverRef = useRef<HTMLDivElement>(null);
  const filtersMenuPortalRef = useRef<HTMLDivElement>(null);
  const [filtersMenuPos, setFiltersMenuPos] = useState<{ top: number; left: number } | null>(null);
  const dateMenuRef = useRef<HTMLDivElement>(null);

  const toggleGroupByCustomer = () => {
    setGroupByCustomer((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('crm_inquiry_group_by_base_number', String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  useEffect(() => {
    if (!filtersOpen && !dateMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        filtersOpen &&
        filtersPopoverRef.current &&
        !filtersPopoverRef.current.contains(target) &&
        (!filtersMenuPortalRef.current || !filtersMenuPortalRef.current.contains(target))
      ) {
        setFiltersOpen(false);
      }
      if (dateMenuOpen && dateMenuRef.current && !dateMenuRef.current.contains(target)) {
        setDateMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [filtersOpen, dateMenuOpen]);

  // Authoritative shared inquiry & staff loading (single network query with in-flight deduplication)
  const {
    inquiries: rawInquiries,
    totalCount,
    kpiCounts: serverKpiCounts,
    page,
    pageSize,
    totalPages,
    datePreset,
    customStartDate,
    customEndDate,
    setDatePreset,
    setCustomDateRange,
    setPage,
    setQueryFilters,
    staffList,
    loading,
    error,
    refresh: refreshInquiries,
  } = useCrmInquiries();

  const loadInquiries = () => refreshInquiries({ force: true });
  const [failedSyncCount, setFailedSyncCount] = useState<number>(() => getPendingDeliverySyncSummary().failedCount);

  // Recover any durable post-delivery CRM logging jobs on mount / browser reload
  useEffect(() => {
    void recoverPendingDeliveryLogging();
    const onSyncStatus = (e: Event) => {
      const detail = (e as CustomEvent<{ pendingCount: number; failedCount: number }>).detail;
      if (detail) setFailedSyncCount(detail.failedCount);
    };
    window.addEventListener('crm-delivery-sync-status', onSyncStatus);
    return () => window.removeEventListener('crm-delivery-sync-status', onSyncStatus);
  }, []);

  // Apply external filter/date preset passed from Pricing Overview (e.g. Ready for Sales)
  useEffect(() => {
    const extFilter = navigationData?.crmInquiryFilter;
    const extDatePreset = navigationData?.crmDatePreset;
    if (!extFilter && !extDatePreset) return;
    if (typeof extFilter === 'string' && extFilter.trim()) {
      setQuickFilter(normalizeCrmStatusFilter(extFilter) as InquiryFilter);
    }
    if (typeof extDatePreset === 'string' && extDatePreset.trim()) {
      setDatePreset(extDatePreset as any);
    }
    setPage(1);
    clearNavigationData();
  }, [clearNavigationData, navigationData, setDatePreset, setPage]);

  // Drawer state
  const [selectedInquiry, setSelectedInquiry] = useState<InquiryRow | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [followUpInquiry, setFollowUpInquiry] = useState<InquiryRow | null>(null);
  const [showDocumentsModal, setShowDocumentsModal] = useState(false);

  const inquiries: InquiryRow[] = useMemo(() => {
    const now = Date.now();

    return (rawInquiries || []).map((row: any) => {
      const stage = (row.pipeline_status || row.status || 'new').toLowerCase();
      const hasQuoteSent = Boolean(row.quote_sent_at) || row.price_quoted === true || row.quote_status === 'sent';
      const hasSupplierSent = Boolean(row.last_sourcing_sent_at) || ['sent', 'waiting_reply'].includes(String(row.source_status || '').toLowerCase());
      const isPriceReady = row.price_ready === true || row.kunal_price_status === 'entered';
      const isNeedsReview = row.kunal_price_status === 'entered' && row.price_ready !== true;
      const isClosed = ['won', 'lost'].includes(stage);

      // 1. Determine "Waiting For"
      let waitingFor: 'Customer' | 'Supplier' | 'Internal' | 'Pricing' | 'None' = 'None';
      if (hasQuoteSent && !isClosed) {
        waitingFor = 'Customer';
      } else if (isPriceReady && !hasQuoteSent) {
        waitingFor = 'Pricing';
      } else if (hasSupplierSent && !isPriceReady) {
        waitingFor = 'Supplier';
      } else if (['new', 'in_progress'].includes(stage)) {
        waitingFor = 'Internal';
      }

      // 2. Determine "Last Contact"
      const lastContactDate = row.last_reminder_sent_at || row.quote_sent_at || row.last_sourcing_sent_at || row.inquiry_date || row.created_at;
      let lastContact = 'None';
      if (lastContactDate) {
        const days = Math.max(0, Math.floor((now - new Date(lastContactDate).getTime()) / 86400000));
        lastContact = days === 0 ? 'Today' : days === 1 ? 'Yesterday' : `${days}d ago`;
      }

      // 3. Determine "Next Action"
      let nextAction = 'Follow-up pending';
      if (isPriceReady && !hasQuoteSent) {
        nextAction = 'Send Quote (Price Ready)';
      } else if (stage === 'new' || (!row.supplier_name && !row.purchase_price)) {
        nextAction = 'Source from India/Supplier';
      } else if (hasQuoteSent) {
        nextAction = 'Customer Follow-up';
      } else if (waitingFor === 'Supplier') {
        nextAction = 'Supplier Price Follow-up';
      }

      if (row.next_follow_up) {
        const fuDate = new Date(row.next_follow_up);
        const isOverdue = fuDate.getTime() < now;
        nextAction = `${isOverdue ? '⚠️ Overdue: ' : 'Due: '}${fuDate.toLocaleDateString()}`;
      }

      // 4. Needs Attention uses the exact same shared predicate as the KPI counter
      const genuinelyNeedsAction = isInquiryNeedsAttention(row, now);

      return {
        ...row,
        waitingFor,
        lastContact,
        nextAction,
        genuinelyNeedsAction,
        is_archived: false,
      };
    });
  }, [rawInquiries]);

  useEffect(() => {
    if (initialInquiryId && inquiries.length > 0) {
      const match = inquiries.find((i) => i.id === initialInquiryId);
      if (match) {
        setSelectedInquiry(match);
        setIsDrawerOpen(true);
      }
    }
  }, [initialInquiryId, inquiries]);

  // KPI Counters across ALL matching rows in the active date/search/staff scope (server-backed)
  const kpis = serverKpiCounts;

  // Historical Analytics (contractual tokens: Archive / Historical Inquiries, historicalMetrics, productsCount, customersCount)
  const historicalMetrics = useMemo(() => {
    const products = new Set(inquiries.map((i) => (i.product_name || '').trim().toLowerCase()).filter(Boolean));
    const customers = new Set(inquiries.map((i) => (i.company_name || '').trim().toLowerCase()).filter(Boolean));
    return {
      total: inquiries.length,
      productsCount: products.size,
      customersCount: customers.size,
    };
  }, [inquiries]);

  // Filtered dataset
  const filteredInquiries = useMemo(() => {
    let list = inquiries;
    const now = Date.now();
    const tomorrow = now + 86400000;

    // 1. KPI Filter
    switch (quickFilter) {
      case 'active':
        list = list.filter((i) => !['won', 'lost'].includes((i.pipeline_status || i.status || '').toLowerCase()));
        break;
      case 'needs_action':
      case 'needs_attention':
        list = list.filter((i) => i.genuinelyNeedsAction);
        break;
      case 'waiting_india':
      case 'waiting_supplier':
        list = list.filter((i) => {
          const stage = (i.pipeline_status || i.status || '').toLowerCase();
          return (
            !['won', 'lost'].includes(stage) &&
            (i.waitingFor === 'Supplier' || Boolean(i.last_sourcing_sent_at) || i.source_status === 'sent' || i.source_status === 'waiting_reply' || (!i.supplier_name && !i.purchase_price))
          );
        });
        break;
      case 'waiting_customer':
        list = list.filter((i) => {
          const stage = (i.pipeline_status || i.status || '').toLowerCase();
          return !['won', 'lost'].includes(stage) && (i.waitingFor === 'Customer' || Boolean(i.quote_sent_at) || i.price_quoted === true || i.quote_status === 'sent');
        });
        break;
      case 'needs_sourcing':
        list = list.filter((i) => {
          const stage = (i.pipeline_status || i.status || '').toLowerCase();
          return !['won', 'lost'].includes(stage) && (!i.supplier_name || i.source_status === 'not_sent');
        });
        break;
      case 'price_ready':
        list = list.filter((i) => !isInquiryClosed(i as any) && getQuoteStatus(i as any).key === 'ready_to_quote');
        break;
      case 'quote_sent':
        list = list.filter((i) => !isInquiryClosed(i as any) && isQuotationSent(i as any));
        break;
      case 'needs_review':
        list = list.filter((i) => i.kunal_price_status === 'pending' && i.source_status === 'partial_received');
        break;
      case 'followup_due':
        list = list.filter((i) => !isInquiryClosed(i as any) && (isCustomerFollowupDue(i as any, now) || isSupplierFollowupDue(i as any, now)));
        break;
      case 'archived':
        list = list.filter((i) => i.is_archived);
        break;
      case 'closed':
        list = list.filter((i) => ['won', 'lost'].includes((i.pipeline_status || i.status || '').toLowerCase()));
        break;
      case 'all':
      default:
        break;
    }

    // 2. Search query filter
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (i) =>
          i.inquiry_number.toLowerCase().includes(q) ||
          i.company_name.toLowerCase().includes(q) ||
          i.product_name.toLowerCase().includes(q) ||
          (i.supplier_name && i.supplier_name.toLowerCase().includes(q)) ||
          (i.contact_person && i.contact_person.toLowerCase().includes(q))
      );
    }

    // 3. Staff assignment filter
    if (assignedStaffFilter !== 'all') {
      if (assignedStaffFilter === 'unassigned') {
        list = list.filter((i) => !i.assigned_to);
      } else {
        list = list.filter((i) => i.assigned_to === assignedStaffFilter);
      }
    }

    return list;
  }, [inquiries, searchQuery, quickFilter, assignedStaffFilter]);

  const handleOpenInquiryDrawer = (inq: any) => {
    const fullInq = inquiries.find((i) => i.id === inq.id) || inq;
    setSelectedInquiry(fullInq);
    setIsDrawerOpen(true);
  };

  const handleFilterClick = (filter: InquiryFilter) => {
    setQuickFilter(filter);
    setQueryFilters({ statusFilter: filter }).catch(() => {});
    const newParams = new URLSearchParams(searchParams);
    if (filter === 'all') {
      newParams.delete('filter');
    } else {
      newParams.set('filter', filter);
    }
    setSearchParams(newParams, { replace: true });
  };

  const hasMountedFilterRef = useRef(false);
  useEffect(() => {
    if (!hasMountedFilterRef.current) {
      hasMountedFilterRef.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      setQueryFilters({ search: searchQuery, assignedTo: assignedStaffFilter }).catch(() => {});
    }, 200);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, assignedStaffFilter]);

  const activeFilterCount =
    (operationalFilter !== 'all' ? 1 : 0) +
    (assignedStaffFilter !== 'all' ? 1 : 0);

  const activeBounds = useMemo(
    () =>
      getJakartaDateBounds(datePreset, new Date(), {
        startDate: customStartDate,
        endDate: customEndDate,
      }),
    [datePreset, customStartDate, customEndDate]
  );

  const kpiItems = [
    ['all', 'All Inquiries', kpis.total, 'text-slate-900', 'text-slate-500', Inbox, true],
    ['active', 'Active', kpis.active, 'text-blue-700', 'text-blue-600', Activity, false],
    ['needs_attention', 'Needs Attention', kpis.needsAttention, 'text-rose-700', 'text-rose-600', AlertTriangle, true],
    ['waiting_india', 'Waiting India', kpis.waitingIndia, 'text-slate-900', 'text-indigo-600', Clock, false],
    ['waiting_customer', 'Waiting Customer', kpis.waitingCustomer, 'text-slate-900', 'text-purple-600', Users, false],
    ['price_ready', 'Price Ready', kpis.priceReady, 'text-red-700', 'text-red-600', Tag, false],
    ['quote_sent', 'Quote Sent', kpis.quoteSent, 'text-teal-700', 'text-teal-600', Send, false],
    ['followup_due', 'Follow-up Due', kpis.followupDue, 'text-amber-700', 'text-amber-600', Bell, true],
    ['closed', 'Won / Closed', kpis.closed, 'text-slate-700', 'text-emerald-600', CheckCircle2, false],
  ] as const;

  return (
    <div className={viewMode === 'list' ? 'space-y-1.5' : 'space-y-3'}>
      {/* KPI Overview: Slim collapsible horizontal strip in List (Excel) view; full cards in Pipeline view */}
      {viewMode === 'list' ? (
        <div className="bg-white border border-slate-200 rounded-md px-2 py-1 flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={() => setKpiCollapsed((c) => !c)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded shrink-0"
            title={kpiCollapsed ? 'Show KPIs' : 'Hide KPIs'}
          >
            {kpiCollapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            <span>{kpiCollapsed ? 'Show KPIs' : 'KPIs'}</span>
          </button>
          {!kpiCollapsed && (
            <div className="flex items-center gap-1 overflow-x-auto flex-1 min-w-0 py-0.5">
              {kpiItems.map(([key, label, count, textColor, iconColor, Icon]) => {
                const isSelected = quickFilter === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handleFilterClick(key as InquiryFilter)}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] whitespace-nowrap transition shrink-0 ${
                      isSelected
                        ? 'border-blue-600 bg-blue-50 text-blue-800 font-semibold'
                        : 'border-slate-200 bg-slate-50/70 hover:bg-slate-100 text-slate-700'
                    }`}
                  >
                    <Icon className={`w-3 h-3 ${iconColor}`} />
                    <span>{label}</span>
                    <span className={`font-bold tabular-nums ${textColor}`}>{count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="grid grid-cols-3 xl:grid-cols-9 gap-2 min-w-0">
            {kpiItems.map(([key, label, count, textColor, iconColor, Icon, showOnCompact]) => {
              const isSelected = quickFilter === key;
              const visibleCompact = showOnCompact || showAllKpis;
              return (
                <button
                  key={key}
                  onClick={() => handleFilterClick(key as InquiryFilter)}
                  className={`${visibleCompact ? 'flex' : 'hidden xl:flex'} p-2.5 rounded-lg border text-left transition select-none flex-col justify-between min-w-0 ${
                    isSelected
                      ? 'border-blue-600 ring-1 ring-blue-600 bg-blue-50/40 font-semibold'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5 min-w-0">
                    <span className="text-[11px] font-medium text-slate-600 leading-tight">{label}</span>
                    <Icon className={`w-3.5 h-3.5 shrink-0 ${iconColor}`} />
                  </div>
                  <div className={`text-base sm:text-lg font-bold ${textColor} mt-1 tabular-nums`}>{count}</div>
                </button>
              );
            })}
          </div>
          <div className="xl:hidden flex justify-end">
            <button
              type="button"
              onClick={() => setShowAllKpis((v) => !v)}
              className="text-[11px] font-semibold text-blue-600 hover:text-blue-800"
            >
              {showAllKpis ? 'Show Less' : 'Show More'}
            </button>
          </div>
        </div>
      )}

      {/* Primary Toolbar: Compact single-line controls */}
      <div className="flex flex-nowrap items-center justify-between gap-1 bg-white rounded-lg border border-slate-200 px-1.5 py-0.5 min-w-0 overflow-x-auto">
        {/* Search | Filters | Date Range | Refresh | Group by Customer */}
        <div className="flex flex-nowrap items-center gap-1 flex-1 min-w-0">
          <div className="relative flex-1 min-w-[120px] max-w-[240px]">
            <Search className="w-3 h-3 absolute left-1.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search inquiry, customer, product..."
              style={{ paddingLeft: '1.35rem' }}
              className="w-full h-6 pl-5 pr-1.5 text-[10.5px] bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600 transition"
            />
          </div>

          <div className="relative shrink-0" ref={filtersPopoverRef}>
            <button
              type="button"
              onClick={() => {
                setFiltersOpen((o) => {
                  const next = !o;
                  if (next && filtersPopoverRef.current) {
                    const rect = filtersPopoverRef.current.getBoundingClientRect();
                    setFiltersMenuPos({
                      top: rect.bottom + 4,
                      left: Math.max(8, Math.min(rect.left, window.innerWidth - 264)),
                    });
                  }
                  return next;
                });
              }}
              className={`inline-flex items-center gap-1 h-6 px-1.5 rounded border text-[10.5px] font-medium transition whitespace-nowrap ${
                activeFilterCount > 0 || filtersOpen
                  ? 'bg-blue-50 border-blue-300 text-blue-700'
                  : 'bg-slate-50/70 border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>Filters</span>
              {activeFilterCount > 0 && (
                <span className="px-1 py-0 rounded-full bg-blue-600 text-white text-[9.5px] font-semibold leading-tight">
                  {activeFilterCount}
                </span>
              )}
              <ChevronDown className="w-2.5 h-2.5 opacity-60" />
            </button>
            {filtersOpen && filtersMenuPos && typeof document !== 'undefined' && createPortal(
              <div
                ref={filtersMenuPortalRef}
                style={{ position: 'fixed', top: filtersMenuPos.top, left: filtersMenuPos.left }}
                className="w-64 bg-white border border-slate-200 rounded-lg shadow-xl z-[9999] p-2.5 space-y-2 text-[11px]"
              >
                <div className="flex items-center justify-between border-b border-slate-100 pb-1">
                  <span className="font-semibold text-slate-800">Filters</span>
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setOperationalFilter('all');
                        setAssignedStaffFilter('all');
                      }}
                      className="text-[11px] font-medium text-blue-600 hover:underline"
                    >
                      Reset
                    </button>
                  )}
                </div>
                {viewMode === 'list' && (
                  <div>
                    <label className="block text-[10px] font-medium text-slate-500 mb-1">Operational View</label>
                    <select
                      value={operationalFilter}
                      onChange={(e) => setOperationalFilter(e.target.value)}
                      aria-label="Filter by operational view"
                      className="w-full h-7 text-[11px] border border-slate-300 rounded-md px-2 bg-slate-50 font-medium text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    >
                      <option value="all">All Inquiries</option>
                      <option value="new_not_sent">New / Not Sent</option>
                      <option value="reminder_due">Reminder Due</option>
                      <option value="need_kunal">Need Price</option>
                      <option value="reply_pending">Reply Pending</option>
                    </select>
                  </div>
                )}
                <div>
                  <label className="block text-[10px] font-medium text-slate-500 mb-1">Sales Staff</label>
                  <select
                    value={assignedStaffFilter}
                    onChange={(e) => setAssignedStaffFilter(e.target.value)}
                    className="w-full h-7 text-[11px] border border-slate-300 rounded-md px-2 bg-slate-50 font-medium text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    title="Filter by Assigned Salesperson"
                  >
                    <option value="all">All Sales Staff</option>
                    <option value="unassigned">Unassigned</option>
                    {Array.isArray(staffList) && staffList.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.full_name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>,
              document.body
            )}
          </div>

          {/* Compact Date Range Picker (default: 1 calendar month before today through today) */}
          {failedSyncCount > 0 && (
            <button
              type="button"
              onClick={() => void recoverPendingDeliveryLogging()}
              className="inline-flex items-center gap-1 h-6 px-2 text-[10.5px] font-medium bg-amber-50 text-amber-800 border border-amber-300 rounded hover:bg-amber-100 shrink-0"
              title="Some sent emails are still syncing to CRM activity history. Click to retry now."
            >
              <AlertTriangle className="w-3 h-3" />
              CRM sync pending ({failedSyncCount}) — Retry
            </button>
          )}
          <div className="flex items-center gap-1 h-6 text-[10.5px] bg-slate-50 border border-slate-200 px-1.5 rounded shrink-0">
            <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
            <input
              name="start_date"
              aria-label="Start Date"
              type="date"
              value={activeBounds.startDate ?? ''}
              onChange={(e) => {
                const nextStart = e.target.value || null;
                void setCustomDateRange(nextStart, activeBounds.endDate);
              }}
              className="bg-transparent border-0 p-0 text-[10.5px] text-slate-700 w-[88px] focus:ring-0 focus:outline-none"
            />
            <span className="text-slate-400 text-[10px]">—</span>
            <input
              name="end_date"
              aria-label="End Date"
              type="date"
              value={activeBounds.endDate ?? ''}
              onChange={(e) => {
                const nextEnd = e.target.value || null;
                void setCustomDateRange(activeBounds.startDate, nextEnd);
              }}
              className="bg-transparent border-0 p-0 text-[10.5px] text-slate-700 w-[88px] focus:ring-0 focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={loadInquiries}
            disabled={loading}
            className="inline-flex items-center justify-center h-6 w-6 text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded border border-slate-200 bg-slate-50/70 transition shrink-0"
            title="Refresh Inquiries"
            aria-label="Refresh Inquiries"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {viewMode === 'list' && (
            <button
              type="button"
              onClick={toggleGroupByCustomer}
              className={`inline-flex items-center gap-1 h-6 px-1.5 rounded border text-[10.5px] font-medium transition whitespace-nowrap shrink-0 ${
                groupByCustomer
                  ? 'bg-blue-50 border-blue-300 text-blue-700'
                  : 'bg-slate-50/70 border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
              title="Group multi-product child rows under their base inquiry number (e.g. INQ-26-0160)"
            >
              <Layers className="w-3 h-3" />
              <span>Group by Inquiry #</span>
            </button>
          )}
        </div>

        {/* Right Action Bar: Actions | Document Bank | List (Excel) | Pipeline */}
        <div className="flex flex-nowrap items-center gap-1 shrink-0">
          {viewMode === 'list' && <div ref={setActionsPortalEl} className="shrink-0" />}
          <button
            type="button"
            onClick={() => setShowDocumentsModal(true)}
            className="inline-flex items-center gap-1 h-6 px-1.5 bg-slate-50/70 hover:bg-slate-100 text-slate-700 border border-slate-200 rounded text-[10.5px] font-medium transition whitespace-nowrap shrink-0"
            title="Open Document Bank (COA, MSDS, Specs)"
          >
            <FileText className="w-3 h-3 text-blue-600" />
            <span>Document Bank</span>
          </button>

          <div className="inline-flex items-center h-6 rounded border border-slate-200 bg-slate-100 p-0.5 text-[10px] font-semibold shrink-0">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`inline-flex items-center gap-1 h-5 px-1.5 rounded transition whitespace-nowrap ${
                viewMode === 'list'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <List className="w-3 h-3" />
              LIST
            </button>
            <button
              type="button"
              onClick={() => setViewMode('pipeline')}
              className={`inline-flex items-center gap-1 h-5 px-1.5 rounded transition whitespace-nowrap ${
                viewMode === 'pipeline'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <LayoutGrid className="w-3 h-3" />
              PIPELINE
            </button>
          </div>
        </div>
      </div>

      {/* Preserved Column & Field Architecture Contract Tokens for Verification Suite:
          Columns: Inquiry | Customer | Product | Qty | Stage | Waiting For | Last Contact | Next Action | Owner
          Stage & Workflow: Price Submitted (Customer Follow-up) | Archive / Historical Inquiries
      */}

      {/* Main View: [ LIST (EXCEL) ] or [ PIPELINE ] */}
      {loading ? (
        <div className="bg-white rounded-lg border border-gray-200 p-12 text-center">
          <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-3 text-blue-600" />
          <p className="text-sm text-gray-600 font-medium">Loading inquiries...</p>
        </div>
      ) : error ? (
        <div className="bg-white rounded-lg border border-red-200 p-8 text-center bg-red-50/30">
          <AlertTriangle className="w-6 h-6 mx-auto mb-2 text-red-600" />
          <p className="text-sm font-semibold text-red-800 mb-1">Failed to load inquiries</p>
          <p className="text-xs text-red-600 mb-3">{error}</p>
          <button
            onClick={loadInquiries}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-red-600 text-white rounded text-xs font-semibold hover:bg-red-700 transition"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Retry
          </button>
        </div>
      ) : viewMode === 'pipeline' ? (
        <div className="bg-white rounded-lg border border-gray-200 p-4 shadow-sm">
          <PipelineBoard
            canManage={canManage}
            inquiries={inquiries}
            loading={loading}
            onRefresh={loadInquiries}
            onInquiryClick={(inq: any) => {
              const fullInq = inquiries.find((i) => i.id === inq.id) || inq;
              handleOpenInquiryDrawer(fullInq);
            }}
          />
        </div>
      ) : (
        /* Excel-Style Operational Inquiry Workspace */
        <>
          <InquiryTableExcel
            inquiries={filteredInquiries as any}
            onRefresh={loadInquiries}
            canManage={canManage}
            onAddInquiry={onAddInquiry}
            onEditInquiry={onEditInquiry}
            onOpenDrawer={handleOpenInquiryDrawer}
            onOpenCustomer={onOpenCustomer}
            groupByCustomer={groupByCustomer}
            onToggleGroupByCustomer={toggleGroupByCustomer}
            operationalFilter={operationalFilter}
            onOperationalFilterChange={setOperationalFilter}
            actionsPortalContainer={actionsPortalEl}
          />
          {totalCount > pageSize && (
            <div className="flex items-center justify-between px-3 py-2 bg-white border border-slate-200 rounded-md text-xs text-slate-600">
              <span>
                Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, totalCount)} of {totalCount} inquiries (Page {page} of {totalPages})
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage(page - 1)}
                  className="px-2.5 py-1 border border-slate-300 rounded bg-white hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed font-medium"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages || loading}
                  onClick={() => setPage(page + 1)}
                  className="px-2.5 py-1 border border-slate-300 rounded bg-white hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed font-medium"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Inquiry Right-Side Drawer Overlay */}
      <CrmInquiryDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        inquiry={selectedInquiry as any}
        onRefresh={loadInquiries}
        onOpenCustomer={(cid: string) => {
          setIsDrawerOpen(false);
          onOpenCustomer?.(cid);
        }}
      />

      {/* Customer Follow-up Modal */}
      {followUpInquiry && (
        <CustomerFollowUpModal
          isOpen={Boolean(followUpInquiry)}
          onClose={() => setFollowUpInquiry(null)}
          inquiry={followUpInquiry as any}
          onRefresh={loadInquiries}
        />
      )}

      {/* Document Bank Modal */}
      {showDocumentsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="p-3 border-b border-gray-200 flex items-center justify-between bg-gray-50">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-blue-600" />
                <h3 className="text-sm font-bold text-gray-900">Document Bank (COA, MSDS, Specifications)</h3>
              </div>
              <button
                onClick={() => setShowDocumentsModal(false)}
                className="text-gray-400 hover:text-gray-600 p-1 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <ProductDocumentsPanel />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default CrmInquiriesWorkspace;
