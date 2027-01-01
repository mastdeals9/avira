import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  Filter,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
  Trash2,
  Undo2,
  Redo2,
  Upload,
  X,
} from 'lucide-react';
import { Modal } from '../Modal';
import { BulkEmailComposer } from './BulkEmailComposer';
import { showToast } from '../ToastNotification';
import { showConfirm } from '../ConfirmDialog';
import { getUserDisplayMap, resolveUserDisplayName, formatUserDisplay } from '../../services/crm/userResolver';
import {
  batchEvaluateCustomersForDeletion,
  batchArchiveCustomers,
  restoreCustomer,
  deleteCustomerPermanent,
  CustomerDependencyReport,
} from '../../services/crm/customerDeletionService';
import {
  CellCoord,
  CellPatch,
  CellRange,
  PendingCutSnapshot,
  UndoRedoStack,
  computeVirtualWindow,
  formatTsvClipboard,
  groupPatchesByRowId,
  isFieldEditable,
  normalizeCellRange,
  orderRowsByStableIds,
  resolveSafeCutPastePlan,
} from '../../utils/customerExcelGrid';
import { ColumnDef, CustomerExcelRecord, CustomerExcelRow } from './CustomerExcelCell';

interface SalesMember {
  id: string;
  name: string;
}

type SortDir = 'asc' | 'desc' | null;

interface ColumnFilter {
  values: Set<string>;
}

const COMPANY_PREFIXES = ['pt ', 'cv ', 'ud ', 'pt. ', 'cv. ', 'ud. ', 'pt.', 'cv.', 'ud.'];

function normalizeForSearch(text: string): string {
  let s = text.toLowerCase().trim();
  for (const prefix of COMPANY_PREFIXES) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length).trim();
      break;
    }
  }
  return s;
}

const ALL_COLUMNS: ColumnDef[] = [
  { key: 'company_name', label: 'Company Name' },
  { key: 'contact_person', label: 'Contact Person' },
  { key: 'designation', label: 'Designation' },
  { key: 'email', label: 'Email' },
  { key: 'mobile', label: 'Mobile / WhatsApp' },
  { key: 'landline', label: 'Landline' },
  { key: 'phone', label: 'Phone' },
  { key: 'city', label: 'City' },
  { key: 'address', label: 'Address' },
  { key: 'country', label: 'Country' },
  { key: 'website', label: 'Website' },
  { key: 'assigned_sales', label: 'Sales Person' },
  { key: 'notes', label: 'Notes' },
  { key: 'created_by_name', label: 'Created By' },
  { key: 'created_at', label: 'Created Date' },
  { key: 'updated_by_name', label: 'Updated By' },
  { key: 'updated_at', label: 'Last Updated' },
  { key: 'customer_type', label: 'Type' },
  { key: 'status', label: 'Status' },
  { key: 'actions', label: 'Actions' },
];
const defaultHidden = ['created_by_name','created_at','updated_by_name','updated_at'];
const minWidthFor = (key: string) => key === 'company_name' ? 96 : key === 'actions' ? 72 : 36;
const ROW_HEIGHT = 26;
const EXPANDED_ROW_EXTRA = 112;
const VIRTUAL_OVERSCAN = 12;

const formatDate = (dateString?: string | null) => {
  if (!dateString) return '—';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return '—';
  return `${String(date.getDate()).padStart(2, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${date.getFullYear()}`;
};

const formatDateTime = (dateString?: string | null) => {
  if (!dateString) return '—';
  const date = new Date(dateString);
  if (isNaN(date.getTime())) return '—';
  return `${String(date.getDate()).padStart(2, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${date.getFullYear()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

const getColValue = (c: CustomerExcelRecord, key: string): string => {
  if (key === 'status') return c.is_active !== false ? 'Active' : 'Archived';
  if (key === 'created_at') return formatDate(c.created_at);
  if (key === 'created_by_name') return c.created_by_name || '';
  if (key === 'updated_at') return c.updated_at ? formatDateTime(c.updated_at) : '';
  if (key === 'updated_by_name') return c.updated_by_name || '';
  if (key === 'assigned_sales') return c.assigned_sales || '';
  if (key === 'actions') return '';
  return (c[key as keyof CustomerExcelRecord] as string) || '';
};

export interface CustomerDatabaseExcelProps {
  externalSearch?: string;
  hideToolbarSearchAndAdd?: boolean;
  refreshTrigger?: number;
}

export function CustomerDatabaseExcel({
  externalSearch = '',
  refreshTrigger,
}: CustomerDatabaseExcelProps = {}) {
  const { profile } = useAuth();
  const [customers, setCustomers] = useState<CustomerExcelRecord[]>([]);
  const customersRef = useRef<CustomerExcelRecord[]>([]);
  customersRef.current = customers;

  // Stable displayed ID order: NEVER changes on ordinary cell edits.
  const [stableOrderIds, setStableOrderIds] = useState<string[]>([]);
  // Keep rows visible while user is editing them even if filter no longer matches.
  const [pinnedRowIds, setPinnedRowIds] = useState<Set<string>>(new Set());

  const [loading, setLoading] = useState(true);
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const [statusFilter, setStatusFilter] = useState<'active' | 'archived' | 'all'>('active');
  const [deleting, setDeleting] = useState(false);
  const [deleteConflictModal, setDeleteConflictModal] = useState<{
    mustArchive: Array<{ id: string; company_name: string; report: CustomerDependencyReport }>;
    safeToDelete: Array<{ id: string; company_name: string }>;
  } | null>(null);
  const [bulkEmailModalOpen, setBulkEmailModalOpen] = useState(false);

  // Default to company_name ASC (never auto-resort by updated_at during edits!)
  const [sortCol, setSortCol] = useState<string | null>('company_name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');

  const [columnFilters, setColumnFilters] = useState<Record<string, ColumnFilter>>({});
  const [openFilterCol, setOpenFilterCol] = useState<string | null>(null);
  const [tempFilterSearch, setTempFilterSearch] = useState('');
  const [tempFilterValues, setTempFilterValues] = useState<Set<string>>(new Set());
  const [expandedContactRows, setExpandedContactRows] = useState<Set<string>>(new Set());
  const defaults = useMemo<Record<string, number>>(() => ({
    company_name: 192,
    status: 80,
    customer_type: 100,
    city: 110,
    contact_person: 140,
    designation: 120,
    email: 180,
    mobile: 140,
    landline: 120,
    phone: 120,
    assigned_sales: 108,
    notes: 180,
    created_at: 95,
    created_by_name: 140,
    updated_at: 125,
    updated_by_name: 140,
    country: 100,
    address: 180,
    website: 100,
    actions: 80,
  }), []);
  const layoutKey = profile?.id ? 'crm-sheet-v1:' + profile.id : '';
  const [hidden,setHidden] = useState(defaultHidden);
  const [columnWidths,setColumnWidths] = useState(defaults);
  const [loadedLayout,setLoadedLayout] = useState('');
  useEffect(() => {
    let saved: { hidden?: string[]; widths?: Record<string,number> } = {};
    try { saved = JSON.parse(localStorage.getItem(layoutKey) || '{}') || {}; } catch { /* private browser */ }
    const widths = {...defaults};
    for (const key of Object.keys(widths)) {
      const value = saved.widths?.[key];
      if (typeof value === 'number' && Number.isFinite(value)) widths[key] = Math.min(900,Math.max(minWidthFor(key),value));
    }
    setHidden(Array.isArray(saved.hidden) ? saved.hidden.filter(k => k !== 'company_name') : defaultHidden);
    setColumnWidths(widths);
    setLoadedLayout(layoutKey);
  }, [layoutKey,defaults]);
  useEffect(() => {
    if (!layoutKey || loadedLayout !== layoutKey) return;
    try { localStorage.setItem(layoutKey,JSON.stringify({hidden,widths:columnWidths})); } catch { /* session only */ }
  },[layoutKey,loadedLayout,hidden,columnWidths]);
  const COLUMNS = useMemo(() => ALL_COLUMNS.filter(c => !hidden.includes(c.key)),[hidden]);
  const COL_KEYS = useMemo(() => COLUMNS.map(c => c.key),[COLUMNS]);
  const sheetWidth = 36 + COLUMNS.reduce((total,c) => total + columnWidths[c.key],0);
  const guideRef = useRef<HTMLDivElement>(null);
  const [resizing, setResizing] = useState<{ column: string; startX: number; startWidth: number } | null>(null);
  const [salesMembers, setSalesMembers] = useState<SalesMember[]>([]);
  const [assignModal, setAssignModal] = useState<{ contactId: string; contactName: string } | null>(null);
  const [selectedSalesMember, setSelectedSalesMember] = useState('');

  // Excel selection & isolated editor state
  const [activeCell, setActiveCell] = useState<CellCoord | null>(null);
  const [selectionRange, setSelectionRange] = useState<CellRange | null>(null);
  const [editingCell, setEditingCell] = useState<CellCoord | null>(null);
  const [editorSeedValue, setEditorSeedValue] = useState('');
  const draggingRef = useRef(false);

  // Internal clipboard snapshot so Cmd/Ctrl+X -> Cmd/Ctrl+V verifies clipboard parity
  const internalCutRef = useRef<PendingCutSnapshot | null>(null);

  // Undo/Redo stack
  const undoStackRef = useRef(new UndoRedoStack(100));
  const [undoMeta, setUndoMeta] = useState({ canUndo: false, canRedo: false });

  // Optimistic background save queue (serialized per customer ID)
  const pendingPatchesRef = useRef<Map<string, Record<string, string | null>>>(new Map());
  const inFlightRowsRef = useRef<Set<string>>(new Set());
  const expectedUpdatedAtRef = useRef<Map<string, string | null>>(new Map());
  const failedPatchesRef = useRef<Map<string, Record<string, string | null>>>(new Map());
  const flushTimerRef = useRef<number | null>(null);
  const [dirtyCellsVersion, setDirtyCellsVersion] = useState(0);
  const [saveState, setSaveState] = useState<{
    savingCount: number;
    unsavedCount: number;
    failedCount: number;
    conflictCount: number;
  }>({ savingCount: 0, unsavedCount: 0, failedCount: 0, conflictCount: 0 });

  // Virtualizer scroll tracking
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const filterRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const rootRef = useRef<HTMLDivElement>(null);

  const syncSaveState = useCallback(() => {
    setSaveState({
      savingCount: inFlightRowsRef.current.size,
      unsavedCount: pendingPatchesRef.current.size,
      failedCount: failedPatchesRef.current.size,
      conflictCount: saveState.conflictCount,
    });
    setDirtyCellsVersion((v) => v + 1);
  }, [saveState.conflictCount]);

  const sortCustomerList = useCallback((list: CustomerExcelRecord[], col: string | null, dir: SortDir) => {
    const copy = [...list];
    if (!col || !dir) return copy;
    copy.sort((a, b) => {
      if (col === 'updated_at' || col === 'created_at') {
        const at = a[col] ? new Date(a[col] as string).getTime() : 0;
        const bt = b[col] ? new Date(b[col] as string).getTime() : 0;
        return dir === 'asc' ? at - bt : bt - at;
      }
      const av = getColValue(a, col).toLowerCase();
      const bv = getColValue(b, col).toLowerCase();
      const cmp = av.localeCompare(bv, undefined, { numeric: true });
      return dir === 'asc' ? cmp : -cmp;
    });
    return copy;
  }, []);

  const loadCustomers = useCallback(async () => {
    try {
      // Deterministic unlimited pagination (> 1,000 rows without silent truncation)
      const fetchAllContacts = async () => {
        const PAGE = 1000;
        const all: any[] = [];
        for (let offset = 0; ; offset += PAGE) {
          const { data, error } = await supabase
            .from('crm_contacts')
            .select('*')
            .order('company_name', { ascending: true })
            .order('id', { ascending: true })
            .range(offset, offset + PAGE - 1);
          if (error) throw error;
          if (!data || data.length === 0) break;
          all.push(...data);
          if (data.length < PAGE) break;
        }
        return all;
      };

      const fetchAllAssignments = async () => {
        const PAGE = 1000;
        const all: any[] = [];
        for (let offset = 0; ; offset += PAGE) {
          const { data, error } = await supabase
            .from('customer_assignments')
            .select('crm_contact_id, sales_member_id, sales_team_members(name)')
            .eq('is_active', true)
            .not('crm_contact_id', 'is', null)
            .order('id', { ascending: true })
            .range(offset, offset + PAGE - 1);
          if (error) throw error;
          if (!data || data.length === 0) break;
          all.push(...data);
          if (data.length < PAGE) break;
        }
        return all;
      };

      const [allContacts, allAssignments, userMap] = await Promise.all([
        fetchAllContacts(),
        fetchAllAssignments(),
        getUserDisplayMap(),
      ]);

      const assignmentMap: Record<string, { names: string[]; ids: string[] }> = {};
      allAssignments.forEach((a: any) => {
        if (a.crm_contact_id && a.sales_team_members?.name) {
          if (!assignmentMap[a.crm_contact_id]) assignmentMap[a.crm_contact_id] = { names: [], ids: [] };
          assignmentMap[a.crm_contact_id].names.push(a.sales_team_members.name);
          assignmentMap[a.crm_contact_id].ids.push(a.sales_member_id);
        }
      });

      const enriched: CustomerExcelRecord[] = allContacts.map((c: any) => {
        expectedUpdatedAtRef.current.set(c.id, c.updated_at || null);
        return {
          ...c,
          assigned_sales: assignmentMap[c.id]?.names.join(', ') || null,
          assigned_sales_ids: assignmentMap[c.id]?.ids || [],
          created_by_name: resolveUserDisplayName(c.created_by, userMap),
          updated_by_name: resolveUserDisplayName(c.updated_by, userMap),
        };
      });

      const sorted = sortCustomerList(enriched, sortCol, sortDir);
      setCustomers(sorted);
      setStableOrderIds(sorted.map((c) => c.id));
      setPinnedRowIds(new Set());
      setSaveState((prev) => ({ ...prev, conflictCount: 0 }));
    } catch (error) {
      console.error('Error loading customers:', error);
      showToast({ type: 'error', title: 'Load Error', message: 'Failed to load customers' });
    } finally {
      setLoading(false);
    }
  }, [sortCol, sortDir, sortCustomerList]);

  const loadSalesMembers = useCallback(async () => {
    const { data } = await supabase
      .from('sales_team_members')
      .select('id, name')
      .eq('is_active', true)
      .order('name');
    setSalesMembers(data || []);
  }, []);

  useEffect(() => {
    void loadCustomers();
    void loadSalesMembers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshTrigger]);

  // Measure scroll viewport height reliably
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const measure = () => setViewportHeight(el.clientHeight || 600);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading]);

  // Stop drag selection on mouseup anywhere
  useEffect(() => {
    const onUp = () => {
      draggingRef.current = false;
    };
    window.addEventListener('mouseup', onUp);
    return () => window.removeEventListener('mouseup', onUp);
  }, []);

  // Navigation guard when unsaved, in-flight, or failed edits exist
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (
        pendingPatchesRef.current.size > 0 ||
        inFlightRowsRef.current.size > 0 ||
        failedPatchesRef.current.size > 0
      ) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // Column resize listener
  useEffect(() => {
    if (!resizing) return;
    const widthAt = (x: number) => Math.min(900,Math.max(minWidthFor(resizing.column),resizing.startWidth+x-resizing.startX));
    const onMove = (e: MouseEvent) => {
      if (guideRef.current) guideRef.current.style.left = (resizing.startX + widthAt(e.clientX) - resizing.startWidth)+'px';
    };
    const onUp = (e: MouseEvent) => {
      const width = widthAt(e.clientX);
      setColumnWidths(prev => ({...prev,[resizing.column]:width}));
      setResizing(null);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
  }, [resizing]);

  // Close column filter dropdown on outside click
  useEffect(() => {
    if (!openFilterCol) return;
    const handleClick = (e: MouseEvent) => {
      const ref = filterRefs.current[openFilterCol];
      if (ref && !ref.contains(e.target as Node)) setOpenFilterCol(null);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [openFilterCol]);

  // Status counts (memoized)
  const statusCounts = useMemo(() => {
    let active = 0;
    let archived = 0;
    for (const c of customers) {
      if (c.is_active !== false) active++;
      else archived++;
    }
    return { active, archived, all: customers.length };
  }, [customers]);

  // Memoized column unique values (computed only for currently open filter dropdown!)
  const openFilterUniqueValues = useMemo(() => {
    if (!openFilterCol) return [];
    const set = new Set<string>();
    for (const c of customers) {
      const v = getColValue(c, openFilterCol);
      if (v) set.add(v);
    }
    return Array.from(set).sort();
  }, [openFilterCol, customers]);

  // Memoized stable-order filtered rows (NEVER jumps when a cell is edited!)
  const filteredCustomers = useMemo(() => {
    const ordered = orderRowsByStableIds(customers, stableOrderIds);
    const activeSearch = (externalSearch || '').trim();
    const norm = activeSearch ? normalizeForSearch(activeSearch) : '';
    const activeColFilters = Object.entries(columnFilters).filter(([, f]) => f.values.size > 0);

    return ordered.filter((c) => {
      // Keep rows actively edited visible even if edited field no longer matches filter
      if (pinnedRowIds.has(c.id)) return true;

      if (statusFilter === 'active' && c.is_active === false) return false;
      if (statusFilter === 'archived' && c.is_active !== false) return false;

      if (norm) {
        const matched =
          normalizeForSearch(c.company_name || '').includes(norm) ||
          Boolean(c.contact_person?.toLowerCase().includes(norm)) ||
          Boolean(c.email?.toLowerCase().includes(norm)) ||
          Boolean(c.phone?.includes(norm) || c.mobile?.includes(norm) || c.landline?.includes(norm)) ||
          Boolean(c.city?.toLowerCase().includes(norm)) ||
          Boolean(c.assigned_sales?.toLowerCase().includes(norm)) ||
          Boolean(c.created_by_name?.toLowerCase().includes(norm)) ||
          Boolean(c.updated_by_name?.toLowerCase().includes(norm));
        if (!matched) return false;
      }

      for (const [key, filter] of activeColFilters) {
        if (!filter.values.has(getColValue(c, key))) return false;
      }
      return true;
    });
  }, [customers, stableOrderIds, statusFilter, externalSearch, columnFilters, pinnedRowIds]);

  const filteredRef = useRef<CustomerExcelRecord[]>([]);
  filteredRef.current = filteredCustomers;

  // Virtual window computation (supports expanded multi-contact sub-rows)
  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        rowCount: filteredCustomers.length,
        scrollTop,
        viewportHeight,
        overscan: VIRTUAL_OVERSCAN,
        getRowHeight: (i) =>
          expandedContactRows.has(filteredCustomers[i]?.id)
            ? ROW_HEIGHT + EXPANDED_ROW_EXTRA
            : ROW_HEIGHT,
      }),
    [filteredCustomers, scrollTop, viewportHeight, expandedContactRows],
  );

  // Per-customer serialized background save flush
  const flushSaveQueue = useCallback(async (onlyRetryFailed = false) => {
    if (onlyRetryFailed) {
      failedPatchesRef.current.forEach((patch, rowId) => {
        const existing = pendingPatchesRef.current.get(rowId) || {};
        pendingPatchesRef.current.set(rowId, { ...existing, ...patch });
      });
      failedPatchesRef.current.clear();
    }

    const rowIds = Array.from(pendingPatchesRef.current.keys());
    if (rowIds.length === 0) {
      syncSaveState();
      return;
    }

    const actorId = profile?.id || null;
    const actorName = profile ? formatUserDisplay(profile) : 'You';

    await Promise.all(
      rowIds.map(async (rowId) => {
        if (inFlightRowsRef.current.has(rowId)) return;
        const patchObj = pendingPatchesRef.current.get(rowId);
        if (!patchObj || Object.keys(patchObj).length === 0) {
          pendingPatchesRef.current.delete(rowId);
          return;
        }

        // Pull patch out of pending queue atomically before network round-trip
        pendingPatchesRef.current.delete(rowId);
        inFlightRowsRef.current.add(rowId);
        setSaveState({
          savingCount: inFlightRowsRef.current.size,
          unsavedCount: pendingPatchesRef.current.size,
          failedCount: failedPatchesRef.current.size,
          conflictCount: 0,
        });
        setDirtyCellsVersion((v) => v + 1);

        try {
          const row = customersRef.current.find((c) => c.id === rowId);
          const now = new Date().toISOString();

          if (row?._isNew) {
            if (!patchObj.company_name && !row.company_name?.trim()) {
              // Keep draft local until company name is entered
              pendingPatchesRef.current.set(rowId, patchObj);
              return;
            }
            const insertPayload = {
              company_name: (patchObj.company_name ?? row.company_name).trim(),
              contact_person: patchObj.contact_person ?? row.contact_person,
              designation: patchObj.designation ?? row.designation,
              email: patchObj.email ?? row.email,
              mobile: patchObj.mobile ?? row.mobile,
              landline: patchObj.landline ?? row.landline,
              phone: patchObj.phone ?? row.phone,
              country: patchObj.country ?? row.country,
              city: patchObj.city ?? row.city,
              address: patchObj.address ?? row.address,
              website: patchObj.website ?? row.website,
              customer_type: patchObj.customer_type ?? row.customer_type,
              notes: patchObj.notes ?? row.notes,
              is_active: true,
              created_by: actorId,
              updated_by: actorId,
              updated_at: now,
            };
            const { data: inserted, error } = await supabase
              .from('crm_contacts')
              .insert(insertPayload)
              .select('*')
              .single();
            if (error) throw error;
            expectedUpdatedAtRef.current.set(inserted.id, inserted.updated_at || now);
            setCustomers((prev) =>
              prev.map((c) =>
                c.id === rowId
                  ? {
                      ...c,
                      ...inserted,
                      _isNew: false,
                      created_by_name: actorName,
                      updated_by_name: actorName,
                    }
                  : c,
              ),
            );
            setStableOrderIds((prev) => prev.map((id) => (id === rowId ? inserted.id : id)));
            setPinnedRowIds((prev) => {
              if (!prev.has(rowId)) return prev;
              const next = new Set(prev);
              next.delete(rowId);
              next.add(inserted.id);
              return next;
            });
          } else {
            const expectedAt = expectedUpdatedAtRef.current.get(rowId);
            let query = supabase
              .from('crm_contacts')
              .update({
                ...patchObj,
                updated_at: now,
                updated_by: actorId,
              })
              .eq('id', rowId);
            if (expectedAt) {
              query = query.eq('updated_at', expectedAt);
            }
            const { data: updatedRows, error } = await query.select('id, updated_at');
            if (error) throw error;

            if (!updatedRows || updatedRows.length === 0) {
              // Concurrent modification detected — do NOT silently overwrite!
              failedPatchesRef.current.set(rowId, {
                ...(failedPatchesRef.current.get(rowId) || {}),
                ...patchObj,
              });
              setSaveState((prev) => ({ ...prev, conflictCount: prev.conflictCount + 1 }));
              showToast({
                type: 'warning',
                title: 'Concurrent Edit Detected',
                message: 'Another user updated this customer. Click Refresh before retrying to avoid overwriting their changes.',
              });
              return;
            }

            const serverUpdatedAt = updatedRows[0].updated_at || now;
            expectedUpdatedAtRef.current.set(rowId, serverUpdatedAt);
            failedPatchesRef.current.delete(rowId);
            setCustomers((prev) =>
              prev.map((c) =>
                c.id === rowId
                  ? { ...c, updated_at: serverUpdatedAt, updated_by: actorId, updated_by_name: actorName }
                  : c,
              ),
            );
          }
        } catch (err: any) {
          console.error('Background customer save failed:', err);
          failedPatchesRef.current.set(rowId, {
            ...(failedPatchesRef.current.get(rowId) || {}),
            ...patchObj,
          });
          showToast({
            type: 'error',
            title: 'Save Failed',
            message: err?.message || 'Unsaved changes preserved locally. Click Retry.',
          });
        } finally {
          inFlightRowsRef.current.delete(rowId);
          setSaveState((prev) => ({
            ...prev,
            savingCount: inFlightRowsRef.current.size,
            unsavedCount: pendingPatchesRef.current.size,
            failedCount: failedPatchesRef.current.size,
          }));
          setDirtyCellsVersion((v) => v + 1);
          // If more edits arrived while this row was in-flight, flush next serialized batch
          if (pendingPatchesRef.current.has(rowId)) {
            window.setTimeout(() => void flushSaveQueue(false), 60);
          }
        }
      }),
    );
  }, [profile, syncSaveState]);

  const enqueuePatches = useCallback(
    (patches: CellPatch[], recordUndo = true, undoLabel = 'Edit') => {
      if (!patches.length) return;
      const grouped = groupPatchesByRowId(patches);
      if (grouped.size === 0) return;

      if (recordUndo) {
        undoStackRef.current.push({ label: undoLabel, patches });
        setUndoMeta({
          canUndo: undoStackRef.current.canUndo(),
          canRedo: undoStackRef.current.canRedo(),
        });
      }

      // Pin edited rows so active filter changes don't hide them mid-work
      setPinnedRowIds((prev) => {
        const next = new Set(prev);
        grouped.forEach((_, id) => next.add(id));
        return next;
      });

      // Optimistic local state update (row order UNTOUCHED!)
      setCustomers((prev) =>
        prev.map((c) => {
          const obj = grouped.get(c.id);
          return obj ? { ...c, ...obj } : c;
        }),
      );

      // Coalesce into background save queue per customer
      grouped.forEach((obj, rowId) => {
        const existing = pendingPatchesRef.current.get(rowId) || {};
        pendingPatchesRef.current.set(rowId, { ...existing, ...obj });
      });

      setSaveState((prev) => ({
        ...prev,
        unsavedCount: pendingPatchesRef.current.size,
      }));
      setDirtyCellsVersion((v) => v + 1);

      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
      }
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null;
        void flushSaveQueue(false);
      }, 80);
    },
    [flushSaveQueue],
  );

  // Move active cell and keep it scrolled into view without full rerenders
  const moveActiveCell = useCallback((rowIdx: number, colIdx: number, extend = false) => {
    const maxRow = filteredRef.current.length - 1;
    const maxCol = COL_KEYS.length - 1;
    if (maxRow < 0) return;
    const clampedRow = Math.max(0, Math.min(maxRow, rowIdx));
    const clampedCol = Math.max(0, Math.min(maxCol, colIdx));
    const next = { rowIndex: clampedRow, colIndex: clampedCol };
    setActiveCell(next);
    setSelectionRange((prev) =>
      extend && prev ? { start: prev.start, end: next } : { start: next, end: next },
    );

    const sc = scrollContainerRef.current;
    if (sc) {
      const approxTop = clampedRow * ROW_HEIGHT;
      const approxBottom = approxTop + ROW_HEIGHT;
      if (approxTop < sc.scrollTop) sc.scrollTop = approxTop;
      else if (approxBottom > sc.scrollTop + sc.clientHeight - 36) {
        sc.scrollTop = approxBottom - sc.clientHeight + 36;
      }
    }
  }, [COL_KEYS]);

  const handleCommitEdit = useCallback(
    (
      rowId: string,
      field: string,
      rawNext: string,
      move?: 'down' | 'up' | 'right' | 'left',
    ) => {
      const row = customersRef.current.find((c) => c.id === rowId);
      const prevValue = row ? ((row[field as keyof CustomerExcelRecord] as string) ?? null) : null;
      const nextValue = rawNext === '' ? null : rawNext;

      // Clear editing state synchronously BEFORE background save finishes
      setEditingCell((cur) => {
        if (!cur) return null;
        const curRow = filteredRef.current[cur.rowIndex];
        return curRow?.id === rowId && COL_KEYS[cur.colIndex] === field ? null : cur;
      });
      setEditorSeedValue('');

      if ((prevValue ?? null) !== (nextValue ?? null)) {
        enqueuePatches([{ rowId, field, prevValue, nextValue }], true, `Edit ${field}`);
      }

      if (move) {
        const curRowIdx = filteredRef.current.findIndex((r) => r.id === rowId);
        const curColIdx = COL_KEYS.indexOf(field);
        if (curRowIdx >= 0 && curColIdx >= 0) {
          if (move === 'down') moveActiveCell(curRowIdx + 1, curColIdx);
          else if (move === 'up') moveActiveCell(curRowIdx - 1, curColIdx);
          else if (move === 'right') moveActiveCell(curRowIdx, curColIdx + 1);
          else if (move === 'left') moveActiveCell(curRowIdx, curColIdx - 1);
        }
      }
      rootRef.current?.focus({preventScroll:true});
    },
    [enqueuePatches, moveActiveCell, COL_KEYS],
  );

  const handleCancelEdit = useCallback(() => {
    setEditingCell(null);
    setEditorSeedValue('');
    rootRef.current?.focus({preventScroll:true});
  }, []);

  const activeRef = useRef(activeCell);
  activeRef.current = activeCell;
  const handleCellMouseDown = useCallback((rowIndex: number, colIndex: number, e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (e.shiftKey && activeRef.current) {
      setSelectionRange({ start: activeRef.current, end: { rowIndex, colIndex } });
    } else {
      setActiveCell({ rowIndex, colIndex });
      setSelectionRange({ start: { rowIndex, colIndex }, end: { rowIndex, colIndex } });
      draggingRef.current = true;
    }
    setEditingCell(null);
    rootRef.current?.focus({preventScroll:true});
  }, []);

  const handleCellMouseEnter = useCallback((rowIndex: number, colIndex: number) => {
    if (!draggingRef.current) return;
    setSelectionRange((prev) => (prev ? { start: prev.start, end: { rowIndex, colIndex } } : null));
  }, []);

  const handleCellDoubleClick = useCallback((rowIndex: number, colIndex: number) => {
    const field = COL_KEYS[colIndex];
    if (!isFieldEditable(field)) return;
    const row = filteredRef.current[rowIndex];
    if (!row) return;
    setActiveCell({ rowIndex, colIndex });
    setEditingCell({ rowIndex, colIndex });
    setEditorSeedValue((row[field as keyof CustomerExcelRecord] as string) || '');
  }, [COL_KEYS]);

  const handleUndo = useCallback(() => {
    const entry = undoStackRef.current.undo();
    if (!entry) return;
    enqueuePatches(entry.patches, false);
    setUndoMeta({
      canUndo: undoStackRef.current.canUndo(),
      canRedo: undoStackRef.current.canRedo(),
    });
    showToast({ type: 'info', title: 'Undone', message: `Reverted ${entry.label}` });
  }, [enqueuePatches]);

  const handleRedo = useCallback(() => {
    const entry = undoStackRef.current.redo();
    if (!entry) return;
    enqueuePatches(entry.patches, false);
    setUndoMeta({
      canUndo: undoStackRef.current.canUndo(),
      canRedo: undoStackRef.current.canRedo(),
    });
    showToast({ type: 'info', title: 'Redone', message: `Reapplied ${entry.label}` });
  }, [enqueuePatches]);

  const handleRapidAddRow = useCallback(() => {
    const tempId = `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const now = new Date().toISOString();
    const newRow: CustomerExcelRecord = {
      id: tempId,
      company_name: '',
      contact_person: null,
      designation: null,
      email: null,
      mobile: null,
      landline: null,
      phone: null,
      country: 'Indonesia',
      city: null,
      address: null,
      website: null,
      customer_type: null,
      notes: null,
      is_active: true,
      created_at: now,
      updated_at: now,
      created_by: profile?.id || null,
      created_by_name: profile ? formatUserDisplay(profile) : 'You',
      _isNew: true,
    };
    setCustomers((prev) => [newRow, ...prev]);
    setStableOrderIds((prev) => [tempId, ...prev]);
    setPinnedRowIds((prev) => new Set(prev).add(tempId));
    setActiveCell({ rowIndex: 0, colIndex: 0 });
    setEditingCell({ rowIndex: 0, colIndex: 0 });
    setEditorSeedValue('');
    if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
  }, [profile]);

  const handleCopyOrCut = useCallback(
    async (isCut: boolean) => {
      if (!selectionRange) return;
      const { minRow, maxRow, minCol, maxCol } = normalizeCellRange(selectionRange);
      const matrix: string[][] = [];
      const cutCells: PendingCutSnapshot['cells'] = [];

      for (let r = minRow; r <= maxRow; r++) {
        const row = filteredRef.current[r];
        if (!row) continue;
        const line: string[] = [];
        for (let c = minCol; c <= maxCol; c++) {
          const field = COL_KEYS[c];
          const val = (row[field as keyof CustomerExcelRecord] as string) ?? '';
          line.push(val);
          if (isCut && isFieldEditable(field) && val !== '') {
            cutCells.push({
              rOff: r - minRow,
              cOff: c - minCol,
              rowId: row.id,
              field,
              prevValue: val,
            });
          }
        }
        matrix.push(line);
      }

      const tsv = formatTsvClipboard(matrix);
      try {
        await navigator.clipboard.writeText(tsv);
      } catch {
        // NEVER arm a pending cut if clipboard write failed
        internalCutRef.current = null;
        showToast({
          type: 'warning',
          title: 'Clipboard Unavailable',
          message: 'Could not write to clipboard. Cut was cancelled to prevent data loss.',
        });
        return;
      }

      if (isCut && cutCells.length > 0) {
        internalCutRef.current = { tsv, cells: cutCells };
        showToast({ type: 'info', title: 'Cut Ready', message: `${cutCells.length} cell(s) ready to move. Press Esc to cancel.` });
      } else {
        internalCutRef.current = null;
      }
    },
    [selectionRange,COL_KEYS],
  );

  const handlePasteText = useCallback(
    async (text: string) => {
      if (!activeCell || !text) return;
      const pendingCut = internalCutRef.current;

      const plan = resolveSafeCutPastePlan({
        rows: filteredRef.current,
        colKeys: COL_KEYS,
        anchor: activeCell,
        pastedText: text,
        pendingCut,
        getValue: (r, f) => ((r[f as keyof CustomerExcelRecord] as string) ?? null),
      });

      // Always consume/cancel pending cut once inspected
      internalCutRef.current = null;

      if (plan.destinationPatches.length === 0) {
        if (plan.skippedProtectedCount > 0 || plan.outOfBoundsCount > 0) {
          showToast({
            type: 'warning',
            title: 'Paste Blocked',
            message: 'Destination is protected or out of bounds. Source cells were preserved.',
          });
        }
        return;
      }

      if (plan.overwrittenCount >= 5) {
        const confirmed = await showConfirm({
          title: 'Confirm Bulk Overwrite',
          message: `This paste will overwrite ${plan.overwrittenCount} existing non-empty cell(s). Continue?`,
          variant: 'danger',
          confirmLabel: 'Overwrite',
        });
        if (!confirmed) return;
      }

      if (plan.crossRowMove && plan.sourceClearPatches.length > 0) {
        // Two-phase safe cross-customer move:
        // Phase 1: Save & CONFIRM all destination rows first!
        const destGrouped = groupPatchesByRowId(plan.destinationPatches);
        const destRowIds = Array.from(destGrouped.keys());
        enqueuePatches(plan.destinationPatches, false);
        if (flushTimerRef.current !== null) {
          window.clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }
        await flushSaveQueue(false);

        const anyDestFailed = destRowIds.some((id) => failedPatchesRef.current.has(id));
        if (anyDestFailed) {
          showToast({
            type: 'error',
            title: 'Move Incomplete — Sources Preserved',
            message: 'Destination save failed or conflicted. Original source cells were NOT cleared.',
          });
          return;
        }

        // Phase 2: All destinations confirmed saved — now clear sources and record combined undo!
        enqueuePatches(plan.sourceClearPatches, false);
        undoStackRef.current.push({
          label: 'Cross-Row Cut & Paste',
          patches: [...plan.destinationPatches, ...plan.sourceClearPatches],
        });
        setUndoMeta({
          canUndo: undoStackRef.current.canUndo(),
          canRedo: undoStackRef.current.canRedo(),
        });
        return;
      }

      // Same-row atomic move or regular paste
      enqueuePatches(
        [...plan.destinationPatches, ...plan.sourceClearPatches],
        true,
        plan.cutConsumed && plan.sourceClearPatches.length ? 'Cut & Paste' : 'Paste',
      );
    },
    [activeCell, enqueuePatches, flushSaveQueue,COL_KEYS],
  );

  const handleGridKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (editingCell) return;
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA') return;

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void flushSaveQueue(false);
        return;
      }
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        void handleCopyOrCut(false);
        return;
      }
      if (mod && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        void handleCopyOrCut(true);
        return;
      }

      if (e.key === 'Escape') {
        if (internalCutRef.current) {
          internalCutRef.current = null;
          showToast({ type: 'info', title: 'Cut Cancelled', message: 'Pending cut cleared.' });
        }
        return;
      }

      if (!activeCell) return;
      const { rowIndex, colIndex } = activeCell;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveActiveCell(rowIndex + 1, colIndex, e.shiftKey);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveActiveCell(rowIndex - 1, colIndex, e.shiftKey);
      } else if (e.key === 'ArrowRight' || e.key === 'Tab') {
        e.preventDefault();
        moveActiveCell(rowIndex, colIndex + 1, e.shiftKey && e.key !== 'Tab');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        moveActiveCell(rowIndex, colIndex - 1, e.shiftKey);
      } else if (e.key === 'Enter' || e.key === 'F2') {
        e.preventDefault();
        handleCellDoubleClick(rowIndex, colIndex);
      } else if (e.key === 'Backspace' || e.key === 'Delete') {
        const field = COL_KEYS[colIndex];
        const row = filteredRef.current[rowIndex];
        if (row && isFieldEditable(field)) {
          e.preventDefault();
          const prev = (row[field as keyof CustomerExcelRecord] as string) ?? null;
          if (prev !== null) enqueuePatches([{ rowId: row.id, field, prevValue: prev, nextValue: null }], true, 'Clear cell');
        }
      } else if (!mod && !e.altKey && e.key.length === 1) {
        // Direct typing starts editing immediately with that keystroke!
        const field = COL_KEYS[colIndex];
        if (isFieldEditable(field)) {
          e.preventDefault();
          setEditingCell({ rowIndex, colIndex });
          setEditorSeedValue(e.key);
        }
      }
    },
    [
      activeCell, COL_KEYS,
      editingCell,
      enqueuePatches,
      flushSaveQueue,
      handleCellDoubleClick,
      handleCopyOrCut,
      handleRedo,
      handleUndo,
      moveActiveCell,
    ],
  );

  const handleSort = useCallback(
    (key: string) => {
      if (key === 'actions') return;
      const nextDir: SortDir =
        sortCol === key ? (sortDir === 'asc' ? 'desc' : 'asc') : 'asc';
      const nextCol = nextDir ? key : null;
      setSortCol(nextCol);
      setSortDir(nextDir);
      // Explicit sort intentionally re-snapshots displayed row order
      const sorted = sortCustomerList(customersRef.current, nextCol, nextDir);
      setStableOrderIds(sorted.map((c) => c.id));
    },
    [sortCol, sortDir, sortCustomerList],
  );

  const handleToggleCheck = useCallback((id: string) => {
    setSelectedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedContactRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleAssignModalOpen = useCallback((contactId: string, contactName: string) => {
    setAssignModal({ contactId, contactName });
    setSelectedSalesMember('');
  }, []);

  const handleAssignSalesMember = async () => {
    if (!assignModal || !selectedSalesMember) return;
    try {
      const now = new Date().toISOString();
      const actorId = profile?.id || null;
      const { error } = await supabase.from('customer_assignments').upsert(
        { crm_contact_id: assignModal.contactId, sales_member_id: selectedSalesMember, is_active: true },
        { onConflict: 'crm_contact_id,sales_member_id' },
      );
      if (error) throw error;
      await supabase.from('crm_contacts').update({ updated_at: now, updated_by: actorId }).eq('id', assignModal.contactId);
      const member = salesMembers.find((m) => m.id === selectedSalesMember);
      setCustomers((prev) =>
        prev.map((c) =>
          c.id === assignModal.contactId
            ? {
                ...c,
                assigned_sales: c.assigned_sales
                  ? c.assigned_sales.includes(member?.name || '')
                    ? c.assigned_sales
                    : `${c.assigned_sales}, ${member?.name || ''}`
                  : member?.name || null,
                updated_at: now,
              }
            : c,
        ),
      );
      expectedUpdatedAtRef.current.set(assignModal.contactId, now);
      showToast({ type: 'success', title: 'Assigned', message: 'Salesperson assigned successfully' });
      setAssignModal(null);
      setSelectedSalesMember('');
    } catch (err: any) {
      showToast({ type: 'error', title: 'Error', message: err.message });
    }
  };

  const handleDeleteRow = useCallback(async (customer: CustomerExcelRecord) => {
    setSelectedRows(new Set([customer.id]));
    setDeleting(true);
    try {
      const evalRes = await batchEvaluateCustomersForDeletion([{ id: customer.id, company_name: customer.company_name }]);
      if (evalRes.mustArchive.length > 0) {
        setDeleteConflictModal(evalRes);
      } else {
        const confirmed = await showConfirm({
          title: 'Permanent Deletion',
          message: `Permanently delete "${customer.company_name}"? This record has NO historical activities or inquiries.`,
          variant: 'danger',
          confirmLabel: 'Delete Permanently',
        });
        if (confirmed) {
          const res = await deleteCustomerPermanent(customer.id, customer.company_name);
          if (!res.success) throw new Error(res.error);
          setCustomers((prev) => prev.filter((c) => c.id !== customer.id));
          showToast({ type: 'success', title: 'Deleted', message: `Deleted ${customer.company_name}` });
        }
      }
    } catch (err: any) {
      showToast({ type: 'error', title: 'Error', message: err.message });
    } finally {
      setDeleting(false);
    }
  }, []);

  const handleRestoreCustomer = useCallback(async (customer: CustomerExcelRecord) => {
    try {
      const res = await restoreCustomer(customer.id, profile?.id);
      if (!res.success) throw new Error(res.error);
      setCustomers((prev) => prev.map((c) => (c.id === customer.id ? { ...c, is_active: true } : c)));
      showToast({ type: 'success', title: 'Restored', message: `"${customer.company_name}" restored.` });
    } catch (err: any) {
      showToast({ type: 'error', title: 'Restore Error', message: err.message });
    }
  }, [profile?.id]);

  const handleDeleteSelected = async () => {
    if (selectedRows.size === 0 || deleting) return;
    setDeleting(true);
    try {
      const targets = customers.filter((c) => selectedRows.has(c.id)).map((c) => ({ id: c.id, company_name: c.company_name }));
      const evaluation = await batchEvaluateCustomersForDeletion(targets);
      if (evaluation.mustArchive.length > 0) {
        setDeleteConflictModal(evaluation);
      } else {
        const confirmed = await showConfirm({
          title: 'Permanent Customer Deletion',
          message: `Permanently delete ${evaluation.safeToDelete.length} customer(s)?`,
          variant: 'danger',
          confirmLabel: 'Delete Permanently',
        });
        if (!confirmed) return;
        for (const item of evaluation.safeToDelete) {
          const res = await deleteCustomerPermanent(item.id, item.company_name);
          if (!res.success) throw new Error(res.error);
        }
        setCustomers((prev) => prev.filter((c) => !selectedRows.has(c.id)));
        setSelectedRows(new Set());
        showToast({ type: 'success', title: 'Deleted', message: `Deleted ${evaluation.safeToDelete.length} customer(s).` });
      }
    } catch (error: any) {
      showToast({ type: 'error', title: 'Deletion Error', message: error.message });
    } finally {
      setDeleting(false);
    }
  };

  const handleArchiveConflictConfirm = async () => {
    if (!deleteConflictModal || deleting) return;
    setDeleting(true);
    try {
      const idsToArchive = deleteConflictModal.mustArchive.map((m) => m.id);
      const res = await batchArchiveCustomers(idsToArchive, profile?.id);
      if (!res.success) throw new Error(res.error);
      for (const item of deleteConflictModal.safeToDelete) {
        await deleteCustomerPermanent(item.id, item.company_name);
      }
      const deletedSet = new Set(deleteConflictModal.safeToDelete.map((d) => d.id));
      const archivedSet = new Set(idsToArchive);
      setCustomers((prev) =>
        prev
          .filter((c) => !deletedSet.has(c.id))
          .map((c) => (archivedSet.has(c.id) ? { ...c, is_active: false } : c)),
      );
      setDeleteConflictModal(null);
      setSelectedRows(new Set());
      showToast({ type: 'success', title: 'Archived', message: `Archived ${idsToArchive.length} customer(s).` });
    } catch (err: any) {
      showToast({ type: 'error', title: 'Archive Error', message: err.message });
    } finally {
      setDeleting(false);
    }
  };

  const exportToExcel = () => {
    const headers = ['Sales Person', 'Date', 'Company Name', 'Contact Person', 'Designation', 'Email', 'Mobile', 'Landline', 'Phone', 'Country', 'City', 'Address', 'Website', 'Customer Type', 'Notes'];
    const rows = customers.map((c) => [
      c.assigned_sales || '',
      formatDate(c.created_at),
      c.company_name,
      c.contact_person || '',
      c.designation || '',
      c.email || '',
      c.mobile || '',
      c.landline || '',
      c.phone || '',
      c.country || '',
      c.city || '',
      c.address || '',
      c.website || '',
      c.customer_type || '',
      c.notes || '',
    ]);
    const csv = [headers, ...rows].map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `customers_${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportCSV = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('Not authenticated');
      const text = await file.text();
      const lines = text.split('\n').filter((line) => line.trim());
      if (lines.length < 2) {
        showToast({ type: 'error', title: 'Error', message: 'CSV file is empty or invalid' });
        return;
      }
      const parseCSVLine = (line: string) => {
        const vals: string[] = [];
        let cur = '';
        let inQ = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') {
            if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
            else inQ = !inQ;
          } else if (ch === ',' && !inQ) {
            vals.push(cur.trim());
            cur = '';
          } else cur += ch;
        }
        vals.push(cur.trim());
        return vals;
      };
      const headers = lines[0].split(',').map((h) => h.replace(/"/g, '').trim().toLowerCase());
      const idx = (name: string) => headers.findIndex((h) => h === name);
      const companyIdx = idx('company name');
      if (companyIdx === -1) {
        showToast({ type: 'error', title: 'Error', message: 'CSV must have a "Company Name" column' });
        return;
      }
      const toInsert = lines
        .slice(1)
        .map((line) => {
          const v = parseCSVLine(line);
          const company_name = v[companyIdx]?.replace(/"/g, '').trim();
          if (!company_name) return null;
          const pick = (name: string) => {
            const i = idx(name);
            return i !== -1 ? v[i]?.replace(/"/g, '').trim() || null : null;
          };
          return {
            company_name,
            contact_person: pick('contact person'),
            designation: pick('designation'),
            email: pick('email'),
            mobile: pick('mobile'),
            landline: pick('landline'),
            phone: pick('phone'),
            country: pick('country'),
            city: pick('city'),
            address: pick('address'),
            website: pick('website'),
            customer_type: pick('customer type'),
            notes: pick('notes'),
            is_active: true,
            created_by: user.id,
          };
        })
        .filter(Boolean) as any[];
      const deduped = new Map<string, any>();
      toInsert.forEach((r) => {
        const key = r.company_name.toLowerCase().trim();
        if (!deduped.has(key)) deduped.set(key, r);
      });
      const uniqueData = Array.from(deduped.values());
      for (let i = 0; i < uniqueData.length; i += 200) {
        const { error } = await supabase.from('crm_contacts').upsert(uniqueData.slice(i, i + 200), { onConflict: 'company_name' });
        if (error) throw error;
      }
      showToast({ type: 'success', title: 'Imported', message: `Imported ${uniqueData.length} customer(s)` });
      void loadCustomers();
    } catch {
      showToast({ type: 'error', title: 'Error', message: 'Failed to import CSV' });
    }
    e.target.value = '';
  };

  const getDirtyFieldsKey = (rowId: string) => {
    void dirtyCellsVersion;
    const obj = pendingPatchesRef.current.get(rowId);
    return obj ? Object.keys(obj).join('|') : '';
  };

  const getFailedFieldsKey = (rowId: string) => {
    void dirtyCellsVersion;
    const obj = failedPatchesRef.current.get(rowId);
    return obj ? Object.keys(obj).join('|') : '';
  };

  const changeColumns = (next:string[]) => {
    internalCutRef.current = null;
    setSelectionRange(null); setActiveCell(null); setEditingCell(null); setOpenFilterCol(null);
    setHidden(next);
    setColumnFilters(prev => Object.fromEntries(Object.entries(prev).filter(([key])=>!next.includes(key))));
  };
  const normRange = selectionRange ? normalizeCellRange(selectionRange) : null;

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-xs text-slate-500">Loading customers...</div>;
  }

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      onKeyDown={handleGridKeyDown}
      onPaste={(e) => {
        if (editingCell) return;
        const target = e.target as HTMLElement;
        if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
        const text = e.clipboardData.getData('text/plain');
        if (text) {
          e.preventDefault();
          void handlePasteText(text);
        }
      }}
      className="flex flex-col h-full bg-white rounded-xl border border-slate-200/90 shadow-2xs overflow-hidden outline-none"
    >
      {resizing && <div ref={guideRef} className="fixed top-0 bottom-0 w-px bg-blue-600 pointer-events-none z-50" style={{left:resizing.startX}} />}
      {/* Compact Top Action Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-200/80 bg-slate-50/50">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-[11px] font-semibold">
            <button
              type="button"
              onClick={() => setStatusFilter('active')}
              className={`px-2 py-0.5 rounded transition ${statusFilter === 'active' ? 'bg-white text-blue-700 shadow-2xs font-bold' : 'text-slate-600 hover:text-slate-900'}`}
            >
              Active ({statusCounts.active})
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter('archived')}
              className={`px-2 py-0.5 rounded transition ${statusFilter === 'archived' ? 'bg-white text-amber-700 shadow-2xs font-bold' : 'text-slate-600 hover:text-slate-900'}`}
            >
              Archived ({statusCounts.archived})
            </button>
            <button
              type="button"
              onClick={() => setStatusFilter('all')}
              className={`px-2 py-0.5 rounded transition ${statusFilter === 'all' ? 'bg-white text-slate-900 shadow-2xs font-bold' : 'text-slate-600 hover:text-slate-900'}`}
            >
              All ({statusCounts.all})
            </button>
          </div>

          <button
            type="button"
            onClick={handleRapidAddRow}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100"
            title="Insert blank row at top for rapid entry"
          >
            <Plus className="w-3 h-3" />
            Row
          </button>

          {/* Undo / Redo */}
          <div className="inline-flex items-center border border-slate-200 rounded-md overflow-hidden bg-white">
            <button
              type="button"
              onClick={handleUndo}
              disabled={!undoMeta.canUndo}
              className="p-1 text-slate-600 hover:bg-slate-50 disabled:opacity-35"
              title="Undo (Cmd/Ctrl+Z)"
            >
              <Undo2 className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={!undoMeta.canRedo}
              className="p-1 text-slate-600 hover:bg-slate-50 border-l border-slate-200 disabled:opacity-35"
              title="Redo (Cmd/Ctrl+Shift+Z)"
            >
              <Redo2 className="w-3 h-3" />
            </button>
          </div>

          {/* Save status indicator */}
          {saveState.failedCount > 0 ? (
            <button
              type="button"
              onClick={() => void flushSaveQueue(true)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-semibold bg-rose-50 text-rose-700 border border-rose-300 hover:bg-rose-100"
            >
              <AlertTriangle className="w-3 h-3" />
              {saveState.failedCount} Failed — Retry
            </button>
          ) : saveState.savingCount > 0 ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">
              <Loader2 className="w-3 h-3 animate-spin" />
              Saving…
            </span>
          ) : saveState.unsavedCount > 0 ? (
            <button
              type="button"
              onClick={() => void flushSaveQueue(false)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-semibold bg-amber-50 text-amber-800 border border-amber-300 hover:bg-amber-100"
              title="Save Changes (Cmd/Ctrl+S)"
            >
              <Save className="w-3 h-3" />
              Save ({saveState.unsavedCount})
            </button>
          ) : (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium text-emerald-700">
              <CheckCircle2 className="w-3 h-3" />
              Saved
            </span>
          )}

          {selectedRows.size > 0 && (
            <div className="flex items-center gap-1.5 bg-blue-50/90 border border-blue-200/80 px-2 py-0.5 rounded-lg">
              <span className="text-[11px] font-bold text-blue-900">{selectedRows.size} selected</span>
              <button
                onClick={() => setBulkEmailModalOpen(true)}
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-white bg-blue-600 rounded hover:bg-blue-700"
              >
                <Send className="w-3 h-3" />
                Email
              </button>
              <button
                disabled={deleting}
                onClick={handleDeleteSelected}
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded hover:bg-rose-100 disabled:opacity-50"
              >
                <Trash2 className="w-3 h-3" />
                {deleting ? 'Checking...' : 'Delete / Archive'}
              </button>
            </div>
          )}

          <details className="relative text-xs" onKeyDown={e=>e.stopPropagation()}>
            <summary className="cursor-pointer px-2 py-1 border rounded bg-white">Columns</summary>
            <div className="absolute left-0 top-full z-50 w-48 bg-white shadow-lg border p-2 max-h-[55vh] overflow-auto">
              <button type="button" className="text-blue-700" onClick={()=>{changeColumns(defaultHidden);setColumnWidths(defaults);}}>Reset layout</button>
              {ALL_COLUMNS.map(c=><label key={c.key} className="flex gap-2 items-center py-1">
                <input type="checkbox" disabled={c.key==='company_name'} checked={!hidden.includes(c.key)}
                  onChange={e=>changeColumns(e.target.checked ? hidden.filter(k=>k!==c.key) : [...hidden,c.key])}/>{c.label}
              </label>)}
            </div>
          </details>
          {Object.keys(columnFilters).length > 0 && (
            <button
              onClick={() => {
                setColumnFilters({});
                setPinnedRowIds(new Set());
              }}
              className="flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold text-rose-600 bg-rose-50 border border-rose-200 rounded-md hover:bg-rose-100"
            >
              <X className="w-3 h-3" />
              Clear {Object.keys(columnFilters).length}
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void loadCustomers()}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
            title="Reload customers and re-apply sort order"
          >
            <RefreshCw className="w-3 h-3 text-slate-500" />
            Refresh
          </button>
          <label className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer">
            <Upload className="w-3 h-3 text-slate-500" />
            Import
            <input name="file_upload" aria-label="Upload file" type="file" accept=".csv" onChange={handleImportCSV} className="hidden" />
          </label>
          <button
            onClick={exportToExcel}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            <Download className="w-3 h-3 text-slate-500" />
            Export
          </button>
        </div>
      </div>

      {/* Virtualized Spreadsheet Container */}
      <div
        ref={scrollContainerRef}
        onScroll={(e) => setScrollTop(Math.floor(e.currentTarget.scrollTop / ROW_HEIGHT) * ROW_HEIGHT)}
        className="flex-1 overflow-auto"
        style={{ maxHeight: 'calc(100vh - 200px)' }}
      >
        <table className="excel-inquiry-table table-fixed border-separate border-spacing-0" style={{width:sheetWidth,tableLayout:'fixed'}}>
          <colgroup><col style={{width:36}}/>{COLUMNS.map(c=><col key={c.key} style={{width:columnWidths[c.key]}}/>)}</colgroup>
          <thead className="sticky top-0 bg-slate-100 z-30">
            <tr className="h-[26px]">
              <th
                className="sticky top-0 left-0 bg-slate-100 z-40 border-b border-r border-slate-300 text-center text-xs p-0"
                style={{ width: 36, minWidth: 36, maxWidth: 36 }}
              >
                <input
                  name="selected"
                  aria-label="Select all"
                  type="checkbox"
                  checked={selectedRows.size === filteredCustomers.length && filteredCustomers.length > 0}
                  onChange={() =>
                    setSelectedRows(
                      selectedRows.size === filteredCustomers.length
                        ? new Set()
                        : new Set(filteredCustomers.map((c) => c.id)),
                    )
                  }
                  className="rounded border-slate-300 text-blue-600 focus:ring-0"
                />
              </th>
              {COLUMNS.map(({ key, label }) => {
                const isFiltered = !!columnFilters[key];
                const isSorted = sortCol === key;
                const isCompany = key === 'company_name';
                return (
                  <th
                    key={key}
                    aria-sort={isSorted ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
                    className={`p-0 border-b border-r border-slate-300 text-left text-[11px] font-semibold text-slate-700 relative select-none ${
                      isCompany
                        ? 'sticky top-0 left-[36px] bg-slate-100 z-40 shadow-[3px_0_6px_-2px_rgba(0,0,0,0.08)]'
                        : 'sticky top-0 bg-slate-100 z-20'
                    }`}
                    style={{ width: columnWidths[key], minWidth: columnWidths[key] }}
                  >
                    <div className="flex items-center pl-1 pr-2 gap-0 h-[26px]">
                      <button
                        onClick={() => handleSort(key)}
                        className="flex items-center gap-0.5 flex-1 min-w-0 hover:text-blue-600"
                        title={label + (isSorted ? " (" + sortDir + ")" : "")}
                      >
                        <span className="truncate tracking-wide">{label}</span>
                      </button>
                      <div className="relative flex-shrink-0" ref={(el) => { filterRefs.current[key] = el; }}>
                        <button
                          onClick={() => {
                            setTempFilterValues(new Set(columnFilters[key]?.values || []));
                            setTempFilterSearch('');
                            setOpenFilterCol(key);
                          }}
                          className={`p-0.5 rounded ${isFiltered ? 'text-blue-600 bg-blue-100' : 'text-slate-400 hover:text-blue-500 hover:bg-slate-200'}`}
                          title="Filter"
                        >
                          <Filter className="w-2.5 h-2.5" />
                        </button>
                        {openFilterCol === key && (
                          <div className="absolute right-0 top-full mt-1 bg-white border border-slate-200 rounded-lg shadow-xl z-50 w-52">
                            <div className="p-2 border-b border-slate-100">
                              <input
                                name="filter_search"
                                aria-label="Search values..."
                                type="text"
                                value={tempFilterSearch}
                                onChange={(e) => setTempFilterSearch(e.target.value)}
                                placeholder="Search values..."
                                className="w-full px-2 py-1 text-xs border border-slate-200 rounded"
                                autoFocus
                                onClick={(e) => e.stopPropagation()}
                              />
                            </div>
                            <div className="max-h-48 overflow-y-auto p-1">
                              {openFilterUniqueValues
                                .filter((v) => !tempFilterSearch || v.toLowerCase().includes(tempFilterSearch.toLowerCase()))
                                .map((val) => (
                                  <label key={val} className="flex items-center gap-2 px-2 py-1 hover:bg-slate-50 rounded cursor-pointer text-xs">
                                    <input
                                      type="checkbox"
                                      checked={tempFilterValues.has(val)}
                                      onChange={(e) => {
                                        const next = new Set(tempFilterValues);
                                        if (e.target.checked) next.add(val);
                                        else next.delete(val);
                                        setTempFilterValues(next);
                                      }}
                                      className="rounded"
                                    />
                                    <span className="truncate">{val || '(empty)'}</span>
                                  </label>
                                ))}
                            </div>
                            <div className="flex gap-2 p-2 border-t border-slate-100">
                              <button
                                onClick={() => setTempFilterValues(new Set())}
                                className="flex-1 px-2 py-1 text-xs text-slate-600 border border-slate-300 rounded hover:bg-slate-50"
                              >
                                Clear
                              </button>
                              <button
                                onClick={() => {
                                  setColumnFilters((prev) => {
                                    const next = { ...prev };
                                    if (tempFilterValues.size === 0) delete next[key];
                                    else next[key] = { values: new Set(tempFilterValues) };
                                    return next;
                                  });
                                  setPinnedRowIds(new Set());
                                  setOpenFilterCol(null);
                                }}
                                className="flex-1 px-2 py-1 text-xs text-white bg-blue-600 rounded hover:bg-blue-700"
                              >
                                Apply
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        setResizing({ column: key, startX: e.clientX, startWidth: columnWidths[key] });
                      }}
                      className="absolute right-0 top-0 bottom-0 w-2 cursor-col-resize z-30"
                      style={{ touchAction: 'none' }}
                    >
                      <div className="absolute right-0 top-0 bottom-0 w-0.5 hover:w-1 hover:bg-blue-500" />
                    </div>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {filteredCustomers.length === 0 ? (
              <tr>
                <td colSpan={COLUMNS.length + 1} className="px-4 py-8 text-center text-slate-400 text-xs">
                  No customers found matching the filter criteria.
                </td>
              </tr>
            ) : (
              <>
                {virtualWindow.topPadding > 0 && (
                  <tr style={{ height: virtualWindow.topPadding }} aria-hidden="true">
                    <td colSpan={COLUMNS.length + 1} />
                  </tr>
                )}
                {filteredCustomers
                  .slice(virtualWindow.startIndex, virtualWindow.endIndex + 1)
                  .map((customer, sliceIdx) => {
                    const rowIndex = virtualWindow.startIndex + sliceIdx;
                    const isActiveRow = activeCell?.rowIndex === rowIndex;
                    const inRowRange =
                      normRange !== null && rowIndex >= normRange.minRow && rowIndex <= normRange.maxRow;
                    return (
                      <CustomerExcelRow
                        key={customer.id}
                        customer={customer}
                        rowIndex={rowIndex}
                        columns={COLUMNS}
                        columnWidths={columnWidths}
                        isRowChecked={selectedRows.has(customer.id)}
                        isActiveRow={isActiveRow}
                        activeColIndex={isActiveRow ? activeCell?.colIndex ?? null : null}
                        editingColIndex={editingCell?.rowIndex === rowIndex ? editingCell.colIndex : null}
                        editorSeedValue={editingCell?.rowIndex === rowIndex ? editorSeedValue : ''}
                        rangeMinCol={inRowRange ? normRange.minCol : null}
                        rangeMaxCol={inRowRange ? normRange.maxCol : null}
                        dirtyFieldsKey={getDirtyFieldsKey(customer.id)}
                        failedFieldsKey={getFailedFieldsKey(customer.id)}
                        isExpanded={expandedContactRows.has(customer.id)}
                        onToggleCheck={handleToggleCheck}
                        onCellMouseDown={handleCellMouseDown}
                        onCellMouseEnter={handleCellMouseEnter}
                        onCellDoubleClick={handleCellDoubleClick}
                        onCommitEdit={handleCommitEdit}
                        onCancelEdit={handleCancelEdit}
                        onToggleExpand={handleToggleExpand}
                        onAssignSales={handleAssignModalOpen}
                        onDeleteRow={handleDeleteRow}
                        onRestoreRow={handleRestoreCustomer}
                      />
                    );
                  })}
                {virtualWindow.bottomPadding > 0 && (
                  <tr style={{ height: virtualWindow.bottomPadding }} aria-hidden="true">
                    <td colSpan={COLUMNS.length + 1} />
                  </tr>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>

      {/* Compact Footer */}
      <div className="px-3 py-1 border-t border-slate-200 bg-slate-50/80 text-[10.5px] text-slate-600 flex items-center justify-between gap-2 flex-wrap">
        <span className="font-medium text-slate-700 tabular-nums">
          {filteredCustomers.length} customer(s)
          {filteredCustomers.length !== customers.length && ` (filtered from ${customers.length})`}
          {selectedRows.size > 0 && ` • ${selectedRows.size} selected`}
          {` • showing ${Math.max(0, virtualWindow.endIndex - virtualWindow.startIndex + 1)} rows`}
        </span>
        <span className="text-[10px] text-slate-400">
          Click &amp; type • Double-click/F2 edit • Tab/Arrows/Enter navigate • Cmd/Ctrl+C/X/V/Z/S • Frozen company column
        </span>
      </div>

      <Modal
        isOpen={bulkEmailModalOpen}
        onClose={() => { setBulkEmailModalOpen(false); setSelectedRows(new Set()); }}
        title="Bulk Email"
        size="xl"
        noPadding
      >
        <BulkEmailComposer
          selectedCustomers={Array.from(selectedRows)
            .map((id) => customers.find((c) => c.id === id))
            .filter((c): c is CustomerExcelRecord => !!c && !!c.email)
            .map((c) => ({ id: c.id, company_name: c.company_name, email: c.email!, contact_person: c.contact_person }))}
          onClose={() => { setBulkEmailModalOpen(false); setSelectedRows(new Set()); }}
          onComplete={() => { setBulkEmailModalOpen(false); setSelectedRows(new Set()); }}
        />
      </Modal>

      {assignModal && (
        <div className="fixed inset-0 bg-black bg-opacity-40 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl p-6 max-w-sm w-full">
            <h3 className="text-base font-semibold text-gray-900 mb-1">Assign Salesperson</h3>
            <p className="text-sm text-gray-500 mb-4">{assignModal.contactName}</p>
            <select
              name="sales_member"
              aria-label="Sales Member"
              value={selectedSalesMember}
              onChange={(e) => setSelectedSalesMember(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg mb-4"
            >
              <option value="">Select salesperson...</option>
              {salesMembers.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
            <div className="flex gap-3 justify-end">
              <button onClick={() => setAssignModal(null)} className="px-4 py-2 text-sm border border-gray-300 rounded-lg hover:bg-gray-50">
                Cancel
              </button>
              <button
                onClick={handleAssignSalesMember}
                disabled={!selectedSalesMember}
                className="px-4 py-2 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50"
              >
                Assign
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteConflictModal && (
        <div className="fixed inset-0 z-50 overflow-hidden bg-black/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg p-6 border border-slate-200">
            <div className="flex items-center gap-2.5 pb-3 border-b border-slate-100 mb-4 text-amber-600">
              <ShieldAlert className="w-5 h-5 shrink-0" />
              <h3 className="text-base font-bold text-slate-900">Cannot Delete Customer with Historical Records</h3>
            </div>
            <div className="max-h-56 overflow-y-auto space-y-2 mb-4 p-3 bg-amber-50/60 rounded-lg border border-amber-200/80 text-xs">
              {deleteConflictModal.mustArchive.map((item) => (
                <div key={item.id} className="bg-white p-2.5 rounded border border-amber-200">
                  <div className="font-bold text-slate-900">{item.company_name}</div>
                  <ul className="list-disc list-inside text-amber-800 text-[11px] mt-1 space-y-0.5">
                    {item.report.summaryList.map((s, idx) => (
                      <li key={idx}>{s}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteConflictModal(null)}
                className="px-3.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleArchiveConflictConfirm}
                className="px-4 py-1.5 text-xs font-bold bg-amber-600 hover:bg-amber-700 text-white rounded-lg flex items-center gap-1.5 disabled:opacity-50"
              >
                <Archive className="w-3.5 h-3.5" />
                {deleting ? 'Archiving...' : `Archive ${deleteConflictModal.mustArchive.length} Customer(s)`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
