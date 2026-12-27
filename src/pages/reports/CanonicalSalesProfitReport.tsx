import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart2,
  Calendar,
  ChevronDown,
  ChevronRight,
  Download,
  HelpCircle,
  Info,
  Layers,
  Maximize2,
  Package,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
  Truck,
  X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { useFinance } from '../../contexts/FinanceContext';
import { formatCurrency, formatNumber } from '../../utils/currency';
import { ExportSalesProfitModal } from '../../components/ExportSalesProfitModal';
import { useErpSyncListener } from '../../utils/erpSyncBus';
import { SalesProfitAsyncGuard } from '../../utils/salesProfitReportAsyncState';
import {
  resolveAuthoritativeInvoiceItemCOGS,
  adaptProfitabilitySummaryResponse,
  adaptProductBatchesResponse,
  adaptBatchOrdersResponse,
  summarizeQuantitiesByUnit,
  computeGl5100CutoffBridge,
  fetchPostCutoffGl5100Corrections,
  type PostCutoffGl5100Line,
} from '../../services/salesProfitabilityEngine';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CompanyProfitabilitySummary {
  gross_sales: number;
  sales_returns?: number;
  net_sales?: number;
  product_cost: number;
  return_cogs?: number;
  net_product_cost?: number;
  sales_expenses: number;
  unallocated_sales_expenses: number;
  gross_profit: number;
  profit_after_sales_expenses: number;
  profit_margin_pct: number;
  total_qty_sold: number;
  order_count: number;
  product_count: number;
  has_unreported_cost?: boolean;
  unresolved_return_cogs_count?: number;
  return_cogs_allocation_mismatch_count?: number;
  credit_note_item_subtotal_mismatch_count?: number;
  has_unresolved_return_cogs?: boolean;
  has_credit_note_item_subtotal_mismatch?: boolean;
  profitability_certified?: boolean;
  certification_status?: string;
  current_period_landed_cost_reclass?: number;
  unallocated_landed_cost_reclass?: number;
  has_unallocated_landed_cost_reclass?: boolean;
  has_detail_rollup_mismatch?: boolean;
  reconciled_product_cogs?: number;
  gl_5100_cogs?: number;
  gl_cogs_variance?: number;
  has_gl_cogs_mismatch?: boolean;
  inventory_gl_1130?: number;
  inventory_supported_valuation?: number;
  inventory_1130_variance?: number;
  has_inventory_1130_mismatch?: boolean;
  cancelled_invoices?: {
    count: number;
    total_amount: number;
    subtotal: number;
    total_qty: number;
  };
}

export interface ProductProfitabilityRow {
  product_id: string;
  product_name: string;
  product_code: string;
  product_unit: string;
  current_stock: number;
  reserved_stock?: number;
  available_stock?: number;
  sold_qty: number;
  gross_sales: number;
  product_cost: number | null;
  sales_expense: number;
  gross_profit: number | null;
  profit_after_sales_expense: number | null;
  avg_landed_cost: number | null;
  avg_selling_price: number;
  sales_expense_per_unit: number;
  net_selling_price_per_unit: number;
  profit_per_unit: number | null;
  profit_margin_pct: number | null;
  costed_lines: number;
  total_lines: number;
  has_unreported_cost: boolean;
}

export interface MonthlyProfitabilityRow {
  month_label: string;
  month_start: string;
  gross_sales: number;
  sales_returns?: number;
  net_sales?: number;
  product_cost: number;
  sales_expenses: number;
  gross_profit: number;
  profit_after_sales_expenses: number;
  profit_margin_pct: number;
  total_qty_sold: number;
  order_count: number;
}

export interface ProfitabilitySummaryResponse {
  company: CompanyProfitabilitySummary;
  products: ProductProfitabilityRow[];
  monthly: MonthlyProfitabilityRow[];
}

export interface BatchProfitabilityRow {
  batch_id: string | null;
  batch_number: string;
  current_stock: number;
  sold_qty: number;
  cost_per_unit: number | null;
  gross_sales: number;
  product_cost: number | null;
  sales_expense: number;
  gross_profit: number | null;
  profit_after_sales_expense: number | null;
  avg_selling_price: number;
  sales_expense_per_unit: number;
  net_selling_price_per_unit: number;
  profit_per_unit: number | null;
  profit_margin_pct: number | null;
  is_imported: boolean;
  return_qty?: number;
  return_revenue?: number;
  return_cogs?: number | null;
  return_details?: Array<{
    credit_note_item_id: string;
    credit_note_number: string;
    credit_note_date: string;
    credit_note_type: string;
    quantity: number;
    return_qty: number;
    return_revenue: number;
    return_cogs: number | null;
    has_unresolved_cogs: boolean;
  }>;
  cost_breakdown: {
    is_imported: boolean;
    import_price: number | null;
    import_price_usd: number | null;
    exchange_rate: number | null;
    duty_charges: number | null;
    freight_charges: number | null;
    other_charges: number | null;
    landed_cost_per_unit: number | null;
    local_cost_per_unit: number | null;
  };
}

export interface OrderSaleRow {
  line_id: string;
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  customer_id: string;
  customer_name: string;
  sales_order_id: string | null;
  so_number: string | null;
  dc_id: string | null;
  dc_number: string | null;
  quantity: number;
  selling_price: number;
  gross_sales: number;
  unit_cost: number | null;
  line_cost: number | null;
  line_sales_expense: number;
  net_selling_realization: number;
  gross_profit: number | null;
  profit: number | null;
  profit_margin_pct: number | null;
  expenses: Array<{
    id: string;
    voucher_number: string;
    category: string;
    total_amount: number;
    description: string;
    expense_date: string;
  }>;
}

// ─── Helpers & Tooltips ──────────────────────────────────────────────────────

function TooltipHeader({ title, tooltip }: { title: string; tooltip: string }) {
  return (
    <span className="inline-flex items-center gap-1 group relative cursor-help">
      <span>{title}</span>
      <HelpCircle className="w-3.5 h-3.5 text-gray-400 group-hover:text-blue-600 transition-colors" />
      <span className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-50 w-52 p-2 bg-gray-900 text-white text-[11px] rounded shadow-lg font-normal leading-tight text-center pointer-events-none">
        {tooltip}
        <span className="absolute top-full left-1/2 -translate-x-1/2 -mt-1 border-4 border-transparent border-t-gray-900" />
      </span>
    </span>
  );
}

function MarginBadge({ pct }: { pct: number | null }) {
  if (pct == null) {
    return <span className="text-xs text-amber-700 font-medium">Cost unavailable</span>;
  }
  // Safety guard: margin > 100% indicates anomalous negative COGS on positive sales
  if (pct > 100) {
    return <span className="text-xs text-amber-700 font-medium">Cost anomaly</span>;
  }
  const isGood = pct >= 15;
  const isPositive = pct >= 0;
  const badgeCls = isGood
    ? 'bg-green-100 text-green-800'
    : isPositive
    ? 'bg-emerald-50 text-emerald-700'
    : 'bg-red-100 text-red-700';

  const Icon = isPositive ? TrendingUp : TrendingDown;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-semibold ${badgeCls}`}>
      <Icon className="w-3 h-3" />
      {formatNumber(pct, 1)}%
    </span>
  );
}

// ─── Date Presets ────────────────────────────────────────────────────────────

function getDatePreset(preset: string): { start: string; end: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();

  const toYMD = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  switch (preset) {
    case 'today':
      return { start: toYMD(now), end: toYMD(now) };
    case 'this_month': {
      const start = new Date(year, month, 1);
      const end = new Date(year, month + 1, 0);
      return { start: toYMD(start), end: toYMD(end) };
    }
    case 'last_month': {
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0);
      return { start: toYMD(start), end: toYMD(end) };
    }
    case 'this_quarter': {
      const qStartMonth = Math.floor(month / 3) * 3;
      const start = new Date(year, qStartMonth, 1);
      const end = new Date(year, qStartMonth + 3, 0);
      return { start: toYMD(start), end: toYMD(end) };
    }
    case 'this_year': {
      const start = new Date(year, 0, 1);
      const end = new Date(year, 11, 31);
      return { start: toYMD(start), end: toYMD(end) };
    }
    case 'last_year': {
      const start = new Date(year - 1, 0, 1);
      const end = new Date(year - 1, 11, 31);
      return { start: toYMD(start), end: toYMD(end) };
    }
    case 'all_time':
    default:
      return { start: '2025-01-01', end: toYMD(now) };
  }
}

// ─── Main Component ──────────────────────────────────────────────────────────

export function CanonicalSalesProfitReport({ embeddedInReports = false }: { embeddedInReports?: boolean } = {}) {
  const { dateRange: financeDateRange, setDateRange: setFinanceDateRange } = useFinance();
  const [datePreset, setDatePreset] = useState<string>('custom');
  const [startDate, setStartDate] = useState<string>(financeDateRange?.startDate || '2026-01-01');
  const [endDate, setEndDate] = useState<string>(financeDateRange?.endDate || '2026-12-31');
  const [showReportNotes, setShowReportNotes] = useState(false);
  const [showReconciliation, setShowReconciliation] = useState(false);

  useEffect(() => {
    if (financeDateRange?.startDate && financeDateRange?.endDate) {
      setStartDate(financeDateRange.startDate);
      setEndDate(financeDateRange.endDate);
    }
  }, [financeDateRange?.startDate, financeDateRange?.endDate]);

  const [data, setData] = useState<ProfitabilitySummaryResponse | null>(null);
  const [postCutoffGl5100, setPostCutoffGl5100] = useState<PostCutoffGl5100Line[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [customerFilter, setCustomerFilter] = useState<string>('all');
  const [customerOptions, setCustomerOptions] = useState<Array<{ id: string; company_name: string }>>([]);

  // Inline drilldown states
  const [expandedProductIds, setExpandedProductIds] = useState<Set<string>>(new Set());
  const [expandedBatchIds, setExpandedBatchIds] = useState<Set<string>>(new Set());
  const [batchesCache, setBatchesCache] = useState<Record<string, BatchProfitabilityRow[]>>({});
  const [ordersCache, setOrdersCache] = useState<Record<string, OrderSaleRow[]>>({});
  const [loadingBatchesMap, setLoadingBatchesMap] = useState<Record<string, boolean>>({});
  const [loadingOrdersMap, setLoadingOrdersMap] = useState<Record<string, boolean>>({});

  // Centered In-screen Pop-up Modal states
  const [selectedProduct, setSelectedProduct] = useState<ProductProfitabilityRow | null>(null);
  const [modalProductBatches, setModalProductBatches] = useState<BatchProfitabilityRow[]>([]);
  const [loadingModalBatches, setLoadingModalBatches] = useState(false);
  const [modalExpandedBatchId, setModalExpandedBatchId] = useState<string | null>(null);

  // Excel Export Modal state
  const [showExportModal, setShowExportModal] = useState(false);

  // Stale-response & duplicate-request protection
  const asyncGuardRef = useRef<SalesProfitAsyncGuard | null>(null);
  if (!asyncGuardRef.current) {
    asyncGuardRef.current = new SalesProfitAsyncGuard(startDate, endDate);
  }
  const batchesCacheRef = useRef<Record<string, BatchProfitabilityRow[]>>({});
  const ordersCacheRef = useRef<Record<string, OrderSaleRow[]>>({});
  const inFlightBatchesRef = useRef<Map<string, Promise<BatchProfitabilityRow[]>>>(new Map());
  const inFlightOrdersRef = useRef<Map<string, Promise<OrderSaleRow[]>>>(new Map());

  // Load summary data
  const loadSummary = useCallback(async () => {
    const guard = asyncGuardRef.current!;
    const { reqId, periodKey } = guard.beginSummary(startDate, endDate);
    setLoading(true);
    setError(null);
    try {
      const [{ data: res, error: rpcErr }, { data: stockData, error: stockErr }, { data: custData }, postCutoffLines] = await Promise.all([
        supabase.rpc('get_sales_profitability_summary', {
          p_start_date: startDate,
          p_end_date: endDate,
        }),
        supabase
          .from('inventory_v1_stock_summary')
          .select('product_id, total_current_stock, reserved_stock, available_quantity'),
        supabase
          .from('customers')
          .select('id, company_name')
          .order('company_name'),
        fetchPostCutoffGl5100Corrections(startDate, endDate),
      ]);

      if (!guard.isSummaryCurrent(reqId, periodKey)) {
        return;
      }

      if (rpcErr) throw rpcErr;
      if (stockErr) console.warn('Could not load inventory_v1_stock_summary:', stockErr);
      if (Array.isArray(custData)) {
        setCustomerOptions(custData);
      }

      const stockMap = new Map<string, { current: number; reserved: number; available: number }>();
      (stockData || []).forEach((row: any) => {
        stockMap.set(row.product_id, {
          current: Number(row.total_current_stock ?? 0),
          reserved: Number(row.reserved_stock ?? 0),
          available: Number(row.available_quantity ?? 0),
        });
      });

      const adapted = adaptProfitabilitySummaryResponse(res, stockMap);
      if (!guard.isSummaryCurrent(reqId, periodKey)) {
        return;
      }
      setData(adapted as ProfitabilitySummaryResponse);
      setPostCutoffGl5100(postCutoffLines);
    } catch (err: any) {
      if (guard.isSummaryCurrent(reqId, periodKey)) {
        console.error('Error loading sales profitability summary:', err);
        setError(err.message || 'Failed to load profitability summary');
      }
    } finally {
      if (guard.summaryReqId === reqId) {
        setLoading(false);
      }
    }
  }, [startDate, endDate]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const invalidateDetailCaches = useCallback((nextStart?: string, nextEnd?: string) => {
    asyncGuardRef.current?.invalidateCaches(nextStart, nextEnd);
    batchesCacheRef.current = {};
    ordersCacheRef.current = {};
    inFlightBatchesRef.current.clear();
    inFlightOrdersRef.current.clear();
    setBatchesCache({});
    setOrdersCache({});
    setLoadingBatchesMap({});
    setLoadingOrdersMap({});
    setSelectedProduct(null);
    setModalProductBatches([]);
    setLoadingModalBatches(false);
  }, []);

  useErpSyncListener(
    ['sales_orders', 'sales_invoices', 'credit_notes', 'delivery_challans', 'inventory', 'purchases', 'expenses', 'petty_cash', 'material_returns'],
    () => {
      invalidateDetailCaches();
      void loadSummary();
    }
  );

  // Reset caches on date range change
  useEffect(() => {
    invalidateDetailCaches(startDate, endDate);
    setExpandedProductIds(new Set());
    setExpandedBatchIds(new Set());
  }, [startDate, endDate, invalidateDetailCaches]);

  // Handle preset change
  const handlePresetChange = (preset: string) => {
    setDatePreset(preset);
    if (preset !== 'custom') {
      const { start, end } = getDatePreset(preset);
      setStartDate(start);
      setEndDate(end);
      setFinanceDateRange({ startDate: start, endDate: end });
    }
  };

  const fetchProductBatches = useCallback(async (productId: string) => {
    const guard = asyncGuardRef.current!;
    const reqPeriod = `${startDate}::${endDate}`;
    if (batchesCacheRef.current[productId] && guard.activePeriodKey === reqPeriod) {
      return batchesCacheRef.current[productId];
    }
    const flightKey = `${reqPeriod}::${guard.cacheGen}::${productId}`;
    const existing = inFlightBatchesRef.current.get(flightKey);
    if (existing) return existing;

    const token = guard.beginKeyOp('batch', productId);
    const promise = (async () => {
      setLoadingBatchesMap(prev => ({ ...prev, [productId]: true }));
      try {
        const { data: res, error: rpcErr } = await supabase.rpc('get_sales_profitability_product_batches', {
          p_product_id: productId,
          p_start_date: startDate,
          p_end_date: endDate,
        });
        if (rpcErr) throw rpcErr;
        const bList = adaptProductBatchesResponse(res, productId) as BatchProfitabilityRow[];
        if (guard.isKeyCacheCurrent(token)) {
          batchesCacheRef.current[productId] = bList;
          setBatchesCache(prev => ({ ...prev, [productId]: bList }));
        }
        return bList;
      } catch (err: any) {
        if (guard.isKeyCacheCurrent(token)) {
          console.error('Error loading product batches:', err);
          setError(err?.message || 'Failed to load product batch breakdown');
        }
        throw err;
      } finally {
        inFlightBatchesRef.current.delete(flightKey);
        if (guard.isKeyLoadingOwner(token)) {
          setLoadingBatchesMap(prev => ({ ...prev, [productId]: false }));
        }
      }
    })();

    inFlightBatchesRef.current.set(flightKey, promise);
    return promise;
  }, [startDate, endDate]);

  const fetchBatchOrders = useCallback(async (batchId: string) => {
    if (!batchId) return [];
    const guard = asyncGuardRef.current!;
    const reqPeriod = `${startDate}::${endDate}`;
    if (ordersCacheRef.current[batchId] && guard.activePeriodKey === reqPeriod) {
      return ordersCacheRef.current[batchId];
    }
    const flightKey = `${reqPeriod}::${guard.cacheGen}::${batchId}`;
    const existing = inFlightOrdersRef.current.get(flightKey);
    if (existing) return existing;

    const token = guard.beginKeyOp('order', batchId);
    const promise = (async () => {
      setLoadingOrdersMap(prev => ({ ...prev, [batchId]: true }));
      try {
        const { data: res, error: rpcErr } = await supabase.rpc('get_sales_profitability_batch_orders', {
          p_batch_id: batchId,
          p_start_date: startDate,
          p_end_date: endDate,
        });
        if (rpcErr) throw rpcErr;
        const rawOrders = adaptBatchOrdersResponse(res, batchId) as any[];

        // Fetch layer metadata strictly for display (never overrides canonical RPC line_cost)
        const lineIds = rawOrders.map(o => o.line_id).filter(Boolean);
        const siiMap = new Map<string, any>();
        if (lineIds.length > 0) {
          const { data: siiRows, error: siiErr } = await supabase
            .from('sales_invoice_items')
            .select('id, cogs_layer_allocations')
            .in('id', lineIds);
          if (siiErr) throw siiErr;
          (siiRows || []).forEach((row: any) => siiMap.set(row.id, row));
        }

        const oList: OrderSaleRow[] = rawOrders.map(ord => {
          const sii = siiMap.get(ord.line_id);
          const grossSales = Number(ord.gross_sales ?? ((Number(ord.quantity) || 0) * (Number(ord.selling_price) || 0)));
          const costResolution = resolveAuthoritativeInvoiceItemCOGS(ord, sii);
          const lineCost = costResolution.lineCost;
          const unitCost = costResolution.unitCost;
          const salesExp = Number(ord.line_sales_expense ?? ord.sales_expense ?? 0);
          const netRealization = Math.round((grossSales - salesExp) * 100) / 100;
          const grossProfit = lineCost != null ? Math.round((grossSales - lineCost) * 100) / 100 : null;
          const netProfit = grossProfit != null ? Math.round((grossProfit - salesExp) * 100) / 100 : null;
          const marginPct = (grossSales > 0 && netProfit != null) ? (netProfit / grossSales) * 100 : null;

          return {
            line_id: ord.line_id,
            invoice_id: ord.invoice_id,
            invoice_number: ord.invoice_number,
            invoice_date: ord.invoice_date,
            customer_id: ord.customer_id,
            customer_name: ord.customer_name || 'Unknown Customer',
            sales_order_id: ord.sales_order_id || null,
            so_number: ord.so_number || null,
            dc_id: ord.dc_id || null,
            dc_number: ord.dc_number || null,
            quantity: Number(ord.quantity || 0),
            selling_price: Number(ord.selling_price || 0),
            gross_sales: grossSales,
            unit_cost: unitCost,
            line_cost: lineCost,
            line_sales_expense: salesExp,
            net_selling_realization: netRealization,
            gross_profit: grossProfit,
            profit: netProfit,
            profit_margin_pct: marginPct != null ? Math.round(marginPct * 100) / 100 : null,
            layer_allocations: costResolution.allocations,
            expenses: Array.isArray(ord.expenses) ? ord.expenses : [],
          };
        });

        if (guard.isKeyCacheCurrent(token)) {
          ordersCacheRef.current[batchId] = oList;
          setOrdersCache(prev => ({ ...prev, [batchId]: oList }));
        }
        return oList;
      } catch (err: any) {
        if (guard.isKeyCacheCurrent(token)) {
          console.error('Error loading batch orders:', err);
          setError(err?.message || 'Failed to load batch invoice order details');
        }
        throw err;
      } finally {
        inFlightOrdersRef.current.delete(flightKey);
        if (guard.isKeyLoadingOwner(token)) {
          setLoadingOrdersMap(prev => ({ ...prev, [batchId]: false }));
        }
      }
    })();

    inFlightOrdersRef.current.set(flightKey, promise);
    return promise;
  }, [startDate, endDate]);

  const toggleProductExpand = useCallback((productId: string) => {
    setExpandedProductIds(prev => {
      const next = new Set(prev);
      if (next.has(productId)) {
        next.delete(productId);
      } else {
        next.add(productId);
        void fetchProductBatches(productId)
          .then((batches) => {
            batches.forEach((b) => {
              if (b.batch_id) {
                void fetchBatchOrders(b.batch_id).catch((err) => {
                  console.error('Error loading expanded batch orders:', err);
                });
              }
            });
          })
          .catch((err) => {
            console.error('Error expanding product batches:', err);
          });
      }
      return next;
    });
  }, [fetchProductBatches, fetchBatchOrders]);

  const toggleBatchExpand = useCallback((batchId: string) => {
    setExpandedBatchIds(prev => {
      const next = new Set(prev);
      if (next.has(batchId)) {
        next.delete(batchId);
      } else {
        next.add(batchId);
        void fetchBatchOrders(batchId).catch((err) => {
          console.error('Error expanding batch orders:', err);
        });
      }
      return next;
    });
  }, [fetchBatchOrders]);

  // Open Product Drilldown Modal
  const handleOpenProduct = async (prod: ProductProfitabilityRow) => {
    const guard = asyncGuardRef.current!;
    const modalToken = guard.beginModal(prod.product_id);
    setSelectedProduct(prod);
    setModalExpandedBatchId(null);
    setModalProductBatches([]);
    setLoadingModalBatches(true);
    try {
      const bList = await fetchProductBatches(prod.product_id);
      if (guard.isModalCurrent(modalToken)) {
        setModalProductBatches(bList);
      }
    } catch (err: any) {
      if (guard.isModalCurrent(modalToken)) {
        console.error('Error loading product batches:', err);
      }
    } finally {
      if (guard.modalReqId === modalToken.reqId) {
        setLoadingModalBatches(false);
      }
    }
  };

  const closeProductModal = useCallback(() => {
    asyncGuardRef.current?.closeModal();
    setSelectedProduct(null);
    setModalProductBatches([]);
    setLoadingModalBatches(false);
  }, []);

  const toggleModalBatchExpand = async (batchKey: string, batchId: string | null) => {
    if (modalExpandedBatchId === batchKey) {
      setModalExpandedBatchId(null);
    } else {
      setModalExpandedBatchId(batchKey);
      if (batchId) {
        void fetchBatchOrders(batchId).catch((err) => {
          console.error('Error loading modal batch orders:', err);
        });
      }
    }
  };

  const filteredProducts = useMemo(() => {
    if (!data?.products) return [];
    if (!search.trim()) return data.products;
    const q = search.toLowerCase();
    return data.products.filter(
      p => p.product_name.toLowerCase().includes(q) || p.product_code.toLowerCase().includes(q)
    );
  }, [data?.products, search]);

  const company = data?.company;
  const unitTotals = useMemo(
    () => summarizeQuantitiesByUnit((data?.products || []).map((p) => ({ unit: p.product_unit, quantity: p.sold_qty }))),
    [data?.products]
  );
  const unitTotalsLabel = unitTotals.length > 0
    ? unitTotals.map((u) => `${formatNumber(u.quantity, 0)} ${u.unit}`).join(' · ')
    : '0 units';

  return (
    <div className="space-y-2.5 min-w-0">
      {/* ─── Compact Header & Actions (Date controls hidden when embedded in Reports.tsx) ─── */}
      {embeddedInReports ? (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-white border border-gray-200 rounded-xl px-3.5 py-2 shadow-sm">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-xs font-semibold text-gray-800">
              Product-level sales margin (ex-PPN, net of credit notes)
            </span>
            {company?.certification_status && (
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase ${
                  company.profitability_certified
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-amber-100 text-amber-800'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${company.profitability_certified ? 'bg-emerald-600' : 'bg-amber-600'}`} />
                {company.certification_status}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowExportModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-300 rounded-lg hover:bg-emerald-100 shadow-sm transition"
              title="Export Sales Profitability Report to Excel"
            >
              <Download className="w-3.5 h-3.5 text-emerald-700" />
              Export to Excel
            </button>
            <button
              onClick={loadSummary}
              disabled={loading}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 shadow-sm transition disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>
      ) : (
      <div className="bg-white border border-gray-200 rounded-xl px-4 py-2.5 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div>
            <h1 className="text-base font-bold text-gray-900 tracking-tight leading-none whitespace-nowrap">
              Sales Profitability
            </h1>
            <p className="text-[11px] text-gray-500 mt-0.5">
              Product-level sales margin (ex-PPN, net of credit notes) &bull; Separate from Full-Company GL P&amp;L
            </p>
          </div>

          {/* Date Presets */}
          <div className="inline-flex rounded-lg bg-gray-100 p-0.5 text-xs font-medium text-gray-600">
            {[
              { id: 'this_month', label: 'This Month' },
              { id: 'last_month', label: 'Last Month' },
              { id: 'this_quarter', label: 'Quarter' },
              { id: 'this_year', label: 'Year (2026)' },
              { id: 'last_year', label: '2025' },
              { id: 'all_time', label: 'All Time' },
              { id: 'custom', label: 'Custom' },
            ].map(p => (
              <button
                key={p.id}
                onClick={() => handlePresetChange(p.id)}
                className={`px-2.5 py-1 rounded-md transition text-[11px] ${
                  datePreset === p.id ? 'bg-white text-gray-900 shadow-sm font-semibold' : 'hover:text-gray-900'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {/* Date Picker */}
          <div className="flex items-center gap-1.5 text-xs bg-gray-50 border border-gray-200 px-2 py-1 rounded-md">
            <Calendar className="w-3.5 h-3.5 text-gray-400" />
            <input name="start_date" aria-label="Start Date"
              type="date"
              value={startDate}
              onChange={e => {
                const nextStart = e.target.value;
                setStartDate(nextStart);
                setDatePreset('custom');
                if (nextStart && endDate) setFinanceDateRange({ startDate: nextStart, endDate });
              }}
              className="bg-transparent border-0 p-0 text-xs text-gray-700 w-24 focus:ring-0"
            />
            <span className="text-gray-400 text-[10px]">—</span>
            <input name="end_date" aria-label="End Date"
              type="date"
              value={endDate}
              onChange={e => {
                const nextEnd = e.target.value;
                setEndDate(nextEnd);
                setDatePreset('custom');
                if (startDate && nextEnd) setFinanceDateRange({ startDate, endDate: nextEnd });
              }}
              className="bg-transparent border-0 p-0 text-xs text-gray-700 w-24 focus:ring-0"
            />
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-2 self-end md:self-auto">
          <button
            onClick={() => setShowExportModal(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-300 rounded-lg hover:bg-emerald-100 shadow-sm transition"
            title="Export Sales Profitability Report to Excel"
          >
            <Download className="w-3.5 h-3.5 text-emerald-700" />
            Export to Excel
          </button>
          <button
            onClick={loadSummary}
            disabled={loading}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 shadow-sm transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>
      )}

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-red-800 text-xs flex items-center justify-between gap-2">
          <div>
            <p className="font-semibold">Failed to load profitability data</p>
            <p className="mt-0.5">{error}</p>
          </div>
          <button
            type="button"
            onClick={loadSummary}
            className="px-2.5 py-1 bg-red-100 hover:bg-red-200 text-red-900 rounded font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* ─── Compact Reconciliation Status Line + 6-Card KPI Grid + Expandable Notes & Reconciliation ─── */}
      {company && (() => {
        const bridge = computeGl5100CutoffBridge(company, postCutoffGl5100);
        const hasReturns = Boolean(company.sales_returns && company.sales_returns > 0);
        const hasCancelled = Boolean(company.cancelled_invoices && company.cancelled_invoices.count > 0);
        const netSalesVal = company.net_sales ?? (company.gross_sales - (company.sales_returns || 0));
        const netCogsVal = company.reconciled_product_cogs ?? company.net_product_cost ?? (company.product_cost - (company.return_cogs || 0));

        return (
          <div className="space-y-2">
            {/* Slim single-line status (only highlighted red if truly unresolved) */}
            {!company.profitability_certified && (
              <div className="rounded-lg px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2 border bg-red-50 border-red-200 text-red-900">
                <div className="flex items-center gap-2 font-medium">
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-red-600 text-white">
                    {company.certification_status}
                  </span>
                  <span>Unresolved COGS or reconciliation diagnostics detected.</span>
                </div>
                <div className="text-[11px] font-mono flex flex-wrap gap-3">
                  {company.has_unreported_cost && <span>Unresolved Sales Cost</span>}
                  {(company.unresolved_return_cogs_count || 0) > 0 && (
                    <span>Unresolved Return COGS: {company.unresolved_return_cogs_count}</span>
                  )}
                  {company.has_gl_cogs_mismatch && (
                    <span>GL 5100 Var: {formatCurrency(bridge.rawVariance)}</span>
                  )}
                  {company.has_inventory_1130_mismatch && (
                    <span>Inv 1130 Var: {formatCurrency(bridge.inventory1130RoundingResidual)}</span>
                  )}
                  {company.has_unallocated_landed_cost_reclass && (
                    <span>Unresolved Source-Journal Exposure (not allocated to period COGS): {formatCurrency(company.unallocated_landed_cost_reclass ?? 0)}</span>
                  )}
                  {Math.abs(company.current_period_landed_cost_reclass || 0) > 0.01 && (
                    <span>Posting-Period GL 5100 Reclass: {formatCurrency(company.current_period_landed_cost_reclass ?? 0)}</span>
                  )}
                  {company.has_detail_rollup_mismatch && (
                    <span>Company/Detail Rollup Mismatch</span>
                  )}
                </div>
              </div>
            )}

            {/* ─── 6-Card Executive KPI Grid (2 cols mobile, 4 cols tablet/laptop, 6 cols wide desktop) ─── */}
            <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-2.5">
              {/* 1. Net Sales */}
              <div className="bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 shadow-sm min-w-0">
                <p className="text-[11px] text-gray-500 font-medium flex items-center justify-between gap-1">
                  <span>Net Sales</span>
                  <span className="text-[10px] text-gray-400 tabular-nums">{company.order_count || 0} inv</span>
                </p>
                <p className="text-sm sm:text-base font-bold text-gray-900 mt-0.5 tabular-nums truncate">
                  {formatCurrency(netSalesVal)}
                </p>
                <p className="text-[10px] text-gray-500 mt-0.5 truncate tabular-nums">
                  Gross: {formatCurrency(company.gross_sales || 0)}
                </p>
              </div>

              {/* 2. Net Product COGS (clearly distinguished from Original Product COGS) */}
              <div className="bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 shadow-sm min-w-0">
                <p className="text-[11px] text-gray-500 font-medium flex items-center justify-between gap-1">
                  <span>Net Product COGS</span>
                  <span className="text-[10px] text-gray-400">GL 5100</span>
                </p>
                <p className="text-sm sm:text-base font-bold text-gray-900 mt-0.5 tabular-nums truncate">
                  {formatCurrency(netCogsVal)}
                </p>
                <p className="text-[10px] text-gray-500 mt-0.5 truncate tabular-nums">
                  Orig COGS: {formatCurrency(company.product_cost || 0)}
                </p>
              </div>

              {/* 3. Gross Profit */}
              <div className="bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 shadow-sm min-w-0">
                <p className="text-[11px] text-gray-500 font-medium">Gross Profit</p>
                <p className={`text-sm sm:text-base font-bold mt-0.5 tabular-nums truncate ${(company.gross_profit || 0) >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                  {formatCurrency(company.gross_profit || 0)}
                </p>
                <p className="text-[10px] text-gray-500 mt-0.5 truncate">
                  Ex-PPN, net of returns
                </p>
              </div>

              {/* 4. Sales Expenses */}
              <div className="bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 shadow-sm min-w-0">
                <p className="text-[11px] text-gray-500 font-medium">Sales Expenses</p>
                <p className="text-sm sm:text-base font-bold text-amber-700 mt-0.5 tabular-nums truncate">
                  {formatCurrency(company.sales_expenses || 0)}
                </p>
                <p className="text-[10px] text-gray-500 mt-0.5 truncate tabular-nums">
                  Unalloc: {formatCurrency(company.unallocated_sales_expenses || 0)}
                </p>
              </div>

              {/* 5. Profit After Expenses */}
              <div className="bg-emerald-50/70 border border-emerald-300 rounded-xl px-3.5 py-2.5 shadow-sm min-w-0">
                <p className="text-[11px] font-semibold text-emerald-900">Profit After Expenses</p>
                <p className={`text-sm sm:text-base font-extrabold mt-0.5 tabular-nums ${(company.profit_after_sales_expenses || 0) >= 0 ? 'text-emerald-800' : 'text-red-600'} truncate`}>
                  {formatCurrency(company.profit_after_sales_expenses || 0)}
                </p>
                <p className="text-[10px] text-emerald-800/80 mt-0.5 truncate">
                  After all sales expenses
                </p>
              </div>

              {/* 6. Profit Margin */}
              <div className="bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 shadow-sm flex items-center justify-between gap-2 min-w-0">
                <div className="min-w-0">
                  <p className="text-[11px] text-gray-500 font-medium">Profit Margin</p>
                  <p className="text-[10px] text-gray-500 mt-0.5 truncate" title={unitTotalsLabel}>
                    {unitTotalsLabel}
                  </p>
                </div>
                <MarginBadge pct={company.profit_margin_pct ?? null} />
              </div>
            </div>

            {/* ─── Compact Expandable Sections: Report Notes & Accounting Reconciliation ─── */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
              {(hasReturns || hasCancelled) && (
                <div className="bg-white border border-gray-200 rounded-xl overflow-hidden shadow-xs">
                  <button
                    type="button"
                    onClick={() => setShowReportNotes(v => !v)}
                    className="w-full px-3.5 py-2 flex items-center justify-between text-xs font-semibold text-gray-700 hover:bg-gray-50 transition-colors"
                  >
                    <span className="flex items-center gap-1.5">
                      {showReportNotes ? <ChevronDown className="w-3.5 h-3.5 text-gray-500" /> : <ChevronRight className="w-3.5 h-3.5 text-gray-500" />}
                      <span>Report Notes</span>
                      <span className="text-[11px] font-normal text-gray-500">
                        ({[hasReturns ? 'Sales Returns' : null, hasCancelled ? 'Excluded Cancelled' : null].filter(Boolean).join(' · ')})
                      </span>
                    </span>
                    <span className="text-[11px] font-mono text-gray-500">
                      {showReportNotes ? 'Hide' : 'Details'}
                    </span>
                  </button>
                  {showReportNotes && (
                    <div className="px-3.5 py-2.5 border-t border-gray-100 bg-gray-50/50 text-xs space-y-2">
                      {hasReturns && (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-gray-700">
                            <strong>Sales Returns Deducted:</strong> {formatCurrency(company.sales_returns || 0)}
                            {Boolean(company.return_cogs && company.return_cogs > 0) && (
                              <span className="text-emerald-700 ml-2">
                                (Restocked COGS Credit: {formatCurrency(company.return_cogs || 0)})
                              </span>
                            )}
                          </span>
                          <span className="text-[11px] font-mono text-gray-500">
                            Net Sales {formatCurrency(netSalesVal)} − Net COGS {formatCurrency(netCogsVal)}
                          </span>
                        </div>
                      )}
                      {hasCancelled && (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-gray-600">
                          <span>
                            <strong>Excluded Cancelled Invoices:</strong> {company.cancelled_invoices?.count} invoice(s) ({formatCurrency(company.cancelled_invoices?.total_amount || 0)})
                          </span>
                          <span className="text-[11px] font-mono text-gray-500">
                            Qty: {formatNumber(company.cancelled_invoices?.total_qty || 0, 2)} units
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {company.gl_5100_cogs !== undefined && (
                <div className={`bg-white border border-gray-200 rounded-xl overflow-hidden shadow-xs ${!(hasReturns || hasCancelled) ? 'lg:col-span-2' : ''}`}>
                  <button
                    type="button"
                    onClick={() => setShowReconciliation(v => !v)}
                    className="w-full px-3.5 py-2 flex items-center justify-between text-xs font-semibold text-gray-800 hover:bg-gray-50 transition-colors"
                  >
                    <span className="flex items-center gap-1.5">
                      {showReconciliation ? <ChevronDown className="w-3.5 h-3.5 text-gray-500" /> : <ChevronRight className="w-3.5 h-3.5 text-gray-500" />}
                      <span>Accounting Reconciliation — {company.certification_status || 'RECONCILED'}</span>
                    </span>
                    <span className="text-[11px] font-mono text-gray-500">
                      {showReconciliation ? 'Hide' : 'Details'}
                    </span>
                  </button>
                  {showReconciliation && (
                    <div className="px-3.5 py-2.5 border-t border-gray-100 bg-gray-50/50 text-xs space-y-1.5 font-mono">
                      <div className="flex justify-between gap-2">
                        <span className="font-sans text-gray-600">GL 5100 posted balance at cutoff ({endDate}):</span>
                        <span className="font-semibold text-gray-900">{formatCurrency(bridge.postedGl5100AtCutoff)}</span>
                      </div>
                      {bridge.postCutoffCorrectionTotal !== 0 && (
                        <>
                          <div className="flex justify-between gap-2">
                            <span className="font-sans text-gray-600">
                              Selected-period post-cutoff COGS allocation ({bridge.postCutoffCorrections.map((c) => `${c.entry_number}, ${c.allocation_count} allocs`).join('; ')}):
                            </span>
                            <span className="font-semibold text-amber-800">{formatCurrency(bridge.postCutoffCorrectionTotal)}</span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="font-sans text-gray-600">
                              Full journal posting ({bridge.postCutoffCorrections.map((c) => c.entry_date).join(', ')}) &amp; rounding diff:
                            </span>
                            <span className="text-gray-700">
                              {formatCurrency(bridge.postCutoffFullJournalTotal)} (Rounding: {formatCurrency(bridge.fullJournalRoundingResidual)})
                            </span>
                          </div>
                        </>
                      )}
                      {(company.current_period_landed_cost_reclass || 0) !== 0 && (
                        <div className="flex justify-between gap-2">
                          <span className="font-sans text-gray-600">In-period GL 5100 landed-cost &amp; FX reclass:</span>
                          <span className="font-semibold text-amber-800">{formatCurrency(company.current_period_landed_cost_reclass || 0)}</span>
                        </div>
                      )}
                      <div className="flex justify-between gap-2 border-t border-gray-200 pt-1">
                        <span className="font-sans font-semibold text-gray-800">Comparable GL 5100 balance:</span>
                        <span className="font-bold text-emerald-800">{formatCurrency(bridge.gl5100AfterPostCutoffCorrection)}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="font-sans text-gray-600">Approved inventory GL 1130 rounding residual:</span>
                        <span className="text-gray-800">{formatCurrency(bridge.inventory1130RoundingResidual)}</span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* ─── Main Product Profitability Table (Desktop/Tablet sticky Product + Mobile Cards) ─── */}
      <div className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden min-w-0">
        <div className="px-3.5 py-2 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 bg-gray-50/70">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-bold text-gray-800 uppercase tracking-wider">Product Profitability</h2>
            <span className="text-[11px] text-gray-400 font-normal">({filteredProducts.length} items)</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <select
              aria-label="Filter by customer"
              value={customerFilter}
              onChange={(e) => setCustomerFilter(e.target.value)}
              className="border border-gray-300 rounded-md px-2.5 py-1 text-xs bg-white text-gray-700 focus:ring-1 focus:ring-blue-500 flex-1 sm:flex-none min-w-0"
            >
              <option value="all">All Customers</option>
              {customerOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.company_name}
                </option>
              ))}
            </select>
            <div className="relative flex-1 sm:w-52 sm:flex-none min-w-0">
              <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input name="search" aria-label="Search product..."
                type="text"
                placeholder="Search product..."
                value={search}
                onChange={e => setSearch(e.target.value)}
                style={{ paddingLeft: '2rem' }}
                className="w-full pl-8 pr-3 py-1 border border-gray-300 rounded-md text-xs focus:ring-1 focus:ring-blue-500 bg-white"
              />
            </div>
          </div>
        </div>

        {/* Mobile Compact Cards (< md) */}
        <div className="md:hidden divide-y divide-gray-100">
          {loading && !data ? (
            <div className="py-10 text-center text-xs text-gray-400">
              <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-blue-500" />
              Loading profitability data...
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="py-10 text-center text-xs text-gray-400">
              <Package className="w-8 h-8 mx-auto mb-2 opacity-30" />
              No product sales found for the selected date range.
            </div>
          ) : (
            filteredProducts.map((p) => {
              const isExpanded = expandedProductIds.has(p.product_id);
              const isPositive = (p.profit_after_sales_expense ?? 0) >= 0;
              const pBatches = batchesCache[p.product_id] || [];
              const isBatchesLoading = !!loadingBatchesMap[p.product_id];
              const isAnyOrdersLoading = pBatches.some(b => Boolean(b.batch_id && loadingOrdersMap[b.batch_id]));
              const flattenedOrders = pBatches.flatMap((b) =>
                (b.batch_id ? (ordersCache[b.batch_id] || []) : [])
                  .filter((ord) => customerFilter === 'all' || ord.customer_id === customerFilter)
                  .map((ord) => ({ batchNumber: b.batch_number, ord }))
              );

              return (
                <div key={p.product_id} className="p-3 space-y-2">
                  <div
                    onClick={() => toggleProductExpand(p.product_id)}
                    className="flex items-start justify-between gap-2 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 font-semibold text-xs text-blue-900">
                        {isExpanded ? <ChevronDown className="w-3.5 h-3.5 shrink-0 text-blue-600" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0 text-gray-400" />}
                        <span className="truncate">{p.product_name}</span>
                      </div>
                      <div className="text-[11px] text-gray-500 pl-4">
                        {p.product_code ? `${p.product_code} · ` : ''}{formatNumber(p.sold_qty, 0)} {p.product_unit}
                      </div>
                    </div>
                    <MarginBadge pct={p.profit_margin_pct ?? null} />
                  </div>

                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] pl-4">
                    <div className="flex justify-between gap-1"><span className="text-gray-500">Sales:</span><span className="font-medium tabular-nums">{formatCurrency(p.gross_sales)}</span></div>
                    <div className="flex justify-between gap-1"><span className="text-gray-500">COGS:</span><span className="font-medium tabular-nums">{p.product_cost != null ? formatCurrency(p.product_cost) : 'Unresolved'}</span></div>
                    <div className="flex justify-between gap-1"><span className="text-gray-500">Exp:</span><span className="text-amber-700 tabular-nums">{p.sales_expense > 0 ? formatCurrency(p.sales_expense) : '—'}</span></div>
                    <div className="flex justify-between gap-1"><span className="text-gray-500">Net:</span><span className={`font-bold tabular-nums ${isPositive ? 'text-emerald-700' : 'text-red-600'}`}>{p.profit_after_sales_expense != null ? formatCurrency(p.profit_after_sales_expense) : '—'}</span></div>
                  </div>

                  {isExpanded && (
                    <div className="mt-2 pt-2 border-t border-gray-100 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-gray-700">Invoice Details ({flattenedOrders.length})</span>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); handleOpenProduct(p); }}
                          className="text-[11px] text-blue-600 font-medium hover:underline"
                        >
                          Batches ({pBatches.length})
                        </button>
                      </div>
                      {isBatchesLoading || isAnyOrdersLoading ? (
                        <p className="text-[11px] text-gray-500">Loading invoice details...</p>
                      ) : flattenedOrders.length === 0 ? (
                        <p className="text-[11px] text-gray-400">No invoice lines found.</p>
                      ) : (
                        <div className="space-y-1.5">
                          {flattenedOrders.map(({ batchNumber, ord }) => (
                            <div key={ord.line_id} className="bg-gray-50 rounded-lg p-2 text-[11px] border border-gray-200/70 space-y-0.5">
                              <div className="flex justify-between font-semibold text-blue-900">
                                <span className="font-mono">{ord.invoice_number}</span>
                                <span className="tabular-nums">{formatNumber(ord.quantity, 0)} {p.product_unit}</span>
                              </div>
                              <div className="text-gray-600 truncate">{ord.customer_name} · {batchNumber}</div>
                              <div className="flex justify-between text-gray-700 tabular-nums">
                                <span>Sales: {formatCurrency(ord.gross_sales)}</span>
                                <span className={`font-bold ${(ord.profit ?? 0) >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                                  Net: {ord.profit != null ? formatCurrency(ord.profit) : '—'}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Desktop / Tablet Table (>= md) with sticky Product column */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-gray-50 text-gray-600 font-semibold border-b border-gray-200 select-none">
              <tr>
                <th className="px-4 py-2.5 min-w-[200px] sticky left-0 z-10 bg-gray-50 border-r border-gray-200/80">Product</th>
                <th className="px-3 py-2.5 text-center">Unit</th>
                <th className="px-3 py-2.5 text-right">Sold Qty</th>
                <th className="px-3 py-2.5 text-right">Net Sales</th>
                <th className="px-3 py-2.5 text-right">Product Cost</th>
                <th className="px-3 py-2.5 text-right">Sales Expenses</th>
                <th className="px-3 py-2.5 text-right">Gross Profit</th>
                <th className="px-3 py-2.5 text-right font-bold text-gray-900">Net Profit</th>
                <th className="px-3 py-2.5 text-right">Margin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading && !data ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-gray-400">
                    <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-blue-500" />
                    Loading profitability data...
                  </td>
                </tr>
              ) : filteredProducts.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-gray-400">
                    <Package className="w-8 h-8 mx-auto mb-2 opacity-30" />
                    No product sales found for the selected date range.
                  </td>
                </tr>
              ) : (
                filteredProducts.map(p => {
                  const hasFullCostCoverage = p.costed_lines === p.total_lines;
                  const hasPartialCostCoverage = p.costed_lines > 0 && !hasFullCostCoverage;
                  const isPositive = (p.profit_after_sales_expense ?? 0) >= 0;
                  const isExpanded = expandedProductIds.has(p.product_id);
                  const pBatches = batchesCache[p.product_id] || [];
                  const isBatchesLoading = !!loadingBatchesMap[p.product_id];
                  const isAnyOrdersLoading = pBatches.some(b => Boolean(b.batch_id && loadingOrdersMap[b.batch_id]));
                  const flattenedOrders = pBatches.flatMap((b) =>
                    (b.batch_id ? (ordersCache[b.batch_id] || []) : [])
                      .filter((ord) => customerFilter === 'all' || ord.customer_id === customerFilter)
                      .map((ord) => ({ batchNumber: b.batch_number, ord }))
                  );

                  return (
                    <Fragment key={p.product_id}>
                      <tr
                        onClick={() => toggleProductExpand(p.product_id)}
                        className={`hover:bg-blue-50/40 cursor-pointer transition-colors group ${isExpanded ? 'bg-blue-50/25' : ''}`}
                      >
                        <td className="px-4 py-2.5 font-medium text-gray-900 sticky left-0 z-10 bg-white group-hover:bg-blue-50/40 border-r border-gray-200/80">
                          <div className="flex items-center gap-1.5 font-semibold text-blue-900 group-hover:text-blue-600 transition-colors">
                            {isExpanded ? (
                              <ChevronDown className="w-4 h-4 text-blue-600 shrink-0" />
                            ) : (
                              <ChevronRight className="w-4 h-4 text-gray-400 group-hover:text-blue-600 shrink-0" />
                            )}
                            <span>{p.product_name}</span>
                          </div>
                          {p.product_code && (
                            <div className="text-[11px] text-gray-400 pl-5">{p.product_code}</div>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-center text-gray-600 font-medium">
                          {p.product_unit}
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold text-gray-900 tabular-nums">
                          {formatNumber(p.sold_qty, 0)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-medium text-gray-900 tabular-nums">
                          {formatCurrency(p.gross_sales)}
                        </td>
                        <td className="px-3 py-2.5 text-right text-gray-700 tabular-nums">
                          {p.product_cost == null || p.costed_lines === 0 ? (
                            <span className="text-amber-700 font-medium">Cost Unresolved</span>
                          ) : hasPartialCostCoverage ? (
                            <div>
                              <span className="font-medium">{formatCurrency(p.product_cost)}</span>
                              <div className="text-[10px] text-amber-700">
                                {p.costed_lines}/{p.total_lines} lines
                              </div>
                            </div>
                          ) : (
                            formatCurrency(p.product_cost)
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right text-amber-700 tabular-nums">
                          {p.sales_expense > 0 ? formatCurrency(p.sales_expense) : '—'}
                        </td>
                        <td className={`px-3 py-2.5 text-right font-medium tabular-nums ${(p.gross_profit ?? 0) >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                          {p.gross_profit != null ? formatCurrency(p.gross_profit) : '—'}
                        </td>
                        <td className={`px-3 py-2.5 text-right font-bold tabular-nums ${isPositive ? 'text-emerald-700' : 'text-red-600'}`}>
                          {p.profit_after_sales_expense != null ? formatCurrency(p.profit_after_sales_expense) : '—'}
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <MarginBadge pct={p.profit_margin_pct ?? null} />
                        </td>
                      </tr>

                      {/* ─── Simple 1-Level Expansion: Product -> Invoice Details ─── */}
                      {isExpanded && (
                        <tr className="bg-slate-50/70">
                          <td colSpan={9} className="p-3 border-b border-gray-200">
                            <div className="bg-white rounded-lg border border-gray-200 overflow-hidden">
                              <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                  <Layers className="w-3.5 h-3.5 text-blue-600" />
                                  <span className="text-xs font-bold text-gray-900">
                                    Invoice Details — {p.product_name}
                                  </span>
                                  <span className="text-[11px] text-gray-500">
                                    ({flattenedOrders.length} line{flattenedOrders.length === 1 ? '' : 's'})
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleOpenProduct(p)}
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-blue-700 bg-white border border-blue-200 rounded hover:bg-blue-50 transition"
                                >
                                  <Maximize2 className="w-3 h-3" />
                                  Batch Breakdown
                                </button>
                              </div>

                              {isBatchesLoading || isAnyOrdersLoading ? (
                                <div className="py-6 text-center text-gray-400 text-xs">
                                  <RefreshCw className="w-4 h-4 animate-spin mx-auto mb-1.5 text-blue-500" />
                                  Loading invoice details...
                                </div>
                              ) : flattenedOrders.length === 0 ? (
                                <div className="py-6 text-center text-gray-400 text-xs">
                                  No invoice lines found for this product in the selected filter.
                                </div>
                              ) : (
                                <div className="overflow-x-auto">
                                  <table className="w-full text-[11px] text-left">
                                    <thead className="bg-gray-50 text-gray-600 font-semibold border-b border-gray-200">
                                      <tr>
                                        <th className="px-2.5 py-2 whitespace-nowrap">Invoice #</th>
                                        <th className="px-2.5 py-2 whitespace-nowrap">Date</th>
                                        <th className="px-2.5 py-2">Customer</th>
                                        <th className="px-2.5 py-2 whitespace-nowrap">Sales Order</th>
                                        <th className="px-2.5 py-2 whitespace-nowrap">Delivery Challan</th>
                                        <th className="px-2.5 py-2">Product</th>
                                        <th className="px-2.5 py-2 whitespace-nowrap">Batch</th>
                                        <th className="px-2.5 py-2 text-right whitespace-nowrap">Qty & Unit</th>
                                        <th className="px-2.5 py-2 text-right whitespace-nowrap">Selling Price</th>
                                        <th className="px-2.5 py-2 text-right whitespace-nowrap">Gross Sales</th>
                                        <th className="px-2.5 py-2 text-right whitespace-nowrap">COGS</th>
                                        <th className="px-2.5 py-2 text-right whitespace-nowrap">Sales Expense</th>
                                        <th className="px-2.5 py-2 text-right whitespace-nowrap font-bold">Profit After Exp</th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-100">
                                      {flattenedOrders.map(({ batchNumber, ord }) => (
                                        <tr key={ord.line_id} className="hover:bg-blue-50/30">
                                          <td className="px-2.5 py-1.5 font-mono font-semibold text-blue-800 whitespace-nowrap">{ord.invoice_number}</td>
                                          <td className="px-2.5 py-1.5 text-gray-600 whitespace-nowrap">{ord.invoice_date}</td>
                                          <td className="px-2.5 py-1.5 text-gray-800">{ord.customer_name}</td>
                                          <td className="px-2.5 py-1.5 font-mono text-gray-600 whitespace-nowrap">{ord.so_number || '—'}</td>
                                          <td className="px-2.5 py-1.5 font-mono text-gray-600 whitespace-nowrap">{ord.dc_number || '—'}</td>
                                          <td className="px-2.5 py-1.5 text-gray-800">{p.product_name}</td>
                                          <td className="px-2.5 py-1.5 font-mono text-gray-700 whitespace-nowrap">{batchNumber}</td>
                                          <td className="px-2.5 py-1.5 text-right font-medium text-gray-900 whitespace-nowrap tabular-nums">
                                            {formatNumber(ord.quantity, 0)} {p.product_unit}
                                          </td>
                                          <td className="px-2.5 py-1.5 text-right text-gray-700 whitespace-nowrap tabular-nums">{formatCurrency(ord.selling_price)}</td>
                                          <td className="px-2.5 py-1.5 text-right font-medium text-gray-900 whitespace-nowrap tabular-nums">{formatCurrency(ord.gross_sales)}</td>
                                          <td className="px-2.5 py-1.5 text-right text-gray-800 whitespace-nowrap tabular-nums">
                                            {ord.line_cost != null ? formatCurrency(ord.line_cost) : <span className="text-amber-700 font-medium">Cost Unresolved</span>}
                                          </td>
                                          <td className="px-2.5 py-1.5 text-right text-amber-700 whitespace-nowrap tabular-nums">
                                            {ord.line_sales_expense > 0 ? formatCurrency(ord.line_sales_expense) : '—'}
                                          </td>
                                          <td className={`px-2.5 py-1.5 text-right font-bold whitespace-nowrap tabular-nums ${(ord.profit ?? 0) >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                                            {ord.profit != null ? formatCurrency(ord.profit) : '—'}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
            {data && data.products.length > 0 && (
              <tfoot className="bg-gray-100/80 font-bold text-gray-900 border-t-2 border-gray-300">
                <tr>
                  <td className="px-4 py-3 sticky left-0 z-10 bg-gray-100 border-r border-gray-200/80">TOTAL ({filteredProducts.length} products)</td>
                  <td className="px-3 py-3 text-center text-[11px] font-medium text-gray-600">
                    {summarizeQuantitiesByUnit(filteredProducts.map(p => ({ unit: p.product_unit, quantity: p.sold_qty })))
                      .map(u => `${formatNumber(u.quantity, 0)} ${u.unit}`)
                      .join(' · ')}
                  </td>
                  <td className="px-3 py-3 text-right text-gray-500">—</td>
                  <td className="px-3 py-3 text-right tabular-nums">
                    {formatCurrency(filteredProducts.reduce((s, p) => s + p.gross_sales, 0))}
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums">
                    {filteredProducts.some(p => p.product_cost == null)
                      ? <span className="text-amber-700">Cost Unresolved</span>
                      : formatCurrency(filteredProducts.reduce((s, p) => s + (p.product_cost ?? 0), 0))}
                  </td>
                  <td className="px-3 py-3 text-right text-amber-800 tabular-nums">
                    <div>{formatCurrency(filteredProducts.reduce((s, p) => s + p.sales_expense, 0))}</div>
                    {(company?.unallocated_sales_expenses || 0) > 0 && (
                      <div className="text-[10px] font-normal text-gray-500">
                        + {formatCurrency(company?.unallocated_sales_expenses || 0)} unallocated
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums">
                    {formatCurrency(filteredProducts.reduce((s, p) => s + (p.gross_profit ?? 0), 0))}
                  </td>
                  <td className={`px-3 py-3 text-right tabular-nums ${(company?.profit_after_sales_expenses || 0) >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>
                    <div>{formatCurrency(filteredProducts.reduce((s, p) => s + (p.profit_after_sales_expense ?? 0), 0))}</div>
                    {(company?.unallocated_sales_expenses || 0) > 0 && (
                      <div className="text-[10px] font-normal text-gray-500">
                        Net Co: {formatCurrency(company?.profit_after_sales_expenses || 0)}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3 text-right">
                    {(() => {
                      const totalSales = filteredProducts.reduce((s, p) => s + p.gross_sales, 0);
                      const totalNetProfit = filteredProducts.reduce((s, p) => s + (p.profit_after_sales_expense ?? 0), 0);
                      const totalMargin = totalSales > 0 ? Math.round((totalNetProfit / totalSales) * 10000) / 100 : null;
                      return <MarginBadge pct={totalMargin} />;
                    })()}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {/* ─── Monthly Trend Summary ─── */}
      {data?.monthly && data.monthly.length > 0 && (
        <div className="bg-white border border-gray-200 rounded-xl shadow-sm p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
              <BarChart2 className="w-4 h-4 text-blue-600" />
              Monthly Profitability Rollup
            </h3>
            <span className="text-xs text-gray-400">Click any month to inspect that period</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {data.monthly.map(m => (
              <div
                key={m.month_start}
                onClick={() => {
                  const ym = m.month_start.slice(0, 7);
                  const [y, mon] = ym.split('-').map(Number);
                  const start = `${y}-${String(mon).padStart(2, '0')}-01`;
                  const lastDay = new Date(y, mon, 0).getDate();
                  const end = `${y}-${String(mon).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
                  setStartDate(start);
                  setEndDate(end);
                  setDatePreset('custom');
                }}
                className="border border-gray-200 hover:border-blue-400 rounded-lg p-3 bg-gray-50/50 hover:bg-blue-50/30 cursor-pointer transition shadow-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-bold text-xs text-gray-900">{m.month_label}</span>
                  <MarginBadge pct={m.profit_margin_pct} />
                </div>
                <div className="mt-2 space-y-1 text-xs">
                  <div className="flex justify-between text-gray-500">
                    <span>Gross Sales:</span>
                    <span className="text-gray-700">{formatCurrency(m.gross_sales)}</span>
                  </div>
                  {(m.sales_returns || 0) > 0 && (
                    <div className="flex justify-between text-amber-700">
                      <span>Returns:</span>
                      <span>-{formatCurrency(m.sales_returns)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-gray-500">
                    <span>Net Sales:</span>
                    <span className="font-medium text-gray-800">{formatCurrency(m.net_sales ?? m.gross_sales)}</span>
                  </div>
                  <div className="flex justify-between text-gray-500">
                    <span>Product Cost:</span>
                    <span className="text-gray-700">{formatCurrency(m.product_cost)}</span>
                  </div>
                  <div className="flex justify-between text-gray-500">
                    <span>Sales Expenses:</span>
                    <span className="text-amber-700">{formatCurrency(m.sales_expenses)}</span>
                  </div>
                  <div className="flex justify-between font-bold border-t pt-1">
                    <span>Profit:</span>
                    <span className={m.profit_after_sales_expenses >= 0 ? 'text-green-700' : 'text-red-600'}>
                      {formatCurrency(m.profit_after_sales_expenses)}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ─── Product Drilldown Pop-up Modal (Centered, Wide & Responsive) ─── */}
      {selectedProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-gray-900/60 backdrop-blur-xs overflow-y-auto">
          <div className="w-full max-w-6xl bg-white rounded-2xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden border border-gray-200 animate-in fade-in zoom-in-95 duration-150">
            {/* Header */}
            <div className="p-4 border-b border-gray-200 bg-gray-50 flex items-center justify-between">
              <div>
                <p className="text-xs font-semibold text-blue-600 uppercase tracking-wider">Product Drilldown Pop-up</p>
                <h2 className="text-lg font-bold text-gray-900 mt-0.5">{selectedProduct.product_name}</h2>
                <p className="text-xs text-gray-500">{selectedProduct.product_code || 'No Product Code'}</p>
              </div>
              <button
                onClick={closeProductModal}
                className="p-1.5 rounded-lg hover:bg-gray-200 text-gray-500 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Product Summary Ribbon */}
            <div className="grid grid-cols-2 sm:grid-cols-8 divide-x divide-gray-200 border-b border-gray-200 bg-white text-xs">
              <div className="p-3 text-center">
                <span className="text-gray-500 block">Current Stock</span>
                <span className="font-bold text-gray-900 text-sm mt-0.5">
                  {formatNumber(selectedProduct.current_stock, 0)} {selectedProduct.product_unit}
                </span>
              </div>
              <div className="p-3 text-center">
                <span className="text-amber-600 block font-medium">Reserved</span>
                <span className="font-bold text-amber-700 text-sm mt-0.5">
                  {formatNumber(selectedProduct.reserved_stock || 0, 0)} {selectedProduct.product_unit}
                </span>
              </div>
              <div className="p-3 text-center">
                <span className="text-emerald-600 block font-medium">Available</span>
                <span className="font-bold text-emerald-700 text-sm mt-0.5">
                  {formatNumber(selectedProduct.available_stock ?? selectedProduct.current_stock, 0)} {selectedProduct.product_unit}
                </span>
              </div>
              <div className="p-3 text-center">
                <span className="text-gray-500 block">Sold Qty</span>
                <span className="font-bold text-gray-900 text-sm mt-0.5">
                  {formatNumber(selectedProduct.sold_qty, 0)} {selectedProduct.product_unit}
                </span>
              </div>
              <div className="p-3 text-center">
                <span className="text-gray-500 block">Avg Landed Cost</span>
                <span className="font-bold text-gray-800 text-sm mt-0.5">
                  {selectedProduct.costed_lines === selectedProduct.total_lines
                    ? formatCurrency(selectedProduct.avg_landed_cost)
                    : selectedProduct.costed_lines > 0
                    ? `${formatCurrency(selectedProduct.avg_landed_cost)} · Partial (${selectedProduct.costed_lines}/${selectedProduct.total_lines})`
                    : 'Cost unavailable'}
                </span>
              </div>
              <div className="p-3 text-center">
                <span className="text-gray-500 block">Avg Selling Price</span>
                <span className="font-bold text-gray-800 text-sm mt-0.5">
                  {formatCurrency(selectedProduct.avg_selling_price)}
                </span>
              </div>
              <div className="p-3 text-center">
                <span className="text-gray-500 block">Sales Expense</span>
                <span className="font-bold text-amber-700 text-sm mt-0.5">
                  {formatCurrency(selectedProduct.sales_expense)}
                </span>
              </div>
              <div className="p-3 text-center bg-blue-50/50">
                <span className="text-blue-900 font-semibold block">Total Profit</span>
                <span className={`font-bold text-sm mt-0.5 ${(selectedProduct.profit_after_sales_expense ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                  {selectedProduct.profit_after_sales_expense != null
                    ? `${formatCurrency(selectedProduct.profit_after_sales_expense)}${selectedProduct.costed_lines < selectedProduct.total_lines ? ' (partial)' : ''}`
                    : '—'}
                </span>
              </div>
            </div>

            {/* Modal Body with Batches and Expandable Orders */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-gray-900">Batch Breakdown</h3>
                  <p className="text-xs text-gray-500">
                    Click any batch row to inspect its landed cost details and realized customer orders below it.
                  </p>
                </div>
                <span className="text-xs font-semibold text-gray-500">
                  {modalProductBatches.length} {modalProductBatches.length === 1 ? 'batch' : 'batches'}
                </span>
              </div>

              {loadingModalBatches ? (
                <div className="py-16 text-center text-gray-400">
                  <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-blue-500" />
                  Loading batches...
                </div>
              ) : modalProductBatches.length === 0 ? (
                <div className="py-12 text-center text-gray-400 text-xs">
                  No batch sales records found for this product in the selected period.
                </div>
              ) : (
                <div className="border border-gray-200 rounded-lg overflow-x-auto shadow-xs">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-gray-50 text-gray-600 font-semibold border-b border-gray-200">
                      <tr>
                        <th className="px-3 py-2.5">Batch Number</th>
                        <th className="px-3 py-2.5 text-right">Batch Physical Stock</th>
                        <th className="px-3 py-2.5 text-right">Sold Qty</th>
                        <th className="px-3 py-2.5 text-right">Landed Cost/Unit</th>
                        <th className="px-3 py-2.5 text-right">Avg Sell Price</th>
                        <th className="px-3 py-2.5 text-right">Sales Exp/Unit</th>
                        <th className="px-3 py-2.5 text-right">Profit/Unit</th>
                        <th className="px-3 py-2.5 text-right">Margin</th>
                        <th className="px-3 py-2.5 text-right font-bold">Total Profit</th>
                        <th className="px-2 py-2.5 text-center">Orders</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {modalProductBatches.map((b, idx) => {
                        const batchKey = b.batch_id || `unassigned-${idx}`;
                        const isBatchExpanded = modalExpandedBatchId === batchKey;
                        const bOrders = b.batch_id ? (ordersCache[b.batch_id] || []) : [];
                        const isOrdersLoading = b.batch_id ? !!loadingOrdersMap[b.batch_id] : false;

                        return (
                          <Fragment key={batchKey}>
                            <tr
                              onClick={() => toggleModalBatchExpand(batchKey, b.batch_id)}
                              className={`hover:bg-blue-50/50 cursor-pointer transition group ${isBatchExpanded ? 'bg-blue-50/30' : ''}`}
                            >
                              <td className="px-3 py-2.5 font-mono font-bold text-blue-900 group-hover:text-blue-600">
                                <span className="inline-flex items-center gap-1">
                                  {isBatchExpanded ? (
                                    <ChevronDown className="w-3.5 h-3.5 text-blue-600" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 text-gray-400 group-hover:text-blue-600" />
                                  )}
                                  {b.batch_number}
                                </span>
                                <span className="ml-1.5 text-[10px] font-sans px-1.5 py-0.2 rounded bg-gray-100 text-gray-600 font-normal">
                                  {b.is_imported ? 'Import' : 'Local'}
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-right font-medium text-gray-700">
                                {formatNumber(b.current_stock, 0)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-semibold text-gray-900">
                                {formatNumber(b.sold_qty, 0)}
                              </td>
                              <td className="px-3 py-2.5 text-right text-gray-700 font-medium">
                                {b.cost_per_unit == null ? <span className="text-amber-700">Cost unavailable</span> : formatCurrency(b.cost_per_unit)}
                              </td>
                              <td className="px-3 py-2.5 text-right text-gray-900">
                                {formatCurrency(b.avg_selling_price)}
                              </td>
                              <td className="px-3 py-2.5 text-right text-amber-700">
                                {b.sales_expense > 0 ? formatCurrency(b.sales_expense_per_unit) : '—'}
                              </td>
                              <td className={`px-3 py-2.5 text-right font-medium ${(b.profit_after_sales_expense ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                                {b.profit_per_unit == null ? '—' : formatCurrency(b.profit_per_unit)}
                              </td>
                              <td className="px-3 py-2.5 text-right">
                                <MarginBadge pct={b.profit_margin_pct} />
                              </td>
                              <td className={`px-3 py-2.5 text-right font-bold ${(b.profit_after_sales_expense ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                                {b.profit_after_sales_expense == null ? '—' : formatCurrency(b.profit_after_sales_expense)}
                              </td>
                              <td className="px-2 py-2.5 text-center">
                                <span className="text-blue-600 font-medium text-xs group-hover:underline inline-flex items-center gap-0.5">
                                  {isBatchExpanded ? 'Hide' : 'View'} Orders
                                </span>
                              </td>
                            </tr>

                            {/* Modal Inner Batch Orders & Landed Cost Breakdown */}
                            {isBatchExpanded && (
                              <tr className="bg-slate-50/70">
                                <td colSpan={10} className="p-3.5 pl-6 border-b border-gray-200 space-y-3">
                                  {/* Landed / Product Cost Breakdown Banner */}
                                  <div className="p-3 bg-white border border-gray-200 rounded-lg space-y-2">
                                    <h4 className="text-xs font-bold text-gray-700 flex items-center gap-1.5">
                                      <Info className="w-3.5 h-3.5 text-blue-600" />
                                      Landed / Product Cost Breakdown — {b.batch_number}
                                    </h4>
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                                      {b.is_imported ? (
                                        <>
                                          <div className="bg-gray-50 p-2 rounded border border-gray-200">
                                            <span className="text-gray-400 block text-[10px]">Import FOB Price</span>
                                            <span className="font-semibold text-gray-900">
                                              {b.cost_breakdown.import_price_usd ? `$${b.cost_breakdown.import_price_usd} (Rp ${formatNumber(b.cost_breakdown.import_price || 0, 0)})` : '—'}
                                            </span>
                                          </div>
                                          <div className="bg-gray-50 p-2 rounded border border-gray-200">
                                            <span className="text-gray-400 block text-[10px]">Duty Charges</span>
                                            <span className="font-semibold text-gray-900">
                                              {b.cost_breakdown.duty_charges ? formatCurrency(b.cost_breakdown.duty_charges) : 'Rp 0'}
                                            </span>
                                          </div>
                                          <div className="bg-gray-50 p-2 rounded border border-gray-200">
                                            <span className="text-gray-400 block text-[10px]">Freight &amp; Port</span>
                                            <span className="font-semibold text-gray-900">
                                              {(b.cost_breakdown.freight_charges || 0) + (b.cost_breakdown.other_charges || 0) > 0
                                                ? formatCurrency((b.cost_breakdown.freight_charges || 0) + (b.cost_breakdown.other_charges || 0))
                                                : 'Rp 0'}
                                            </span>
                                          </div>
                                          <div className="bg-blue-50 p-2 rounded border border-blue-200 font-bold">
                                            <span className="text-blue-700 block text-[10px]">Final Landed Cost/Unit</span>
                                            <span className="text-blue-950 text-sm">
                                              {b.cost_per_unit == null ? 'Cost unavailable' : formatCurrency(b.cost_per_unit)}
                                            </span>
                                          </div>
                                        </>
                                      ) : (
                                        <>
                                          <div className="bg-gray-50 p-2 rounded border border-gray-200">
                                            <span className="text-gray-400 block text-[10px]">Purchase Type</span>
                                            <span className="font-semibold text-gray-900">Local Purchase</span>
                                          </div>
                                          <div className="bg-blue-50 p-2 rounded border border-blue-200 font-bold col-span-2">
                                            <span className="text-blue-700 block text-[10px]">Actual Local Purchase Cost/Unit</span>
                                            <span className="text-blue-950 text-sm">
                                              {b.cost_per_unit == null ? 'Cost unavailable' : formatCurrency(b.cost_per_unit)}
                                            </span>
                                          </div>
                                        </>
                                      )}
                                    </div>
                                  </div>

                                  {/* Credit Note Returns (if any) */}
                                  {Array.isArray(b.return_details) && b.return_details.length > 0 && (
                                    <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-lg space-y-2">
                                      <h4 className="text-xs font-bold text-amber-900">
                                        Credit Note Returns ({b.return_details.length})
                                      </h4>
                                      <div className="overflow-x-auto bg-white border border-amber-200 rounded">
                                        <table className="w-full text-xs text-left">
                                          <thead className="bg-amber-50 text-amber-900 font-semibold border-b border-amber-200">
                                            <tr>
                                              <th className="px-2.5 py-1.5">Credit Note #</th>
                                              <th className="px-2.5 py-1.5">Date</th>
                                              <th className="px-2.5 py-1.5">Type</th>
                                              <th className="px-2.5 py-1.5 text-right">Returned Qty</th>
                                              <th className="px-2.5 py-1.5 text-right">Revenue Reduction</th>
                                              <th className="px-2.5 py-1.5 text-right">COGS Reversal</th>
                                            </tr>
                                          </thead>
                                          <tbody className="divide-y divide-amber-100">
                                            {b.return_details.map((rd) => (
                                              <tr key={rd.credit_note_item_id}>
                                                <td className="px-2.5 py-1.5 font-mono font-semibold text-amber-900">{rd.credit_note_number}</td>
                                                <td className="px-2.5 py-1.5 text-gray-600">{rd.credit_note_date}</td>
                                                <td className="px-2.5 py-1.5 text-gray-700">{rd.credit_note_type === 'commercial_credit' ? 'Commercial' : 'Physical'}</td>
                                                <td className="px-2.5 py-1.5 text-right font-mono">{formatNumber(rd.return_qty, 0)}</td>
                                                <td className="px-2.5 py-1.5 text-right font-mono text-amber-800">-{formatCurrency(rd.return_revenue)}</td>
                                                <td className="px-2.5 py-1.5 text-right font-mono text-emerald-700">
                                                  {rd.has_unresolved_cogs || rd.return_cogs == null
                                                    ? <span className="text-red-600 font-semibold">Cost Unresolved</span>
                                                    : `-${formatCurrency(rd.return_cogs)}`}
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    </div>
                                  )}

                                  {/* Orders Table */}
                                  <div>
                                    <div className="flex items-center justify-between mb-1.5">
                                      <h4 className="text-xs font-bold text-gray-800">
                                        Realized Customer Orders ({bOrders.length})
                                      </h4>
                                      <span className="text-[11px] text-gray-500">
                                        Invoices selling from batch {b.batch_number}
                                      </span>
                                    </div>

                                    {isOrdersLoading ? (
                                      <div className="py-6 text-center text-gray-400 text-xs">
                                        <RefreshCw className="w-4 h-4 animate-spin mx-auto mb-1 text-blue-500" />
                                        Loading customer order lines...
                                      </div>
                                    ) : bOrders.length === 0 ? (
                                      <div className="py-4 text-center text-gray-400 text-xs bg-white rounded border border-gray-200">
                                        No sales invoice lines found for this batch in the selected period.
                                      </div>
                                    ) : (
                                      <div className="border border-gray-200 rounded-lg overflow-x-auto bg-white shadow-xs">
                                        <table className="w-full text-xs text-left">
                                          <thead className="bg-gray-50 text-gray-600 font-semibold border-b border-gray-200">
                                            <tr>
                                              <th className="px-3 py-2">Invoice &amp; Date</th>
                                              <th className="px-3 py-2">Customer</th>
                                              <th className="px-2 py-2">SO / DC</th>
                                              <th className="px-2 py-2 text-right">Qty</th>
                                              <th className="px-2 py-2 text-right">Sell Price</th>
                                              <th className="px-2 py-2 text-right">Gross Sales</th>
                                              <th className="px-2 py-2 text-right">Product Cost</th>
                                              <th className="px-2 py-2 text-right">Sales Exp</th>
                                              <th className="px-2 py-2 text-right">Net Realization</th>
                                              <th className="px-3 py-2 text-right font-bold">Profit</th>
                                            </tr>
                                          </thead>
                                          <tbody className="divide-y divide-gray-100">
                                            {bOrders.map(o => (
                                              <tr key={o.line_id} className="hover:bg-gray-50/70 transition">
                                                <td className="px-3 py-2 whitespace-nowrap">
                                                  <span className="font-mono font-bold text-blue-700 block">{o.invoice_number}</span>
                                                  <span className="text-[10px] text-gray-400">{o.invoice_date}</span>
                                                </td>
                                                <td className="px-3 py-2 font-medium text-gray-800 max-w-[140px] truncate" title={o.customer_name}>
                                                  {o.customer_name}
                                                </td>
                                                <td className="px-2 py-2 text-[11px] text-gray-500 font-mono whitespace-nowrap">
                                                  <div>{o.so_number || '—'}</div>
                                                  <div className="text-[10px] text-gray-400">{o.dc_number || '—'}</div>
                                                </td>
                                                <td className="px-2 py-2 text-right font-semibold text-gray-900">
                                                  {formatNumber(o.quantity, 0)}
                                                </td>
                                                <td className="px-2 py-2 text-right text-gray-800">
                                                  {formatCurrency(o.selling_price)}
                                                </td>
                                                <td className="px-2 py-2 text-right font-medium text-gray-900">
                                                  {formatCurrency(o.gross_sales)}
                                                </td>
                                                <td className="px-2 py-2 text-right text-gray-600">
                                                  {o.line_cost == null ? <span className="text-amber-700">Cost unavailable</span> : formatCurrency(o.line_cost)}
                                                </td>
                                                <td className="px-2 py-2 text-right text-amber-700">
                                                  {o.line_sales_expense > 0 ? (
                                                    <span
                                                      className="underline decoration-dotted cursor-help"
                                                      title={o.expenses.map(e => `${e.voucher_number} (${e.category}): ${formatCurrency(e.total_amount)}`).join('\n')}
                                                    >
                                                      {formatCurrency(o.line_sales_expense)}
                                                    </span>
                                                  ) : (
                                                    '—'
                                                  )}
                                                </td>
                                                <td className="px-2 py-2 text-right text-gray-800">
                                                  {formatCurrency(o.net_selling_realization)}
                                                </td>
                                                <td className={`px-3 py-2 text-right font-bold ${(o.profit ?? 0) >= 0 ? 'text-green-700' : 'text-red-600'}`}>
                                                  {o.profit == null ? '—' : formatCurrency(o.profit)}
                                                  {o.profit_margin_pct != null && (
                                                    <div className="text-[10px] font-normal text-gray-400">
                                                      {formatNumber(o.profit_margin_pct, 1)}%
                                                    </div>
                                                  )}
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Export to Excel Modal */}
      <ExportSalesProfitModal
        isOpen={showExportModal}
        onClose={() => setShowExportModal(false)}
        currentStartDate={startDate}
        currentEndDate={endDate}
      />
    </div>
  );
}
