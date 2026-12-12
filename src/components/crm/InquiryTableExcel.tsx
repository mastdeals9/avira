import React, { lazy, Suspense, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from '../../lib/supabase';
import { syncCrmPriceEditToPricingOptions } from '../../services/pricingSyncService';
import {
  ChevronDown, X, Mail, Phone, FileText, Calendar,
  Flame, ArrowUp, Minus, Send, MessageSquare, CheckSquare,
  Download, FileSpreadsheet, ArrowUpDown, ArrowDown, XCircle, Plus, ChevronRight, Layers, Clock, CheckCircle2, Calculator, Search, ExternalLink, Loader, Upload, Edit2
} from 'lucide-react';
import { Modal } from '../Modal';
import { ResponsiveFilterBar } from '../ui/ResponsiveFilterBar';
import { SearchableSelect } from '../SearchableSelect';
import { updateCachedInquiry } from './inquiries/useCrmInquiries';
import {
  type CellCoord,
  type CrmCustomerOption,
  type NavDirection,
  INQUIRY_EDITABLE_COLUMNS,
  getNextCellCoord,
  parseClipboardGrid,
  buildPasteUpdates,
  groupInquiriesByParentEmail,
  getMissingAceErpInquiries,
  toggleGroupExpansionInSet,
  getGroupSelectionSummary,
  toggleGroupSelectionInSet,
} from './inquiries/inquiryGridUtils';
const GmailLikeComposer = lazy(() => import('./GmailLikeComposer').then(m => ({ default: m.GmailLikeComposer })));
const ManufacturerOptionsManagerModal = lazy(() => import('../pricing/ManufacturerOptionsManagerModal').then(m => ({ default: m.ManufacturerOptionsManagerModal })));
const TaskFormModal = lazy(() => import('../tasks/TaskFormModal').then(m => ({ default: m.TaskFormModal })));
import { OurSideChips } from './OurSideChips';
import { isPurchasePriceReceived } from '../../utils/purchasePriceIndicator';
import { PipelineStatusBadge, pipelineStatusOptions } from './PipelineStatusBadge';
const LostReasonModal = lazy(() => import('./LostReasonModal').then(m => ({ default: m.LostReasonModal })));
import { useAuth } from '../../contexts/AuthContext';
import { useLanguage } from '../../contexts/LanguageContext';
import { getSignedUrlCached } from '../../utils/signedUrlCache';
import { sanitizeExportRows } from '../../utils/csvSafe';
import { canViewAlternativeSources } from '../../utils/permissions';
import { showToast } from '../ToastNotification';
import { MoneyInput } from '../MoneyInput';
import { showConfirm } from '../ConfirmDialog';
import { loadAllRouteRecipients, recipientConfigurationError } from '../../services/sourcingRecipients';
import {
  deriveSourcingRoute,
  getOperationalStatus,
  getQuoteStatus as computeQuoteStatus,
  aggregateParentQuoteStatus,
  aggregateParentOperationalStatus,
  aggregateParentPipelineStatus,
  isSupplierFollowupDue,
  calculateSourcingAging,
  isQuotationSent,
  isInquiryPriceReady,
} from '../../utils/sourcingWorkflowStatus';
import {
  buildVerifiedThreadTargets,
  classifyEmailCorrespondence,
  deduplicateConversationEvents,
  type EmailCorrespondenceClass,
} from '../../utils/crmConversationUtils';
import { scoreCustomerConversationCandidate } from '../../utils/resolveInquiryReplyContext';
import { uploadOptimizedFile } from '../../services/storage/uploadOptimizationService';
import { isInquiryQuotationReady, partitionConsolidatedInquiries, type CustomerQuoteOptionInput } from '../../utils/emailFormatting';
import { fetchConsolidatedSiblingInquiries } from '../../utils/consolidatedQuotation';

interface InquiryItem {
  id: string;
  parent_inquiry_id: string;
  inquiry_number: string;
  product_name: string;
  specification?: string | null;
  quantity: string;
  make?: string | null;
  supplier_name?: string | null;
  supplier_country?: string | null;
  delivery_date?: string | null;
  delivery_date_expected?: string | null;
  delivery_terms?: string | null;
  aceerp_no?: string | null;
  purchase_price?: number | null;
  purchase_price_currency?: string;
  offered_price?: number | null;
  offered_price_currency?: string;
  our_side_status?: string[];
  price_sent_at?: string | null;
  coa_sent_at?: string | null;
  sample_sent_at?: string | null;
  agency_letter_sent_at?: string | null;
  others_sent_at?: string | null;
  price_required?: boolean | null;
  coa_required?: boolean | null;
  sample_required?: boolean | null;
  agency_letter_required?: boolean | null;
  others_required?: boolean | null;
  status: string;
  pipeline_stage: string;
  document_sent: boolean;
  document_sent_at?: string | null;
  remarks?: string | null;
  notes?: string | null;
}

interface Inquiry {
  id: string;
  customer_id?: string | null;
  crm_contact_id?: string | null;
  inquiry_number: string;
  inquiry_date: string;
  product_name: string;
  specification?: string | null;
  quantity: string;
  supplier_name: string | null;
  supplier_country: string | null;
  company_name: string;
  contact_person: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  email_subject?: string | null;
  mail_subject?: string | null;
  source_email_id?: string | null;
  status: string;
  pipeline_status?: string;
  priority: string;
  coa_sent: boolean;
  msds_sent: boolean;
  sample_sent: boolean;
  price_quoted: boolean;
  price_required?: boolean;
  coa_required?: boolean;
  sample_required?: boolean;
  agency_letter_required?: boolean;
  others_required?: boolean;
  price_sent_at?: string | null;
  coa_sent_at?: string | null;
  sample_sent_at?: string | null;
  agency_letter_sent_at?: string | null;
  others_sent_at?: string | null;
  aceerp_no?: string | null;
  purchase_price?: number | null;
  purchase_price_currency?: string;
  offered_price?: number | null;
  offered_price_currency?: string;
  delivery_date?: string | null;
  delivery_date_expected?: string | null;
  delivery_terms?: string | null;
  remarks: string | null;
  is_multi_product?: boolean;
  has_items?: boolean;
  price_ready?: boolean;
  canonical_inquiry_id?: string | null;
  duplicate_match_status?: string | null;
  duplicate_match_reason?: string | null;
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
  kunal_pricing_note?: string | null;
}

interface InquiryDocument {
  id: string;
  inquiry_id: string | null;
  document_type: string;
  make?: string | null;
  product_name?: string | null;
  specification?: string | null;
  is_permanent?: boolean;
  display_file_name?: string | null;
  original_file_name?: string | null;
  storage_path: string;
}

interface InquiryContextEvent {
  id: string;
  source: 'activity' | 'appointment' | 'email' | 'requirement';
  title: string;
  description?: string;
  eventAt: string;
  correspondenceClass?: EmailCorrespondenceClass;
  gmailMessageId?: string | null;
  gmailThreadId?: string | null;
}

interface ColumnFilter {
  column: string;
  values: string[];
}

interface InquiryTableProps {
  inquiries: Inquiry[];
  onRefresh: () => void;
  canManage: boolean;
  onAddInquiry?: () => void;
  onEditInquiry?: (inquiry: Inquiry) => void;
  onOpenDrawer?: (inquiry: Inquiry) => void;
  onOpenCustomer?: (customerId: string) => void;
  groupByCustomer?: boolean;
  onToggleGroupByCustomer?: () => void;
  operationalFilter?: string;
  onOperationalFilterChange?: (value: string) => void;
  actionsPortalContainer?: HTMLElement | null;
}

export function InquiryTableExcel({
  inquiries,
  onRefresh,
  canManage,
  onAddInquiry,
  onEditInquiry,
  onOpenDrawer,
  onOpenCustomer,
  groupByCustomer: controlledGroupByCustomer,
  onToggleGroupByCustomer,
  operationalFilter,
  onOperationalFilterChange,
  actionsPortalContainer,
}: InquiryTableProps) {
  const { profile, hasPermission } = useAuth();
  const { t } = useLanguage();
  // Role-based + individual permission masks:
  // - P.Price (supplier procurement cost): Kunal by default, or explicit Permission Toolbox grant.
  // - O.Price (customer-facing offer price): visible to all users who have CRM access.
  const canSeePPrice = hasPermission('sensitive.crm.internal_pricing');
  const canViewAltSources = hasPermission('sensitive.crm.alternative_sources');
  const isSalesRole = profile?.role === 'sales';
  const canSeeQuoteColumn = hasPermission('module.crm') || hasPermission('action.crm.view');
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [filters, setFilters] = useState<ColumnFilter[]>([]);
  const [productSearch, setProductSearch] = useState('');
  const [internalQuickFilter, setInternalQuickFilter] = useState('all');
  const quickFilter = operationalFilter ?? internalQuickFilter;
  const setQuickFilter = onOperationalFilterChange ?? setInternalQuickFilter;
  const [openFilter, setOpenFilter] = useState<string | null>(null);
  const [filteredData, setFilteredData] = useState<Inquiry[]>(inquiries);
  const [sortConfig, setSortConfig] = useState<{ column: string; direction: 'asc' | 'desc' | null }>({ column: 'inquiry_date', direction: 'desc' });
  const [editingCell, setEditingCell] = useState<{ id: string; field: string } | null>(null);
  const [editValue, setEditValue] = useState('');
  const [activeCell, setActiveCell] = useState<CellCoord | null>(null);
  const [crmCustomers, setCrmCustomers] = useState<CrmCustomerOption[]>([]);
  const [cellSaveState, setCellSaveState] = useState<Record<string, 'saving' | 'saved' | 'error'>>({});
  const [cellErrors, setCellErrors] = useState<Record<string, string>>({});
  const [pasteErrors, setPasteErrors] = useState<Array<{ rowId: string; field: string; message: string }>>([]);
  const [internalGroupByCustomer, setInternalGroupByCustomer] = useState<boolean>(() => {
    try {
      return localStorage.getItem('crm_inquiry_group_by_base_number') !== 'false';
    } catch {
      return true;
    }
  });
  const groupByCustomer = controlledGroupByCustomer ?? internalGroupByCustomer;
  const toggleGroupByCustomer = () => {
    if (onToggleGroupByCustomer) {
      onToggleGroupByCustomer();
      return;
    }
    setInternalGroupByCustomer((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('crm_inquiry_group_by_base_number', String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };
  const [expandedCustomerGroups, setExpandedCustomerGroups] = useState<Set<string>>(new Set());
  const [mobileExpandedIds, setMobileExpandedIds] = useState<Set<string>>(new Set());
  const [mobileEditInquiry, setMobileEditInquiry] = useState<Inquiry | null>(null);
  const [mobileEditForm, setMobileEditForm] = useState<Record<string, any>>({});
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [actionsColumnsExpanded, setActionsColumnsExpanded] = useState(false);
  const actionsBtnRef = useRef<HTMLDivElement>(null);
  const actionsMenuPortalRef = useRef<HTMLDivElement>(null);
  const [actionsMenuPos, setActionsMenuPos] = useState<{ top: number; right: number } | null>(null);
  const saveQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const cellNodeRefs = useRef<Map<string, HTMLElement>>(new Map());
  const latestFieldValuesRef = useRef<Map<string, any>>(new Map());
  const [emailModalOpen, setEmailModalOpen] = useState(false);
  const [selectedInquiryForEmail, setSelectedInquiryForEmail] = useState<Inquiry | null>(null);
  const [selectedInquiriesForEmail, setSelectedInquiriesForEmail] = useState<Inquiry[]>([]);
  const [emailInitialOptionsMap, setEmailInitialOptionsMap] = useState<Record<string, CustomerQuoteOptionInput[]> | undefined>(undefined);
  const [sendPriceClickedAt, setSendPriceClickedAt] = useState<number | undefined>(undefined);
  const [consolidatedPrompt, setConsolidatedPrompt] = useState<{
    selected: Inquiry[];
    allRelated: Inquiry[];
    quotedCount: number;
    pendingCount: number;
  } | null>(null);
  const [optionsManagerInquiry, setOptionsManagerInquiry] = useState<Inquiry | null>(null);
  const [inquiryOptionsMap, setInquiryOptionsMap] = useState<
    Record<
      string,
      Array<{
        id: string;
        inquiry_id: string;
        offered_make: string;
        supplier: string | null;
        selling_price: number | null;
        selling_currency: string | null;
        moq?: string | null;
        packing?: string | null;
        lead_time?: string | null;
        include_in_customer_quote: boolean | null;
        is_selected: boolean | null;
        source_price?: number | null;
        landed_cost_usd?: number | null;
        is_accepted?: boolean | null;
      }>
    >
  >({});
  const [emailMode, setEmailMode] = useState<'price' | 'coa' | 'general' | 'india' | 'china'>('general');
  const [indiaDefaultTo, setIndiaDefaultTo] = useState('');
  const [indiaDefaultCc, setIndiaDefaultCc] = useState('');
  const [indiaDefaultBcc, setIndiaDefaultBcc] = useState('');
  const [logCallModalOpen, setLogCallModalOpen] = useState(false);
  const [callNotes, setCallNotes] = useState('');
  const [followUpModalOpen, setFollowUpModalOpen] = useState(false);
  const [followUpDate, setFollowUpDate] = useState('');
  const [followUpNotes, setFollowUpNotes] = useState('');
  const [createTaskModalOpen, setCreateTaskModalOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [lostReasonModalOpen, setLostReasonModalOpen] = useState(false);
  const [inquiryToMarkLost, setInquiryToMarkLost] = useState<Inquiry | null>(null);
  const [offeredPriceModalOpen, setOfferedPriceModalOpen] = useState(false);
  const [inquiryForOfferedPrice, setInquiryForOfferedPrice] = useState<Inquiry | null>(null);
  const [offeredPriceInput, setOfferedPriceInput] = useState('');
  const [requirementDocumentModalOpen, setRequirementDocumentModalOpen] = useState(false);
  const [inquiryForRequirementDocument, setInquiryForRequirementDocument] = useState<Inquiry | null>(null);
  const [requirementDocumentType, setRequirementDocumentType] = useState<'coa' | 'sample' | 'agency_letter' | 'others' | null>(null);
  const [requirementUploadFiles, setRequirementUploadFiles] = useState<File[]>([]);
  const [requirementUploadNotes, setRequirementUploadNotes] = useState('');
  const [savingRequirementDocument, setSavingRequirementDocument] = useState(false);
  const [editRequirementsModalOpen, setEditRequirementsModalOpen] = useState(false);
  const [requirementsForm, setRequirementsForm] = useState({
    price_required: false,
    coa_required: false,
    sample_required: false,
    agency_letter_required: false,
    others_required: false,
  });
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [inquiryItems, setInquiryItems] = useState<Map<string, InquiryItem[]>>(new Map());
  const [contextEvents, setContextEvents] = useState<InquiryContextEvent[]>([]);
  const [contextLoading, setContextLoading] = useState(false);
  const [appointmentModalOpen, setAppointmentModalOpen] = useState(false);
  const [appointmentDate, setAppointmentDate] = useState('');
  const [appointmentType, setAppointmentType] = useState<'meeting' | 'video_call' | 'phone_call'>('meeting');
  const [appointmentNotes, setAppointmentNotes] = useState('');

  const [inquiryDocuments, setInquiryDocuments] = useState<Map<string, InquiryDocument[]>>(new Map());
  const [documentPreviewOpen, setDocumentPreviewOpen] = useState(false);
  const [documentPreviewTitle, setDocumentPreviewTitle] = useState('Inquiry Documents');
  const [documentPreviewUrl, setDocumentPreviewUrl] = useState<string | null>(null);
  const [documentPreviewBlobUrl, setDocumentPreviewBlobUrl] = useState<string | null>(null);
  const [documentPreviewLoading, setDocumentPreviewLoading] = useState(false);
  const filterRef = useRef<HTMLDivElement>(null);

  const DEFAULT_COLUMN_WIDTHS: Record<string, number> = {
    checkbox: 22,
    inquiry_number: 112,
    inquiry_date: 88,
    company_name: 148,
    product_name: 152,
    specification: 112,
    quantity: 68,
    supplier_name: 120,
    aceerp_no: 90,
    purchase_price: 78,
    offered_price: 78,
    our_side: 108,
    quote_status: 96,
    status_next: 158,
    delivery_date: 86,
    pipeline_status: 108,
    priority: 84,
    mail_subject: 140,
    remarks: 130,
    actions: 96,
  };

  const MIN_COLUMN_WIDTHS: Record<string, number> = {
    checkbox: 20,
    inquiry_number: 108,
    inquiry_date: 84,
    company_name: 120,
    product_name: 120,
    specification: 88,
    quantity: 64,
    supplier_name: 100,
    aceerp_no: 80,
    purchase_price: 72,
    offered_price: 72,
    our_side: 96,
    quote_status: 88,
    status_next: 140,
    delivery_date: 84,
    pipeline_status: 96,
    priority: 76,
    mail_subject: 110,
    remarks: 100,
    actions: 88,
  };

  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(DEFAULT_COLUMN_WIDTHS);
  const [columnVisibility, setColumnVisibility] = useState<Record<string, boolean>>(() => {
    try {
      return {
        checkbox: true,
        inquiry_number: true,
        inquiry_date: true,
        company_name: true,
        product_name: true,
        specification: true,
        quantity: true,
        supplier_name: true,
        aceerp_no: true,
        purchase_price: true,
        offered_price: true,
        our_side: true,
        quote_status: true,
        status_next: true,
        delivery_date: true,
        pipeline_status: true,
        priority: true,
        mail_subject: true,
        remarks: true,
        actions: true,
        ...JSON.parse(localStorage.getItem('crm_inquiry_table_visibility') || '{}'),
      };
    } catch {
      return {};
    }
  });
  const [columnsMenuOpen, setColumnsMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const [editingDocsInquiryId, setEditingDocsInquiryId] = useState<string | null>(null);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const moreActionsRef = useRef<HTMLDivElement>(null);
  const moreActionsPortalRef = useRef<HTMLDivElement>(null);
  const [moreActionsPos, setMoreActionsPos] = useState<{ top: number; left: number } | null>(null);
  const docsPopoverRef = useRef<HTMLDivElement>(null);
  const [resizing, setResizing] = useState<{ column: string; startX: number; startWidth: number } | null>(null);
  const selectedInquiry = filteredData.find(i => selectedRows.has(i.id));

  useEffect(() => {
    if (!moreActionsOpen && !editingDocsInquiryId && !actionsMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        actionsMenuOpen &&
        actionsBtnRef.current &&
        !actionsBtnRef.current.contains(target) &&
        (!actionsMenuPortalRef.current || !actionsMenuPortalRef.current.contains(target))
      ) {
        setActionsMenuOpen(false);
      }
      if (
        moreActionsOpen &&
        moreActionsRef.current &&
        !moreActionsRef.current.contains(target) &&
        (!moreActionsPortalRef.current || !moreActionsPortalRef.current.contains(target))
      ) {
        setMoreActionsOpen(false);
      }
      if (editingDocsInquiryId && docsPopoverRef.current && !docsPopoverRef.current.contains(target)) {
        setEditingDocsInquiryId(null);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [moreActionsOpen, editingDocsInquiryId, actionsMenuOpen]);

  const priorityOptions = [
    { value: 'urgent', label: 'Urgent', icon: <Flame className="w-3 h-3 text-red-600" /> },
    { value: 'high', label: 'High', icon: <ArrowUp className="w-3 h-3 text-orange-600" /> },
    { value: 'medium', label: 'Medium', icon: <Minus className="w-3 h-3 text-gray-400" /> },
    { value: 'low', label: 'Low', icon: <Minus className="w-3 h-3 text-gray-300" /> },
  ];

  useEffect(() => {
    applyFiltersAndSort();
  }, [inquiries, filters, productSearch, quickFilter, sortConfig]);

  // Load CRM customer master (crm_contacts) once for inline customer dropdown & paste resolution
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const { data, error } = await supabase
          .from('crm_contacts')
          .select('id, company_name, contact_person, email, phone')
          .order('company_name', { ascending: true });
        if (!error && mounted && Array.isArray(data)) {
          setCrmCustomers(data as CrmCustomerOption[]);
        }
      } catch (err) {
        console.error('Error loading CRM customers for grid dropdown:', err);
      }
    })();
return () => {
      mounted = false;
    };
  }, []);

  const customerSelectOptions = useMemo(
    () =>
      crmCustomers.map((c) => ({
        value: c.id,
        label: c.company_name,
        keywords: [c.contact_person || '', c.email || '', c.phone || ''].filter(Boolean),
      })),
    [crmCustomers]
  );

  useEffect(() => {
    loadInquiryDocuments();
  }, [inquiries]);

  useEffect(() => () => {
    if (documentPreviewBlobUrl) URL.revokeObjectURL(documentPreviewBlobUrl);
  }, [documentPreviewBlobUrl]);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('crm_inquiry_table_widths_v2') || '{}');
      if (saved && typeof saved === 'object') {
        setColumnWidths(prev => {
          const merged = { ...prev, ...saved };
          for (const key of Object.keys(merged)) {
            const minW = MIN_COLUMN_WIDTHS[key] ?? 64;
            if (typeof merged[key] === 'number' && merged[key] < minW) {
              merged[key] = minW;
            }
          }
          return merged;
        });
      }
    } catch {
      // ignore invalid localStorage
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    localStorage.setItem('crm_inquiry_table_widths_v2', JSON.stringify(columnWidths));
  }, [columnWidths]);

  useEffect(() => {
    localStorage.setItem('crm_inquiry_table_visibility', JSON.stringify(columnVisibility));
  }, [columnVisibility]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (filterRef.current && !filterRef.current.contains(event.target as Node)) {
        setOpenFilter(null);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!resizing) return;
      const delta = e.clientX - resizing.startX;
      const minW = MIN_COLUMN_WIDTHS[resizing.column] ?? 56;
      const newWidth = Math.max(minW, resizing.startWidth + delta);
      setColumnWidths(prev => ({ ...prev, [resizing.column]: newWidth }));
    };

    const handleMouseUp = () => {
      setResizing(null);
    };

    if (resizing) {
      document.addEventListener('mousemove', handleMouseMove);
      document.addEventListener('mouseup', handleMouseUp);
return () => {
        document.removeEventListener('mousemove', handleMouseMove);
        document.removeEventListener('mouseup', handleMouseUp);
      };
    }
  }, [resizing]);

  useEffect(() => {
    if (!selectedInquiry?.id) {
      setContextEvents([]);
      return;
    }
    loadInquiryContextTimeline(selectedInquiry);
  }, [selectedInquiry?.id, selectedInquiry?.crm_contact_id]);

  useEffect(() => {
    const ids = Array.from(
      new Set(
        inquiries
          .flatMap(i => [i.id, i.canonical_inquiry_id])
          .filter((v): v is string => Boolean(v))
      )
    );
    if (ids.length === 0) {
      setInquiryOptionsMap({});
      return;
    }
    let cancelled = false;
    (async () => {
      if (!canSeePPrice && !canViewAltSources) {
        if (!cancelled) setInquiryOptionsMap({});
        return;
      }
      const { data } = canSeePPrice
        ? await supabase
            .from('crm_inquiry_pricing_options')
            .select('id, inquiry_id, offered_make, supplier, selling_price, selling_currency, moq, packing, lead_time, include_in_customer_quote, is_selected, source_price, landed_cost_usd, is_accepted')
            .in('inquiry_id', ids)
        : await supabase.rpc('get_inquiry_alternative_sources', { p_inquiry_ids: ids });
      if (cancelled || !Array.isArray(data)) return;
      const map: typeof inquiryOptionsMap = {};
      for (const row of data as any[]) {
        if (!row.inquiry_id) continue;
        if (!map[row.inquiry_id]) map[row.inquiry_id] = [];
        map[row.inquiry_id].push(row);
      }
      setInquiryOptionsMap(map);
    })();
    return () => {
      cancelled = true;
    };
  }, [inquiries, canSeePPrice, canViewAltSources]);

  const getInquiryPricingOptions = (inq: Pick<Inquiry, 'id' | 'canonical_inquiry_id'>) => [
    ...(inquiryOptionsMap[inq.id] || []),
    ...(inq.canonical_inquiry_id ? (inquiryOptionsMap[inq.canonical_inquiry_id] || []) : []),
  ];

  const handleResizeStart = (column: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setResizing({
      column,
      startX: e.clientX,
      startWidth: columnWidths[column] || 150,
    });
  };

  const renderResizeHandle = (column: string) => (
    <div
      className="absolute top-0 right-0 w-1.5 h-full cursor-col-resize hover:bg-blue-400/80 z-10"
      onMouseDown={(e) => handleResizeStart(column, e)}
      onClick={(e) => e.stopPropagation()}
      title="Drag to resize column"
    />
  );

  const ResizableHeader = ({
    column,
    label,
    sortable = true,
    className = ''
  }: {
    column: string;
    label: string;
    sortable?: boolean;
    className?: string;
  }) => {
    if (columnVisibility[column] === false) return null;
return (
    <th
      style={{ width: columnWidths[column] }}
      className={`relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300 ${sortable ? 'cursor-pointer hover:bg-gray-100 select-none' : ''} ${className}`}
      onClick={sortable ? () => handleSort(column) : undefined}
    >
      <div className="flex items-center gap-1 pr-1 overflow-hidden">
        <span className="truncate">{label}</span>
        {sortable && getSortIcon(column)}
      </div>
      {renderResizeHandle(column)}
    </th>
    );
  };

  const isColumnVisible = (column: string) => columnVisibility[column] !== false;
  const toggleColumnVisibility = (column: string) => {
    const required = ['checkbox', 'inquiry_number', 'product_name'].includes(column);
    if (required) return;
    setColumnVisibility(prev => ({ ...prev, [column]: !(prev[column] !== false) }));
  };
  const resetTablePrefs = () => {
    localStorage.removeItem('crm_inquiry_table_widths_v2');
    localStorage.removeItem('crm_inquiry_table_widths');
    localStorage.removeItem('crm_inquiry_table_visibility');
    window.location.reload();
  };

  const loadInquiryContextTimeline = async (inquiry: Inquiry) => {
    try {
      setContextLoading(true);

      // Scope inquiry timeline strictly to inquiry_id so inquiries sharing a
      // crm_contact_id remain isolated and unlinked inquiries still retrieve activities.
      const scopedActivitiesPromise = supabase
        .from('crm_activities')
        .select('id, inquiry_id, customer_id, activity_type, subject, description, created_at, follow_up_date')
        .eq('inquiry_id', inquiry.id)
        .order('created_at', { ascending: false })
        .limit(80);

      const scopedEmailQuery = supabase
        .from('crm_email_activities')
        .select('id, inquiry_id, email_type, subject, from_email, to_email, cc_email, sent_date, created_at, gmail_message_id, gmail_thread_id')
        .eq('inquiry_id', inquiry.id)
        .order('sent_date', { ascending: false })
        .limit(40);

      const scopedLinksQuery = supabase
        .from('email_inquiry_links')
        .select('gmail_message_id, gmail_thread_id, link_type, created_by')
        .eq('inquiry_id', inquiry.id)
        .limit(20);

      const scopedReviewsQuery = supabase
        .from('kunal_ai_email_reviews')
        .select('gmail_message_id, gmail_thread_id')
        .eq('matched_inquiry_id', inquiry.id)
        .limit(10);

      const sourceInboxQuery = inquiry.source_email_id
        ? supabase
            .from('crm_email_inbox')
            .select('message_id, thread_id')
            .eq('id', inquiry.source_email_id)
            .maybeSingle()
        : Promise.resolve({ data: null });

      const [
        { data: activities, error: activitiesError },
        { data: emails, error: emailsError },
        { data: inqLinks },
        { data: supplierReviews },
        { data: sourceInbox },
      ] = await Promise.all([
        scopedActivitiesPromise,
        scopedEmailQuery,
        scopedLinksQuery,
        scopedReviewsQuery,
        sourceInboxQuery,
      ]);

      if (activitiesError) throw activitiesError;
      if (emailsError) throw emailsError;

      const supplierIds = new Set<string>();
      for (const r of supplierReviews || []) {
        if (r.gmail_message_id) supplierIds.add(r.gmail_message_id);
        if (r.gmail_thread_id) supplierIds.add(r.gmail_thread_id);
      }

      const linkTypeByMsgId = new Map<string, string>();
      for (const l of inqLinks || []) {
        if (l.gmail_message_id && l.link_type) {
          linkTypeByMsgId.set(l.gmail_message_id, l.link_type);
        }
      }

      // Fetch verified Gmail conversations (mailbox-scoped, lazy-loaded only when timeline opens)
      const verifiedTargets = buildVerifiedThreadTargets({
        links: inqLinks || [],
        supplierThreadOrMsgIds: supplierIds,
        sourceInbox,
      }).slice(0, 4);

      const gmailThreadEvents: InquiryContextEvent[] = [];
      await Promise.all(
        verifiedTargets.map(async (target) => {
          try {
            const { data: threadData } = await supabase.functions.invoke('gmail-inbox-message', {
              body: {
                account: 'crm',
                emailAddress: target.mailbox,
                strictMailbox: true,
                threadId: target.threadId,
                messageId: target.messageId,
                includeThread: true,
              },
            });
            const msgs = Array.isArray(threadData?.thread_messages) && threadData.thread_messages.length > 0
              ? threadData.thread_messages
              : threadData?.message
                ? [threadData.message]
                : [];
            if (target.requiresValidation) {
              const hasStrongMatch = msgs.some((gm: any) =>
                scoreCustomerConversationCandidate(
                  {
                    subject: gm.subject,
                    snippet: gm.snippet || gm.body,
                    from: gm.from,
                    replyTo: gm.replyTo,
                    to: gm.to,
                    cc: gm.cc,
                    date: gm.date,
                  },
                  {
                    contactEmail: inquiry.contact_email,
                    productName: inquiry.product_name,
                    companyName: inquiry.company_name,
                    subjectHint: inquiry.mail_subject || inquiry.email_subject,
                    inquiryNumber: inquiry.inquiry_number,
                  }
                ).hasStrongEvidence
              );
              if (!hasStrongMatch) return;
            }
            for (const gm of msgs) {
              gmailThreadEvents.push({
                id: `gmail-${target.correspondenceClass}-${gm.messageId || gm.threadId}`,
                source: 'email',
                title: gm.subject || 'Gmail Message',
                description: `${gm.from || 'Unknown'}${gm.snippet ? ` — ${gm.snippet}` : ''}`,
                eventAt: gm.date || inquiry.inquiry_date || new Date().toISOString(),
                correspondenceClass: target.correspondenceClass,
                gmailMessageId: gm.messageId || null,
                gmailThreadId: gm.threadId || target.threadId,
              });
            }
          } catch {
            // Keep activity-log fallback if live Gmail fetch is temporarily unavailable
          }
        })
      );

      const activityEvents: InquiryContextEvent[] = (activities || []).map((activity: any) => {
        const appointmentTypes = ['meeting', 'video_call', 'phone_call'];
        const isAppointment = appointmentTypes.includes(activity.activity_type);
        const when = activity.follow_up_date || activity.created_at;
        return {
          id: `activity-${activity.id}`,
          source: isAppointment ? 'appointment' : 'activity',
          title: isAppointment
            ? `${activity.activity_type.replace('_', ' ')} scheduled`
            : (activity.subject || activity.activity_type?.replace('_', ' ') || 'Activity'),
          description: activity.description || undefined,
          eventAt: when,
        };
      });

      const emailActivityEvents: InquiryContextEvent[] = (emails || []).map((email: any) => {
        const linkType = email.gmail_message_id ? linkTypeByMsgId.get(email.gmail_message_id) : undefined;
        const corrClass = classifyEmailCorrespondence({
          from: email.from_email,
          to: email.to_email,
          cc: email.cc_email,
          linkType,
          customerEmail: inquiry.contact_email,
        });
        return {
          id: `email-${email.id}`,
          source: 'email',
          title: `${email.email_type === 'received' ? 'Email received' : 'Email sent'}${email.subject ? `: ${email.subject}` : ''}`,
          description: Array.isArray(email.to_email) ? `To: ${email.to_email.join(', ')}` : undefined,
          eventAt: email.sent_date || email.created_at,
          correspondenceClass: corrClass,
          gmailMessageId: email.gmail_message_id || null,
          gmailThreadId: email.gmail_thread_id || null,
        };
      });

      const dedupedEmails = deduplicateConversationEvents(
        [...gmailThreadEvents, ...emailActivityEvents].map((ev) => ({
          ...ev,
          timestamp: ev.eventAt,
          subject: ev.title,
        }))
      );

      const requirementEvents: InquiryContextEvent[] = [
        inquiry.price_sent_at ? { id: `${inquiry.id}-price`, source: 'requirement', title: 'Price sent', eventAt: inquiry.price_sent_at } : null,
        inquiry.coa_sent_at ? { id: `${inquiry.id}-coa`, source: 'requirement', title: 'COA sent', eventAt: inquiry.coa_sent_at } : null,
        inquiry.sample_sent_at ? { id: `${inquiry.id}-sample`, source: 'requirement', title: 'Sample sent', eventAt: inquiry.sample_sent_at } : null,
        inquiry.agency_letter_sent_at ? { id: `${inquiry.id}-agency`, source: 'requirement', title: 'Agency letter sent', eventAt: inquiry.agency_letter_sent_at } : null,
      ].filter(Boolean) as InquiryContextEvent[];

      const mergedEvents = [...activityEvents, ...dedupedEmails, ...requirementEvents]
        .filter((event) => !!event.eventAt)
        .sort((a, b) => new Date(b.eventAt).getTime() - new Date(a.eventAt).getTime());

      setContextEvents(mergedEvents);
    } catch (error) {
      console.error('Error loading inquiry context timeline:', error);
      setContextEvents([]);
    } finally {
      setContextLoading(false);
    }
  };

  const statusLabel = (value?: string | null) => (value || '').replace(/_/g, ' ') || '-';

  const daysSince = (value?: string | null) => {
    if (!value) return 0;
    const ms = Date.now() - new Date(value).getTime();
    return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86400000)) : 0;
  };

  const isReminderDue = (inquiry: Inquiry) => {
    return isSupplierFollowupDue(inquiry as any);
  };

  const normalizeDocumentTypeLabel = (type: string) => (type === 'SPEC' ? 'Specification' : type);

  const getInquiryDocs = (inquiryId: string) => inquiryDocuments.get(inquiryId) || [];

  const hasValidCoa = (inquiry: Inquiry) => {
    const docs = getInquiryDocs(inquiry.id);
    return docs.some(d => {
      const isCoa = d.document_type?.toUpperCase() === 'COA';
      if (!isCoa) return false;
      if (inquiry.supplier_name && d.make) {
        const sup = inquiry.supplier_name.toLowerCase().trim();
        const mk = d.make.toLowerCase().trim();
        return sup.includes(mk) || mk.includes(sup) || sup === 'any' || sup === 'any, india';
      }
      return true;
    });
  };

  const hasInquiryDocs = (inquiry: Inquiry) => {
    if (inquiry.coa_required) {
      return hasValidCoa(inquiry);
    }
    return getInquiryDocs(inquiry.id).length > 0;
  };

  const getInquiryDocTypeLabels = (inquiry: Inquiry) => Array.from(new Set(getInquiryDocs(inquiry.id).map(doc => normalizeDocumentTypeLabel(doc.document_type))));

  const loadInquiryDocuments = async () => {
    const ids = inquiries.map(i => i.id).filter(Boolean);
    if (ids.length === 0) {
      setInquiryDocuments(new Map());
      return;
    }
    try {
      const { data, error } = await supabase
        .from('crm_product_documents')
        .select('id,inquiry_id,document_type,make,product_name,specification,is_permanent,display_file_name,original_file_name,storage_path')
        .in('inquiry_id', ids);
      if (error) throw error;
      const map = new Map<string, InquiryDocument[]>();
      ((data || []) as InquiryDocument[]).forEach(doc => {
        if (!doc.inquiry_id) return;
        const existing = map.get(doc.inquiry_id) || [];
        existing.push(doc);
        map.set(doc.inquiry_id, existing);
      });
      setInquiryDocuments(map);
    } catch (error) {
      console.error('Error loading inquiry documents:', error);
      setInquiryDocuments(new Map());
    }
  };

  const openDocumentPreview = async (inquiry: Inquiry) => {
    const docs = getInquiryDocs(inquiry.id);
    if (docs.length === 0) {
      showToast({ type: 'error', title: 'No documents', message: 'No uploaded documents are available for this inquiry.' });
      return;
    }
    const firstDoc = docs[0];
    const title = docs.length === 1
      ? (firstDoc.display_file_name || firstDoc.original_file_name || firstDoc.storage_path.split('/').pop() || 'Inquiry Document')
      : `${inquiry.inquiry_number} documents (${docs.length})`;
    setDocumentPreviewTitle(title);
    setDocumentPreviewOpen(true);
    setDocumentPreviewLoading(true);
    setDocumentPreviewUrl(null);
    if (documentPreviewBlobUrl) {
      URL.revokeObjectURL(documentPreviewBlobUrl);
      setDocumentPreviewBlobUrl(null);
    }
    try {
      const signedUrl = await getSignedUrlCached('crm-documents', firstDoc.storage_path, 3600);
      setDocumentPreviewUrl(signedUrl);
      if (!signedUrl) return;
      const res = await fetch(signedUrl);
      if (!res.ok) return;
      const blob = await res.blob();
      setDocumentPreviewBlobUrl(URL.createObjectURL(blob));
    } catch (error) {
      console.error('Error opening document preview:', error);
      setDocumentPreviewBlobUrl(null);
    } finally {
      setDocumentPreviewLoading(false);
    }
  };

  const getQuoteStatus = (inquiry: Inquiry) => {
    return computeQuoteStatus(inquiry as any, getInquiryDocs(inquiry.id));
  };

  const getPendingAction = (inquiry: Inquiry): { label: string; tone: 'warning' | 'info' | 'success' | 'neutral' } => {
    const op = getOperationalStatus(inquiry as any, getInquiryDocs(inquiry.id));
    return { label: op.label, tone: op.tone };
  };

  const getToneBadgeClass = (tone: 'warning' | 'info' | 'success' | 'neutral') => {
    switch (tone) {
      case 'warning':
        return 'bg-amber-50 text-amber-800 border-amber-300';
      case 'info':
        return 'bg-sky-50 text-sky-800 border-sky-300';
      case 'success':
        return 'bg-emerald-50 text-emerald-800 border-emerald-300';
      case 'neutral':
      default:
        return 'bg-gray-100 text-gray-700 border-gray-300';
    }
  };

  const getWorkflowStatus = (inquiry: Inquiry) => {
    const op = getOperationalStatus(inquiry as any, getInquiryDocs(inquiry.id));
    return op.label;
  };

  const workflowStatusClass = (status: string) => {
    switch (status) {
      case 'Price Ready':
      case 'Price & Docs Ready':
        return 'bg-red-50 text-red-700 border-red-300';
      case 'Won':
      case 'Docs Ready':
        return 'bg-emerald-50 text-emerald-700 border-emerald-200';
      case 'Lost':
      case 'Closed':
        return 'bg-gray-100 text-gray-600 border-gray-200';
      case 'Quote Sent':
        return 'bg-sky-50 text-sky-700 border-sky-200';
      case 'Follow-up Due':
        return 'bg-amber-50 text-amber-700 border-amber-200';
      case 'Pricing Pending':
      case 'Supplier Reply Received':
        return 'bg-indigo-50 text-indigo-700 border-indigo-200';
      case 'Awaiting Supplier Reply':
      case 'Sourcing Sent':
        return 'bg-blue-50 text-blue-700 border-blue-200';
      default:
        return 'bg-slate-50 text-slate-700 border-slate-200';
    }
  };

  const workflowTooltip = (inquiry: Inquiry) => [
    `Source: ${statusLabel(inquiry.source_status || 'not_sent')}`,
    `Docs: ${getInquiryDocTypeLabels(inquiry).join(', ') || statusLabel(inquiry.document_status || 'not_required')}`,
    `Pricing: ${inquiry.price_ready || inquiry.kunal_price_status === 'entered' ? 'ready' : 'pending'}`,
    `Quote: ${statusLabel(inquiry.quote_status || (inquiry.price_sent_at ? 'sent' : 'not_sent'))}`,
  ].join(' | ');

  const matchesQuickFilter = (inquiry: Inquiry) => {
    const op = getOperationalStatus(inquiry as any, getInquiryDocs(inquiry.id));
    const q = getQuoteStatus(inquiry);
    switch (quickFilter) {
      case 'new_not_sent':
        return op.key === 'not_sent_to_supplier';
      case 'waiting_india':
        return op.key === 'waiting_for_supplier';
      case 'reminder_due':
        return op.key === 'supplier_followup_due' || op.key === 'customer_followup_due';
      case 'need_kunal':
        return op.key === 'enter_offer_price';
      case 'reply_pending':
        return ['ready_to_quote', 'coa_pending', 'required_docs_pending'].includes(op.key);
      case 'quote_sent':
        return q.key === 'quoted';
      default:
        return true;
    }
  };

  const applyFiltersAndSort = () => {
    let result = [...inquiries];

    if (quickFilter !== 'all') {
      result = result.filter(matchesQuickFilter);
    }

    // Product name search
    if (productSearch.trim()) {
      const q = productSearch.trim().toLowerCase();
      result = result.filter(r =>
        r.product_name?.toLowerCase().includes(q)
      );
    }

    // Apply filters
    filters.forEach(filter => {
      if (filter.values.length > 0) {
        result = result.filter(row => {
          const value = row[filter.column as keyof Inquiry];
          return filter.values.includes(String(value || ''));
        });
      }
    });

    // Apply sorting
    if (sortConfig.column && sortConfig.direction) {
      result.sort((a, b) => {
        const aValue = a[sortConfig.column as keyof Inquiry];
        const bValue = b[sortConfig.column as keyof Inquiry];

        // Handle null/undefined values
        if (aValue == null && bValue == null) return 0;
        if (aValue == null) return sortConfig.direction === 'asc' ? 1 : -1;
        if (bValue == null) return sortConfig.direction === 'asc' ? -1 : 1;

        // Convert to strings for comparison
        const aStr = String(aValue).toLowerCase();
        const bStr = String(bValue).toLowerCase();

        if (sortConfig.direction === 'asc') {
          return aStr > bStr ? 1 : aStr < bStr ? -1 : 0;
        } else {
          return aStr < bStr ? 1 : aStr > bStr ? -1 : 0;
        }
      });
    }

    setFilteredData(result);
  };

  const handleSort = (column: string) => {
    let direction: 'asc' | 'desc' | null = 'asc';

    if (sortConfig.column === column) {
      if (sortConfig.direction === 'asc') {
        direction = 'desc';
      } else if (sortConfig.direction === 'desc') {
        direction = null;
      }
    }

    setSortConfig({ column, direction });
  };

  const getSortIcon = (column: string) => {
    if (sortConfig.column !== column) {
      return <ArrowUpDown className="w-3 h-3 text-gray-400" />;
    }
    if (sortConfig.direction === 'asc') {
      return <ArrowUp className="w-3 h-3 text-blue-600" />;
    }
    if (sortConfig.direction === 'desc') {
      return <ArrowDown className="w-3 h-3 text-blue-600" />;
    }
    return <ArrowUpDown className="w-3 h-3 text-gray-400" />;
  };

  const exportToExcel = async () => {
    setExporting(true);

    try {
      const exportData = filteredData.map(inquiry => ({
        'No.': inquiry.inquiry_number,
        'Date': new Date(inquiry.inquiry_date).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric'
        }),
        'Product': inquiry.product_name,
        'Specification': inquiry.specification || '-',
        'Qty': inquiry.quantity,
        'Supplier': inquiry.supplier_name || '-',
        'Country': inquiry.supplier_country || '-',
        'Company': inquiry.company_name,
        'Mail Subject': inquiry.mail_subject || '-',
        'ACE ERP#': inquiry.aceerp_no || '-',
        'Pipeline': pipelineStatusOptions.find(p => p.value === inquiry.pipeline_status)?.label || '-',
        'Price Needed': inquiry.price_required ? 'Yes' : 'No',
        'COA Needed': inquiry.coa_required ? 'Yes' : 'No',
        'Sample Needed': inquiry.sample_required ? 'Yes' : 'No',
        'Agency Letter Needed': inquiry.agency_letter_required ? 'Yes' : 'No',
        'Others Needed': inquiry.others_required ? 'Yes' : 'No',
        'Price Sent': inquiry.price_sent_at ? 'Yes' : 'No',
        'COA Sent': inquiry.coa_sent_at ? 'Yes' : 'No',
        'Sample Sent': inquiry.sample_sent_at ? 'Yes' : 'No',
        'Agency Letter Sent': inquiry.agency_letter_sent_at ? 'Yes' : 'No',
        'Purchase Price': canSeePPrice && inquiry.purchase_price ? `${inquiry.purchase_price} ${inquiry.purchase_price_currency || 'USD'}` : (canSeePPrice ? '-' : 'Restricted'),
        'Offered Price': canSeeQuoteColumn && inquiry.offered_price ? `${inquiry.offered_price} ${inquiry.offered_price_currency || 'USD'}` : (canSeeQuoteColumn ? '-' : 'Restricted'),
        'Delivery Date': inquiry.delivery_date ? new Date(inquiry.delivery_date).toLocaleDateString('en-GB') : '-',
        'Delivery Terms': inquiry.delivery_terms || '-',
        'Priority': priorityOptions.find(p => p.value === inquiry.priority)?.label || inquiry.priority,
        'Remarks': inquiry.remarks || '-',
      }));

      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(sanitizeExportRows(exportData));

      // Set column widths
      ws['!cols'] = [
        { wch: 15 },  // No.
        { wch: 12 },  // Date
        { wch: 30 },  // Product
        { wch: 20 },  // Specification
        { wch: 10 },  // Qty
        { wch: 20 },  // Supplier
        { wch: 12 },  // Country
        { wch: 25 },  // Company
        { wch: 30 },  // Mail Subject
        { wch: 12 },  // ACE ERP#
        { wch: 15 },  // Pipeline
        { wch: 13 },  // Price Needed
        { wch: 12 },  // COA Needed
        { wch: 15 },  // Sample Needed
        { wch: 20 },  // Agency Letter Needed
        { wch: 12 },  // Price Sent
        { wch: 11 },  // COA Sent
        { wch: 13 },  // Sample Sent
        { wch: 19 },  // Agency Letter Sent
        { wch: 18 },  // Purchase Price
        { wch: 18 },  // Offered Price
        { wch: 15 },  // Delivery Date
        { wch: 18 },  // Delivery Terms
        { wch: 10 },  // Priority
        { wch: 30 },  // Remarks
      ];

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'CRM Inquiries');

      const fileName = `CRM-Inquiries-${new Date().toISOString().split('T')[0]}.xlsx`;
      XLSX.writeFile(wb, fileName);

      showToast({ type: 'success', title: 'Success', message: `Exported ${exportData.length} inquiries to ${fileName}` });
    } catch (error) {
      console.error('Export error:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to export data. Please try again.' });
    } finally {
      setExporting(false);
    }
  };

  const exportToCSV = async () => {
    setExporting(true);

    try {
      const exportData = filteredData.map(inquiry => ({
        'No.': inquiry.inquiry_number,
        'Date': new Date(inquiry.inquiry_date).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric'
        }),
        'Product': inquiry.product_name,
        'Specification': inquiry.specification || '-',
        'Qty': inquiry.quantity,
        'Supplier': inquiry.supplier_name || '-',
        'Country': inquiry.supplier_country || '-',
        'Company': inquiry.company_name,
        'Mail Subject': inquiry.mail_subject || '-',
        'ACE ERP#': inquiry.aceerp_no || '-',
        'Pipeline': pipelineStatusOptions.find(p => p.value === inquiry.pipeline_status)?.label || '-',
        'Price Needed': inquiry.price_required ? 'Yes' : 'No',
        'COA Needed': inquiry.coa_required ? 'Yes' : 'No',
        'Sample Needed': inquiry.sample_required ? 'Yes' : 'No',
        'Agency Letter Needed': inquiry.agency_letter_required ? 'Yes' : 'No',
        'Others Needed': inquiry.others_required ? 'Yes' : 'No',
        'Price Sent': inquiry.price_sent_at ? 'Yes' : 'No',
        'COA Sent': inquiry.coa_sent_at ? 'Yes' : 'No',
        'Sample Sent': inquiry.sample_sent_at ? 'Yes' : 'No',
        'Agency Letter Sent': inquiry.agency_letter_sent_at ? 'Yes' : 'No',
        'Purchase Price': canSeePPrice && inquiry.purchase_price ? `${inquiry.purchase_price} ${inquiry.purchase_price_currency || 'USD'}` : (canSeePPrice ? '-' : 'Restricted'),
        'Offered Price': canSeeQuoteColumn && inquiry.offered_price ? `${inquiry.offered_price} ${inquiry.offered_price_currency || 'USD'}` : (canSeeQuoteColumn ? '-' : 'Restricted'),
        'Delivery Date': inquiry.delivery_date ? new Date(inquiry.delivery_date).toLocaleDateString('en-GB') : '-',
        'Delivery Terms': inquiry.delivery_terms || '-',
        'Priority': priorityOptions.find(p => p.value === inquiry.priority)?.label || inquiry.priority,
        'Remarks': inquiry.remarks || '-',
      }));

      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(sanitizeExportRows(exportData));
      const csv = XLSX.utils.sheet_to_csv(ws);

      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);

      link.setAttribute('href', url);
      link.setAttribute('download', `CRM-Inquiries-${new Date().toISOString().split('T')[0]}.csv`);
      link.style.visibility = 'hidden';

      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      showToast({ type: 'success', title: 'Success', message: `Exported ${exportData.length} inquiries to CSV. You can import this file to Google Sheets.` });
    } catch (error) {
      console.error('Export error:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to export data. Please try again.' });
    } finally {
      setExporting(false);
    }
  };

  const downloadImportTemplate = async () => {
    const templateData = [{
      'Date': '02-12-2024',
      'Product': 'Example Product Name',
      'Specification': 'BP / USP / EP',
      'Qty': '500 KG',
      'Supplier': 'Manufacturer Name',
      'Country': 'Japan',
      'Company': 'Customer Company Name',
      'Mail Subject': 'Inquiry for Product',
      'ACE ERP#': 'ACE-123',
      'Price Needed': 'Yes',
      'COA Needed': 'Yes',
      'Sample Needed': 'No',
      'Agency Letter Needed': 'No',
      'Others Needed': 'No',
      'Purchase Price': '100',
      'Purchase Price Currency': 'USD',
      'Offered Price': '150',
      'Offered Price Currency': 'USD',
      'Delivery Date': '2025-12-31',
      'Delivery Terms': 'FOB Shanghai',
      'Priority': 'Medium',
      'Remarks': 'Additional notes',
    }];

    const XLSX = await import('xlsx');
    const ws = XLSX.utils.json_to_sheet(sanitizeExportRows(templateData));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Import Template');

    XLSX.writeFile(wb, 'CRM-Import-Template.xlsx');
    showToast({ type: 'info', title: 'Notice', message: 'Template downloaded! Fill in your data and use the Import button to upload.' });
  };

  const handleImportFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      showToast({ type: 'error', title: 'Error', message: 'File exceeds maximum supported size of 25MB' });
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const XLSX = await import('xlsx');
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const worksheet = workbook.Sheets[workbook.SheetNames[0]];
        const jsonData = XLSX.utils.sheet_to_json(worksheet);

        if (jsonData.length === 0) {
          showToast({ type: 'error', title: 'Error', message: 'No data found in the file' });
          return;
        }

        const { data: { user } } = await supabase.auth.getUser();
        if (!user) throw new Error('Not authenticated');

        const parseDate = (dateStr: any) => {
          if (!dateStr) return new Date().toISOString().split('T')[0];

          // Handle Excel serial date numbers (e.g., 45261)
          if (typeof dateStr === 'number') {
            // Excel epoch starts on January 1, 1900 (but Excel incorrectly treats 1900 as a leap year)
            const excelEpoch = new Date(1899, 11, 30); // December 30, 1899
            const date = new Date(excelEpoch.getTime() + dateStr * 86400000);
            const year = date.getFullYear();
            const month = (date.getMonth() + 1).toString().padStart(2, '0');
            const day = date.getDate().toString().padStart(2, '0');
            return `${year}-${month}-${day}`;
          }

          // Handle string formats
          const str = dateStr.toString().trim();

          // D/M/YY or DD/MM/YY format (e.g., 4/10/25, 10/11/25)
          const twoDigitYear = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
          if (twoDigitYear) {
            const [, day, month, year] = twoDigitYear;
            // Convert 2-digit year to 4-digit (00-29 = 2000s, 30-99 = 1900s)
            const fullYear = parseInt(year) < 30 ? `20${year}` : `19${year}`;
            return `${fullYear}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
          }

          // DD-MM-YYYY format
          const ddmmyyyy1 = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
          if (ddmmyyyy1) {
            const [, day, month, year] = ddmmyyyy1;
            return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
          }

          // DD/MM/YYYY format
          const ddmmyyyy2 = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
          if (ddmmyyyy2) {
            const [, day, month, year] = ddmmyyyy2;
            return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
          }

          // YYYY-MM-DD format
          const yyyymmdd = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
          if (yyyymmdd) {
            const [, year, month, day] = yyyymmdd;
            return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
          }

          return new Date().toISOString().split('T')[0];
        };

        const inquiriesToInsert = jsonData.map((row: any) => ({
          product_name: row['Product'] || '',
          specification: row['Specification'] || null,
          quantity: row['Qty'] || '',
          supplier_name: row['Supplier'] || null,
          supplier_country: row['Country'] || null,
          company_name: row['Company'] || '',
          mail_subject: row['Mail Subject'] || null,
          aceerp_no: row['ACE ERP#'] || null,
          price_required: (row['Price Needed'] || '').toLowerCase() === 'yes',
          coa_required: (row['COA Needed'] || '').toLowerCase() === 'yes',
          sample_required: (row['Sample Needed'] || '').toLowerCase() === 'yes',
          agency_letter_required: (row['Agency Letter Needed'] || '').toLowerCase() === 'yes',
          others_required: (row['Others Needed'] || '').toLowerCase() === 'yes',
          purchase_price: row['Purchase Price'] ? parseFloat(row['Purchase Price']) : null,
          purchase_price_currency: row['Purchase Price Currency'] || 'USD',
          offered_price: row['Offered Price'] ? parseFloat(row['Offered Price']) : null,
          offered_price_currency: row['Offered Price Currency'] || 'USD',
          delivery_date: row['Delivery Date'] || null,
          delivery_terms: row['Delivery Terms'] || null,
          priority: (row['Priority'] || 'medium').toLowerCase(),
          remarks: row['Remarks'] || null,
          inquiry_date: parseDate(row['Date']),
          pipeline_status: 'new',
          status: 'new',
          inquiry_source: 'other',
          assigned_to: user.id,
          created_by: user.id,
        }));

        const { error } = await supabase
          .from('crm_inquiries')
          .insert(inquiriesToInsert);

        if (error) throw error;

        showToast({ type: 'success', title: 'Success', message: `Successfully imported ${inquiriesToInsert.length} inquiries!` });
        onRefresh();

        event.target.value = '';
      } catch (error) {
        console.error('Import error:', error);
        showToast({ type: 'error', title: 'Error', message: 'Failed to import data. Please check the file format and try again.' });
        event.target.value = '';
      }
    };

    reader.readAsArrayBuffer(file);
  };

  const toggleFilter = (column: string, value: string) => {
    setFilters(prev => {
      const existing = prev.find(f => f.column === column);
      if (existing) {
        const newValues = existing.values.includes(value)
          ? existing.values.filter(v => v !== value)
          : [...existing.values, value];

        if (newValues.length === 0) {
          return prev.filter(f => f.column !== column);
        }
        return prev.map(f => f.column === column ? { ...f, values: newValues } : f);
      }
      return [...prev, { column, values: [value] }];
    });
  };

  const clearColumnFilter = (column: string) => {
    setFilters(prev => prev.filter(f => f.column !== column));
  };

  const getUniqueValues = (column: keyof Inquiry) => {
    const values = inquiries.map(i => i[column]);
    return [...new Set(values)].filter(Boolean).sort();
  };

  const isColumnFiltered = (column: string) => {
    return filters.some(f => f.column === column && f.values.length > 0);
  };

  const toggleRowSelection = (id: string) => {
    setSelectedRows(prev => {
      const newSet = new Set(prev);
      if (newSet.has(id)) {
        newSet.delete(id);
      } else {
        newSet.add(id); // Allow multiple selections
      }
      return newSet;
    });
  };

  const toggleSelectAll = () => {
    if (selectedRows.size === filteredData.length) {
      setSelectedRows(new Set());
    } else {
      setSelectedRows(new Set(filteredData.map(i => i.id)));
    }
  };

  const toggleRowExpansion = async (inquiryId: string) => {
    const newExpanded = new Set(expandedRows);

    if (newExpanded.has(inquiryId)) {
      newExpanded.delete(inquiryId);
    } else {
      newExpanded.add(inquiryId);

      if (!inquiryItems.has(inquiryId)) {
        try {
          const { data, error } = await supabase
            .from('crm_inquiry_items')
            .select('*')
            .eq('parent_inquiry_id', inquiryId)
            .order('inquiry_number', { ascending: true });

          if (error) throw error;

          const newItems = new Map(inquiryItems);
          newItems.set(inquiryId, data || []);
          setInquiryItems(newItems);
        } catch (error) {
          console.error('Error fetching inquiry items:', error);
        }
      }
    }

    setExpandedRows(newExpanded);
  };

  const startEditing = (inquiry: Inquiry, field: keyof Inquiry, customRowId?: string) => {
    if (!canManage) return;
    const f = field as string;
    const rowKey = customRowId || inquiry.id;
    setActiveCell({ rowId: rowKey, field: f });
    setEditingCell({ id: rowKey, field: f });
    setEditValue(inquiry[field] === null || inquiry[field] === undefined ? '' : String(inquiry[field]));
  };

  const sharedGroupMembersByRepIdRef = useRef<Map<string, Inquiry[]>>(new Map());
  const sharedGroupMembersByGroupKeyRef = useRef<Map<string, Inquiry[]>>(new Map());

  const commitSingleFieldPatch = useCallback(
    async (inquiry: Inquiry, rawPatch: Record<string, any>) => {
      const entries = Object.entries(rawPatch);
      if (entries.length === 0) return;

      const prevSnapshot: Record<string, any> = {};
      const keys: string[] = [];
      for (const [field, newVal] of entries) {
        prevSnapshot[field] = (inquiry as any)[field] ?? null;
        const cellKey = `${inquiry.id}:${field}`;
        keys.push(cellKey);
        latestFieldValuesRef.current.set(cellKey, newVal);
      }

      updateCachedInquiry({ id: inquiry.id, ...rawPatch });
      setCellSaveState((prev) => {
        const next = { ...prev };
        keys.forEach((k) => {
          next[k] = 'saving';
        });
        return next;
      });
      setCellErrors((prev) => {
        const next = { ...prev };
        keys.forEach((k) => {
          delete next[k];
        });
        return next;
      });

      const previousJob = saveQueueRef.current.get(inquiry.id) || Promise.resolve();
      const nextJob = previousJob
        .catch(() => {})
        .then(async () => {
          try {
            const { error } = await supabase
              .from('crm_inquiries')
              .update(rawPatch)
              .eq('id', inquiry.id);

            if (error) throw error;

            await syncCrmPriceEditToPricingOptions({
              inquiryId: inquiry.id,
              canonicalInquiryId: inquiry.canonical_inquiry_id,
              patch: rawPatch,
              currentInquiry: inquiry,
              userId: profile?.id,
            });

            setCellSaveState((prev) => {
              const next = { ...prev };
              keys.forEach((k) => {
                if (next[k] === 'saving') next[k] = 'saved';
              });
              return next;
            });

            window.setTimeout(() => {
              setCellSaveState((prev) => {
                const next = { ...prev };
                let changed = false;
                keys.forEach((k) => {
                  if (next[k] === 'saved') {
                    delete next[k];
                    changed = true;
                  }
                });
                return changed ? next : prev;
              });
            }, 2000);
          } catch (err: any) {
            console.error('Background autosave failed:', err);
            const rollbackPatch: Record<string, any> = {};
            for (const [field, attemptedVal] of entries) {
              const cellKey = `${inquiry.id}:${field}`;
              if (latestFieldValuesRef.current.get(cellKey) === attemptedVal) {
                rollbackPatch[field] = prevSnapshot[field];
                latestFieldValuesRef.current.set(cellKey, prevSnapshot[field]);
              }
            }
            if (Object.keys(rollbackPatch).length > 0) {
              updateCachedInquiry({ id: inquiry.id, ...rollbackPatch });
            }
            const errMsg = err?.message || 'Save failed';
            setCellSaveState((prev) => {
              const next = { ...prev };
              keys.forEach((k) => {
                next[k] = 'error';
              });
              return next;
            });
            setCellErrors((prev) => {
              const next = { ...prev };
              keys.forEach((k) => {
                next[k] = errMsg;
              });
              return next;
            });
            showToast({
              type: 'error',
              title: 'Autosave failed',
              message: `${inquiry.inquiry_number}: ${errMsg}`,
            });
          }
        });

      saveQueueRef.current.set(inquiry.id, nextJob);
      await nextJob;
    },
    []
  );

  const commitFieldPatch = useCallback(
    async (inquiry: Inquiry, rawPatch: Record<string, any>, targetInquiries?: Inquiry[]) => {
      const entries = Object.entries(rawPatch);
      if (entries.length === 0) return;

      const sharedParentFields = new Set(['company_name', 'crm_contact_id', 'mail_subject']);
      const isSharedFieldPatch = entries.every(([field]) => sharedParentFields.has(field));
      const resolvedTargets =
        targetInquiries && targetInquiries.length > 0
          ? targetInquiries
          : isSharedFieldPatch
            ? sharedGroupMembersByRepIdRef.current.get(inquiry.id)
            : undefined;

      if (resolvedTargets && resolvedTargets.length > 1) {
        await Promise.all(resolvedTargets.map((member) => commitSingleFieldPatch(member, rawPatch)));
        return;
      }

      await commitSingleFieldPatch(inquiry, rawPatch);
    },
    [commitSingleFieldPatch]
  );

  const visibleEditableFields = useMemo(
    () =>
      INQUIRY_EDITABLE_COLUMNS.filter((col) => {
        if (!isColumnVisible(col.field)) return false;
        if (col.field === 'purchase_price' && !canSeePPrice) return false;
        if (col.field === 'offered_price' && (!canSeeQuoteColumn || isSalesRole)) return false;
        return true;
      }).map((c) => c.field),
    [columnVisibility, canSeePPrice, canSeeQuoteColumn, isSalesRole]
  );

  const customerGroups = useMemo(() => {
    if (!groupByCustomer) return [];
    return groupInquiriesByParentEmail(filteredData);
  }, [filteredData, groupByCustomer]);

  const visibleRowIds = useMemo(() => {
    if (!groupByCustomer) {
      return filteredData.map((r) => r.id);
    }
    const ids: string[] = [];
    for (const grp of customerGroups) {
      if (grp.items.length === 1 || expandedCustomerGroups.has(grp.groupKey)) {
        for (const item of grp.items) {
          ids.push(item.id);
        }
      }
    }
    return ids;
  }, [groupByCustomer, filteredData, customerGroups, expandedCustomerGroups]);

  const toggleCustomerGroup = useCallback((groupKey: string) => {
    setExpandedCustomerGroups((prev) => toggleGroupExpansionInSet(prev, groupKey));
  }, []);

  const focusCell = useCallback((coord: CellCoord | null) => {
    if (!coord) return;
    setActiveCell(coord);
    window.requestAnimationFrame(() => {
      const node = cellNodeRefs.current.get(`${coord.rowId}:${coord.field}`);
      node?.focus();
    });
  }, []);

  const navigateFromCell = useCallback(
    (current: CellCoord, direction: NavDirection, enterEdit = false) => {
      const next = getNextCellCoord(visibleRowIds, visibleEditableFields, current, direction);
      if (!next) return;
      if (enterEdit) {
        const targetInq = filteredData.find((r) => r.id === next.rowId);
        if (targetInq) {
          startEditing(targetInq, next.field as keyof Inquiry);
          return;
        }
      }
      setEditingCell(null);
      focusCell(next);
    },
    [visibleRowIds, visibleEditableFields, filteredData, focusCell]
  );

  const commitActiveEdit = useCallback(
    (moveDirection?: NavDirection) => {
      if (!editingCell) return;
      const groupItems = sharedGroupMembersByGroupKeyRef.current.get(editingCell.id);
      const inquiry = groupItems?.[0] ?? filteredData.find((r) => r.id === editingCell.id);
      const currentCoord: CellCoord = { rowId: editingCell.id, field: editingCell.field };
      setEditingCell(null);

      if (inquiry) {
        const colDef = INQUIRY_EDITABLE_COLUMNS.find((c) => c.field === editingCell.field);
        const trimmed = editValue.trim();

        if (colDef?.required && trimmed === '') {
          setCellErrors((prev) => ({
            ...prev,
            [`${inquiry.id}:${editingCell.field}`]: `${colDef.label} is required`,
          }));
        } else {
          let parsedValue: any = trimmed === '' ? null : editValue;
          let valid = true;
          if (colDef?.type === 'number') {
            if (trimmed === '') {
              parsedValue = null;
            } else {
              const num = Number(trimmed.replace(/[$,\s]/g, ''));
              if (!Number.isFinite(num) || num < 0) {
                valid = false;
                setCellErrors((prev) => ({
                  ...prev,
                  [`${inquiry.id}:${editingCell.field}`]: `Invalid ${colDef.label}`,
                }));
              } else {
                parsedValue = num;
              }
            }
          }
          const prevVal = (inquiry as any)[editingCell.field] ?? null;
          if (valid && parsedValue !== prevVal) {
            void commitFieldPatch(inquiry, { [editingCell.field]: parsedValue }, groupItems);
          }
        }
      }

      if (moveDirection) {
        navigateFromCell(currentCoord, moveDirection, moveDirection === 'next' || moveDirection === 'prev');
      } else {
        focusCell(currentCoord);
      }
    },
    [editingCell, editValue, filteredData, commitFieldPatch, navigateFromCell, focusCell]
  );

  const saveEdit = async () => {
    commitActiveEdit();
  };

  const handleGridPaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTableSectionElement>) => {
      if (!canManage || !activeCell) return;
      const rawText = e.clipboardData.getData('text/plain');
      if (!rawText) return;
      const isMultiCell = rawText.includes('\t') || rawText.includes('\n');
      if (editingCell && !isMultiCell) return;

      e.preventDefault();
      const matrix = parseClipboardGrid(rawText);
      const { patches, errors } = buildPasteUpdates(
        visibleRowIds,
        visibleEditableFields,
        activeCell,
        matrix,
        crmCustomers
      );

      setPasteErrors(errors);
      if (errors.length > 0) {
        const errMap: Record<string, string> = {};
        errors.forEach((err) => {
          errMap[`${err.rowId}:${err.field}`] = err.message;
        });
        setCellErrors((prev) => ({ ...prev, ...errMap }));
        showToast({
          type: 'warning',
          title: `${errors.length} pasted cell(s) had validation errors`,
          message: errors[0].message,
        });
      }

      if (patches.length === 0) return;

      const byId = new Map(filteredData.map((r) => [r.id, r]));
      const chunkSize = 10;
      for (let i = 0; i < patches.length; i += chunkSize) {
        const chunk = patches.slice(i, i + chunkSize);
        await Promise.all(
          chunk.map(({ rowId, patch }) => {
            const target = byId.get(rowId);
            return target ? commitFieldPatch(target, patch) : Promise.resolve();
          })
        );
      }
    },
    [canManage, activeCell, editingCell, visibleRowIds, visibleEditableFields, crmCustomers, filteredData, commitFieldPatch]
  );

  const updatePriority = async (inquiry: Inquiry, newPriority: string) => {
    if (inquiry.priority === newPriority) return;
    await commitFieldPatch(inquiry, { priority: newPriority });
  };

  const updatePipelineStatus = async (inquiry: Inquiry, newStatus: string) => {
    if (newStatus === 'lost') {
      setInquiryToMarkLost(inquiry);
      setLostReasonModalOpen(true);
      return;
    }
    if ((inquiry.pipeline_status || 'new') === newStatus) return;
    await commitFieldPatch(inquiry, { pipeline_status: newStatus });
  };

  const formatRequirementType = (requirementType: 'price' | 'coa' | 'sample' | 'agency_letter' | 'others') => {
    const labels: Record<'price' | 'coa' | 'sample' | 'agency_letter' | 'others', string> = {
      price: 'Price',
      coa: 'COA',
      sample: 'Sample',
      agency_letter: 'Agency Letter',
      others: 'Others',
    };
    return labels[requirementType];
  };

  const resetRequirementDocumentModal = () => {
    setRequirementDocumentModalOpen(false);
    setInquiryForRequirementDocument(null);
    setRequirementDocumentType(null);
    setRequirementUploadFiles([]);
    setRequirementUploadNotes('');
    setSavingRequirementDocument(false);
  };

  const markRequirementSent = async (inquiry: Inquiry, requirementType: 'price' | 'coa' | 'sample' | 'agency_letter' | 'others') => {
    const sentAtField = `${requirementType}_sent_at` as keyof Inquiry;
    const isSent = inquiry[sentAtField];

    if (isSent) {
      if (!await showConfirm({ title: 'Confirm', message: `Are you sure you want to unmark ${formatRequirementType(requirementType)} as sent?`, variant: 'warning' })) {
        return;
      }

      try {
        const updateData = { [sentAtField]: null };
        const { error } = await supabase
          .from('crm_inquiries')
          .update(updateData)
          .eq('id', inquiry.id);

        if (error) throw error;
        onRefresh();
        showToast({ type: 'success', title: 'Success', message: `${formatRequirementType(requirementType)} unmarked!` });
      } catch (error) {
        console.error('Error unmarking requirement:', error);
        showToast({ type: 'error', title: 'Error', message: 'Failed to unmark. Please try again.' });
      }
      return;
    }

    if (requirementType === 'price') {
      setInquiryForOfferedPrice(inquiry);
      setOfferedPriceInput(inquiry.offered_price?.toString() || '');
      setOfferedPriceModalOpen(true);
      return;
    }

    if (['coa', 'sample', 'agency_letter', 'others'].includes(requirementType)) {
      setInquiryForRequirementDocument(inquiry);
      setRequirementDocumentType(requirementType as 'coa' | 'sample' | 'agency_letter' | 'others');
      setRequirementUploadFiles([]);
      setRequirementUploadNotes('');
      setRequirementDocumentModalOpen(true);
      return;
    }

    try {
      const { error } = await supabase.rpc('mark_requirement_sent', {
        inquiry_id: inquiry.id,
        requirement_type: requirementType
      });

      if (error) throw error;
      onRefresh();
      showToast({ type: 'success', title: 'Success', message: `${formatRequirementType(requirementType)} marked as sent!` });
    } catch (error) {
      console.error('Error marking requirement as sent:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to mark as sent. Please try again.' });
    }
  };

  const saveRequirementDocumentAndMarkSent = async () => {
    if (!inquiryForRequirementDocument || !requirementDocumentType) return;

    setSavingRequirementDocument(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      const uploadedPaths: string[] = [];
      for (const file of requirementUploadFiles) {
        const sanitizedFileName = file.name.replace(/\s+/g, '_');
        const filePath = `requirement-documents/${inquiryForRequirementDocument.id}/${requirementDocumentType}/${user.id}/${Date.now()}_${sanitizedFileName}`;
        const { error: uploadError } = await uploadOptimizedFile(supabase, 'crm-documents', filePath, file);
        if (uploadError) throw uploadError;
        uploadedPaths.push(filePath);
      }

      // Log activity (notes or files)
      if (requirementUploadNotes.trim() || uploadedPaths.length > 0) {
        const attachmentInfo = uploadedPaths.length > 0 ? `\nAttachments: ${uploadedPaths.join(', ')}` : '';
        const { error: activityError } = await supabase.from('crm_activities').insert({
          inquiry_id: inquiryForRequirementDocument.id,
          customer_id: inquiryForRequirementDocument.crm_contact_id || null,
          activity_type: 'note',
          subject: `[${inquiryForRequirementDocument.inquiry_number}] ${formatRequirementType(requirementDocumentType)} marked as sent`,
          description: `${requirementUploadNotes.trim()}${attachmentInfo}`.trim() || null,
          is_completed: true,
          created_by: user.id,
        });
        if (activityError) throw activityError;
      }

      const { error: markError } = await supabase.rpc('mark_requirement_sent', {
        inquiry_id: inquiryForRequirementDocument.id,
        requirement_type: requirementDocumentType
      });
      if (markError) throw markError;

      resetRequirementDocumentModal();
      onRefresh();
      showToast({ type: 'success', title: 'Success', message: `${formatRequirementType(requirementDocumentType)} marked as sent.` });
    } catch (error) {
      console.error('Error uploading requirement document:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to mark requirement as sent. Please try again.' });
      setSavingRequirementDocument(false);
    }
  };

  const saveOfferedPriceAndMarkSent = async () => {
    if (!inquiryForOfferedPrice) return;

    const price = offeredPriceInput.trim() ? parseFloat(offeredPriceInput) : null;

    try {
      const { error: updateError } = await supabase
        .from('crm_inquiries')
        .update({ offered_price: price })
        .eq('id', inquiryForOfferedPrice.id);

      if (updateError) throw updateError;

      await syncCrmPriceEditToPricingOptions({
        inquiryId: inquiryForOfferedPrice.id,
        canonicalInquiryId: inquiryForOfferedPrice.canonical_inquiry_id,
        patch: { offered_price: price },
        currentInquiry: inquiryForOfferedPrice,
        userId: profile?.id,
      });

      const { error: markError } = await supabase.rpc('mark_requirement_sent', {
        inquiry_id: inquiryForOfferedPrice.id,
        requirement_type: 'price'
      });

      if (markError) throw markError;

      setOfferedPriceModalOpen(false);
      setInquiryForOfferedPrice(null);
      setOfferedPriceInput('');
      onRefresh();
      showToast({ type: 'success', title: 'Success', message: 'Price marked as sent with offered price updated!' });
    } catch (error) {
      console.error('Error saving offered price and marking sent:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to save. Please try again.' });
    }
  };

  const openPriceComposer = (
    rowsToSend: Inquiry[],
    optionsMap?: Record<string, CustomerQuoteOptionInput[]>,
    clickedAt?: number
  ) => {
    setSelectedInquiryForEmail(rowsToSend[0]);
    setSelectedInquiriesForEmail(rowsToSend);
    setEmailInitialOptionsMap(optionsMap ?? inquiryOptionsMap);
    setSendPriceClickedAt(clickedAt ?? performance.now());
    setEmailMode('price');
    setEmailModalOpen(true);
  };

  const handleSendQuote = async () => {
    const clickStart = performance.now();
    const selected = filteredData.filter(i => selectedRows.has(i.id));
    if (!selected.length) return;

    if (selected.length > 1) {
      // Allow combining multiple inquiries for the SAME customer within a consolidated inquiry,
      // while strictly preventing mixing different customers in one quotation.
      const customerKey = (inq: Inquiry) =>
        (inq.crm_contact_id || inq.customer_id || inq.company_name || '').trim().toLowerCase();
      const firstCust = customerKey(selected[0]);
      const allSameCustomer = firstCust && selected.every(i => customerKey(i) === firstCust);

      if (!allSameCustomer) {
        const names = [...new Set(selected.map(i => i.company_name || 'Unknown'))];
        showToast({
          type: 'error',
          title: 'Different customers selected',
          message: `Cannot mix different customers in one quotation:\n${names.join(', ')}`,
        });
        return;
      }
    }

    const readySelected = selected.filter(inq => isInquiryQuotationReady(inq, inquiryOptionsMap));
    if (readySelected.length === 0) {
      showToast({
        type: 'error',
        title: 'No Quotation-Ready Products',
        message: `All selected items (${selected.map(u => u.inquiry_number).join(', ')}) are still pending pricing. At least one product must have an approved customer price before sending a quotation.`,
      });
      return;
    }

    // Shared DB-backed consolidated sibling discovery (works identically in All Inquiries, Price Ready, Search, etc.)
    const { siblings: allRelated, optionsByInquiryId: mergedOptionsMap } =
      await fetchConsolidatedSiblingInquiries(selected, inquiries, inquiryOptionsMap).catch(() => ({
        siblings: selected,
        optionsByInquiryId: inquiryOptionsMap,
      }));

    if (allRelated.length > selected.length) {
      const { quotedItems, pendingItems } = partitionConsolidatedInquiries(allRelated, mergedOptionsMap);
      setEmailInitialOptionsMap(mergedOptionsMap);
      setConsolidatedPrompt({
        selected,
        allRelated,
        quotedCount: quotedItems.length,
        pendingCount: pendingItems.length,
      });
      return;
    }

    openPriceComposer(selected, mergedOptionsMap, clickStart);
  };

  const handleSendCOAMSDS = async () => {
    const selected = filteredData.filter(i => selectedRows.has(i.id));
    if (!selected.length) return;

    if (selected.length > 1) {
      const subjectKey = (inq: Inquiry) => (inq.mail_subject || inq.email_subject || '').trim().toLowerCase();
      const firstSubject = subjectKey(selected[0]);
      const allSameSubject = selected.every(i => subjectKey(i) === firstSubject);
      if (!firstSubject || !allSameSubject) {
        showToast({ type: 'error', title: 'Different email threads', message: 'Multi-product COA/MSDS is only allowed when all selected inquiries share the same email thread subject.' });
        return;
      }
    }

    setSelectedInquiryForEmail(selected[0]);
    setSelectedInquiriesForEmail(selected);
    setEmailMode('coa');
    setEmailModalOpen(true);
  };

  const expandInquiriesForEmail = async (items: Inquiry[]): Promise<Inquiry[]> => {
    const expandedRows: Inquiry[] = [];
    for (const inq of items) {
      if (inq.has_items) {
        let childItems = inquiryItems.get(inq.id);
        if (!childItems) {
          const { data } = await supabase
            .from('crm_inquiry_items')
            .select('*')
            .eq('parent_inquiry_id', inq.id)
            .order('inquiry_number', { ascending: true });
          childItems = data || [];
        }
        if (childItems.length > 0) {
          for (const item of childItems) {
            expandedRows.push({
              ...inq,
              inquiryItemId: item.id,
              product_name: item.product_name,
              specification: item.specification ?? inq.specification,
              quantity: item.quantity,
              supplier_name: item.supplier_name ?? item.make ?? inq.supplier_name,
              delivery_date: item.delivery_date ?? inq.delivery_date,
              aceerp_no: item.aceerp_no ?? inq.aceerp_no,
              remarks: item.remarks ?? inq.remarks,
            } as Inquiry & { inquiryItemId?: string });
          }
        } else {
          expandedRows.push(inq);
        }
      } else {
        expandedRows.push(inq);
      }
    }
    return expandedRows;
  };

  const handleSendToIndia = async () => {
    const selected = filteredData.filter(i => selectedRows.has(i.id));
    if (!selected.length) return;

    // Filter to only India-route inquiries
    const indiaSelected = selected.filter(i => deriveSourcingRoute(i) === 'india');
    if (indiaSelected.length === 0) {
      showToast({
        type: 'error',
        title: 'No India Route Selected',
        message: 'None of the selected inquiries are routed to India.',
      });
      return;
    }

    const missing = getMissingAceErpInquiries(indiaSelected);
    if (missing.length > 0) {
      showToast({
        type: 'error',
        title: 'Missing ACE ERP Reference',
        message: `ACE ERP Reference Number is required for: ${missing.map(i => i.inquiry_number).join(', ')}`,
      });
      return;
    }

    const expandedRows = await expandInquiriesForEmail(indiaSelected);
    const recipients = (await loadAllRouteRecipients()).india;
    if (recipients.to.length === 0) {
      showToast({
        type: 'error',
        title: 'Send To India unavailable',
        message: recipientConfigurationError('india'),
      });
      return;
    }

    setSelectedInquiryForEmail(indiaSelected[0]);
    setSelectedInquiriesForEmail(expandedRows);
    setIndiaDefaultTo(recipients.to.join(', '));
    setIndiaDefaultCc(recipients.cc.join(', '));
    setIndiaDefaultBcc(recipients.bcc.join(', '));
    setEmailMode('india');
    setEmailModalOpen(true);
  };

  const handleSendToChina = async () => {
    const selected = filteredData.filter(i => selectedRows.has(i.id));
    if (!selected.length) return;

    // Filter to only China-route inquiries
    const chinaSelected = selected.filter(i => deriveSourcingRoute(i) === 'china');
    if (chinaSelected.length === 0) {
      showToast({
        type: 'error',
        title: 'No China Route Selected',
        message: 'None of the selected inquiries are routed to China.',
      });
      return;
    }

    const missing = getMissingAceErpInquiries(chinaSelected);
    if (missing.length > 0) {
      showToast({
        type: 'error',
        title: 'Missing ACE ERP Reference',
        message: `ACE ERP Reference Number is required for: ${missing.map(i => i.inquiry_number).join(', ')}`,
      });
      return;
    }

    const expandedRows = await expandInquiriesForEmail(chinaSelected);
    const recipients = (await loadAllRouteRecipients()).china;
    if (recipients.to.length === 0) {
      showToast({
        type: 'error',
        title: 'Send To China Team unavailable',
        message: recipientConfigurationError('china'),
      });
      return;
    }

    setSelectedInquiryForEmail(chinaSelected[0]);
    setSelectedInquiriesForEmail(expandedRows);
    setIndiaDefaultTo(recipients.to.join(', '));
    setIndiaDefaultCc(recipients.cc.join(', '));
    setIndiaDefaultBcc(recipients.bcc.join(', '));
    setEmailMode('china');
    setEmailModalOpen(true);
  };

  const handleLogCall = () => {
    setLogCallModalOpen(true);
  };

  const handleSendGeneralEmail = () => {
    const inquiry = selectedInquiry || filteredData.find(i => selectedRows.has(i.id));
    if (!inquiry) return;
    setSelectedInquiryForEmail(inquiry);
    setEmailMode('general');
    setEmailModalOpen(true);
  };

  const saveLogCall = async () => {
    const selectedInquiry = filteredData.find(i => selectedRows.has(i.id));
    if (!selectedInquiry) return;

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      await supabase.from('crm_activities').insert({
        inquiry_id: selectedInquiry.id,
        customer_id: selectedInquiry.crm_contact_id || null,
        activity_type: 'call',
        subject: `[${selectedInquiry.inquiry_number}] Call logged`,
        description: callNotes,
        is_completed: true,
        created_by: user.id,
      });

      setLogCallModalOpen(false);
      setCallNotes('');
      await loadInquiryContextTimeline(selectedInquiry);
      showToast({ type: 'success', title: 'Success', message: 'Call logged successfully!' });
      onRefresh();
    } catch (error) {
      console.error('Error logging call:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to log call. Please try again.' });
    }
  };

  const handleDeleteSelected = async () => {
    if (selectedRows.size === 0) return;

    const count = selectedRows.size;
    if (!await showConfirm({ title: 'Confirm', message: `Are you sure you want to delete ${count} selected ${count === 1 ? 'inquiry' : 'inquiries'}? This action cannot be undone.`, variant: 'danger', confirmLabel: 'Delete' })) {
      return;
    }

    try {
      const idsToDelete = Array.from(selectedRows);
      const { error } = await supabase
        .from('crm_inquiries')
        .delete()
        .in('id', idsToDelete);

      if (error) throw error;

      setSelectedRows(new Set());
      showToast({ type: 'success', title: 'Success', message: `Successfully deleted ${count} ${count === 1 ? 'inquiry' : 'inquiries'}` });
      onRefresh();
    } catch (error) {
      console.error('Error deleting inquiries:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to delete inquiries. Please try again.' });
    }
  };

  const handleScheduleFollowUp = () => {
    setFollowUpModalOpen(true);
  };

  const handleScheduleAppointment = () => {
    setAppointmentType('meeting');
    setAppointmentDate('');
    setAppointmentNotes('');
    setAppointmentModalOpen(true);
  };

  const saveAppointment = async () => {
    const inquiry = selectedInquiry || filteredData.find(i => selectedRows.has(i.id));
    if (!inquiry || !appointmentDate) return;

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      const titleByType: Record<string, string> = {
        meeting: 'Meeting scheduled',
        video_call: 'Video call scheduled',
        phone_call: 'Phone call scheduled',
      };

      const { error } = await supabase.from('crm_activities').insert({
        inquiry_id: inquiry.id,
        // crm_activities.customer_id FKs crm_contacts, so use crm_contact_id
        // from the inquiry — not customer_id (which is the ERP customers FK).
        customer_id: inquiry.crm_contact_id || null,
        activity_type: appointmentType,
        subject: `[${inquiry.inquiry_number}] ${titleByType[appointmentType]}`,
        description: appointmentNotes || null,
        follow_up_date: appointmentDate,
        is_completed: false,
        created_by: user.id,
      });

      if (error) throw error;

      setAppointmentModalOpen(false);
      setAppointmentDate('');
      setAppointmentNotes('');
      await loadInquiryContextTimeline(inquiry);
      showToast({ type: 'success', title: 'Success', message: 'Appointment scheduled successfully!' });
      onRefresh();
    } catch (error) {
      console.error('Error scheduling appointment:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to schedule appointment. Please try again.' });
    }
  };

  const saveFollowUp = async () => {
    const selectedInquiry = filteredData.find(i => selectedRows.has(i.id));
    if (!selectedInquiry) return;

    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');

      await supabase.from('crm_activities').insert({
        inquiry_id: selectedInquiry.id,
        customer_id: selectedInquiry.crm_contact_id || null,
        activity_type: 'follow_up',
        subject: `[${selectedInquiry.inquiry_number}] Follow-up scheduled`,
        description: followUpNotes,
        follow_up_date: followUpDate,
        is_completed: false,
        created_by: user.id,
      });

      setFollowUpModalOpen(false);
      setFollowUpDate('');
      setFollowUpNotes('');
      await loadInquiryContextTimeline(selectedInquiry);
      showToast({ type: 'success', title: 'Success', message: 'Follow-up scheduled successfully!' });
      onRefresh();
    } catch (error) {
      console.error('Error scheduling follow-up:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to schedule follow-up. Please try again.' });
    }
  };

  const handleEditRequirements = () => {
    const selectedInquiry = filteredData.find(i => selectedRows.has(i.id));
    if (!selectedInquiry) return;

    setRequirementsForm({
      price_required: selectedInquiry.price_required ?? false,
      coa_required: selectedInquiry.coa_required ?? false,
      sample_required: selectedInquiry.sample_required ?? false,
      agency_letter_required: selectedInquiry.agency_letter_required ?? false,
      others_required: selectedInquiry.others_required ?? false,
    });
    setEditRequirementsModalOpen(true);
  };

  const saveRequirements = async () => {
    const selectedInquiry = filteredData.find(i => selectedRows.has(i.id));
    if (!selectedInquiry) return;

    try {
      const { error } = await supabase
        .from('crm_inquiries')
        .update(requirementsForm)
        .eq('id', selectedInquiry.id);

      if (error) throw error;

      setEditRequirementsModalOpen(false);
      showToast({ type: 'success', title: 'Success', message: 'Customer requirements updated successfully!' });
      onRefresh();
    } catch (error) {
      console.error('Error updating requirements:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to update requirements. Please try again.' });
    }
  };

  const handleSendToKunalPricing = async () => {
    if (!canManage || selectedRows.size === 0) return;
    const rows = filteredData.filter(inquiry => selectedRows.has(inquiry.id));
    const activeRows = rows.filter(inquiry => inquiry.pipeline_status !== 'won' && inquiry.pipeline_status !== 'lost');
    if (activeRows.length === 0) {
      showToast({ type: 'error', title: 'Nothing to send', message: 'Won/lost inquiries are skipped.' });
      return;
    }

    try {
      const now = new Date().toISOString();
      const { error } = await supabase
        .from('crm_inquiries')
        .update({
          kunal_price_status: 'pending',
          price_ready: false,
          kunal_pricing_requested_at: now,
          kunal_pricing_requested_by: profile?.id || null,
          kunal_pricing_note: 'Marked for Kunal review from CRM Inquiry table',
          updated_at: now,
        })
        .in('id', activeRows.map(inquiry => inquiry.id));

      if (error) throw error;

      await Promise.all(activeRows.map(inquiry => Promise.resolve(supabase.from('crm_inquiry_timeline').insert({
        inquiry_id: inquiry.id,
        event_type: 'sent_to_kunal_pricing',
        actor_id: profile?.id || null,
        actor_name: profile?.full_name || profile?.username || null,
        description: 'Marked for Kunal review',
        metadata: { source: 'crm_inquiry_table' },
      })).catch(() => {})));

      showToast({ type: 'success', title: 'Marked for Kunal Review', message: `${activeRows.length} inquiry row${activeRows.length !== 1 ? 's' : ''} flagged. Source price/docs are not transferred by this action.` });
      onRefresh();
    } catch (error) {
      console.error('Error sending to Kunal Pricing:', error);
      showToast({ type: 'error', title: 'Error', message: 'Failed to send inquiry to Kunal Pricing.' });
    }
  };

  const savingCellCount = Object.values(cellSaveState).filter((s) => s === 'saving').length;
  const errorCellCount = Object.values(cellSaveState).filter((s) => s === 'error').length;

  const getCellChromeClass = (rowId: string, field: string) => {
    const key = `${rowId}:${field}`;
    const isActive = activeCell?.rowId === rowId && activeCell?.field === field;
    const status = cellSaveState[key];
    const hasErr = Boolean(cellErrors[key]) || status === 'error';
    if (hasErr) return 'ring-2 ring-inset ring-red-500 bg-red-50/60';
    if (status === 'saving') return 'ring-2 ring-inset ring-amber-400 bg-amber-50/40';
    if (isActive) return 'ring-2 ring-inset ring-blue-500 bg-blue-50/40';
    if (status === 'saved') return 'ring-1 ring-inset ring-emerald-400 bg-emerald-50/20';
    return '';
  };

  const renderExcelTextCell = (
    inquiry: Inquiry,
    field: keyof Inquiry,
    displayNode: React.ReactNode,
    options?: { inputType?: 'text' | 'date'; placeholder?: string; className?: string; customRowId?: string }
  ) => {
    const fieldName = field as string;
    const rowKey = options?.customRowId || inquiry.id;
    const isEditing = editingCell?.id === rowKey && editingCell?.field === fieldName;
    const cellKey = `${rowKey}:${fieldName}`;
    const errMsg = cellErrors[cellKey];

    if (isEditing) {
return (
        <input
          name="value"
          aria-label={fieldName}
          type={options?.inputType || 'text'}
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onBlur={() => commitActiveEdit()}
          onKeyDown={(e) => {
            if (e.key === 'Tab') {
              e.preventDefault();
              commitActiveEdit(e.shiftKey ? 'prev' : 'next');
            } else if (e.key === 'Enter') {
              e.preventDefault();
              commitActiveEdit('down');
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setEditingCell(null);
              focusCell({ rowId: rowKey, field: fieldName });
            } else if (e.key === 'ArrowUp' && options?.inputType !== 'date') {
              e.preventDefault();
              commitActiveEdit('up');
            } else if (e.key === 'ArrowDown' && options?.inputType !== 'date') {
              e.preventDefault();
              commitActiveEdit('down');
            }
          }}
          placeholder={options?.placeholder}
          className={`w-full px-1.5 py-0.5 border border-blue-500 rounded bg-white focus:outline-none text-xs ${options?.className || ''}`}
          autoFocus
        />
      );
    }

return (
      <div
        ref={(el) => {
          if (el) cellNodeRefs.current.set(cellKey, el);
          else cellNodeRefs.current.delete(cellKey);
        }}
        tabIndex={canManage ? 0 : -1}
        role="gridcell"
        title={errMsg || undefined}
        onClick={() => {
          if (!canManage) return;
          startEditing(inquiry, field, options?.customRowId);
        }}
        onFocus={() => setActiveCell({ rowId: rowKey, field: fieldName })}
        onKeyDown={(e) => {
          if (!canManage) return;
          const coord: CellCoord = { rowId: rowKey, field: fieldName };
          if (e.key === 'Tab') {
            e.preventDefault();
            navigateFromCell(coord, e.shiftKey ? 'prev' : 'next', true);
          } else if (e.key === 'Enter' || e.key === 'F2') {
            e.preventDefault();
            startEditing(inquiry, field, options?.customRowId);
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            navigateFromCell(coord, 'right');
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            navigateFromCell(coord, 'left');
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            navigateFromCell(coord, 'down');
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            navigateFromCell(coord, 'up');
          }
        }}
        className={`min-h-[20px] px-1 py-0.5 rounded outline-none overflow-hidden ${
          canManage ? 'cursor-pointer hover:bg-yellow-50/70' : ''
        } ${options?.className || ''}`}
      >
        {displayNode}
      </div>
    );
  };

  type GridRenderEntry =
    | {
        kind: 'group';
        groupKey: string;
        parentInquiryNumber: string | null;
        companyName: string;
        mailSubject: string | null;
        items: Inquiry[];
      }
    | { kind: 'row'; inquiry: Inquiry; isChild: boolean };

  const gridRenderEntries: GridRenderEntry[] = useMemo(() => {
    const nextRepMap = new Map<string, Inquiry[]>();
    const nextGroupKeyMap = new Map<string, Inquiry[]>();
    if (!groupByCustomer) {
      sharedGroupMembersByRepIdRef.current = nextRepMap;
      sharedGroupMembersByGroupKeyRef.current = nextGroupKeyMap;
      return filteredData.map((inquiry) => ({ kind: 'row', inquiry, isChild: false }));
    }
    const entries: GridRenderEntry[] = [];
    for (const grp of customerGroups) {
      if (grp.items.length === 1) {
        entries.push({ kind: 'row', inquiry: grp.items[0], isChild: false });
      } else {
        nextRepMap.set(grp.items[0].id, grp.items);
        nextGroupKeyMap.set(grp.groupKey, grp.items);
        entries.push({
          kind: 'group',
          groupKey: grp.groupKey,
          parentInquiryNumber: grp.parentInquiryNumber,
          companyName: grp.companyName,
          mailSubject: grp.mailSubject,
          items: grp.items,
        });
        if (expandedCustomerGroups.has(grp.groupKey)) {
          for (const child of grp.items) {
            entries.push({ kind: 'row', inquiry: child, isChild: true });
          }
        }
      }
    }
    sharedGroupMembersByRepIdRef.current = nextRepMap;
    sharedGroupMembersByGroupKeyRef.current = nextGroupKeyMap;
    return entries;
  }, [groupByCustomer, filteredData, customerGroups, expandedCustomerGroups]);

  const visibleGridColumns = [
    'checkbox',
    ...(isColumnVisible('inquiry_number') ? ['inquiry_number'] : []),
    ...(isColumnVisible('inquiry_date') ? ['inquiry_date'] : []),
    ...(isColumnVisible('company_name') ? ['company_name'] : []),
    ...(isColumnVisible('product_name') ? ['product_name'] : []),
    ...(isColumnVisible('specification') ? ['specification'] : []),
    ...(isColumnVisible('quantity') ? ['quantity'] : []),
    ...(isColumnVisible('supplier_name') ? ['supplier_name'] : []),
    ...(isColumnVisible('aceerp_no') ? ['aceerp_no'] : []),
    ...(canSeePPrice && isColumnVisible('purchase_price') ? ['purchase_price'] : []),
    ...(canSeeQuoteColumn && isColumnVisible('offered_price') ? ['offered_price'] : []),
    ...(isColumnVisible('our_side') ? ['our_side'] : []),
    ...(isColumnVisible('quote_status') ? ['quote_status'] : []),
    ...(isColumnVisible('status_next') ? ['status_next'] : []),
    ...(isColumnVisible('delivery_date') ? ['delivery_date'] : []),
    ...(isColumnVisible('pipeline_status') ? ['pipeline_status'] : []),
    ...(isColumnVisible('priority') ? ['priority'] : []),
    ...(isColumnVisible('mail_subject') ? ['mail_subject'] : []),
    ...(isColumnVisible('remarks') ? ['remarks'] : []),
    ...(isColumnVisible('actions') ? ['actions'] : []),
  ];
  const totalGridWidth = visibleGridColumns.reduce((sum, col) => sum + (columnWidths[col] ?? 80), 0);

  const actionsMenuNode = (
    <div className="relative" ref={actionsBtnRef}>
      <button
        type="button"
        onClick={() => {
          setActionsMenuOpen((o) => {
            const next = !o;
            if (next && actionsBtnRef.current) {
              const rect = actionsBtnRef.current.getBoundingClientRect();
              setActionsMenuPos({
                top: rect.bottom + 4,
                right: Math.max(8, window.innerWidth - rect.right),
              });
            }
            return next;
          });
        }}
        className="inline-flex items-center gap-1 h-6 px-1.5 text-[10.5px] font-medium text-slate-700 bg-slate-50/70 hover:bg-slate-100 border border-slate-200 rounded transition whitespace-nowrap"
      >
        <FileSpreadsheet className="w-3 h-3 text-slate-500" />
        <span>{t('common.actions') === 'common.actions' ? 'Actions' : t('common.actions')}</span>
        <ChevronDown className="w-3 h-3 opacity-60" />
      </button>
      {actionsMenuOpen && actionsMenuPos && typeof document !== 'undefined' && createPortal(
        <div
          ref={actionsMenuPortalRef}
          style={{ position: 'fixed', top: actionsMenuPos.top, right: actionsMenuPos.right }}
          className="w-60 bg-white border border-slate-200 rounded-lg shadow-xl z-[9999] py-1.5 text-xs"
        >
          <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            {t('common.export') === 'common.export' ? 'Export' : t('common.export')}
          </div>
          <button
            type="button"
            disabled={exporting || filteredData.length === 0}
            onClick={() => { setActionsMenuOpen(false); exportToExcel(); }}
            className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2 disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <span>{exporting ? 'Exporting…' : 'Export Excel (.xlsx)'}</span>
          </button>
          <button
            type="button"
            disabled={exporting || filteredData.length === 0}
            onClick={() => { setActionsMenuOpen(false); exportToCSV(); }}
            className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5 text-slate-500" />
            <span>Export CSV</span>
          </button>

          {canManage && (
            <>
              <div className="my-1 border-t border-slate-100" />
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                {t('common.import') === 'common.import' ? 'Import' : t('common.import')}
              </div>
              <label className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2 cursor-pointer">
                <Upload className="w-3.5 h-3.5 text-blue-600" />
                <span>Import Excel</span>
                <input
                  name="file_upload"
                  aria-label="Upload file"
                  type="file"
                  accept=".xlsx,.xls"
                  onChange={(e) => { setActionsMenuOpen(false); handleImportFile(e); }}
                  className="hidden"
                />
              </label>
              <button
                type="button"
                onClick={() => { setActionsMenuOpen(false); downloadImportTemplate(); }}
                className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2"
              >
                <Download className="w-3.5 h-3.5 text-slate-500" />
                <span>Download Template</span>
              </button>
            </>
          )}

          <div className="my-1 border-t border-slate-100" />
          <button
            type="button"
            onClick={() => setActionsColumnsExpanded((v) => !v)}
            className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center justify-between font-medium"
          >
            <span>{t('common.columns') === 'common.columns' ? 'Columns' : t('common.columns')}</span>
            <ChevronDown className={`w-3.5 h-3.5 text-slate-400 transition-transform ${actionsColumnsExpanded ? 'rotate-180' : ''}`} />
          </button>
          {actionsColumnsExpanded && (
            <div className="px-2.5 py-1.5 max-h-56 overflow-y-auto border-t border-slate-100 bg-slate-50/50 space-y-0.5">
              <button onClick={resetTablePrefs} className="text-[11px] text-blue-600 hover:underline mb-1 block">
                Reset column widths
              </button>
              {[
                ['inquiry_number', 'Inquiry No.'],
                ['inquiry_date', 'Date'],
                ['company_name', 'Customer'],
                ['product_name', 'Product'],
                ['specification', 'Specification'],
                ['quantity', 'Qty'],
                ['supplier_name', 'Supplier'],
                ['aceerp_no', 'ACE ERP#'],
                ['purchase_price', 'P.Price'],
                ['offered_price', 'O.Price'],
                ['our_side', 'Requirements / Docs'],
                ['quote_status', 'Quote Status'],
                ['status_next', 'Pending / Next Action'],
                ['delivery_date', 'Delivery'],
                ['pipeline_status', 'Pipeline'],
                ['priority', 'Priority'],
                ['mail_subject', 'Mail Subject'],
                ['remarks', 'Remarks'],
                ['actions', 'Detail'],
              ].map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 px-1 py-0.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    name="checkbox"
                    aria-label={label}
                    type="checkbox"
                    checked={isColumnVisible(key)}
                    disabled={['inquiry_number', 'product_name'].includes(key)}
                    onChange={() => toggleColumnVisibility(key)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );

return (
    <div className="space-y-1">
      {actionsPortalContainer ? createPortal(actionsMenuNode, actionsPortalContainer) : null}
      {/* Slim inquiry metadata line */}
      <div className="flex items-center justify-end gap-2 text-[11px] text-slate-500 py-0.5 leading-none">
        {!actionsPortalContainer && <div className="mr-auto">{actionsMenuNode}</div>}
          <span>
            {filteredData.length} {filteredData.length === 1 ? 'inquiry' : 'inquiries'}
            {filters.length > 0 && ' · Filtered'}
            {sortConfig.direction && ' · Sorted'}
          </span>
          {savingCellCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
              <Loader className="w-3 h-3 animate-spin" />
              Saving ({savingCellCount})…
            </span>
          ) : errorCellCount > 0 ? (
            <span className="inline-flex items-center gap-1 text-red-700 font-medium">
              <XCircle className="w-3 h-3" />
              {errorCellCount} error{errorCellCount > 1 ? 's' : ''}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-slate-400">
              <CheckCircle2 className="w-3 h-3 text-emerald-500" />
              <span className="hidden sm:inline">Autosave active</span>
            </span>
          )}
      </div>

      <div className="lg:hidden">
        <ResponsiveFilterBar
          breakpoint="lg"
          sheetTitle="Inquiry Filters"
          activeChips={[
            ...(quickFilter !== 'all'
              ? [{ key: 'quickFilter', label: `Status: ${quickFilter.replace(/_/g, ' ')}`, onRemove: () => setQuickFilter('all') }]
              : []),
            ...(groupByCustomer
              ? [{ key: 'group', label: 'Grouped by Inquiry #', onRemove: () => toggleGroupByCustomer() }]
              : []),
          ]}
          onClearAll={() => {
            setQuickFilter('all');
            setProductSearch('');
            if (groupByCustomer) toggleGroupByCustomer();
          }}
          filters={
            <div className="space-y-3">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 mb-1.5">Operational View</p>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    ['all', 'All'],
                    ['new_not_sent', 'New / Not Sent'],
                    ['reminder_due', 'Reminder Due'],
                    ['need_kunal', 'Need Price'],
                    ['reply_pending', 'Reply Pending'],
                  ].map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setQuickFilter(value)}
                      className={`no-compact px-2.5 py-1 text-xs rounded-full border transition ${
                        quickFilter === value
                          ? 'bg-blue-600 text-white border-blue-600 font-semibold'
                          : 'bg-white text-gray-700 border-gray-300'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs font-medium text-gray-700 pt-1 border-t border-gray-100">
                <input
                  type="checkbox"
                  checked={groupByCustomer}
                  onChange={() => toggleGroupByCustomer()}
                  className="rounded border-gray-300 text-blue-600"
                />
                <span>Group by Inquiry #</span>
              </label>
            </div>
          }
        />
      </div>

      {/* Compact contextual selection toolbar */}
      {selectedRows.size > 0 && canManage && selectedInquiry && (() => {
        const selectedForToolbar = filteredData.filter(i => selectedRows.has(i.id));
        const allHaveAceRef = getMissingAceErpInquiries(selectedForToolbar).length === 0;
        const btn = 'inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded border transition whitespace-nowrap';
return (
          <div className="bg-blue-50/90 border border-blue-200 rounded-md px-2 py-1 flex items-center gap-2 flex-wrap">
            <span className="text-[11px] text-blue-900 font-medium">
              <span className="inline-flex items-center px-1.5 py-0.2 rounded bg-blue-600 text-white text-[10px] font-semibold mr-1.5">
                {selectedRows.size} selected
              </span>
              <span className="font-semibold">{selectedInquiry.inquiry_number}</span>
              {selectedRows.size === 1 && (
                <span className="text-blue-700"> · {selectedInquiry.product_name}</span>
              )}
            </span>
            <div className="flex items-center gap-1 flex-wrap">
              <button onClick={handleSendQuote} title="Send Price"
                className={`${btn} text-blue-700 bg-white border-blue-200 hover:bg-blue-100`}>
                <Send className="w-3 h-3" /> Send Price
              </button>
              <button onClick={handleSendCOAMSDS} title="Send COA/MSDS"
                className={`${btn} text-green-700 bg-white border-green-200 hover:bg-green-100`}>
                <FileText className="w-3 h-3" /> COA/MSDS
              </button>
              <button
                onClick={handleSendToIndia}
                disabled={!allHaveAceRef}
                title={allHaveAceRef ? 'Email India' : 'ACE ERP Reference Number required'}
                className={`${btn} ${allHaveAceRef ? 'text-indigo-700 bg-white border-indigo-200 hover:bg-indigo-100' : 'text-gray-400 bg-gray-50 border-gray-200 cursor-not-allowed opacity-60'}`}
              >
                <Upload className="w-3 h-3" /> Email India
              </button>
              <button
                onClick={handleSendToChina}
                disabled={!allHaveAceRef}
                title={allHaveAceRef ? 'Email China' : 'ACE ERP Reference Number required'}
                className={`${btn} ${allHaveAceRef ? 'text-red-700 bg-white border-red-200 hover:bg-red-100' : 'text-gray-400 bg-gray-50 border-gray-200 cursor-not-allowed opacity-60'}`}
              >
                <Upload className="w-3 h-3" /> Email China
              </button>

              <div className="relative" ref={moreActionsRef}>
                <button
                  type="button"
                  onClick={() => {
                    setMoreActionsOpen((o) => {
                      const next = !o;
                      if (next && moreActionsRef.current) {
                        const rect = moreActionsRef.current.getBoundingClientRect();
                        setMoreActionsPos({
                          top: rect.bottom + 4,
                          left: Math.max(8, Math.min(rect.left, window.innerWidth - 184)),
                        });
                      }
                      return next;
                    });
                  }}
                  className={`${btn} text-slate-700 bg-white border-slate-300 hover:bg-slate-50`}
                >
                  <span>More</span>
                  <ChevronDown className="w-3 h-3 opacity-60" />
                </button>
                {moreActionsOpen && moreActionsPos && typeof document !== 'undefined' && createPortal(
                  <div
                    ref={moreActionsPortalRef}
                    style={{ position: 'fixed', top: moreActionsPos.top, left: moreActionsPos.left }}
                    className="w-44 bg-white border border-slate-200 rounded-lg shadow-xl z-[9999] py-1 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => { setMoreActionsOpen(false); handleLogCall(); }}
                      className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                    >
                      <Phone className="w-3.5 h-3.5 text-slate-500" /> Log Call
                    </button>
                    <button
                      type="button"
                      onClick={() => { setMoreActionsOpen(false); handleScheduleFollowUp(); }}
                      className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                    >
                      <Calendar className="w-3.5 h-3.5 text-slate-500" /> Follow-up
                    </button>
                    <button
                      type="button"
                      onClick={() => { setMoreActionsOpen(false); setCreateTaskModalOpen(true); }}
                      className="w-full text-left px-3 py-1.5 text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                    >
                      <CheckSquare className="w-3.5 h-3.5 text-slate-500" /> Task
                    </button>
                    <div className="my-1 border-t border-slate-100" />
                    <button
                      type="button"
                      onClick={() => { setMoreActionsOpen(false); handleDeleteSelected(); }}
                      className="w-full text-left px-3 py-1.5 text-red-700 hover:bg-red-50 flex items-center gap-2"
                    >
                      <X className="w-3.5 h-3.5" /> Delete
                    </button>
                  </div>,
                  document.body
                )}
              </div>
            </div>
            <button
              onClick={() => setSelectedRows(new Set())}
              className="ml-auto p-0.5 text-gray-400 hover:text-gray-600 hover:bg-white rounded"
              title="Deselect"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })()}

      {/* Compact collapsible Inquiry Context — collapsed by default; Inquiry 360 tab covers this in depth */}
      {selectedInquiry && (
        <div className="bg-white border border-gray-200 rounded">
          <button
            type="button"
            onClick={() => {
              const next = !timelineExpanded;
              setTimelineExpanded(next);
              if (next) loadInquiryContextTimeline(selectedInquiry);
            }}
            className="w-full flex items-center justify-between px-2 py-1 text-[11px] hover:bg-gray-50"
          >
            <span className="flex items-center gap-1.5">
              {timelineExpanded ? <ChevronDown className="w-3 h-3 text-gray-500" /> : <ChevronRight className="w-3 h-3 text-gray-500" />}
              <span className="font-semibold text-gray-700">Context Timeline</span>
              <span className="text-gray-500">· {selectedInquiry.inquiry_number} · {selectedInquiry.company_name}</span>
              {!timelineExpanded && contextEvents.length > 0 && (
                <span className="text-gray-400">({contextEvents.length})</span>
              )}
            </span>
            <span className="flex items-center gap-2">
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); handleSendGeneralEmail(); }}
                className="flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-blue-700 hover:bg-blue-100 rounded"
                title="Send Email"
              >
                <Mail className="w-3 h-3" /> Email
              </button>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); handleScheduleAppointment(); }}
                className="flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-teal-700 hover:bg-teal-100 rounded"
                title="Schedule Appointment"
              >
                <Calendar className="w-3 h-3" /> Appointment
              </button>
              {timelineExpanded && (
                <span
                  onClick={(e) => { e.stopPropagation(); loadInquiryContextTimeline(selectedInquiry); }}
                  className="text-[11px] text-gray-500 hover:text-gray-700 cursor-pointer"
                >Refresh</span>
              )}
            </span>
          </button>

          {timelineExpanded && (
            <div className="px-2 pb-2 border-t border-gray-100">
              {contextLoading ? (
                <div className="text-xs text-gray-500 py-3 text-center">Loading timeline…</div>
              ) : contextEvents.length === 0 ? (
                <div className="text-xs text-gray-500 py-3 text-center">No context events yet.</div>
              ) : (
                <div className="space-y-1 max-h-48 overflow-y-auto pr-1 mt-1.5">
                  {contextEvents.map((event) => (
                    <div key={event.id} className="border border-gray-200 rounded px-2 py-1 flex items-start gap-2">
                      <div className="mt-0.5">
                        {event.source === 'email' && <Mail className="w-3 h-3 text-blue-600" />}
                        {event.source === 'appointment' && <Calendar className="w-3 h-3 text-teal-600" />}
                        {event.source === 'activity' && <Phone className="w-3 h-3 text-purple-600" />}
                        {event.source === 'requirement' && <FileText className="w-3 h-3 text-green-600" />}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {event.source === 'email' && event.correspondenceClass && (
                              <span
                                className={`px-1.5 py-0.2 rounded text-[9px] font-semibold uppercase shrink-0 ${
                                  event.correspondenceClass === 'customer'
                                    ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                    : event.correspondenceClass === 'supplier'
                                      ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                      : 'bg-gray-100 text-gray-700 border border-gray-200'
                                }`}
                              >
                                {event.correspondenceClass}
                              </span>
                            )}
                            <p className="text-[12px] font-medium text-gray-800 truncate">{event.title}</p>
                          </div>
                          <span className="text-[10px] text-gray-500 flex items-center gap-1 shrink-0">
                            <Clock className="w-2.5 h-2.5" />
                            {new Date(event.eventAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        {event.description && (
                          <p className="text-[11px] text-gray-600 whitespace-pre-wrap line-clamp-2">{event.description}</p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {pasteErrors.length > 0 && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex items-start justify-between gap-2 text-xs text-red-800">
          <div>
            <span className="font-semibold">{pasteErrors.length} pasted cell(s) failed validation:</span>{' '}
            {pasteErrors.slice(0, 3).map((e) => `${e.field}: ${e.message}`).join(' · ')}
            {pasteErrors.length > 3 ? ` (+${pasteErrors.length - 3} more)` : ''}
          </div>
          <button
            type="button"
            onClick={() => setPasteErrors([])}
            className="text-red-600 hover:text-red-800 font-semibold shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Mobile & Tablet Inquiry Card View (<1024px) */}
      <div className="lg:hidden grid grid-cols-1 sm:grid-cols-2 gap-2">
        {filteredData.length === 0 ? (
          <div className="bg-white rounded-xl border border-gray-200 p-6 text-center text-xs text-gray-500">
            No inquiries match the current filter.
          </div>
        ) : (
          filteredData.map((inquiry) => {
            const isExpanded = mobileExpandedIds.has(inquiry.id);
            const toggleMobileExpand = () => {
              setMobileExpandedIds((prev) => {
                const next = new Set(prev);
                if (next.has(inquiry.id)) next.delete(inquiry.id);
                else next.add(inquiry.id);
                return next;
              });
            };

return (
              <div
                key={inquiry.id}
                className="bg-white rounded-xl border border-gray-200 shadow-2xs p-2.5 space-y-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono text-xs font-bold text-gray-900">
                        {inquiry.inquiry_number || '—'}
                      </span>
                      <span className="text-[11px] text-gray-400">
                        {inquiry.inquiry_date || '—'}
                      </span>
                    </div>
                    <p className="text-xs font-semibold text-gray-800 truncate mt-0.5">
                      {inquiry.company_name || 'Unknown Customer'}
                    </p>
                  </div>
                  <div className="shrink-0">
                    <PipelineStatusBadge status={inquiry.pipeline_status || 'new'} />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 text-xs text-gray-700 pt-1 border-t border-gray-100">
                  <span className="font-medium truncate min-w-0 flex-1">
                    {inquiry.product_name || '—'}
                  </span>
                  <span className="font-mono text-[11px] font-semibold text-gray-600 shrink-0">
                    {inquiry.quantity || '—'}
                  </span>
                </div>

                {isExpanded && (
                  <div className="grid grid-cols-2 gap-2 pt-2 mt-1 border-t border-dashed border-gray-200 bg-gray-50/70 p-2 rounded-lg text-[11px]">
                    <div className="min-w-0">
                      <span className="text-[10px] font-semibold text-gray-400 uppercase block">Specification</span>
                      <span className="text-gray-800 truncate block">{inquiry.specification || '—'}</span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-[10px] font-semibold text-gray-400 uppercase block">Supplier</span>
                      <span className="text-gray-800 truncate block">{inquiry.supplier_name || '—'}</span>
                    </div>
                    <div className="min-w-0 col-span-2">
                      <span className="text-[10px] font-semibold text-gray-400 uppercase block">Mail Subject</span>
                      <span className="text-gray-800 break-words block">{inquiry.mail_subject || inquiry.email_subject || '—'}</span>
                    </div>
                    {inquiry.remarks && (
                      <div className="min-w-0 col-span-2">
                        <span className="text-[10px] font-semibold text-gray-400 uppercase block">Remarks</span>
                        <span className="text-gray-700 break-words block">{inquiry.remarks}</span>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={toggleMobileExpand}
                    className="no-compact text-[11px] font-semibold text-gray-500 hover:text-gray-800 inline-flex items-center gap-1 py-1"
                  >
                    <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                    <span>{isExpanded ? 'Hide Details' : 'Expand Details'}</span>
                  </button>
                  <div className="flex items-center gap-1.5">
                    {onOpenDrawer && (
                      <button
                        type="button"
                        onClick={() => onOpenDrawer(inquiry)}
                        className="no-compact px-2 py-1 text-[11px] font-semibold rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
                      >
                        Detail
                      </button>
                    )}
                    {canManage && (
                      <button
                        type="button"
                        onClick={() => {
                          setMobileEditInquiry(inquiry);
                          setMobileEditForm({
                            product_name: inquiry.product_name || '',
                            specification: inquiry.specification || '',
                            quantity: inquiry.quantity ?? '',
                            pipeline_status: inquiry.pipeline_status || 'new',
                            remarks: inquiry.remarks || '',
                          });
                        }}
                        className="no-compact px-2.5 py-1 text-[11px] font-semibold rounded bg-blue-600 text-white hover:bg-blue-700"
                      >
                        Edit
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Excel-like Table (md+ desktop/laptop/tablet) */}
      {/* Excel-Style Spreadsheet View (1024px+) */}
      <div className="hidden lg:block relative z-0 isolate bg-white rounded-lg shadow overflow-hidden border border-gray-200 min-w-0">
        <div className="overflow-x-auto overflow-y-auto" style={{ maxHeight: 'calc(100vh - 185px)' }}>
          <table
            className="excel-inquiry-table text-xs border-collapse table-fixed"
            style={{
              tableLayout: 'fixed',
              width: `${totalGridWidth}px`,
            }}
          >
            <colgroup>
              {visibleGridColumns.map((col) => (
                <col key={col} style={{ width: `${columnWidths[col] ?? 80}px` }} />
              ))}
            </colgroup>
            <thead className="bg-gray-100 sticky top-0 z-10">
              <tr className="border-b border-gray-300">
                <th style={{ width: columnWidths.checkbox }} className="relative px-0.5 py-1 text-center border-r border-gray-300">
                  <input name="selected" aria-label="Select item"
                    type="checkbox"
                    checked={selectedRows.size === filteredData.length && filteredData.length > 0}
                    onChange={toggleSelectAll}
                    className="rounded border-gray-300 align-middle"
                  />
                  {renderResizeHandle('checkbox')}
                </th>

                <ResizableHeader column="inquiry_number" label="Inquiry No." className="whitespace-nowrap" />

                <ResizableHeader column="inquiry_date" label="Date" className="whitespace-nowrap" />

                {/* Customer - Sortable with Filter */}
                {isColumnVisible('company_name') && <th style={{ width: columnWidths.company_name }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                  <div className="flex items-center justify-between gap-2">
                    <span>Customer</span>
                    <button
                      onClick={() => setOpenFilter(openFilter === 'company_name' ? null : 'company_name')}
                      className={`p-0.5 rounded hover:bg-gray-200 ${isColumnFiltered('company_name') ? 'text-blue-600' : ''}`}
                      title="Filter Customer"
                    >
                      <ChevronDown className="w-4 h-4" />
                    </button>
                  </div>
                  {openFilter === 'company_name' && (
                    <div ref={filterRef} className="absolute top-full left-0 mt-1 bg-white border border-gray-300 rounded-lg shadow-lg z-50 w-64">
                      <div className="p-2 border-b border-gray-200 flex items-center justify-between">
                        <span className="text-xs font-medium">Filter Customer</span>
                        {isColumnFiltered('company_name') && (
                          <button
                            onClick={() => clearColumnFilter('company_name')}
                            className="text-xs text-blue-600 hover:text-blue-700"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <div className="p-2 max-h-64 overflow-y-auto">
                        {getUniqueValues('company_name').map(company => {
                          const isSelected = filters.find(f => f.column === 'company_name')?.values.includes(String(company));
return (
                            <label key={String(company)} className="flex items-center gap-2 p-1.5 hover:bg-gray-50 rounded cursor-pointer">
                              <input name="checkbox" aria-label="Checkbox"
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleFilter('company_name', String(company))}
                                className="rounded border-gray-300"
                              />
                              <span className="text-sm">{String(company)}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {renderResizeHandle('company_name')}
                </th>}

                <ResizableHeader column="product_name" label="Product" />

                <ResizableHeader column="specification" label="Specification" />

                <ResizableHeader column="quantity" label="Qty" />

                <ResizableHeader column="supplier_name" label="Supplier" />

                {/* ACE ERP No - Sortable with Filter */}
                {isColumnVisible('aceerp_no') && <th style={{ width: columnWidths.aceerp_no }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                  <div className="flex items-center justify-between gap-1">
                    <span>ACE ERP#</span>
                    <button
                      onClick={() => setOpenFilter(openFilter === 'aceerp_no' ? null : 'aceerp_no')}
                      className={`p-0.5 rounded hover:bg-gray-200 ${isColumnFiltered('aceerp_no') ? 'text-blue-600' : ''}`}
                      title="Filter ACE ERP#"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {openFilter === 'aceerp_no' && (
                    <div ref={filterRef} className="absolute top-full left-0 mt-1 bg-white border border-gray-300 rounded-lg shadow-lg z-50 w-56">
                      <div className="p-2 border-b border-gray-200 flex items-center justify-between">
                        <span className="text-xs font-medium">Filter ACE ERP#</span>
                        {isColumnFiltered('aceerp_no') && (
                          <button
                            onClick={() => clearColumnFilter('aceerp_no')}
                            className="text-xs text-blue-600 hover:text-blue-700"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <div className="p-2 max-h-64 overflow-y-auto">
                        {getUniqueValues('aceerp_no').map(aceVal => {
                          const isSelected = filters.find(f => f.column === 'aceerp_no')?.values.includes(String(aceVal));
return (
                            <label key={String(aceVal)} className="flex items-center gap-2 p-1.5 hover:bg-gray-50 rounded cursor-pointer">
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleFilter('aceerp_no', String(aceVal))}
                                className="rounded border-gray-300"
                              />
                              <span className="text-sm">{String(aceVal)}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {renderResizeHandle('aceerp_no')}
                </th>}

                {/* Purchase Price (Admin Only) */}
                {canSeePPrice && isColumnVisible('purchase_price') && (
                  <th
                    style={{ width: columnWidths.purchase_price }}
                    className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300"
                  >
                    <span className="truncate block pr-1">P.Price</span>
                    {renderResizeHandle('purchase_price')}
                  </th>
                )}

                {/* Offered Price (O.Price) */}
                {canSeeQuoteColumn && isColumnVisible('offered_price') && (
                  <th
                    style={{ width: columnWidths.offered_price }}
                    className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300"
                  >
                    <span className="truncate block pr-1">O.Price</span>
                    {renderResizeHandle('offered_price')}
                  </th>
                )}

                {/* Requirements / Documents / Our Side */}
                {isColumnVisible('our_side') && <th style={{ width: columnWidths.our_side }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                  <div className="flex items-center justify-between gap-2">
                    <span>Requirements / Docs</span>
                    <button
                      onClick={() => setOpenFilter(openFilter === 'our_side' ? null : 'our_side')}
                      className={`p-0.5 rounded hover:bg-gray-200 ${isColumnFiltered('our_side') ? 'text-blue-600' : ''}`}
                    >
                      <ChevronDown className="w-4 h-4" />
                    </button>
                  </div>
                  {openFilter === 'our_side' && (
                    <div ref={filterRef} className="absolute top-full left-0 mt-1 bg-white border border-gray-300 rounded-lg shadow-lg z-50 w-56">
                      <div className="p-2 border-b border-gray-200 flex items-center justify-between">
                        <span className="text-xs font-medium">Filter Requirements</span>
                        {isColumnFiltered('our_side') && (
                          <button
                            onClick={() => clearColumnFilter('our_side')}
                            className="text-xs text-blue-600 hover:text-blue-700"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <div className="p-2 space-y-1">
                        <button
                          onClick={() => {
                            const pricePendingInquiries = inquiries.filter(i =>
                              (i.price_required ?? true) && !isPurchasePriceReceived(i, getInquiryPricingOptions(i))
                            );
                            setFilteredData(pricePendingInquiries);
                            setOpenFilter(null);
                          }}
                          className="w-full flex items-center gap-2 p-2 hover:bg-red-50 rounded text-left text-sm"
                        >
                          <span className="w-5 h-5 rounded bg-red-100 text-red-700 flex items-center justify-center font-bold text-xs">P</span>
                          <span>Price Pending</span>
                        </button>
                        <button
                          onClick={() => {
                            const coaPendingInquiries = inquiries.filter(i =>
                              (i.coa_required ?? true) && !i.coa_sent_at
                            );
                            setFilteredData(coaPendingInquiries);
                            setOpenFilter(null);
                          }}
                          className="w-full flex items-center gap-2 p-2 hover:bg-red-50 rounded text-left text-sm"
                        >
                          <span className="w-5 h-5 rounded bg-red-100 text-red-700 flex items-center justify-center font-bold text-xs">C</span>
                          <span>COA Pending</span>
                        </button>
                        <button
                          onClick={() => {
                            const priceSentInquiries = inquiries.filter(i =>
                              (i.price_required ?? true) && isPurchasePriceReceived(i, getInquiryPricingOptions(i))
                            );
                            setFilteredData(priceSentInquiries);
                            setOpenFilter(null);
                          }}
                          className="w-full flex items-center gap-2 p-2 hover:bg-green-50 rounded text-left text-sm"
                        >
                          <span className="w-5 h-5 rounded bg-green-100 text-green-700 flex items-center justify-center font-bold text-xs">P</span>
                          <span>Price Received</span>
                        </button>
                        <button
                          onClick={() => {
                            const coaSentInquiries = inquiries.filter(i =>
                              (i.coa_required ?? true) && i.coa_sent_at
                            );
                            setFilteredData(coaSentInquiries);
                            setOpenFilter(null);
                          }}
                          className="w-full flex items-center gap-2 p-2 hover:bg-green-50 rounded text-left text-sm"
                        >
                          <span className="w-5 h-5 rounded bg-green-100 text-green-700 flex items-center justify-center font-bold text-xs">C</span>
                          <span>COA Sent</span>
                        </button>
                      </div>
                    </div>
                  )}
                  {renderResizeHandle('our_side')}
                </th>}

                {/* Quote Status */}
                {isColumnVisible('quote_status') && (
                  <th style={{ width: columnWidths.quote_status }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                    <span className="truncate block pr-1">Quote Status</span>
                    {renderResizeHandle('quote_status')}
                  </th>
                )}

                {/* Pending / Next Action */}
                {isColumnVisible('status_next') && (
                  <th style={{ width: columnWidths.status_next }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                    <span className="truncate block pr-1">Pending / Next Action</span>
                    {renderResizeHandle('status_next')}
                  </th>
                )}

                {/* Delivery Date */}
                {isColumnVisible('delivery_date') && (
                  <th
                    style={{ width: columnWidths.delivery_date }}
                    className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300"
                  >
                    <span className="truncate block pr-1">Delivery</span>
                    {renderResizeHandle('delivery_date')}
                  </th>
                )}

                {/* Pipeline Status with filter */}
                {isColumnVisible('pipeline_status') && <th style={{ width: columnWidths.pipeline_status }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                  <div className="flex items-center justify-between gap-2">
                    <span>Pipeline</span>
                    <button
                      onClick={() => setOpenFilter(openFilter === 'pipeline_status' ? null : 'pipeline_status')}
                      className={`p-0.5 rounded hover:bg-gray-200 ${isColumnFiltered('pipeline_status') ? 'text-blue-600' : ''}`}
                    >
                      <ChevronDown className="w-4 h-4" />
                    </button>
                  </div>
                  {openFilter === 'pipeline_status' && (
                    <div ref={filterRef} className="absolute top-full left-0 mt-1 bg-white border border-gray-300 rounded-lg shadow-lg z-50 w-56">
                      <div className="p-2 border-b border-gray-200 flex items-center justify-between">
                        <span className="text-xs font-medium">Filter Pipeline</span>
                        {isColumnFiltered('pipeline_status') && (
                          <button
                            onClick={() => clearColumnFilter('pipeline_status')}
                            className="text-xs text-blue-600 hover:text-blue-700"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <div className="p-2 max-h-64 overflow-y-auto">
                        {pipelineStatusOptions.map(option => {
                          const isSelected = filters.find(f => f.column === 'pipeline_status')?.values.includes(option.value);
return (
                            <label key={option.value} className="flex items-center gap-2 p-1.5 hover:bg-gray-50 rounded cursor-pointer">
                              <input name="checkbox" aria-label="Checkbox"
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleFilter('pipeline_status', option.value)}
                                className="rounded border-gray-300"
                              />
                              <span className="text-sm">{option.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {renderResizeHandle('pipeline_status')}
                </th>}

                {/* Priority with filter */}
                {isColumnVisible('priority') && <th style={{ width: columnWidths.priority }} className="relative px-1.5 py-1.5 text-left text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                  <div className="flex items-center justify-between gap-2">
                    <span>Priority</span>
                    <button
                      onClick={() => setOpenFilter(openFilter === 'priority' ? null : 'priority')}
                      className={`p-0.5 rounded hover:bg-gray-200 ${isColumnFiltered('priority') ? 'text-blue-600' : ''}`}
                    >
                      <ChevronDown className="w-4 h-4" />
                    </button>
                  </div>
                  {openFilter === 'priority' && (
                    <div ref={filterRef} className="absolute top-full left-0 mt-1 bg-white border border-gray-300 rounded-lg shadow-lg z-50 w-48">
                      <div className="p-2 border-b border-gray-200 flex items-center justify-between">
                        <span className="text-xs font-medium">Filter Priority</span>
                        {isColumnFiltered('priority') && (
                          <button
                            onClick={() => clearColumnFilter('priority')}
                            className="text-xs text-blue-600 hover:text-blue-700"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      <div className="p-2">
                        {priorityOptions.map(option => {
                          const isSelected = filters.find(f => f.column === 'priority')?.values.includes(option.value);
return (
                            <label key={option.value} className="flex items-center gap-2 p-1.5 hover:bg-gray-50 rounded cursor-pointer">
                              <input name="checkbox" aria-label="Checkbox"
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => toggleFilter('priority', option.value)}
                                className="rounded border-gray-300"
                              />
                              {option.icon}
                              <span className="text-sm">{option.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {renderResizeHandle('priority')}
                </th>}

                <ResizableHeader column="mail_subject" label="Mail Subject" />

                <ResizableHeader column="remarks" label="Remarks" />

                {isColumnVisible('actions') && (
                  <th style={{ width: columnWidths.actions }} className="relative px-1.5 py-1.5 text-center text-[11px] font-semibold text-gray-700 border-r border-gray-300">
                    Detail
                    {renderResizeHandle('actions')}
                  </th>
                )}
              </tr>
            </thead>
            <tbody onPaste={handleGridPaste}>
              {gridRenderEntries.length === 0 ? (
                <tr>
                  <td colSpan={visibleGridColumns.length} className="px-3 py-8 text-center text-gray-500">
                    No inquiries found
                  </td>
                </tr>
              ) : (
                gridRenderEntries.map((entry) => {
                  if (entry.kind === 'group') {
                    const isExpanded = expandedCustomerGroups.has(entry.groupKey);
                    const groupIds = entry.items.map((item) => item.id);
                    const parentRep = entry.items[0];
                    const {
                      selectedCount,
                      allSelected: allGroupSelected,
                      someSelected: someGroupSelected,
                    } = getGroupSelectionSummary(selectedRows, groupIds);
                    const toggleGroupSelection = () => {
                      setSelectedRows((prev) => toggleGroupSelectionInSet(prev, groupIds));
                    };
                    const formattedParentDate = parentRep.inquiry_date
                      ? new Date(parentRep.inquiry_date).toLocaleDateString('en-GB', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                        })
                      : '-';
                    const parentProductNames = entry.items
                      .map((item) => item.product_name)
                      .filter(Boolean)
                      .join(', ');
                    return (
                      <tr
                        key={entry.groupKey}
                        data-parent-inquiry-row="true"
                        data-parent-inquiry-number={entry.parentInquiryNumber || entry.groupKey}
                        className={`crm-inquiry-parent-row border-b border-gray-200 hover:bg-blue-50/50 transition ${
                          allGroupSelected ? 'bg-blue-100/70' : 'bg-white'
                        }`}
                      >
                        <td className="px-0.5 py-1 text-center border-r border-gray-200 align-middle overflow-hidden">
                          <input
                            type="checkbox"
                            aria-label={`Select all inquiries for ${entry.parentInquiryNumber || entry.companyName}`}
                            checked={allGroupSelected}
                            ref={(el) => {
                              if (el) el.indeterminate = someGroupSelected;
                            }}
                            onChange={toggleGroupSelection}
                            className="rounded border-gray-300 align-middle cursor-pointer"
                          />
                        </td>

                        {isColumnVisible('inquiry_number') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 align-middle overflow-hidden">
                            <div className="flex items-center gap-1 whitespace-nowrap min-w-0">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  toggleCustomerGroup(entry.groupKey);
                                }}
                                aria-expanded={isExpanded}
                                aria-label={
                                  isExpanded
                                    ? `Collapse ${entry.parentInquiryNumber || entry.companyName}`
                                    : `Expand ${entry.parentInquiryNumber || entry.companyName}`
                                }
                                className="no-compact inline-flex items-center justify-center w-4 h-4 p-0 rounded hover:bg-slate-200/80 text-slate-600 transition cursor-pointer shrink-0"
                                title={isExpanded ? 'Collapse products' : 'Expand products'}
                              >
                                {isExpanded ? (
                                  <ChevronDown className="w-3.5 h-3.5" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleCustomerGroup(entry.groupKey)}
                                className="no-compact text-[11px] font-medium leading-tight text-slate-800 hover:text-blue-600 hover:underline text-left whitespace-nowrap p-0"
                                title={`${entry.items.length} products — click to ${isExpanded ? 'collapse' : 'expand'}`}
                              >
                                {entry.parentInquiryNumber || entry.groupKey}
                              </button>
                            </div>
                          </td>
                        )}

                        {isColumnVisible('inquiry_date') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-left text-[11px] text-gray-600 whitespace-nowrap align-middle overflow-hidden">
                            {formattedParentDate}
                          </td>
                        )}

                        {isColumnVisible('company_name') && (
                          <td className={`px-1.5 py-1 border-r border-gray-200 align-middle ${getCellChromeClass(entry.groupKey, 'company_name')}`}>
                            {editingCell?.id === entry.groupKey && editingCell?.field === 'company_name' ? (
                              <div className="min-w-[200px]">
                                <SearchableSelect
                                  value={parentRep.crm_contact_id || ''}
                                  onChange={(selectedContactId) => {
                                    const selected = crmCustomers.find((c) => c.id === selectedContactId);
                                    setEditingCell(null);
                                    if (selected) {
                                      void commitFieldPatch(
                                        parentRep,
                                        {
                                          crm_contact_id: selected.id,
                                          company_name: selected.company_name,
                                        },
                                        entry.items
                                      );
                                    }
                                    focusCell({ rowId: entry.groupKey, field: 'company_name' });
                                  }}
                                  options={customerSelectOptions}
                                  placeholder="Search CRM customer..."
                                />
                              </div>
                            ) : (
                              <div
                                tabIndex={canManage ? 0 : -1}
                                role="gridcell"
                                onClick={() => canManage && startEditing(parentRep, 'company_name', entry.groupKey)}
                                onKeyDown={(e) => {
                                  if (!canManage) return;
                                  if (e.key === 'Enter' || e.key === 'F2') {
                                    e.preventDefault();
                                    startEditing(parentRep, 'company_name', entry.groupKey);
                                  }
                                }}
                                className="px-1 py-0.5 rounded hover:bg-yellow-50/70 cursor-pointer outline-none"
                                title={canManage ? 'Click to change customer for all products in this inquiry' : undefined}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <span className="font-medium text-xs text-gray-900 line-clamp-2 leading-tight">
                                    {parentRep.company_name || <span className="text-gray-400 italic">Select customer...</span>}
                                  </span>
                                  {(parentRep.crm_contact_id || parentRep.customer_id) && onOpenCustomer && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onOpenCustomer(parentRep.crm_contact_id || parentRep.customer_id!);
                                      }}
                                      className="text-gray-400 hover:text-blue-600 p-0.5 rounded shrink-0"
                                      title="Open customer details"
                                    >
                                      <ExternalLink className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                                {(parentRep.contact_person || parentRep.contact_phone) && (
                                  <div className="flex items-center gap-1.5 text-[10.5px] text-gray-500 min-w-0 truncate whitespace-nowrap leading-tight mt-0.5">
                                    {parentRep.contact_person && (
                                      <span className="truncate">{parentRep.contact_person}</span>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        )}

                        {isColumnVisible('product_name') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 align-middle overflow-hidden">
                            <button
                              type="button"
                              onClick={() => toggleCustomerGroup(entry.groupKey)}
                              className="no-compact w-full text-left text-xs text-slate-600 hover:text-blue-600 truncate"
                              title={parentProductNames || `${entry.items.length} products`}
                            >
                              <span className="font-medium text-slate-700">{entry.items.length} products</span>
                              {selectedCount > 0 ? (
                                <span className="text-[11px] font-medium text-blue-700 ml-1">
                                  ({selectedCount}/{entry.items.length})
                                </span>
                              ) : parentRep.product_name ? (
                                <span className="text-[11px] text-slate-400 ml-1">({parentRep.product_name}, …)</span>
                              ) : null}
                            </button>
                          </td>
                        )}

                        {isColumnVisible('specification') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}
                        {isColumnVisible('quantity') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}
                        {isColumnVisible('supplier_name') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}
                        {isColumnVisible('aceerp_no') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}
                        {canSeePPrice && isColumnVisible('purchase_price') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-right align-middle">—</td>
                        )}
                        {canSeeQuoteColumn && isColumnVisible('offered_price') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-right align-middle">—</td>
                        )}
                        {isColumnVisible('our_side') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}
                        {isColumnVisible('quote_status') && (() => {
                          const parentQuote = aggregateParentQuoteStatus(entry.items as any, inquiryDocuments);
                          const textClass = parentQuote.key === 'quoted' || parentQuote.key === 'won'
                            ? 'text-emerald-700 font-medium'
                            : parentQuote.key === 'partially_quoted' || parentQuote.key === 'partially_won' || parentQuote.key === 'ready_to_quote'
                              ? 'text-blue-700 font-medium'
                              : 'text-slate-500';
                          return (
                            <td className="px-1.5 py-1 border-r border-gray-200 whitespace-nowrap align-middle overflow-hidden">
                              <span className={`text-[11px] whitespace-nowrap ${textClass}`}>{parentQuote.label}</span>
                            </td>
                          );
                        })()}
                        {isColumnVisible('status_next') && (() => {
                          const parentOp = aggregateParentOperationalStatus(entry.items as any, inquiryDocuments);
                          const toneClass = parentOp.tone === 'success'
                            ? 'text-emerald-700 font-semibold'
                            : parentOp.tone === 'info'
                              ? 'text-blue-700 font-medium'
                              : parentOp.tone === 'warning'
                                ? 'text-amber-700 font-medium'
                                : 'text-slate-500 font-medium';
                          return (
                            <td className="px-1.5 py-1 border-r border-gray-200 align-middle overflow-hidden">
                              <span className={`text-[11px] leading-tight whitespace-nowrap truncate max-w-full ${toneClass}`}>
                                {parentOp.label}
                              </span>
                            </td>
                          );
                        })()}
                        {isColumnVisible('delivery_date') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}
                        {isColumnVisible('pipeline_status') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 align-middle">
                            <PipelineStatusBadge status={aggregateParentPipelineStatus(entry.items as any)} compact />
                          </td>
                        )}
                        {isColumnVisible('priority') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 text-center align-middle">—</td>
                        )}

                        {isColumnVisible('mail_subject') && (
                          <td className={`px-1.5 py-1 border-r border-gray-200 align-middle ${getCellChromeClass(entry.groupKey, 'mail_subject')}`}>
                            {renderExcelTextCell(
                              parentRep,
                              'mail_subject',
                              parentRep.mail_subject ? (
                                <div className="line-clamp-2 leading-tight">{parentRep.mail_subject}</div>
                              ) : (
                                <span className="text-gray-400">-</span>
                              ),
                              { className: 'text-xs', customRowId: entry.groupKey }
                            )}
                          </td>
                        )}

                        {isColumnVisible('remarks') && (
                          <td className="px-1.5 py-1 border-r border-gray-200 text-xs text-gray-400 align-middle">—</td>
                        )}

                        {isColumnVisible('actions') && (
                          <td className="px-1 py-1 border-r border-gray-200 text-center whitespace-nowrap align-middle overflow-hidden">
                            <div className="inline-flex items-center justify-center gap-1">
                              <button
                                type="button"
                                onClick={() => onOpenDrawer?.(parentRep)}
                                className="no-compact inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10.5px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded border border-blue-200 transition"
                                title="Open inquiry drawer"
                              >
                                <ExternalLink className="w-2.5 h-2.5" />
                                <span>Detail</span>
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    );
                  }
                  const inquiry = entry.inquiry;
return (
                  <React.Fragment key={inquiry.id}>
                  <tr
                    data-child-inquiry-row={entry.isChild ? 'true' : undefined}
                    className={`border-b border-gray-200 hover:bg-blue-50/50 transition ${
                      selectedRows.has(inquiry.id) ? 'bg-blue-100' : ''
                    }`}
                  >
                    <td className="px-0.5 py-1 text-center border-r border-gray-200 align-middle overflow-hidden">
                      <input name="selected" aria-label="Select item"
                        type="checkbox"
                        checked={selectedRows.has(inquiry.id)}
                        onChange={() => toggleRowSelection(inquiry.id)}
                        className="rounded border-gray-300 align-middle cursor-pointer"
                      />
                    </td>

                    <td className={`px-1.5 py-1 border-r border-gray-200 align-middle overflow-hidden ${entry.isChild ? 'pl-5' : ''}`}>
                      <div className="flex flex-col items-start gap-0.5 min-w-0">
                        <div className="flex items-center gap-1 whitespace-nowrap">
                          {inquiry.has_items && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void toggleRowExpansion(inquiry.id);
                              }}
                              className="no-compact hover:bg-blue-100 rounded p-0.5 transition shrink-0"
                              title={expandedRows.has(inquiry.id) ? "Collapse products" : "Expand products"}
                            >
                              {expandedRows.has(inquiry.id) ? (
                                <ChevronDown className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onOpenDrawer?.(inquiry)}
                            className="no-compact text-[11px] font-normal leading-tight text-slate-700 hover:text-blue-600 hover:underline text-left whitespace-nowrap p-0"
                            title="Click to view full inquiry details"
                          >
                            {inquiry.inquiry_number}
                          </button>
                        </div>
                        {inquiry.canonical_inquiry_id ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              const canon = inquiries.find(i => i.id === inquiry.canonical_inquiry_id);
                              if (canon) onOpenDrawer?.(canon);
                            }}
                            className="no-compact text-[10px] font-medium text-amber-700 hover:underline whitespace-nowrap leading-tight text-left"
                            title={inquiry.duplicate_match_reason || 'Click to open canonical inquiry'}
                          >
                            Duplicate of {inquiries.find(i => i.id === inquiry.canonical_inquiry_id)?.inquiry_number || 'Canonical'}
                          </button>
                        ) : (
                          isInquiryPriceReady(inquiry as any) && (
                            <span className="text-[10px] font-semibold text-red-600 whitespace-nowrap leading-tight" title="Final price ready — quote can be sent to customer">
                              Price Ready
                            </span>
                          )
                        )}
                      </div>
                    </td>

                    {isColumnVisible('inquiry_date') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 text-left text-[11px] text-gray-600 whitespace-nowrap align-middle overflow-hidden ${getCellChromeClass(inquiry.id, 'inquiry_date')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'inquiry_date',
                          new Date(inquiry.inquiry_date).toLocaleDateString('en-GB', {
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                          }),
                          { inputType: 'date', className: 'text-[11px] px-0 text-left' }
                        )}
                      </td>
                    )}

                    {/* Customer (Editable via existing CRM SearchableSelect) */}
                    {isColumnVisible('company_name') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 align-middle ${getCellChromeClass(inquiry.id, 'company_name')}`}>
                        {editingCell?.id === inquiry.id && editingCell?.field === 'company_name' ? (
                          <div className="min-w-[200px]">
                            <SearchableSelect
                              value={inquiry.crm_contact_id || ''}
                              onChange={(selectedContactId) => {
                                const selected = crmCustomers.find((c) => c.id === selectedContactId);
                                setEditingCell(null);
                                if (selected) {
                                  void commitFieldPatch(inquiry, {
                                    crm_contact_id: selected.id,
                                    company_name: selected.company_name,
                                  });
                                }
                                focusCell({ rowId: inquiry.id, field: 'company_name' });
                              }}
                              options={customerSelectOptions}
                              placeholder="Search CRM customer..."
                            />
                          </div>
                        ) : (
                          <div
                            ref={(el) => {
                              const key = `${inquiry.id}:company_name`;
                              if (el) cellNodeRefs.current.set(key, el);
                              else cellNodeRefs.current.delete(key);
                            }}
                            tabIndex={canManage ? 0 : -1}
                            role="gridcell"
                            onClick={() => canManage && startEditing(inquiry, 'company_name')}
                            onFocus={() => setActiveCell({ rowId: inquiry.id, field: 'company_name' })}
                            onKeyDown={(e) => {
                              if (!canManage) return;
                              const coord: CellCoord = { rowId: inquiry.id, field: 'company_name' };
                              if (e.key === 'Tab') {
                                e.preventDefault();
                                navigateFromCell(coord, e.shiftKey ? 'prev' : 'next', true);
                              } else if (e.key === 'Enter' || e.key === 'F2') {
                                e.preventDefault();
                                startEditing(inquiry, 'company_name');
                              } else if (e.key === 'ArrowRight') {
                                e.preventDefault();
                                navigateFromCell(coord, 'right');
                              } else if (e.key === 'ArrowLeft') {
                                e.preventDefault();
                                navigateFromCell(coord, 'left');
                              } else if (e.key === 'ArrowDown') {
                                e.preventDefault();
                                navigateFromCell(coord, 'down');
                              } else if (e.key === 'ArrowUp') {
                                e.preventDefault();
                                navigateFromCell(coord, 'up');
                              }
                            }}
                            className="px-1 py-0.5 rounded hover:bg-yellow-50/70 cursor-pointer outline-none"
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-medium text-xs text-gray-900 line-clamp-2 leading-tight">
                                {inquiry.company_name || <span className="text-gray-400 italic">Select customer...</span>}
                              </span>
                              {(inquiry.crm_contact_id || inquiry.customer_id) && onOpenCustomer && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenCustomer(inquiry.crm_contact_id || inquiry.customer_id!);
                                  }}
                                  className="text-gray-400 hover:text-blue-600 p-0.5 rounded shrink-0"
                                  title="Open customer details"
                                >
                                  <ExternalLink className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                            {(inquiry.contact_person || inquiry.contact_phone) && (
                              <div className="flex items-center gap-1.5 text-[10.5px] text-gray-500 min-w-0 truncate whitespace-nowrap leading-tight mt-0.5">
                                {inquiry.contact_person && (
                                  <span className="truncate">{inquiry.contact_person}</span>
                                )}
                                {inquiry.contact_phone && (
                                  <a
                                    href={`https://wa.me/${inquiry.contact_phone.replace(/[^0-9]/g, '')}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={(e) => e.stopPropagation()}
                                    className="inline-flex items-center gap-0.5 text-green-600 hover:text-green-700 hover:underline shrink-0"
                                    title="Open WhatsApp"
                                  >
                                    <MessageSquare className="w-2.5 h-2.5" />
                                    <span>{inquiry.contact_phone}</span>
                                  </a>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                    )}

                    {isColumnVisible('product_name') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 font-medium align-middle ${getCellChromeClass(inquiry.id, 'product_name')}`}>
                        <div className="leading-tight">
                          {renderExcelTextCell(
                            inquiry,
                            'product_name',
                            <div className="line-clamp-2">{inquiry.product_name}</div>
                          )}
                          {(inquiryOptionsMap[inquiry.id]?.length || 0) > 1 && (
                            canViewAltSources ? (
                              <button
                                type="button"
                                onPointerDown={(e) => e.stopPropagation()}
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setOptionsManagerInquiry(inquiry);
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setOptionsManagerInquiry(inquiry);
                                  }
                                }}
                                className="relative z-10 block -mx-1.5 -mb-1 px-1.5 py-1 mt-0.5 text-[9.5px] font-medium text-red-600 hover:text-red-700 hover:underline bg-transparent border-0 cursor-pointer leading-none whitespace-nowrap text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-red-500 rounded-sm"
                                title={canSeePPrice ? 'Click to inspect, edit, or delete manufacturer options' : 'Click to view offered manufacturer options'}
                              >
                                Alternative source
                              </button>
                            ) : (
                              <span
                                className="mt-0.5 block text-[9.5px] font-medium text-red-600 leading-none whitespace-nowrap"
                                title="Alternative supplier options available"
                              >
                                Alternative source
                              </span>
                            )
                          )}
                        </div>
                      </td>
                    )}

                    {isColumnVisible('specification') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 text-gray-600 text-xs align-middle ${getCellChromeClass(inquiry.id, 'specification')}`}>
                        {renderExcelTextCell(inquiry, 'specification', <div className="line-clamp-2 leading-tight">{inquiry.specification || '-'}</div>)}
                      </td>
                    )}

                    {isColumnVisible('quantity') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 whitespace-nowrap align-middle ${getCellChromeClass(inquiry.id, 'quantity')}`}>
                        {renderExcelTextCell(inquiry, 'quantity', <span className="whitespace-nowrap">{inquiry.quantity}</span>)}
                      </td>
                    )}

                    {isColumnVisible('supplier_name') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 align-middle ${getCellChromeClass(inquiry.id, 'supplier_name')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'supplier_name',
                          <div className="min-w-0">
                            <div className="line-clamp-2 leading-tight">{inquiry.supplier_name || '-'}</div>
                            {inquiry.supplier_country && (
                              <div className="text-[10.5px] text-gray-500 truncate whitespace-nowrap leading-tight">{inquiry.supplier_country}</div>
                            )}
                          </div>
                        )}
                      </td>
                    )}

                    {/* ACE ERP No */}
                    {isColumnVisible('aceerp_no') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 font-mono align-middle ${getCellChromeClass(inquiry.id, 'aceerp_no')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'aceerp_no',
                          inquiry.aceerp_no || (canManage ? <span className="text-gray-400 text-xs">Click to add</span> : '-')
                        )}
                      </td>
                    )}

                    {/* Purchase Price (Admin Only) */}
                    {canSeePPrice && isColumnVisible('purchase_price') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 font-mono whitespace-nowrap tabular-nums align-middle ${getCellChromeClass(inquiry.id, 'purchase_price')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'purchase_price',
                          inquiry.purchase_price
                            ? `$${inquiry.purchase_price.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                            : <span className="text-gray-400 text-[11px]">Add</span>,
                          { placeholder: '0.00', className: 'text-[11px]' }
                        )}
                      </td>
                    )}

                    {/* Offered Price (O.Price) — customer-facing offer price visible to all users with CRM access */}
                    {canSeeQuoteColumn && isColumnVisible('offered_price') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 font-mono whitespace-nowrap tabular-nums align-middle ${getCellChromeClass(inquiry.id, 'offered_price')}`}>
                        {(() => {
                          if (!canManage || isSalesRole) {
return (
                              <div className="px-1 py-0.5 text-[11px]">
                                {inquiry.offered_price
                                  ? `$${inquiry.offered_price.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                                  : '-'}
                              </div>
                            );
                          }
                          return renderExcelTextCell(
                            inquiry,
                            'offered_price',
                            inquiry.offered_price
                              ? `$${inquiry.offered_price.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                              : <span className="text-gray-400 text-[11px]">Add</span>,
                            { placeholder: '0.00', className: 'text-[11px]' }
                          );
                        })()}
                      </td>
                    )}

                    {/* Requirements / Documents / Our Side (directly editable) */}
                    {isColumnVisible('our_side') && (
                      <td className="px-1.5 py-1 border-r border-gray-200 align-middle relative">
                        <div className="flex items-center justify-between gap-1">
                          <OurSideChips
                            inquiry={inquiry}
                            pricingOptions={getInquiryPricingOptions(inquiry)}
                            onMarkSent={canManage ? (type) => markRequirementSent(inquiry, type) : undefined}
                            onEditRequirements={canManage ? () => setEditingDocsInquiryId(editingDocsInquiryId === inquiry.id ? null : inquiry.id) : undefined}
                            documentTypes={getInquiryDocTypeLabels(inquiry)}
                            onPreviewDocuments={getInquiryDocs(inquiry.id).length > 0 ? () => openDocumentPreview(inquiry) : undefined}
                          />
                          {canManage && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingDocsInquiryId(editingDocsInquiryId === inquiry.id ? null : inquiry.id);
                              }}
                              className="no-compact p-0.5 text-slate-400 hover:text-blue-600 rounded shrink-0"
                              title="Edit required documents"
                            >
                              <Edit2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                        {editingDocsInquiryId === inquiry.id && (
                          <div
                            ref={docsPopoverRef}
                            onClick={(e) => e.stopPropagation()}
                            className="absolute left-0 top-full mt-0.5 w-44 bg-white border border-slate-300 rounded-md shadow-lg z-50 p-2 space-y-1 text-xs"
                          >
                            <div className="flex items-center justify-between border-b border-slate-100 pb-1 mb-1">
                              <span className="font-semibold text-slate-700 text-[11px]">Required Docs</span>
                              <button
                                type="button"
                                onClick={() => setEditingDocsInquiryId(null)}
                                className="no-compact text-slate-400 hover:text-slate-600 p-0.5"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </div>
                            {([
                              ['price_required', 'P — Price'],
                              ['coa_required', 'C — COA'],
                              ['sample_required', 'S — Sample'],
                              ['agency_letter_required', 'A — Agency Letter'],
                              ['others_required', 'O — Others'],
                            ] as const).map(([field, label]) => {
                              const checked = Boolean(inquiry[field]);
                              return (
                                <label key={field} className="flex items-center gap-2 py-0.5 px-1 hover:bg-slate-50 rounded cursor-pointer text-[11px] text-slate-700">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => void commitFieldPatch(inquiry, { [field]: !checked })}
                                    className="rounded border-gray-300"
                                  />
                                  <span>{label}</span>
                                </label>
                              );
                            })}
                            <button
                              type="button"
                              onClick={() => {
                                void commitFieldPatch(inquiry, {
                                  price_required: false,
                                  coa_required: false,
                                  sample_required: false,
                                  agency_letter_required: false,
                                  others_required: false,
                                });
                                setEditingDocsInquiryId(null);
                              }}
                              className="no-compact w-full text-left text-[10.5px] text-slate-500 hover:text-red-600 pt-1 border-t border-slate-100 px-1"
                            >
                              Clear all (Nothing required)
                            </button>
                          </div>
                        )}
                      </td>
                    )}

                    {/* Quote Status (simple coloured text, no button/pill styling) */}
                    {isColumnVisible('quote_status') && (
                      <td className="px-1.5 py-1 border-r border-gray-200 whitespace-nowrap align-middle overflow-hidden">
                        {(() => {
                          const q = getQuoteStatus(inquiry);
                          const textClass = q.key === 'quoted' || q.key === 'won'
                            ? 'text-emerald-700 font-medium'
                            : q.key === 'ready_to_quote' || q.key === 'partially_quoted' || q.key === 'partially_won'
                              ? 'text-blue-700 font-medium'
                              : 'text-slate-500';
                          return (
                            <span className={`text-[11px] whitespace-nowrap ${textClass}`}>
                              {q.label}
                            </span>
                          );
                        })()}
                      </td>
                    )}

                    {/* Pending / Next Action (simple coloured text + compact secondary line) */}
                    {isColumnVisible('status_next') && <td className="px-1.5 py-1 border-r border-gray-200 align-middle overflow-hidden">
                      {(() => {
                        const opStatus = getOperationalStatus(inquiry as any, getInquiryDocs(inquiry.id));
                        const aging = calculateSourcingAging(inquiry as any);
                        const docTypes = getInquiryDocTypeLabels(inquiry);
                        const secondaryParts = [
                          aging.hasStarted ? aging.formattedAging : null,
                          ...docTypes,
                        ].filter(Boolean);
                        const statusTextClass =
                          opStatus.key === 'awaiting_customer_reply' || opStatus.key === 'closed_won'
                            ? 'text-emerald-700 font-semibold'
                            : opStatus.key === 'ready_to_quote' || opStatus.key === 'waiting_for_supplier'
                              ? 'text-blue-700 font-medium'
                              : opStatus.key === 'not_sent_to_supplier' || opStatus.key === 'closed_lost'
                                ? 'text-slate-500 font-medium'
                                : aging.isOverdue
                                  ? 'text-rose-700 font-medium'
                                  : 'text-amber-700 font-medium';
                        return (
                          <div className="flex flex-col items-start gap-0.5 min-w-0" title={workflowTooltip(inquiry)}>
                            <span className={`text-[11px] leading-tight whitespace-nowrap truncate max-w-full ${statusTextClass}`}>
                              {opStatus.label}
                            </span>
                            {secondaryParts.length > 0 && (
                              <span
                                className={`text-[10px] leading-tight whitespace-nowrap truncate max-w-full ${
                                  aging.isOverdue ? 'text-rose-600 font-medium' : 'text-slate-500'
                                }`}
                              >
                                {secondaryParts.join(' · ')}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </td>}

                    {/* Delivery Date */}
                    {isColumnVisible('delivery_date') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 whitespace-nowrap align-middle ${getCellChromeClass(inquiry.id, 'delivery_date')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'delivery_date',
                          (inquiry.delivery_date_expected || inquiry.delivery_date)
                            ? new Date((inquiry.delivery_date_expected || inquiry.delivery_date)!).toLocaleDateString('en-GB', {
                                day: '2-digit',
                                month: 'short',
                                year: 'numeric',
                              })
                            : (canManage ? <span className="text-gray-400">Click to add</span> : '-'),
                          { inputType: 'date', className: 'text-xs whitespace-nowrap' }
                        )}
                      </td>
                    )}

                    {/* Pipeline Status */}
                    {isColumnVisible('pipeline_status') && <td className="px-1.5 py-1 border-r border-gray-200 align-middle">
                      <select name="inquiry" aria-label="Inquiry"
                        value={inquiry.pipeline_status || 'new'}
                        onChange={(e) => updatePipelineStatus(inquiry, e.target.value)}
                        disabled={!canManage}
                        className="w-full px-1.5 py-0.5 border border-gray-300 rounded text-[11px] focus:border-blue-500 focus:outline-none cursor-pointer bg-white"
                      >
                        {pipelineStatusOptions.map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </td>}

                    {/* Priority */}
                    {isColumnVisible('priority') && <td className="px-1.5 py-1 border-r border-gray-200 align-middle">
                      <select name="inquiry" aria-label="Inquiry"
                        value={inquiry.priority}
                        onChange={(e) => updatePriority(inquiry, e.target.value)}
                        disabled={!canManage}
                        className="w-full px-1.5 py-0.5 border border-gray-300 rounded text-[11px] focus:border-blue-500 focus:outline-none cursor-pointer"
                      >
                        {priorityOptions.map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </td>}

                    {/* Mail Subject */}
                    {isColumnVisible('mail_subject') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 align-middle ${getCellChromeClass(inquiry.id, 'mail_subject')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'mail_subject',
                          inquiry.mail_subject ? (
                            <div className="line-clamp-2 leading-tight">{inquiry.mail_subject}</div>
                          ) : (
                            <span className="text-gray-400">-</span>
                          ),
                          { className: 'text-xs' }
                        )}
                      </td>
                    )}

                    {/* Remarks */}
                    {isColumnVisible('remarks') && (
                      <td className={`px-1.5 py-1 border-r border-gray-200 align-middle ${getCellChromeClass(inquiry.id, 'remarks')}`}>
                        {renderExcelTextCell(
                          inquiry,
                          'remarks',
                          <div className="text-gray-600 line-clamp-2 leading-tight">{inquiry.remarks || '-'}</div>
                        )}
                      </td>
                    )}

                    {/* Actions / Detail & Full Edit */}
                    {isColumnVisible('actions') && (
                      <td className="px-1 py-1 border-r border-gray-200 text-center whitespace-nowrap align-middle overflow-hidden">
                        <div className="inline-flex items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => onOpenDrawer?.(inquiry)}
                            className="no-compact inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10.5px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded border border-blue-200 transition"
                            title="Open supplementary inquiry drawer"
                          >
                            <ExternalLink className="w-2.5 h-2.5" />
                            <span>Detail</span>
                          </button>
                          {canManage && onEditInquiry && (
                            <button
                              type="button"
                              onClick={() => onEditInquiry(inquiry)}
                              className="no-compact inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10.5px] font-medium text-slate-700 bg-white hover:bg-slate-100 rounded border border-slate-300 transition"
                              title="Edit full inquiry"
                            >
                              <Edit2 className="w-2.5 h-2.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                  {inquiry.has_items && expandedRows.has(inquiry.id) && inquiryItems.get(inquiry.id)?.map((item) => (
                    <tr key={item.id} className="bg-blue-50 border-b border-blue-100">
                      <td className="px-3 py-2 border-r border-gray-200"></td>
                      <td className="px-3 py-2 border-r border-gray-200 text-sm text-blue-700 pl-8">
                        {item.inquiry_number}
                      </td>
                      {isColumnVisible('inquiry_date') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-500">-</td>}
                      {isColumnVisible('company_name') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-500">-</td>}
                      {isColumnVisible('product_name') && <td className="px-3 py-2 border-r border-gray-200 text-sm font-medium">{item.product_name}</td>}
                      {isColumnVisible('specification') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-600">{item.specification || '-'}</td>}
                      {isColumnVisible('quantity') && <td className="px-3 py-2 border-r border-gray-200 text-sm">{item.quantity}</td>}
                      {isColumnVisible('supplier_name') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-500">{item.supplier_name || item.make || '-'}</td>}
                      {isColumnVisible('aceerp_no') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-600 font-mono">{item.aceerp_no || '-'}</td>}
                      {canSeePPrice && isColumnVisible('purchase_price') && (
                        <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-700 font-mono">
                          {item.purchase_price ? `$${item.purchase_price.toLocaleString('en-US', { minimumFractionDigits: 2 })}` : '-'}
                        </td>
                      )}
                      {canSeeQuoteColumn && isColumnVisible('offered_price') && (
                        <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-700 font-mono">
                          {item.offered_price ? `$${item.offered_price.toLocaleString('en-US', { minimumFractionDigits: 2 })}` : '-'}
                        </td>
                      )}
                      {isColumnVisible('our_side') && (
                        <td className="px-3 py-2 border-r border-gray-200 text-center">
                          {(() => {
                            const priceRequired = item.price_required !== undefined && item.price_required !== null
                              ? Boolean(item.price_required)
                              : (inquiry.price_required ?? true);

                            const coaRequired = item.coa_required !== undefined && item.coa_required !== null
                              ? Boolean(item.coa_required)
                              : (inquiry.coa_required ?? true);

                            const sampleRequired = item.sample_required !== undefined && item.sample_required !== null
                              ? Boolean(item.sample_required)
                              : Boolean(inquiry.sample_required);

                            const agencyLetterRequired = item.agency_letter_required !== undefined && item.agency_letter_required !== null
                              ? Boolean(item.agency_letter_required)
                              : Boolean(inquiry.agency_letter_required);

                            const othersRequired = item.others_required !== undefined && item.others_required !== null
                              ? Boolean(item.others_required)
                              : Boolean(inquiry.others_required);

                            const anyRequired = priceRequired || coaRequired || sampleRequired || agencyLetterRequired || othersRequired;

                            if (!anyRequired) {
                              return <XCircle className="w-4 h-4 text-gray-400 mx-auto" />;
                            }

return (
                              <div className="flex items-center justify-center">
                                <OurSideChips
                                  inquiry={{
                                    purchase_price: item.purchase_price ?? null,
                                    price_required: priceRequired,
                                    coa_required: coaRequired,
                                    sample_required: sampleRequired,
                                    agency_letter_required: agencyLetterRequired,
                                    others_required: othersRequired,
                                    price_sent_at: item.price_sent_at ?? inquiry.price_sent_at ?? null,
                                    coa_sent_at: item.coa_sent_at ?? (item.document_sent ? item.document_sent_at : null) ?? inquiry.coa_sent_at ?? null,
                                    sample_sent_at: item.sample_sent_at ?? inquiry.sample_sent_at ?? null,
                                    agency_letter_sent_at: item.agency_letter_sent_at ?? inquiry.agency_letter_sent_at ?? null,
                                    others_sent_at: item.others_sent_at ?? inquiry.others_sent_at ?? null,
                                  }}
                                  compact
                                />
                              </div>
                            );
                          })()}
                        </td>
                      )}
                      {isColumnVisible('quote_status') && (() => {
                        const itemQ = computeQuoteStatus(item as any);
                        return <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-700">{itemQ.label}</td>;
                      })()}
                      {isColumnVisible('status_next') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-600">{item.status || '-'}</td>}
                      {isColumnVisible('delivery_date') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-500">{(item.delivery_date_expected || item.delivery_date) ? new Date((item.delivery_date_expected || item.delivery_date)!).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '-'}</td>}
                      {isColumnVisible('pipeline_status') && <td className="px-3 py-2 border-r border-gray-200"><PipelineStatusBadge status={item.pipeline_stage} /></td>}
                      {isColumnVisible('priority') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-500">-</td>}
                      {isColumnVisible('mail_subject') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-500">-</td>}
                      {isColumnVisible('remarks') && <td className="px-3 py-2 border-r border-gray-200 text-xs text-gray-600">{item.notes || item.remarks || '-'}</td>}
                      {isColumnVisible('actions') && <td className="px-3 py-2 border-r border-gray-200"></td>}
                    </tr>
                  ))}
                </React.Fragment>
                );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Consolidated Partial Quotation Prompt */}
      {consolidatedPrompt && (
        <Modal
          isOpen={true}
          onClose={() => setConsolidatedPrompt(null)}
          title="Consolidated Customer Inquiry Detected"
        >
          <div className="space-y-4 text-sm text-gray-700">
            <p>
              Your selection is part of a consolidated inquiry with{' '}
              <strong>{consolidatedPrompt.allRelated.length} products</strong> (
              <span className="text-emerald-700 font-semibold">{consolidatedPrompt.quotedCount} ready to quote</span>
              {consolidatedPrompt.pendingCount > 0 && (
                <>
                  , <span className="text-amber-700 font-semibold">{consolidatedPrompt.pendingCount} pending</span>
                </>
              )}
              ).
            </p>
            <p className="text-xs text-gray-600">
              Would you like to prepare one consolidated customer email in the original Gmail thread covering all{' '}
              {consolidatedPrompt.allRelated.length} products (quoted items in Table A and pending items in Table B), or only send the{' '}
              {consolidatedPrompt.selected.length} selected item(s)?
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  const chosen = consolidatedPrompt.selected;
                  setConsolidatedPrompt(null);
                  openPriceComposer(chosen, emailInitialOptionsMap, performance.now());
                }}
                className="px-3 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
              >
                Only Selected ({consolidatedPrompt.selected.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  const chosen = consolidatedPrompt.allRelated;
                  setConsolidatedPrompt(null);
                  openPriceComposer(chosen, emailInitialOptionsMap, performance.now());
                }}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
              >
                Include All {consolidatedPrompt.allRelated.length} Related Products
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Gmail-like Email Composer Modal */}
      {emailModalOpen && selectedInquiryForEmail && (
        <Suspense fallback={null}>
        <GmailLikeComposer
          isOpen={emailModalOpen}
          onClose={() => {
            setEmailModalOpen(false);
            setSelectedInquiryForEmail(null);
            setSelectedInquiriesForEmail([]);
            setEmailInitialOptionsMap(undefined);
            setSendPriceClickedAt(undefined);
            setEmailMode('general');
            setIndiaDefaultTo('');
            setIndiaDefaultCc('');
            onRefresh();
          }}
          onSentSuccess={() => setSelectedRows(new Set())}
          inquiry={selectedInquiryForEmail}
          inquiries={
            emailMode === 'india' || emailMode === 'china'
              ? (selectedInquiriesForEmail.length > 0 ? selectedInquiriesForEmail : undefined)
              : (selectedInquiriesForEmail.length > 1 ? selectedInquiriesForEmail : undefined)
          }
          mode={emailMode}
          initialOptionsMap={emailInitialOptionsMap}
          openedAtPerfMs={sendPriceClickedAt}
          defaultTo={(emailMode === 'india' || emailMode === 'china') ? indiaDefaultTo : undefined}
          defaultCc={(emailMode === 'india' || emailMode === 'china') ? indiaDefaultCc : undefined}
          defaultBcc={(emailMode === 'india' || emailMode === 'china') ? indiaDefaultBcc : undefined}
        />
        </Suspense>
      )}

      {optionsManagerInquiry && (
        <Suspense fallback={null}>
        <ManufacturerOptionsManagerModal
          isOpen={Boolean(optionsManagerInquiry)}
          onClose={() => setOptionsManagerInquiry(null)}
          inquiryId={optionsManagerInquiry.id}
          inquiryNumber={optionsManagerInquiry.inquiry_number}
          productName={optionsManagerInquiry.product_name}
          specification={optionsManagerInquiry.specification}
          quantity={optionsManagerInquiry.quantity}
          onSaved={() => {
            onRefresh();
          }}
        />
        </Suspense>
      )}

      {/* Inquiry document preview modal (same Modal + iframe preview pattern as Sales Orders PO preview) */}
      {documentPreviewOpen && (
        <Modal
          isOpen={documentPreviewOpen}
          onClose={() => {
            setDocumentPreviewOpen(false);
            setDocumentPreviewUrl(null);
            if (documentPreviewBlobUrl) {
              URL.revokeObjectURL(documentPreviewBlobUrl);
              setDocumentPreviewBlobUrl(null);
            }
          }}
          title={documentPreviewTitle}
          size="xl"
        >
          <div className="flex flex-col gap-2" style={{ height: '75vh' }}>
            <div className="flex justify-end gap-2">
              {documentPreviewUrl && (
                <>
                  <a
                    href={documentPreviewUrl}
                    download
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-green-700 border border-green-200 rounded-lg hover:bg-green-50 transition"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download
                  </a>
                  <a
                    href={documentPreviewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 transition"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Open in new tab
                  </a>
                </>
              )}
            </div>

            {documentPreviewLoading && (
              <div className="flex-1 flex items-center justify-center bg-gray-50 rounded-lg border border-gray-200">
                <div className="text-center text-gray-500">
                  <Loader className="w-8 h-8 animate-spin mx-auto mb-2 text-blue-500" />
                  <p className="text-sm">Loading document...</p>
                </div>
              </div>
            )}
            {!documentPreviewLoading && (documentPreviewBlobUrl || documentPreviewUrl) && (
              <iframe
                src={documentPreviewBlobUrl || documentPreviewUrl || ''}
                className="flex-1 w-full rounded-lg border border-gray-200 bg-white"
                title="Inquiry document preview"
              />
            )}
            {!documentPreviewLoading && !documentPreviewBlobUrl && !documentPreviewUrl && (
              <div className="flex-1 flex items-center justify-center bg-gray-50 rounded-lg border border-gray-200">
                <div className="text-center text-gray-500 px-6">
                  <FileText className="w-10 h-10 mx-auto mb-3 text-gray-400" />
                  <p className="text-sm font-medium mb-2">Document cannot be previewed</p>
                  <p className="text-xs text-gray-400 mb-5">Please check file storage or try downloading again.</p>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Log Call Modal */}
      <Modal
        isOpen={logCallModalOpen}
        onClose={() => {
          setLogCallModalOpen(false);
          setCallNotes('');
        }}
        title="Log Phone Call"
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Call Notes *
            </label>
            <textarea name="call_notes" aria-label="Call Notes"
              value={callNotes}
              onChange={(e) => setCallNotes(e.target.value)}
              rows={4}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              placeholder="What was discussed during the call?"
              required
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => {
                setLogCallModalOpen(false);
                setCallNotes('');
              }}
              className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              onClick={saveLogCall}
              disabled={!callNotes.trim()}
              className="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-50"
            >
              Save Call Log
            </button>
          </div>
        </div>
      </Modal>

      {/* Schedule Follow-up Modal */}
      <Modal
        isOpen={appointmentModalOpen}
        onClose={() => {
          setAppointmentModalOpen(false);
          setAppointmentDate('');
          setAppointmentNotes('');
        }}
        title="Schedule Appointment"
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Appointment Type *</label>
            <select name="appointment_type" aria-label="Appointment Type"
              value={appointmentType}
              onChange={(e) => setAppointmentType(e.target.value as 'meeting' | 'video_call' | 'phone_call')}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
            >
              <option value="meeting">Meeting</option>
              <option value="video_call">Video Call</option>
              <option value="phone_call">Phone Call</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Date *</label>
            <input name="date" aria-label="Date"
              type="date"
              value={appointmentDate}
              onChange={(e) => setAppointmentDate(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Notes</label>
            <textarea name="notes" aria-label="Notes"
              value={appointmentNotes}
              onChange={(e) => setAppointmentNotes(e.target.value)}
              rows={3}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              placeholder="Agenda / preparation notes"
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => {
                setAppointmentModalOpen(false);
                setAppointmentDate('');
                setAppointmentNotes('');
              }}
              className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              onClick={saveAppointment}
              disabled={!appointmentDate}
              className="px-4 py-2 bg-teal-600 text-white rounded-lg hover:bg-teal-700 disabled:opacity-50"
            >
              Schedule Appointment
            </button>
          </div>
        </div>
      </Modal>

      {/* Schedule Follow-up Modal */}
      <Modal
        isOpen={followUpModalOpen}
        onClose={() => {
          setFollowUpModalOpen(false);
          setFollowUpDate('');
          setFollowUpNotes('');
        }}
        title="Schedule Follow-up"
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Follow-up Date *
            </label>
            <input name="follow_up_date" aria-label="Follow-up Date"
              type="date"
              value={followUpDate}
              onChange={(e) => setFollowUpDate(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Notes
            </label>
            <textarea name="notes" aria-label="Notes"
              value={followUpNotes}
              onChange={(e) => setFollowUpNotes(e.target.value)}
              rows={3}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              placeholder="What needs to be followed up?"
            />
          </div>
          <div className="flex justify-end gap-3">
            <button
              onClick={() => {
                setFollowUpModalOpen(false);
                setFollowUpDate('');
                setFollowUpNotes('');
              }}
              className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              onClick={saveFollowUp}
              disabled={!followUpDate}
              className="px-4 py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 disabled:opacity-50"
            >
              Schedule Follow-up
            </button>
          </div>
        </div>
      </Modal>

      {/* Create Task Modal */}
      {createTaskModalOpen && selectedInquiry && (
        <Suspense fallback={null}>
        <TaskFormModal
          isOpen={createTaskModalOpen}
          onClose={() => setCreateTaskModalOpen(false)}
          onSuccess={() => {
            setCreateTaskModalOpen(false);
            onRefresh();
          }}
          initialData={{
            inquiry_id: selectedInquiry.id
          }}
        />
        </Suspense>
      )}

      {/* Lost Reason Modal */}
      {inquiryToMarkLost && (
        <Suspense fallback={null}>
        <LostReasonModal
          isOpen={lostReasonModalOpen}
          onClose={() => {
            setLostReasonModalOpen(false);
            setInquiryToMarkLost(null);
          }}
          inquiryId={inquiryToMarkLost.id}
          inquiryNumber={inquiryToMarkLost.inquiry_number}
          onSuccess={() => {
            onRefresh();
            setInquiryToMarkLost(null);
          }}
        />
        </Suspense>
      )}

      {/* Offered Price Modal */}
      <Modal
        isOpen={offeredPriceModalOpen}
        onClose={() => {
          setOfferedPriceModalOpen(false);
          setInquiryForOfferedPrice(null);
          setOfferedPriceInput('');
        }}
        title="Enter Offered Price"
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Inquiry: {inquiryForOfferedPrice?.inquiry_number || '-'}
            </label>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Product: {inquiryForOfferedPrice?.product_name || '-'}
            </label>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Offered Price (O.Price) *
            </label>
            <MoneyInput
              value={Number(offeredPriceInput) || 0}
              onChange={(amount) => setOfferedPriceInput(String(amount))}
              placeholder="Enter offered price"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              min="0"
              maximumFractionDigits={4}
            />
            <p className="mt-1 text-xs text-gray-500">
              Enter the price you offered to the customer
            </p>
          </div>

          <div className="flex justify-end gap-3 mt-6">
            <button
              onClick={() => {
                setOfferedPriceModalOpen(false);
                setInquiryForOfferedPrice(null);
                setOfferedPriceInput('');
              }}
              className="px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200"
            >
              Cancel
            </button>
            <button
              onClick={saveOfferedPriceAndMarkSent}
              className="px-4 py-2 text-white bg-blue-600 rounded-lg hover:bg-blue-700"
            >
              Save & Mark Price as Sent
            </button>
          </div>
        </div>
      </Modal>

      {/* Requirement Document Upload Modal */}
      <Modal
        isOpen={requirementDocumentModalOpen}
        onClose={resetRequirementDocumentModal}
        title={`Mark ${requirementDocumentType ? formatRequirementType(requirementDocumentType) : 'Requirement'} as Sent`}
      >
        <div className="space-y-4">
          <div className="text-sm text-gray-600">
            Optionally attach supporting document(s). You can also mark as sent without a file — useful when already sent via email or in person.
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Inquiry: {inquiryForRequirementDocument?.inquiry_number || '-'}
            </label>
            <label className="block text-sm font-medium text-gray-700">
              Product: {inquiryForRequirementDocument?.product_name || '-'}
            </label>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Attach file(s) <span className="text-gray-400 font-normal">(optional)</span>
            </label>
            <input name="file_upload" aria-label="Upload file"
              type="file"
              multiple
              onChange={(e) => {
                const files = Array.from(e.target.files || []);
                if (files.length === 0) return;
                setRequirementUploadFiles(prev => [...prev, ...files]);
                e.target.value = '';
              }}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg file:mr-3 file:px-3 file:py-1.5 file:border-0 file:bg-blue-50 file:text-blue-700 file:rounded-md hover:file:bg-blue-100"
            />
            {requirementUploadFiles.length > 0 ? (
              <div className="mt-2 space-y-2 max-h-36 overflow-auto">
                {requirementUploadFiles.map((file, index) => (
                  <div key={`${file.name}-${index}`} className="flex items-center justify-between gap-2 text-xs bg-gray-50 border border-gray-200 rounded-md px-2 py-1.5">
                    <span className="text-gray-700 truncate">{file.name}</span>
                    <button
                      onClick={() => setRequirementUploadFiles(prev => prev.filter((_, i) => i !== index))}
                      className="text-red-600 hover:text-red-700"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-xs text-gray-500">No file selected — you can still mark as sent.</p>
            )}
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">
              Notes (optional)
            </label>
            <textarea name="notes_optional" aria-label="Notes (optional)"
              rows={3}
              value={requirementUploadNotes}
              onChange={(e) => setRequirementUploadNotes(e.target.value)}
              placeholder="Add any notes related to this document dispatch..."
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            />
          </div>

          <div className="flex justify-end gap-3 mt-6">
            <button
              onClick={resetRequirementDocumentModal}
              disabled={savingRequirementDocument}
              className="px-4 py-2 text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200 disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              onClick={saveRequirementDocumentAndMarkSent}
              disabled={savingRequirementDocument}
              className="px-4 py-2 text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-60"
            >
              {savingRequirementDocument ? 'Saving...' : requirementUploadFiles.length > 0 ? 'Upload & Mark Sent' : 'Mark as Sent'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Edit Requirements Modal */}
      <Modal
        isOpen={editRequirementsModalOpen}
        onClose={() => setEditRequirementsModalOpen(false)}
        title="Edit Customer Requirements"
      >
        <div className="space-y-4">
          <p className="text-sm text-gray-600">
            Check what the customer has requested:
          </p>
          <div className="space-y-3">
            <label className="flex items-center gap-3 cursor-pointer">
              <input name="price_required" aria-label="Price Required"
                type="checkbox"
                checked={requirementsForm.price_required}
                onChange={(e) => setRequirementsForm({ ...requirementsForm, price_required: e.target.checked })}
                className="w-5 h-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm font-medium text-gray-700">Price</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer">
              <input name="coa_required" aria-label="Coa Required"
                type="checkbox"
                checked={requirementsForm.coa_required}
                onChange={(e) => setRequirementsForm({ ...requirementsForm, coa_required: e.target.checked })}
                className="w-5 h-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm font-medium text-gray-700">COA</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer">
              <input name="sample_required" aria-label="Sample Required"
                type="checkbox"
                checked={requirementsForm.sample_required}
                onChange={(e) => setRequirementsForm({ ...requirementsForm, sample_required: e.target.checked })}
                className="w-5 h-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm font-medium text-gray-700">Sample</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer">
              <input name="agency_letter_required" aria-label="Agency Letter Required"
                type="checkbox"
                checked={requirementsForm.agency_letter_required}
                onChange={(e) => setRequirementsForm({ ...requirementsForm, agency_letter_required: e.target.checked })}
                className="w-5 h-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm font-medium text-gray-700">Agency Letter</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer">
              <input name="others_required" aria-label="Others Required"
                type="checkbox"
                checked={requirementsForm.others_required}
                onChange={(e) => setRequirementsForm({ ...requirementsForm, others_required: e.target.checked })}
                className="w-5 h-5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm font-medium text-gray-700">Others</span>
            </label>
          </div>
          <div className="flex justify-end gap-2 mt-6 pt-4 border-t">
            <button
              onClick={() => setEditRequirementsModalOpen(false)}
              className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50 transition"
            >
              Cancel
            </button>
            <button
              onClick={saveRequirements}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 transition"
            >
              Save Requirements
            </button>
          </div>
        </div>
      </Modal>

      {/* Single-Inquiry Mobile Edit Modal */}
      <Modal
        isOpen={Boolean(mobileEditInquiry)}
        onClose={() => setMobileEditInquiry(null)}
        title={`Edit ${mobileEditInquiry?.inquiry_number || 'Inquiry'}`}
        subtitle={mobileEditInquiry?.company_name}
        size="sm"
        footer={
          <>
            <button
              type="button"
              onClick={() => setMobileEditInquiry(null)}
              className="no-compact px-3 py-1.5 text-xs font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={async () => {
                if (!mobileEditInquiry) return;
                const patch: Record<string, any> = {
                  product_name: mobileEditForm.product_name || null,
                  specification: mobileEditForm.specification || null,
                  quantity: mobileEditForm.quantity || null,
                  pipeline_status: mobileEditForm.pipeline_status || 'new',
                  remarks: mobileEditForm.remarks || null,
                };
                const target = mobileEditInquiry;
                setMobileEditInquiry(null);
                await commitFieldPatch(target, patch);
              }}
              className="no-compact px-4 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
            >
              Save Inquiry
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div>
            <label className="block text-[11px] font-semibold text-gray-700 mb-1">Product Name</label>
            <input
              type="text"
              value={mobileEditForm.product_name ?? ''}
              onChange={(e) => setMobileEditForm(prev => ({ ...prev, product_name: e.target.value }))}
              className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-gray-700 mb-1">Quantity (e.g. 25 kg)</label>
            <input
              type="text"
              value={mobileEditForm.quantity ?? ''}
              onChange={(e) => setMobileEditForm(prev => ({ ...prev, quantity: e.target.value }))}
              className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-gray-700 mb-1">Specification</label>
            <input
              type="text"
              value={mobileEditForm.specification ?? ''}
              onChange={(e) => setMobileEditForm(prev => ({ ...prev, specification: e.target.value }))}
              className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-gray-700 mb-1">Pipeline Status</label>
            <select
              value={mobileEditForm.pipeline_status ?? 'new'}
              onChange={(e) => setMobileEditForm(prev => ({ ...prev, pipeline_status: e.target.value }))}
              className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
            >
              {pipelineStatusOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-gray-700 mb-1">Remarks</label>
            <textarea
              rows={2}
              value={mobileEditForm.remarks ?? ''}
              onChange={(e) => setMobileEditForm(prev => ({ ...prev, remarks: e.target.value }))}
              className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs"
            />
          </div>
        </div>
      </Modal>
    </div>
  );
}
