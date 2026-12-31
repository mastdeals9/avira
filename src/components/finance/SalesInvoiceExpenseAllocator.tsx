import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Plus, Search, Trash2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import {
  allocateByProportionalQty,
  allocateByProportionalValue,
  updateLineManualAmount,
  updateLinePerKgRate,
  validateSalesInvoiceAllocations,
  type SalesInvoiceAllocationLine,
  type SalesInvoiceAllocationMode,
  type SalesInvoiceAllocationValidation,
} from '../../utils/salesInvoiceExpenseAllocation';

interface SelectableInvoiceItemOption {
  sales_invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  customer_name: string;
  sales_invoice_item_id: string;
  delivery_challan_id: string | null;
  delivery_challan_item_id: string | null;
  challan_number: string | null;
  sales_order_id: string | null;
  product_id: string;
  product_name: string;
  qty: number;
  unit: string;
  invoice_rate: number;
  line_value: number;
}

interface SalesInvoiceExpenseAllocatorProps {
  expenseAmount: number;
  currency?: string;
  allocations: SalesInvoiceAllocationLine[];
  onChange: (next: {
    allocations: SalesInvoiceAllocationLine[];
    validation: SalesInvoiceAllocationValidation;
  }) => void;
}

function fmtIdr(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function SalesInvoiceExpenseAllocator({
  expenseAmount,
  currency = 'IDR',
  allocations,
  onChange,
}: SalesInvoiceExpenseAllocatorProps) {
  const [mode, setMode] = useState<SalesInvoiceAllocationMode>('manual');
  const [search, setSearch] = useState('');
  const [options, setOptions] = useState<SelectableInvoiceItemOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [showPicker, setShowPicker] = useState(false);

  const validation = useMemo(
    () => validateSalesInvoiceAllocations(expenseAmount, allocations),
    [expenseAmount, allocations],
  );

  const selectedIds = useMemo(
    () => new Set(allocations.map((a) => a.sales_invoice_item_id)),
    [allocations],
  );

  const fetchInvoices = useCallback(async (term: string) => {
    setLoading(true);
    try {
      let query = supabase
        .from('sales_invoices')
        .select(`
          id, invoice_number, invoice_date, sales_order_id, is_draft, document_status, notes,
          customers(company_name),
          sales_invoice_items(
            id, product_id, quantity, unit_price, delivery_challan_item_id,
            products(product_name, unit),
            delivery_challan_items(challan_id, delivery_challans(challan_number))
          )
        `)
        .eq('is_draft', false)
        .order('invoice_date', { ascending: false })
        .order('invoice_number', { ascending: false })
        .limit(40);

      const q = term.trim();
      if (q) {
        query = query.ilike('invoice_number', `%${q}%`);
      }

      const { data, error } = await query;
      if (error) throw error;

      const flattened: SelectableInvoiceItemOption[] = [];
      for (const si of (data ?? []) as any[]) {
        if (si.document_status === 'cancelled') continue;
        if (String(si.notes ?? '').startsWith('[CANCELLED')) continue;
        const cust = Array.isArray(si.customers) ? si.customers[0] : si.customers;
        const items = Array.isArray(si.sales_invoice_items) ? si.sales_invoice_items : [];
        for (const it of items) {
          const prod = Array.isArray(it.products) ? it.products[0] : it.products;
          const dci = Array.isArray(it.delivery_challan_items)
            ? it.delivery_challan_items[0]
            : it.delivery_challan_items;
          const dc = dci
            ? Array.isArray(dci.delivery_challans)
              ? dci.delivery_challans[0]
              : dci.delivery_challans
            : null;
          const qty = Number(it.quantity || 0);
          const rate = Number(it.unit_price || 0);
          flattened.push({
            sales_invoice_id: si.id,
            invoice_number: String(si.invoice_number ?? '—'),
            invoice_date: String(si.invoice_date ?? ''),
            customer_name: String(cust?.company_name ?? 'Unknown Customer'),
            sales_invoice_item_id: it.id,
            delivery_challan_id: dci?.challan_id ?? null,
            delivery_challan_item_id: it.delivery_challan_item_id ?? null,
            challan_number: dc?.challan_number ?? null,
            sales_order_id: si.sales_order_id ?? null,
            product_id: it.product_id,
            product_name: String(prod?.product_name ?? 'Product'),
            qty,
            unit: String(prod?.unit ?? 'kg'),
            invoice_rate: rate,
            line_value: Math.round(qty * rate * 100) / 100,
          });
        }
      }
      setOptions(flattened);
    } catch (err) {
      console.warn('[SalesInvoiceExpenseAllocator] Could not load sales invoices:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!showPicker) return;
    const t = setTimeout(() => {
      void fetchInvoices(search);
    }, 200);
    return () => clearTimeout(t);
  }, [showPicker, search, fetchInvoices]);

  const emit = useCallback(
    (nextLines: SalesInvoiceAllocationLine[]) => {
      onChange({
        allocations: nextLines,
        validation: validateSalesInvoiceAllocations(expenseAmount, nextLines),
      });
    },
    [expenseAmount, onChange],
  );

  const handleAddLine = (opt: SelectableInvoiceItemOption) => {
    if (selectedIds.has(opt.sales_invoice_item_id)) return;
    const line: SalesInvoiceAllocationLine = {
      allocation_type: 'sales_invoice_item',
      ...opt,
      commission_per_kg: null,
      allocated_amount: 0,
      is_manual: mode === 'manual' || mode === 'per_kg_rate',
    };
    const next = [...allocations, line];
    if (mode === 'proportional_qty') emit(allocateByProportionalQty(expenseAmount, next));
    else if (mode === 'proportional_value') emit(allocateByProportionalValue(expenseAmount, next));
    else emit(next);
  };

  const handleRemoveLine = (salesInvoiceItemId: string) => {
    const next = allocations.filter((l) => l.sales_invoice_item_id !== salesInvoiceItemId);
    if (next.length === 0) emit([]);
    else if (mode === 'proportional_qty') emit(allocateByProportionalQty(expenseAmount, next));
    else if (mode === 'proportional_value') emit(allocateByProportionalValue(expenseAmount, next));
    else emit(next);
  };

  const handleModeChange = (nextMode: SalesInvoiceAllocationMode) => {
    setMode(nextMode);
    if (allocations.length === 0) return;
    if (nextMode === 'proportional_qty') emit(allocateByProportionalQty(expenseAmount, allocations));
    else if (nextMode === 'proportional_value') emit(allocateByProportionalValue(expenseAmount, allocations));
  };

  return (
    <div className="col-span-full border border-slate-200 rounded-lg bg-slate-50/70 p-2.5 space-y-2">
      {/* Header + Mode buttons */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-slate-800">
            Sales Invoice Commission / Expense Allocation
          </span>
          <span className="text-[11px] text-slate-500">
            ({allocations.length} line{allocations.length === 1 ? '' : 's'})
          </span>
        </div>
        <div className="flex items-center gap-1 flex-wrap">
          {(
            [
              ['manual', 'Manual'],
              ['per_kg_rate', 'Per-kg'],
              ['proportional_qty', 'By Qty'],
              ['proportional_value', 'By Value'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => handleModeChange(id)}
              className={`px-2 py-0.5 text-[11px] rounded border transition-colors ${
                mode === id
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-100'
              }`}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setShowPicker((v) => !v)}
            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded bg-emerald-600 text-white hover:bg-emerald-700"
          >
            <Plus className="w-3 h-3" />
            <span>Add Invoice</span>
          </button>
        </div>
      </div>

      {/* Compact searchable invoice picker */}
      {showPicker && (
        <div className="bg-white border border-slate-200 rounded p-2 space-y-1.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search sales invoice number (e.g. SAPJ-26-065)..."
              className="w-full pl-7 pr-2 py-1 text-xs border border-slate-300 rounded"
            />
          </div>
          <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 text-xs">
            {loading ? (
              <div className="py-3 text-center text-slate-500 inline-flex items-center justify-center gap-1.5 w-full">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Loading invoices...</span>
              </div>
            ) : options.length === 0 ? (
              <div className="py-3 text-center text-slate-500">No posted sales invoices found.</div>
            ) : (
              options.map((opt) => {
                const already = selectedIds.has(opt.sales_invoice_item_id);
                return (
                  <button
                    key={opt.sales_invoice_item_id}
                    type="button"
                    disabled={already}
                    onClick={() => handleAddLine(opt)}
                    className={`w-full text-left px-2 py-1.5 flex items-center justify-between gap-2 hover:bg-blue-50 disabled:opacity-45 disabled:hover:bg-white`}
                  >
                    <div className="min-w-0 truncate">
                      <strong className="text-slate-800">{opt.invoice_number}</strong>
                      <span className="text-slate-500"> · {opt.customer_name} · {opt.product_name}</span>
                    </div>
                    <div className="shrink-0 tabular-nums text-[11px] text-slate-600">
                      {opt.qty} {opt.unit} @ {fmtIdr(opt.invoice_rate)}
                      {already ? ' (Added)' : ''}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Allocation Table */}
      <div className="bg-white border border-slate-200 rounded overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-100 text-slate-600 border-b border-slate-200">
            <tr>
              <th className="text-left px-2 py-1.5 font-medium whitespace-nowrap">Invoice</th>
              <th className="text-left px-2 py-1.5 font-medium whitespace-nowrap">Customer</th>
              <th className="text-left px-2 py-1.5 font-medium whitespace-nowrap">Product</th>
              <th className="text-right px-2 py-1.5 font-medium whitespace-nowrap">Qty</th>
              <th className="text-right px-2 py-1.5 font-medium whitespace-nowrap">Invoice Rate</th>
              <th className="text-right px-2 py-1.5 font-medium whitespace-nowrap">Commission/kg</th>
              <th className="text-right px-2 py-1.5 font-medium whitespace-nowrap">Allocated Amount</th>
              <th className="text-center px-2 py-1.5 font-medium whitespace-nowrap">Remove</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {allocations.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-3 py-4 text-center text-slate-500">
                  No invoices linked. Leave empty for intentionally unallocated marketing expenses, or click &ldquo;Add Invoice&rdquo;.
                </td>
              </tr>
            ) : (
              allocations.map((line) => (
                <tr key={line.sales_invoice_item_id} className="hover:bg-slate-50">
                  <td className="px-2 py-1 font-medium whitespace-nowrap">
                    <div>{line.invoice_number}</div>
                    {line.challan_number && (
                      <div className="text-[10px] text-slate-400">{line.challan_number}</div>
                    )}
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap max-w-[140px] truncate" title={line.customer_name}>
                    {line.customer_name}
                  </td>
                  <td className="px-2 py-1 whitespace-nowrap max-w-[140px] truncate" title={line.product_name}>
                    {line.product_name}
                  </td>
                  <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                    {line.qty.toLocaleString('en-US')} {line.unit}
                  </td>
                  <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap">
                    {fmtIdr(line.invoice_rate)}
                  </td>
                  <td className="px-2 py-1 text-right whitespace-nowrap">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      aria-label={`Commission per kg for ${line.invoice_number}`}
                      value={line.commission_per_kg ?? ''}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value);
                        if (!Number.isFinite(val)) return;
                        emit(updateLinePerKgRate(allocations, line.sales_invoice_item_id, val));
                      }}
                      className="w-24 text-right border border-slate-300 rounded px-1.5 py-0.5 text-xs tabular-nums"
                    />
                  </td>
                  <td className="px-2 py-1 text-right whitespace-nowrap">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      aria-label={`Allocated amount for ${line.invoice_number}`}
                      value={line.allocated_amount}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value);
                        emit(
                          updateLineManualAmount(
                            allocations,
                            line.sales_invoice_item_id,
                            Number.isFinite(val) ? val : 0,
                          ),
                        );
                      }}
                      className="w-28 text-right border border-slate-300 rounded px-1.5 py-0.5 text-xs tabular-nums font-medium"
                    />
                  </td>
                  <td className="px-2 py-1 text-center">
                    <button
                      type="button"
                      onClick={() => handleRemoveLine(line.sales_invoice_item_id)}
                      className="text-red-500 hover:text-red-700 p-0.5"
                      aria-label={`Remove ${line.invoice_number}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Live Totals & Validation Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-0.5">
        <div className="flex flex-wrap items-center gap-3 tabular-nums">
          <span>Expense Total: <strong>{currency} {fmtIdr(validation.expenseTotal)}</strong></span>
          <span>Allocated Total: <strong>{currency} {fmtIdr(validation.allocatedTotal)}</strong></span>
          <span
            className={
              validation.isUnallocated
                ? 'text-slate-600'
                : validation.isBalanced
                  ? 'text-emerald-700 font-semibold'
                  : 'text-red-600 font-semibold'
            }
          >
            Remaining: {currency} {fmtIdr(validation.remainingAmount)}
          </span>
        </div>
        <div>
          {validation.isUnallocated ? (
            <span className="text-[11px] text-slate-500">Unallocated (preserved)</span>
          ) : validation.isBalanced ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" /> Balanced
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[11px] text-red-600 font-medium">
              <AlertTriangle className="w-3.5 h-3.5" /> {validation.errorMessage}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
