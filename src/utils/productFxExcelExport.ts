import ExcelJS from 'exceljs';
import type { PendingFxItem, ProductFxDetailRow } from './productFxLossReport';

export interface UnmatchedPiExposure {
  supplier_name: string;
  pi_number: string;
  unsold_unmatched_usd: number;
  unallocated_share_pct: number;
  pi_unpaid_usd: number;
}

const IDR_FMT = '#,##0.00;(#,##0.00);"-"';
const USD_FMT = '$#,##0.00;($#,##0.00);"-"';
const USD_UNIT_FMT = '$#,##0.0000;($#,##0.0000);"-"';
const QTY_FMT = '#,##0.###;(#,##0.###);"-"';

export interface ProductFxWorkbookSummary {
  netCommercialFxIdr: number;
  approxCommercialFxUsd: number | null;
  totalUsdSettled: number;
  avgWeightedPayRate: number;
  totalAwaitingPaymentUsd: number;
  totalUnresolvedUsd: number;
  totalGrossProfitIdr: number;
  totalRevenueIdr: number;
  totalCogsIdr: number;
  pendingCount: number;
  salesReturnsIdr?: number;
  netSalesIdr?: number;
  cogsTrueupIdr?: number;
  preReturnCogsIdr?: number;
  returnCogsReversalIdr?: number;
  netProductCogsIdr?: number;
  totalOpenUsdExposure?: number;
}

export interface ProductFxWorkbookAccountingFx {
  totalNetAccountingFx: number;
  netRealized: number;
  netUnrealized: number;
}

/**
 * Pure ExcelJS workbook builder for the Product FX Loss Report.
 * Ensures numeric cells stay numeric with explicit IDR/USD formats.
 */
export function buildProductFxWorkbook(params: {
  startDate: string;
  endDate: string;
  summary: ProductFxWorkbookSummary;
  accountingFx: ProductFxWorkbookAccountingFx;
  excludedCancelledCount: number;
  filteredRows: ProductFxDetailRow[];
  filteredPendingItems: PendingFxItem[];
  companyName?: string;
  unmatchedPiExposures: UnmatchedPiExposure[];
}): ExcelJS.Workbook {
  const {
    startDate,
    endDate,
    summary,
    accountingFx,
    excludedCancelledCount,
    filteredRows,
    filteredPendingItems,
    unmatchedPiExposures,
  } = params;

  const wb = new ExcelJS.Workbook();
  wb.creator = params.companyName ? `AVIRA ERP / ${params.companyName}` : 'AVIRA ERP';
  wb.created = new Date();

  const wsSummary = wb.addWorksheet('FX Summary');
  wsSummary.addRow(['Metric', 'Value']);
  wsSummary.getRow(1).font = { bold: true };

  const salesReturnsIdr = Number(summary.salesReturnsIdr ?? 0);
  const netSalesIdr = Number(summary.netSalesIdr ?? Math.round((summary.totalRevenueIdr - salesReturnsIdr) * 100) / 100);
  const cogsTrueupIdr = Number(summary.cogsTrueupIdr ?? 0);
  const preReturnCogsIdr = Number(summary.preReturnCogsIdr ?? Math.round((summary.totalCogsIdr + cogsTrueupIdr) * 100) / 100);
  const returnCogsReversalIdr = Number(summary.returnCogsReversalIdr ?? 0);
  const netProductCogsIdr = Number(summary.netProductCogsIdr ?? Math.round((preReturnCogsIdr - returnCogsReversalIdr) * 100) / 100);
  const netProductGrossProfitIdr = Math.round((netSalesIdr - netProductCogsIdr) * 100) / 100;
  const fxScopeDiffIdr = Math.round((accountingFx.netRealized - summary.netCommercialFxIdr) * 100) / 100;
  const unallocatedExposureUsd = Math.round(
    unmatchedPiExposures.reduce((s, u) => s + Number(u.unsold_unmatched_usd || 0), 0) * 100
  ) / 100;
  const totalOpenUsdExposure = Number(
    summary.totalOpenUsdExposure ?? Math.round((summary.totalAwaitingPaymentUsd + unallocatedExposureUsd) * 100) / 100
  );

  const summaryRows: Array<[string, string | number, string?]> = [
    ['Reporting Date Range', `${startDate || 'All'} to ${endDate || 'All'}`],
    ['Actual Invoice Revenue (Gross, IDR excl. PPN)', summary.totalRevenueIdr, IDR_FMT],
    ['Sales Returns (Approved Credit Notes, IDR)', -salesReturnsIdr, IDR_FMT],
    ['Net Sales (IDR)', netSalesIdr, IDR_FMT],
    ['Original Sales-Line COGS (Before True-Up, IDR)', summary.totalCogsIdr, IDR_FMT],
    ['Historical COGS True-Up (Selected Period, IDR)', cogsTrueupIdr, IDR_FMT],
    ['Pre-Return Product COGS (Canonical, IDR)', preReturnCogsIdr, IDR_FMT],
    ['Return COGS Reversal (IDR)', -returnCogsReversalIdr, IDR_FMT],
    ['Net Product COGS (Reconciled to Sales Profitability, IDR)', netProductCogsIdr, IDR_FMT],
    ['Net Product Gross Profit after COGS (IDR)', netProductGrossProfitIdr, IDR_FMT],
    ['Commercial FX Rate Effect (Sold USD Layers, IDR)', summary.netCommercialFxIdr, IDR_FMT],
    ['Commercial FX Rate Effect (Approx USD, Resolved Only)', summary.approxCommercialFxUsd ?? '—', summary.approxCommercialFxUsd != null ? USD_FMT : undefined],
    ['Commercial USD Cost Settled', summary.totalUsdSettled, USD_FMT],
    ['Weighted Supplier Payment Rate (IDR/USD)', summary.avgWeightedPayRate || '—', summary.avgWeightedPayRate > 0 ? IDR_FMT : undefined],
    ['Awaiting Payment USD (Sold Unpaid USD Cost)', summary.totalAwaitingPaymentUsd, USD_FMT],
    ['Unallocated / Unsold USD Purchase Exposure', unallocatedExposureUsd, USD_FMT],
    ['Total Open USD Exposure (AP Ledger)', totalOpenUsdExposure, USD_FMT],
    ['Missing Settlement Evidence (Paid USD without Bank JE)', summary.totalUnresolvedUsd, USD_FMT],
    ['Pending Purchase / Batch Allocation Count', summary.pendingCount, '#,##0'],
    ['Excluded Cancelled Sales Orders', excludedCancelledCount, '#,##0'],
    ['---', '---'],
    ['Net Accounting FX Gain/Loss (GL 4930 - GL 7300, Separate)', accountingFx.totalNetAccountingFx, IDR_FMT],
    ['Realised Accounting FX (Net IDR)', accountingFx.netRealized, IDR_FMT],
    ['Unrealised Accounting FX (Net IDR)', accountingFx.netUnrealized, IDR_FMT],
    ['Scope Diff: GL Realised FX minus Commercial FX (IDR)', fxScopeDiffIdr, IDR_FMT],
  ];
  for (const [metric, val, fmt] of summaryRows) {
    const r = wsSummary.addRow([metric, val]);
    if (typeof val === 'number' && fmt) {
      r.getCell(2).numFmt = fmt;
    }
  }
  wsSummary.getColumn(1).width = 56;
  wsSummary.getColumn(2).width = 26;

  const wsDetail = wb.addWorksheet('Product FX Detail');
  wsDetail.addRow([
    'Sales Invoice Number',
    'Actual Invoice Currency',
    'Product Name',
    'Unit',
    'Quantity',
    'Actual Selling Price (IDR/unit)',
    'Actual Invoice Revenue (IDR excl. PPN)',
    'SO USD Quote Equivalent (reference only)',
    'SO Conversion Rate',
    'Purchase Invoice Number',
    'FX Settlement Status',
    'Actual Purchase Price (USD/unit)',
    'Purchase Recognition Rate',
    'Supplier Payment Rate',
    'Settled USD Amount',
    'Actual COGS (IDR)',
    'Commercial FX Rate Effect (IDR, Resolved Only)',
    'Gross Profit after COGS (IDR)',
    'Batch Number',
    'Source Line ID',
  ]);
  wsDetail.getRow(1).font = { bold: true };

  for (const r of filteredRows) {
    const isIdr = r.fx_settlement_status === 'FX Not Applicable';
    const row = wsDetail.addRow([
      r.si_number,
      r.actual_invoice_currency,
      r.product_name,
      r.product_unit,
      r.invoiced_qty,
      r.selling_price_per_unit,
      r.invoiced_revenue_idr,
      r.so_usd_quote_equivalent ?? '—',
      r.so_rate ?? '—',
      r.purchase_invoice_number,
      r.fx_settlement_status,
      isIdr ? 'FX Not Applicable' : (r.actual_purchase_price_usd ?? r.fx_settlement_status),
      isIdr ? 'FX Not Applicable' : (r.purchase_recognition_rate ?? '—'),
      isIdr ? 'FX Not Applicable' : (r.supplier_payment_rate_weighted ?? r.fx_settlement_status),
      isIdr ? 0 : r.usd_cost_settled,
      r.actual_cogs_idr ?? r.fx_settlement_status,
      isIdr ? 'FX Not Applicable' : (r.commercial_fx_gain_loss_idr ?? r.fx_settlement_status),
      r.product_gross_profit_idr ?? r.fx_settlement_status,
      r.batch_number || '—',
      r.id,
    ]);
    row.getCell(5).numFmt = QTY_FMT;
    row.getCell(6).numFmt = IDR_FMT;
    row.getCell(7).numFmt = IDR_FMT;
    if (typeof row.getCell(8).value === 'number') row.getCell(8).numFmt = USD_FMT;
    if (typeof row.getCell(9).value === 'number') row.getCell(9).numFmt = IDR_FMT;
    if (typeof row.getCell(12).value === 'number') row.getCell(12).numFmt = USD_UNIT_FMT;
    if (typeof row.getCell(13).value === 'number') row.getCell(13).numFmt = IDR_FMT;
    if (typeof row.getCell(14).value === 'number') row.getCell(14).numFmt = IDR_FMT;
    row.getCell(15).numFmt = USD_FMT;
    if (typeof row.getCell(16).value === 'number') row.getCell(16).numFmt = IDR_FMT;
    if (typeof row.getCell(17).value === 'number') row.getCell(17).numFmt = IDR_FMT;
    if (typeof row.getCell(18).value === 'number') row.getCell(18).numFmt = IDR_FMT;
  }

  const distinctInvoiceCount = new Set(filteredRows.map((r) => r.si_id)).size;
  const totalRow = wsDetail.addRow([
    'TOTAL',
    '',
    `${distinctInvoiceCount} Distinct Invoices (${filteredRows.length} Lines)`,
    '',
    '',
    '',
    summary.totalRevenueIdr,
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    summary.totalUsdSettled,
    summary.totalCogsIdr,
    summary.netCommercialFxIdr,
    summary.totalGrossProfitIdr,
    '',
    '',
  ]);
  totalRow.font = { bold: true };
  totalRow.getCell(7).numFmt = IDR_FMT;
  totalRow.getCell(15).numFmt = USD_FMT;
  totalRow.getCell(16).numFmt = IDR_FMT;
  totalRow.getCell(17).numFmt = IDR_FMT;
  totalRow.getCell(18).numFmt = IDR_FMT;

  wsDetail.columns.forEach((col, i) => {
    col.width = i === 2 ? 28 : 18;
  });

  const wsPending = wb.addWorksheet('Pending - Unmatched Items');
  wsPending.addRow(['Category', 'Sales Order', 'Order Date', 'Customer', 'Product', 'Pending Qty', 'Planned Procurement']);
  wsPending.getRow(1).font = { bold: true };
  for (const p of filteredPendingItems) {
    wsPending.addRow([
      p.pending_status,
      p.so_number,
      p.so_date,
      p.customer_name,
      p.product_name,
      `${p.pending_qty} ${p.product_unit}`,
      p.planned_po_note || '—',
    ]);
  }
  for (const u of unmatchedPiExposures) {
    wsPending.addRow([
      'Unallocated USD Purchase Exposure',
      '—',
      '—',
      u.supplier_name,
      `PI ${u.pi_number}`,
      `USD ${u.unsold_unmatched_usd.toFixed(2)}`,
      `Unallocated ${u.unallocated_share_pct}% (Unpaid USD ${u.pi_unpaid_usd.toFixed(2)})`,
    ]);
  }
  wsPending.columns.forEach((col) => {
    col.width = 24;
  });

  return wb;
}
