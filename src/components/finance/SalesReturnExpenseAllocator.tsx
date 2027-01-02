import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw, Search, Loader2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { MoneyInput } from '../MoneyInput';
import { formatCurrency } from '../../utils/currency';

export interface SalesReturnAllocationLine {
  allocation_type: 'credit_note' | 'sales_return';
  credit_note_id?: string | null;
  material_return_id?: string | null;
  reference_number: string;
  reference_date?: string;
  customer_name?: string;
  allocated_amount: number;
  notes?: string;
}

interface ReturnCandidate {
  key: string;
  allocation_type: 'credit_note' | 'sales_return';
  credit_note_id: string | null;
  material_return_id: string | null;
  reference_number: string;
  reference_date: string;
  customer_name: string;
  amount_hint?: number | null;
}

interface SalesReturnExpenseAllocatorProps {
  expenseAmount: number;
  otherAllocatedAmount?: number;
  allocations: SalesReturnAllocationLine[];
  collapsible?: boolean;
  defaultExpanded?: boolean;
  onChange: (next: SalesReturnAllocationLine[]) => void;
}

function getAllocationKey(a: Pick<SalesReturnAllocationLine, 'allocation_type' | 'credit_note_id' | 'material_return_id'>): string {
  if (a.credit_note_id) return `cn:${a.credit_note_id}`;
  if (a.material_return_id) return `mr:${a.material_return_id}`;
  return `${a.allocation_type}:unknown`;
}

export function SalesReturnExpenseAllocator({
  expenseAmount,
  otherAllocatedAmount = 0,
  allocations,
  collapsible = true,
  defaultExpanded = false,
  onChange,
}: SalesReturnExpenseAllocatorProps) {
  const [expanded, setExpanded] = useState(!collapsible || defaultExpanded || allocations.length > 0);
  const [candidates, setCandidates] = useState<ReturnCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  useEffect(() => {
    if (!expanded || candidates.length > 0) return;
    let active = true;
    setLoading(true);

    (async () => {
      try {
        const [cnRes, mrRes] = await Promise.all([
          supabase
            .from('credit_notes')
            .select('id, credit_note_number, credit_note_date, total_amount, customers(company_name)')
            .order('credit_note_date', { ascending: false })
            .limit(50),
          supabase
            .from('material_returns')
            .select('id, return_number, return_date, status, customers(company_name)')
            .order('return_date', { ascending: false })
            .limit(50),
        ]);

        if (!active) return;
        const list: ReturnCandidate[] = [];

        for (const cn of cnRes.data || []) {
          const cust = Array.isArray((cn as any).customers) ? (cn as any).customers[0] : (cn as any).customers;
          list.push({
            key: `cn:${cn.id}`,
            allocation_type: 'credit_note',
            credit_note_id: cn.id,
            material_return_id: null,
            reference_number: cn.credit_note_number || 'Credit Note',
            reference_date: cn.credit_note_date || '',
            customer_name: cust?.company_name || 'Unknown Customer',
            amount_hint: Number(cn.total_amount || 0),
          });
        }

        for (const mr of mrRes.data || []) {
          const cust = Array.isArray((mr as any).customers) ? (mr as any).customers[0] : (mr as any).customers;
          list.push({
            key: `mr:${mr.id}`,
            allocation_type: 'sales_return',
            credit_note_id: null,
            material_return_id: mr.id,
            reference_number: mr.return_number || 'Material Return',
            reference_date: mr.return_date || '',
            customer_name: cust?.company_name || 'Unknown Customer',
            amount_hint: null,
          });
        }

        list.sort((a, b) => (b.reference_date || '').localeCompare(a.reference_date || ''));
        setCandidates(list);
      } catch (err) {
        console.error('Error loading credit notes / material returns:', err);
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [expanded, candidates.length]);

  const selectedKeys = useMemo(
    () => new Set(allocations.map((a) => getAllocationKey(a))),
    [allocations]
  );

  const filteredCandidates = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (c) =>
        c.reference_number.toLowerCase().includes(q) ||
        c.customer_name.toLowerCase().includes(q)
    );
  }, [candidates, searchTerm]);

  const totalReturnAllocated = useMemo(
    () => allocations.reduce((s, a) => s + Number(a.allocated_amount || 0), 0),
    [allocations]
  );

  const toggleCandidate = (cand: ReturnCandidate) => {
    if (selectedKeys.has(cand.key)) {
      onChange(allocations.filter((a) => getAllocationKey(a) !== cand.key));
      return;
    }
    const remaining = Math.max(
      0,
      Math.round((Number(expenseAmount || 0) - otherAllocatedAmount - totalReturnAllocated) * 100) / 100
    );
    const nextLine: SalesReturnAllocationLine = {
      allocation_type: cand.allocation_type,
      ...(cand.credit_note_id ? { credit_note_id: cand.credit_note_id } : {}),
      ...(cand.material_return_id ? { material_return_id: cand.material_return_id } : {}),
      reference_number: cand.reference_number,
      reference_date: cand.reference_date,
      customer_name: cand.customer_name,
      allocated_amount: remaining,
      notes: 'Sales return transportation',
    };
    onChange([...allocations, nextLine]);
  };

  const updateAmount = (key: string, amount: number) => {
    const safeAmount = Math.max(0, Math.round((Number(amount) || 0) * 100) / 100);
    onChange(
      allocations.map((a) =>
        getAllocationKey(a) === key ? { ...a, allocated_amount: safeAmount } : a
      )
    );
  };

  return (
    <div className="border border-amber-200 rounded-md bg-amber-50/30 overflow-hidden">
      <button
        type="button"
        onClick={() => collapsible && setExpanded((prev) => !prev)}
        className="w-full px-3 py-2 flex items-center justify-between text-left bg-amber-50/70 hover:bg-amber-50 transition-colors"
      >
        <div className="flex items-center gap-2">
          {collapsible && (expanded ? <ChevronDown className="h-3.5 w-3.5 text-amber-700" /> : <ChevronRight className="h-3.5 w-3.5 text-amber-700" />)}
          <RotateCcw className="h-3.5 w-3.5 text-amber-700" />
          <span className="text-xs font-semibold text-slate-800">
            Sales Return / Credit Note Allocation (Return Freight)
          </span>
        </div>
        <span className="text-[11px] font-mono text-amber-800">
          {allocations.length > 0
            ? `${allocations.length} return${allocations.length === 1 ? '' : 's'} · ${formatCurrency(totalReturnAllocated, 'IDR', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`
            : 'Optional'}
        </span>
      </button>

      {expanded && (
        <div className="p-2.5 space-y-2 border-t border-amber-200 bg-white">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search Credit Note (CN-...) or Material Return (MR-...) or Customer..."
              className="w-full pl-8 pr-3 py-1 text-xs border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-amber-500"
            />
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-3 text-xs text-slate-500 gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading credit notes &amp; material returns...
            </div>
          ) : (
            <div className="max-h-36 overflow-y-auto border border-slate-200 rounded divide-y divide-slate-100">
              {filteredCandidates.length === 0 ? (
                <div className="p-2.5 text-xs text-slate-500 text-center">
                  No credit notes or material returns found.
                </div>
              ) : (
                filteredCandidates.map((cand) => {
                  const checked = selectedKeys.has(cand.key);
                  return (
                    <label
                      key={cand.key}
                      className="flex items-center justify-between px-2.5 py-1.5 text-xs hover:bg-slate-50 cursor-pointer gap-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCandidate(cand)}
                          className="rounded border-slate-300 text-amber-600 focus:ring-amber-500"
                        />
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-800 shrink-0">
                          {cand.allocation_type === 'credit_note' ? 'Credit Note' : 'Return'}
                        </span>
                        <span className="font-mono font-medium text-slate-800 shrink-0">
                          {cand.reference_number}
                        </span>
                        <span className="text-slate-600 truncate">{cand.customer_name}</span>
                      </div>
                      <span className="text-[11px] text-slate-400 shrink-0">{cand.reference_date}</span>
                    </label>
                  );
                })
              )}
            </div>
          )}

          {allocations.length > 0 && (
            <div className="space-y-1.5 pt-1">
              {allocations.map((line) => {
                const key = getAllocationKey(line);
                return (
                  <div
                    key={key}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-amber-50/50 border border-amber-200 rounded text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-mono font-semibold text-slate-800">
                        {line.reference_number}
                      </span>
                      {line.customer_name && (
                        <span className="text-slate-600 ml-2">{line.customer_name}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <MoneyInput
                        value={line.allocated_amount}
                        onChange={(n) => updateAmount(key, n)}
                        className="w-28 px-2 py-1 border border-slate-300 rounded text-right font-mono text-xs bg-white"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const otherReturnSum = allocations
                            .filter((a) => getAllocationKey(a) !== key)
                            .reduce((s, a) => s + Number(a.allocated_amount || 0), 0);
                          const rem = Math.max(
                            0,
                            Math.round((Number(expenseAmount || 0) - otherAllocatedAmount - otherReturnSum) * 100) / 100
                          );
                          updateAmount(key, rem);
                        }}
                        className="px-2 py-1 bg-white border border-slate-300 hover:bg-slate-100 rounded text-[11px] font-medium text-slate-700"
                      >
                        Use Remainder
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
}
