import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import {
  formatIdrCode,
  formatUsdCode,
  type FundStatementSummary,
  type WorkingCapitalReportResult,
  type WorkingCapitalRequestCalculation,
} from './workingCapitalEngine';

export interface WorkingCapitalExportOptions {
  report: WorkingCapitalReportResult;
  activeSummary: FundStatementSummary;
  requestCalc?: WorkingCapitalRequestCalculation | null;
  periodLabel: string;
}

export function exportWorkingCapitalExcel(opts: WorkingCapitalExportOptions): void {
  const { report, activeSummary, requestCalc, periodLabel } = opts;
  const wb = XLSX.utils.book_new();

  // Sheet 1: Primary Monthly Statement (DATE | SUBJECT | CREDIT | DEBIT | BALANCE)
  const stmtRows: any[][] = [
    ['PT. SHUBHAM ANZEN PHARMA JAYA'],
    [`Working Capital & Fund Utilisation — ${activeSummary.fundName}`],
    [`Period: ${periodLabel} (${report.startDate} to ${report.endDate})`, '', '', 'Base Currency:', 'IDR'],
    ['', '', '', 'Display USD/IDR Rate:', report.displayUsdIdrRate],
    [],
    ['SUMMARY (IDR & USD)', 'IDR', 'USD'],
    ['Opening Balance', activeSummary.openingBalanceIdr, activeSummary.openingBalanceUsd],
    ['Total Funds Received / Credits', activeSummary.totalCreditsIdr, activeSummary.totalCreditsUsd],
    ['Total Cash Utilisation / Debits', activeSummary.totalDebitsIdr, activeSummary.totalDebitsUsd],
    ['Closing Available Balance / (Shortage)', activeSummary.closingBalanceIdr, activeSummary.closingBalanceUsd],
    [],
    ['DATE', 'SUBJECT', 'CREDIT (IDR)', 'DEBIT (IDR)', 'BALANCE (IDR)'],
    ['Opening', 'Opening Balance Carried Forward', '', '', activeSummary.openingBalanceIdr],
  ];

  for (const row of activeSummary.rows) {
    stmtRows.push([
      row.date,
      row.subject,
      row.creditIdr > 0 ? row.creditIdr : '',
      row.debitIdr > 0 ? row.debitIdr : '',
      row.balanceIdr,
    ]);
  }

  stmtRows.push([
    'TOTAL',
    'Period Totals & Closing Balance',
    activeSummary.totalCreditsIdr,
    activeSummary.totalDebitsIdr,
    activeSummary.closingBalanceIdr,
  ]);

  if (activeSummary.receiptsInPeriod.length > 0) {
    stmtRows.push([]);
    stmtRows.push(['USD REMITTANCES RECEIVED IN PERIOD (HISTORICAL RATES PRESERVED)']);
    stmtRows.push(['DATE', 'SENDER', 'USD SENT', 'EXCHANGE RATE (IDR/USD)', 'IDR RECEIVED', 'BANK CHARGES (IDR)', 'BANK REF']);
    for (const rc of activeSummary.receiptsInPeriod) {
      stmtRows.push([
        rc.receiptDate,
        rc.sender,
        rc.usdAmount,
        rc.exchangeRate,
        rc.idrReceived,
        rc.bankChargesIdr,
        rc.bankReference || '',
      ]);
    }
  }

  if (requestCalc) {
    stmtRows.push([]);
    stmtRows.push(['NEXT WORKING CAPITAL REQUEST']);
    stmtRows.push(['Current Available / (Shortage)', requestCalc.currentBalanceIdr]);
    stmtRows.push(['+ Upcoming Unpaid Obligations', requestCalc.upcomingUnpaidObligationsIdr]);
    stmtRows.push(['+ Predicted Future Expenses', requestCalc.predictedFutureExpensesIdr]);
    stmtRows.push(['+ Safety Buffer', requestCalc.safetyBufferIdr]);
    stmtRows.push(['- Confirmed Future Receipts', requestCalc.confirmedFutureReceiptsIdr]);
    stmtRows.push(['Recommended Request (IDR)', requestCalc.recommendedIdr]);
    stmtRows.push(['Confirmed Request (IDR)', requestCalc.adjustedIdr]);
    stmtRows.push(['Expected USD/IDR Rate', requestCalc.expectedUsdIdrRate]);
    stmtRows.push(['Confirmed Request (USD)', requestCalc.requestedUsd]);
  }

  const wsMain = XLSX.utils.aoa_to_sheet(stmtRows);
  wsMain['!cols'] = [{ wch: 14 }, { wch: 52 }, { wch: 18 }, { wch: 18 }, { wch: 20 }];
  XLSX.utils.book_append_sheet(wb, wsMain, 'Monthly Statement');

  // Sheet 2: Consolidated Fund Summary
  const consRows: any[][] = [
    ['PT. SHUBHAM ANZEN PHARMA JAYA — Consolidated Working Capital Summary'],
    [`Period: ${report.startDate} to ${report.endDate}`],
    [],
    [
      'Fund',
      'Funding Source',
      'Opening (IDR)',
      'Credits (IDR)',
      'Debits (IDR)',
      'Closing (IDR)',
      'Closing (USD)',
    ],
    ...report.fundSummaries.map((f) => [
      f.fundName,
      f.fundingSource,
      f.openingBalanceIdr,
      f.totalCreditsIdr,
      f.totalDebitsIdr,
      f.closingBalanceIdr,
      f.closingBalanceUsd,
    ]),
    [
      report.consolidatedSummary.fundName,
      report.consolidatedSummary.fundingSource,
      report.consolidatedSummary.openingBalanceIdr,
      report.consolidatedSummary.totalCreditsIdr,
      report.consolidatedSummary.totalDebitsIdr,
      report.consolidatedSummary.closingBalanceIdr,
      report.consolidatedSummary.closingBalanceUsd,
    ],
  ];
  const wsCons = XLSX.utils.aoa_to_sheet(consRows);
  wsCons['!cols'] = [{ wch: 38 }, { wch: 24 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsCons, 'Consolidated Summary');

  // Sheet 3: Tax, Capex & Classification Breakdown + GL Bridge
  const supportRows: any[][] = [
    ['NET CONSOLIDATED BANK & CASH GL RECONCILIATION'],
    ['Posted Net GL Bank & Petty Cash Outflows (journal_entry_lines, IDR)', report.glBridge.glBankAndCashOutflowsIdr],
    ['Less: Unmatched / Direct GL Bank & Cash Outflows (IDR)', report.glBridge.unmatchedGlOutflowsIdr],
    ['Working Capital External Utilisation (IDR)', report.glBridge.workingCapitalExternalDebitsIdr],
    ['Unallocated / Review Bucket (IDR)', report.glBridge.unallocatedDebitsIdr],
    ['Unexplained GL Reconciliation Variance (IDR)', report.glBridge.unexplainedVarianceIdr],
    [],
    ['GROSS BANK STATEMENT RECONCILIATION (REFERENCE)'],
    ['Gross Bank Statement Debits (IDR)', report.glBridge.bankStatementDebitsIdr],
    ['Excluded Internal Transfers & PC Replenishments (Net 0 in GL, IDR)', report.glBridge.excludedInternalTransfersIdr],
    ['Unmatched Bank Statement Debits (IDR)', report.glBridge.unmatchedBankDebitsIdr],
    [],
    ['UNALLOCATED / REVIEW EXCEPTIONS'],
    ['DATE', 'SUBJECT', 'DEBIT (IDR)', 'SOURCE TYPE', 'REFERENCE'],
    ...report.unallocatedRows.map((u) => [u.date, u.subject, u.debitIdr, u.sourceType, u.referenceNumber || '']),
  ];
  const wsSupport = XLSX.utils.aoa_to_sheet(supportRows);
  wsSupport['!cols'] = [{ wch: 14 }, { wch: 52 }, { wch: 18 }, { wch: 16 }, { wch: 20 }];
  XLSX.utils.book_append_sheet(wb, wsSupport, 'GL Bridge & Exceptions');

  const safeFund = activeSummary.fundName.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 28);
  XLSX.writeFile(wb, `Working_Capital_${safeFund}_${report.startDate}_${report.endDate}.xlsx`);
}

export function exportWorkingCapitalPdf(opts: WorkingCapitalExportOptions): void {
  const { report, activeSummary, requestCalc, periodLabel } = opts;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  let y = 14;

  const checkPage = (needed = 8) => {
    if (y + needed > 282) {
      doc.addPage();
      y = 14;
    }
  };

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('PT. SHUBHAM ANZEN PHARMA JAYA', 14, y);
  y += 5.5;
  doc.setFontSize(10);
  doc.text(`Working Capital & Fund Utilisation — ${activeSummary.fundName}`, 14, y);
  y += 5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text(`Period: ${periodLabel} (${report.startDate} to ${report.endDate}) | Base: IDR | Display Rate: ${report.displayUsdIdrRate.toLocaleString('en-US')} IDR/USD`, 14, y);
  y += 6;

  // Compact IDR & USD Summary Box
  doc.setDrawColor(200);
  doc.rect(14, y, pageWidth - 28, 22);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.text(`Opening Balance: ${formatIdrCode(activeSummary.openingBalanceIdr)} (${formatUsdCode(activeSummary.openingBalanceUsd)})`, 17, y + 5.5);
  doc.text(`Funds Received (Credit): ${formatIdrCode(activeSummary.totalCreditsIdr)} (${formatUsdCode(activeSummary.totalCreditsUsd)})`, 17, y + 10.5);
  doc.text(`Cash Utilisation (Debit): ${formatIdrCode(activeSummary.totalDebitsIdr)} (${formatUsdCode(activeSummary.totalDebitsUsd)})`, 17, y + 15.5);
  doc.text(`Closing Balance: ${formatIdrCode(activeSummary.closingBalanceIdr)} (${formatUsdCode(activeSummary.closingBalanceUsd)})`, 17, y + 20.5);
  y += 27;

  // Table Header: DATE | SUBJECT | CREDIT | DEBIT | BALANCE
  const drawHeader = () => {
    doc.setFillColor(241, 245, 249);
    doc.rect(14, y - 3.5, pageWidth - 28, 5.5, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.text('DATE', 15, y);
    doc.text('SUBJECT', 36, y);
    doc.text('CREDIT (IDR)', 135, y, { align: 'right' });
    doc.text('DEBIT (IDR)', 165, y, { align: 'right' });
    doc.text('BALANCE (IDR)', 195, y, { align: 'right' });
    y += 5;
  };
  drawHeader();

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.text('Opening', 15, y);
  doc.text('Opening Balance Carried Forward', 36, y);
  doc.text(formatIdrCode(activeSummary.openingBalanceIdr), 195, y, { align: 'right' });
  y += 4.5;

  for (const row of activeSummary.rows) {
    checkPage(6);
    if (y === 14) drawHeader();
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.2);
    doc.text(row.date, 15, y);
    const subj = row.subject.length > 48 ? `${row.subject.slice(0, 45)}...` : row.subject;
    doc.text(subj, 36, y);
    if (row.creditIdr > 0) doc.text(formatIdrCode(row.creditIdr), 135, y, { align: 'right' });
    if (row.debitIdr > 0) doc.text(formatIdrCode(row.debitIdr), 165, y, { align: 'right' });
    doc.text(formatIdrCode(row.balanceIdr), 195, y, { align: 'right' });
    y += 4.3;
  }

  checkPage(12);
  y += 1.5;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.line(14, y - 3, pageWidth - 14, y - 3);
  doc.text('TOTAL', 15, y);
  doc.text('Period Totals & Closing Balance', 36, y);
  doc.text(formatIdrCode(activeSummary.totalCreditsIdr), 135, y, { align: 'right' });
  doc.text(formatIdrCode(activeSummary.totalDebitsIdr), 165, y, { align: 'right' });
  doc.text(formatIdrCode(activeSummary.closingBalanceIdr), 195, y, { align: 'right' });
  y += 7;

  if (requestCalc) {
    checkPage(20);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text('Next Working Capital Request', 14, y);
    y += 4.5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.text(
      `Requested: ${formatIdrCode(requestCalc.adjustedIdr)} | Equivalent: ${formatUsdCode(requestCalc.requestedUsd)} (@ ${requestCalc.expectedUsdIdrRate.toLocaleString('en-US')} IDR/USD)`,
      14,
      y,
    );
  }

  const safeFund = activeSummary.fundName.replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 28);
  doc.save(`Working_Capital_${safeFund}_${report.startDate}_${report.endDate}.pdf`);
}
