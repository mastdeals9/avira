export type SalesInvoiceAllocationMode =
  | 'manual'
  | 'per_kg_rate'
  | 'proportional_qty'
  | 'proportional_value';

export interface SalesInvoiceAllocationLine {
  allocation_type: 'sales_invoice_item';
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
  commission_per_kg: number | null;
  allocated_amount: number;
  is_manual: boolean;
}

export interface SalesInvoiceAllocationValidation {
  expenseTotal: number;
  allocatedTotal: number;
  remainingAmount: number;
  isUnallocated: boolean;
  isBalanced: boolean;
  isOverAllocated: boolean;
  hasDuplicates: boolean;
  hasNegative: boolean;
  errorMessage: string | null;
}

export interface CommercialProfitabilityBreakdown {
  netSales: number;
  inventoryCogs: number;
  salesCommission: number;
  otherSellingExpenses: number;
  totalCommercialCost: number;
  grossProfit: number;
  contributionAfterSellingExpenses: number;
  grossMarginPct: number | null;
  contributionMarginPct: number | null;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const round4 = (n: number) => Math.round((Number(n) || 0) * 10000) / 10000;

export function isSalesInvoiceAllocationLine(raw: unknown): raw is SalesInvoiceAllocationLine {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return r.allocation_type === 'sales_invoice_item' && typeof r.sales_invoice_item_id === 'string';
}

export function extractSalesInvoiceAllocations(raw: unknown): SalesInvoiceAllocationLine[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isSalesInvoiceAllocationLine).map((r) => ({
    ...r,
    qty: Number(r.qty || 0),
    invoice_rate: Number(r.invoice_rate || 0),
    line_value: round2(Number(r.line_value ?? Number(r.qty || 0) * Number(r.invoice_rate || 0))),
    allocated_amount: round2(Number(r.allocated_amount || 0)),
    commission_per_kg:
      r.commission_per_kg == null || !Number.isFinite(Number(r.commission_per_kg))
        ? Number(r.qty || 0) > 0
          ? round4(Number(r.allocated_amount || 0) / Number(r.qty || 0))
          : null
        : round4(Number(r.commission_per_kg)),
  }));
}

export function allocateByProportionalQty(
  expenseTotal: number,
  lines: SalesInvoiceAllocationLine[],
): SalesInvoiceAllocationLine[] {
  const total = round2(expenseTotal);
  const sumQty = lines.reduce((s, l) => s + Math.max(0, Number(l.qty || 0)), 0);
  if (lines.length === 0 || sumQty <= 0) return lines.map((l) => ({ ...l, allocated_amount: 0, commission_per_kg: null, is_manual: false }));

  let running = 0;
  return lines.map((l, idx) => {
    const qty = Math.max(0, Number(l.qty || 0));
    const amt =
      idx === lines.length - 1
        ? round2(total - running)
        : round2((total * qty) / sumQty);
    running = round2(running + amt);
    return {
      ...l,
      allocated_amount: amt,
      commission_per_kg: qty > 0 ? round4(amt / qty) : null,
      is_manual: false,
    };
  });
}

export function allocateByProportionalValue(
  expenseTotal: number,
  lines: SalesInvoiceAllocationLine[],
): SalesInvoiceAllocationLine[] {
  const total = round2(expenseTotal);
  const sumVal = lines.reduce(
    (s, l) => s + Math.max(0, Number(l.line_value ?? Number(l.qty || 0) * Number(l.invoice_rate || 0))),
    0,
  );
  if (lines.length === 0 || sumVal <= 0) return lines.map((l) => ({ ...l, allocated_amount: 0, commission_per_kg: null, is_manual: false }));

  let running = 0;
  return lines.map((l, idx) => {
    const val = Math.max(0, Number(l.line_value ?? Number(l.qty || 0) * Number(l.invoice_rate || 0)));
    const amt =
      idx === lines.length - 1
        ? round2(total - running)
        : round2((total * val) / sumVal);
    running = round2(running + amt);
    const qty = Math.max(0, Number(l.qty || 0));
    return {
      ...l,
      line_value: round2(val),
      allocated_amount: amt,
      commission_per_kg: qty > 0 ? round4(amt / qty) : null,
      is_manual: false,
    };
  });
}

export function updateLineManualAmount(
  lines: SalesInvoiceAllocationLine[],
  salesInvoiceItemId: string,
  amount: number,
): SalesInvoiceAllocationLine[] {
  const cleanAmt = round2(amount);
  return lines.map((l) => {
    if (l.sales_invoice_item_id !== salesInvoiceItemId) return l;
    const qty = Math.max(0, Number(l.qty || 0));
    return {
      ...l,
      allocated_amount: cleanAmt,
      commission_per_kg: qty > 0 ? round4(cleanAmt / qty) : null,
      is_manual: true,
    };
  });
}

export function updateLinePerKgRate(
  lines: SalesInvoiceAllocationLine[],
  salesInvoiceItemId: string,
  ratePerKg: number,
): SalesInvoiceAllocationLine[] {
  const cleanRate = round4(ratePerKg);
  return lines.map((l) => {
    if (l.sales_invoice_item_id !== salesInvoiceItemId) return l;
    const qty = Math.max(0, Number(l.qty || 0));
    const amt = round2(qty * cleanRate);
    return {
      ...l,
      commission_per_kg: cleanRate,
      allocated_amount: amt,
      is_manual: true,
    };
  });
}

export function validateSalesInvoiceAllocations(
  expenseTotal: number,
  lines: SalesInvoiceAllocationLine[],
  tolerance = 0.05,
): SalesInvoiceAllocationValidation {
  const total = round2(expenseTotal);
  if (lines.length === 0) {
    return {
      expenseTotal: total,
      allocatedTotal: 0,
      remainingAmount: total,
      isUnallocated: true,
      isBalanced: true, // intentionally unallocated expenses are preserved
      isOverAllocated: false,
      hasDuplicates: false,
      hasNegative: false,
      errorMessage: null,
    };
  }

  const seen = new Set<string>();
  let hasDuplicates = false;
  let hasNegative = false;
  let allocatedTotal = 0;

  for (const l of lines) {
    if (seen.has(l.sales_invoice_item_id)) hasDuplicates = true;
    seen.add(l.sales_invoice_item_id);
    const amt = Number(l.allocated_amount || 0);
    if (!Number.isFinite(amt) || amt < 0) hasNegative = true;
    allocatedTotal = round2(allocatedTotal + (Number.isFinite(amt) ? amt : 0));
  }

  const remainingAmount = round2(total - allocatedTotal);
  const isOverAllocated = allocatedTotal > total + tolerance;
  const isBalanced = !hasDuplicates && !hasNegative && Math.abs(remainingAmount) <= tolerance;

  let errorMessage: string | null = null;
  if (hasDuplicates) errorMessage = 'Duplicate sales invoice item detected in allocation table.';
  else if (hasNegative) errorMessage = 'Allocated amounts must be zero or positive.';
  else if (isOverAllocated) {
    errorMessage = `Over-allocated by Rp ${Math.abs(remainingAmount).toLocaleString('en-US', { minimumFractionDigits: 2 })}.`;
  } else if (!isBalanced) {
    errorMessage = `Remaining unallocated amount is Rp ${remainingAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })}. Balance to 0 or remove all lines to leave intentionally unallocated.`;
  }

  return {
    expenseTotal: total,
    allocatedTotal,
    remainingAmount,
    isUnallocated: false,
    isBalanced,
    isOverAllocated,
    hasDuplicates,
    hasNegative,
    errorMessage,
  };
}

/**
 * Resolves the single header linked_sales_invoice_id safely:
 * - 1 unique invoice across allocations -> that invoice ID
 * - 0 or multiple unique invoices -> null (sales_order_allocations is authoritative)
 */
export function resolveSingleHeaderInvoiceId(lines: SalesInvoiceAllocationLine[]): string | null {
  const uniqueIds = Array.from(new Set(lines.map((l) => l.sales_invoice_id).filter(Boolean)));
  return uniqueIds.length === 1 ? uniqueIds[0] : null;
}

/**
 * Separates authoritative Inventory COGS, allocated Sales Commission, and Other Selling Expenses.
 * Never double-counts commission or mutates statutory GL values.
 */
export function computeCommercialProfitability(input: {
  netSales: number;
  inventoryCogs: number;
  salesCommission: number;
  otherSellingExpenses: number;
}): CommercialProfitabilityBreakdown {
  const netSales = round2(input.netSales);
  const inventoryCogs = round2(input.inventoryCogs);
  const salesCommission = round2(input.salesCommission);
  const otherSellingExpenses = round2(input.otherSellingExpenses);
  const totalCommercialCost = round2(inventoryCogs + salesCommission + otherSellingExpenses);
  const grossProfit = round2(netSales - inventoryCogs);
  const contributionAfterSellingExpenses = round2(grossProfit - salesCommission - otherSellingExpenses);

  return {
    netSales,
    inventoryCogs,
    salesCommission,
    otherSellingExpenses,
    totalCommercialCost,
    grossProfit,
    contributionAfterSellingExpenses,
    grossMarginPct: netSales > 0 ? round2((grossProfit / netSales) * 100) : null,
    contributionMarginPct:
      netSales > 0 ? round2((contributionAfterSellingExpenses / netSales) * 100) : null,
  };
}
