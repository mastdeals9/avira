import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  allocateByProportionalQty,
  allocateByProportionalValue,
  computeCommercialProfitability,
  resolveSingleHeaderInvoiceId,
  updateLineManualAmount,
  updateLinePerKgRate,
  validateSalesInvoiceAllocations,
} from '../src/utils/salesInvoiceExpenseAllocation.ts';

// Exact synthetic fixture based on production EXP/26/457 (total = Rp 9,270,893)
const EXP_457_TOTAL = 9270893;
const makeExp457Lines = () => [
  {
    allocation_type: 'sales_invoice_item',
    sales_invoice_id: 'si-065',
    invoice_number: 'SAPJ-26-065',
    invoice_date: '2026-10-01',
    customer_name: 'PT. Rania Kalani Indonesia',
    sales_invoice_item_id: 'sii-065',
    delivery_challan_id: 'dc-065',
    delivery_challan_item_id: 'dci-065',
    challan_number: 'DO-26-0066',
    sales_order_id: 'so-065',
    product_id: 'prod-035',
    product_name: 'Paracetamol USP',
    qty: 250,
    unit: 'kg',
    invoice_rate: 116350,
    line_value: 29087500,
    commission_per_kg: null,
    allocated_amount: 0,
    is_manual: true,
  },
  {
    allocation_type: 'sales_invoice_item',
    sales_invoice_id: 'si-068',
    invoice_number: 'SAPJ-26-068',
    invoice_date: '2026-10-07',
    customer_name: 'PT. Rania Kalani Indonesia',
    sales_invoice_item_id: 'sii-068',
    delivery_challan_id: 'dc-068',
    delivery_challan_item_id: 'dci-068',
    challan_number: 'DO-26-0069',
    sales_order_id: 'so-068',
    product_id: 'prod-035',
    product_name: 'Paracetamol USP',
    qty: 350,
    unit: 'kg',
    invoice_rate: 116350,
    line_value: 40722500,
    commission_per_kg: null,
    allocated_amount: 0,
    is_manual: true,
  },
  {
    allocation_type: 'sales_invoice_item',
    sales_invoice_id: 'si-069',
    invoice_number: 'SAPJ-26-069',
    invoice_date: '2026-10-07',
    customer_name: 'PT. Rania Kalani Indonesia',
    sales_invoice_item_id: 'sii-069',
    delivery_challan_id: 'dc-069',
    delivery_challan_item_id: 'dci-069',
    challan_number: 'DO-26-0070',
    sales_order_id: 'so-069',
    product_id: 'prod-035',
    product_name: 'Paracetamol USP',
    qty: 150,
    unit: 'kg',
    invoice_rate: 116350,
    line_value: 17452500,
    commission_per_kg: null,
    allocated_amount: 0,
    is_manual: true,
  },
  {
    allocation_type: 'sales_invoice_item',
    sales_invoice_id: 'si-073',
    invoice_number: 'SAPJ-26-073',
    invoice_date: '2026-10-27',
    customer_name: 'PT. Rania Kalani Indonesia',
    sales_invoice_item_id: 'sii-073',
    delivery_challan_id: 'dc-073',
    delivery_challan_item_id: 'dci-073',
    challan_number: 'DO-26-0073',
    sales_order_id: 'so-073',
    product_id: 'prod-0004',
    product_name: 'Dextromethorphan Hydrobromide USP',
    qty: 30,
    unit: 'kg',
    invoice_rate: 1466016,
    line_value: 43980480,
    commission_per_kg: null,
    allocated_amount: 0,
    is_manual: true,
  },
];

test('EXP/26/457 exact manual split balances to Rp 9,270,893 with null single header', () => {
  let lines = makeExp457Lines();
  lines = updateLineManualAmount(lines, 'sii-065', 2908750);
  lines = updateLineManualAmount(lines, 'sii-068', 4072250);
  lines = updateLineManualAmount(lines, 'sii-069', 1745250);
  lines = updateLineManualAmount(lines, 'sii-073', 544643);

  const val = validateSalesInvoiceAllocations(EXP_457_TOTAL, lines);
  assert.equal(val.allocatedTotal, 9270893);
  assert.equal(val.remainingAmount, 0);
  assert.equal(val.isBalanced, true);
  assert.equal(val.isOverAllocated, false);
  assert.equal(resolveSingleHeaderInvoiceId(lines), null);
  // 10% commission on Paracetamol lines (11,635/kg!)
  assert.equal(lines[0].commission_per_kg, 11635);
  assert.equal(lines[1].commission_per_kg, 11635);
  assert.equal(lines[2].commission_per_kg, 11635);
});

test('per-kg rate mode updates allocated amount accurately', () => {
  let lines = makeExp457Lines();
  lines = updateLinePerKgRate(lines, 'sii-065', 11635);
  lines = updateLinePerKgRate(lines, 'sii-068', 11635);
  lines = updateLinePerKgRate(lines, 'sii-069', 11635);
  assert.equal(lines[0].allocated_amount, 2908750);
  assert.equal(lines[1].allocated_amount, 4072250);
  assert.equal(lines[2].allocated_amount, 1745250);
});

test('proportional qty and value allocations conserve exact expense total', () => {
  const byQty = allocateByProportionalQty(EXP_457_TOTAL, makeExp457Lines());
  assert.equal(
    Math.round(byQty.reduce((s, l) => s + l.allocated_amount, 0) * 100) / 100,
    EXP_457_TOTAL,
  );
  const byVal = allocateByProportionalValue(EXP_457_TOTAL, makeExp457Lines());
  assert.equal(
    Math.round(byVal.reduce((s, l) => s + l.allocated_amount, 0) * 100) / 100,
    EXP_457_TOTAL,
  );
});

test('validation rejects duplicates, negatives, over-allocation, and unbalanced totals; preserves empty', () => {
  assert.equal(validateSalesInvoiceAllocations(EXP_457_TOTAL, []).isUnallocated, true);
  assert.equal(validateSalesInvoiceAllocations(EXP_457_TOTAL, []).isBalanced, true);

  const dup = [makeExp457Lines()[0], makeExp457Lines()[0]];
  assert.equal(validateSalesInvoiceAllocations(100, dup).hasDuplicates, true);

  const neg = updateLineManualAmount([makeExp457Lines()[0]], 'sii-065', -10);
  assert.equal(validateSalesInvoiceAllocations(100, neg).hasNegative, true);

  const over = updateLineManualAmount([makeExp457Lines()[0]], 'sii-065', 500);
  assert.equal(validateSalesInvoiceAllocations(100, over).isOverAllocated, true);
  assert.equal(validateSalesInvoiceAllocations(100, over).isBalanced, false);
});

test('commercial profitability separates COGS, commission, and other selling expenses without double counting', () => {
  const res = computeCommercialProfitability({
    netSales: 29087500,
    inventoryCogs: 21000000,
    salesCommission: 2908750,
    otherSellingExpenses: 250000,
  });
  assert.equal(res.grossProfit, 8087500);
  assert.equal(res.totalCommercialCost, 24158750);
  assert.equal(res.contributionAfterSellingExpenses, 4928750);
  assert.equal(res.grossMarginPct, 27.8);
  assert.equal(res.contributionMarginPct, 16.94);
});

test('ExpenseManager wires SalesInvoiceExpenseAllocator and SQL proposal protects GL/audit', () => {
  const em = fs.readFileSync(
    new URL('../src/components/finance/ExpenseManager.tsx', import.meta.url),
    'utf8',
  );
  const sql = fs.readFileSync(
    new URL('../supabase/proposals/20261231_multi_invoice_expense_allocation.sql', import.meta.url),
    'utf8',
  );
  assert.match(em, /SalesInvoiceExpenseAllocator/);
  assert.match(em, /requiresDC \|\| rules\.salesInvoice === 'show'/);
  assert.match(sql, /finance_expense_allocation_audit_log/);
  assert.match(sql, /get_sales_profitability_line_expense_breakdown/);
  assert.match(sql, /Duplicate allocation line detected/);
  assert.match(sql, /Allocated amounts cannot be negative/);
});
