/**
 * PSAK 207 / IAS 7 Direct-Method Cash Flow Statement model.
 *
 * Classifies cash movements strictly from verified chart_of_accounts codes:
 * - Cash & Bank accounts: code starting with '110' or '111' (e.g. 1110, 111101, 111102)
 * - Internal cash transfers (all lines in cash/bank or source_module fund_transfer/contra):
 *   EXCLUDED from cash flow totals (disclosed separately for transparency).
 * - Investing: Fixed / Long-term assets ('12xx')
 * - Financing: Director loan ('2105'), Long-term loans ('22xx'), Equity capital/drawings ('31xx')
 * - FX Effects: FX revaluation / FX gain-loss ('72xx', '73xx', or source_module containing 'fx_reval')
 * - Operating: Working capital & P&L ('112x'..'119x', '211x'..'219x' excl. '2105', '4xxx', '5xxx', '6xxx', '70xx', '71xx', '74xx'..'79xx')
 * - Unclassified: Any account not covered above — NEVER guessed.
 */

export type CashFlowSection =
  | 'operating'
  | 'investing'
  | 'financing'
  | 'fx_effect'
  | 'unclassified';

export interface CashJournalLineInput {
  journal_entry_id: string;
  entry_date: string;
  source_module: string | null;
  account_code: string;
  account_name: string;
  debit: number;
  credit: number;
}

export interface CashFlowLineItem {
  code: string;
  name: string;
  inflow: number;
  outflow: number;
  net: number;
}

export interface CashFlowSectionSummary {
  id: CashFlowSection;
  label: string;
  items: CashFlowLineItem[];
  totalInflow: number;
  totalOutflow: number;
  netCashFlow: number;
}

export interface CashFlowModel {
  openingCash: number;
  closingCash: number;
  expectedClosingCash: number;
  reconciliationDiff: number;
  isReconciled: boolean;
  netCashMovement: number;
  excludedTransferCount: number;
  excludedTransferGrossVolume: number;
  sections: {
    operating: CashFlowSectionSummary;
    investing: CashFlowSectionSummary;
    financing: CashFlowSectionSummary;
    fx_effect: CashFlowSectionSummary;
    unclassified: CashFlowSectionSummary;
  };
}

export function isCashAccountCode(code: string | null | undefined): boolean {
  const c = String(code ?? '').trim();
  return c.startsWith('111') || c.startsWith('110');
}

export function classifyCashFlowCounterpart(
  accountCode: string | null | undefined,
  sourceModule?: string | null,
): CashFlowSection {
  const code = String(accountCode ?? '').trim();
  const src = String(sourceModule ?? '').trim().toLowerCase();

  if (src.includes('fx_reval') || code.startsWith('72') || code.startsWith('73')) {
    return 'fx_effect';
  }
  if (code.startsWith('12') || code === '1310') {
    return 'investing';
  }
  if (code === '2105' || code.startsWith('22') || code.startsWith('31')) {
    return 'financing';
  }
  if (
    /^11[2-9]/.test(code) ||
    code.startsWith('211') ||
    code.startsWith('212') ||
    code.startsWith('213') ||
    code.startsWith('214') ||
    code.startsWith('4') ||
    code.startsWith('5') ||
    code.startsWith('6') ||
    code.startsWith('70') ||
    code.startsWith('71') ||
    /^7[4-9]/.test(code)
  ) {
    return 'operating';
  }
  return 'unclassified';
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function makeSection(
  id: CashFlowSection,
  label: string,
  map: Map<string, CashFlowLineItem>,
): CashFlowSectionSummary {
  const items = Array.from(map.values())
    .map((it) => ({
      ...it,
      inflow: round2(it.inflow),
      outflow: round2(it.outflow),
      net: round2(it.inflow - it.outflow),
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const totalInflow = round2(items.reduce((s, it) => s + it.inflow, 0));
  const totalOutflow = round2(items.reduce((s, it) => s + it.outflow, 0));
  return {
    id,
    label,
    items,
    totalInflow,
    totalOutflow,
    netCashFlow: round2(totalInflow - totalOutflow),
  };
}

export function buildCashFlowModel(params: {
  openingCash: number;
  closingCash: number;
  periodJournalLines: CashJournalLineInput[];
}): CashFlowModel {
  const byJournal = new Map<string, CashJournalLineInput[]>();
  for (const line of params.periodJournalLines) {
    const arr = byJournal.get(line.journal_entry_id) ?? [];
    arr.push(line);
    byJournal.set(line.journal_entry_id, arr);
  }

  const buckets: Record<CashFlowSection, Map<string, CashFlowLineItem>> = {
    operating: new Map(),
    investing: new Map(),
    financing: new Map(),
    fx_effect: new Map(),
    unclassified: new Map(),
  };

  let excludedTransferCount = 0;
  let excludedTransferGrossVolume = 0;

  for (const [, lines] of byJournal) {
    const cashLines = lines.filter((l) => isCashAccountCode(l.account_code));
    if (cashLines.length === 0) continue;

    const nonCashLines = lines.filter((l) => !isCashAccountCode(l.account_code));
    const src = String(lines[0]?.source_module ?? '').toLowerCase();
    const isInternalTransfer =
      nonCashLines.length === 0 || src === 'fund_transfer' || src === 'contra';

    if (isInternalTransfer) {
      excludedTransferCount += 1;
      excludedTransferGrossVolume += cashLines.reduce((s, l) => s + Number(l.debit || 0), 0);
      continue;
    }

    const netCashForJournal = cashLines.reduce(
      (s, l) => s + Number(l.debit || 0) - Number(l.credit || 0),
      0,
    );
    if (Math.abs(netCashForJournal) < 0.005) continue;

    // Allocate cash movement proportionally across non-cash counterpart lines
    const weights = nonCashLines.map((l) =>
      Math.abs(Number(l.credit || 0) - Number(l.debit || 0)),
    );
    const totalWeight = weights.reduce((s, w) => s + w, 0);
    if (totalWeight < 0.005) continue;

    for (let i = 0; i < nonCashLines.length; i += 1) {
      const cp = nonCashLines[i];
      const share = (netCashForJournal * weights[i]) / totalWeight;
      const section = classifyCashFlowCounterpart(cp.account_code, cp.source_module);
      const existing = buckets[section].get(cp.account_code) ?? {
        code: cp.account_code,
        name: cp.account_name,
        inflow: 0,
        outflow: 0,
        net: 0,
      };
      if (share >= 0) existing.inflow += share;
      else existing.outflow += Math.abs(share);
      buckets[section].set(cp.account_code, existing);
    }
  }

  const operating = makeSection('operating', 'Operating Activities', buckets.operating);
  const investing = makeSection('investing', 'Investing Activities', buckets.investing);
  const financing = makeSection('financing', 'Financing Activities', buckets.financing);
  const fx_effect = makeSection('fx_effect', 'FX Effects on Cash & Bank', buckets.fx_effect);
  const unclassified = makeSection('unclassified', 'Unclassified (Requires Review)', buckets.unclassified);

  const openingCash = round2(params.openingCash);
  const closingCash = round2(params.closingCash);
  const netCashMovement = round2(
    operating.netCashFlow +
      investing.netCashFlow +
      financing.netCashFlow +
      fx_effect.netCashFlow +
      unclassified.netCashFlow,
  );
  const expectedClosingCash = round2(openingCash + netCashMovement);
  const reconciliationDiff = round2(closingCash - expectedClosingCash);

  return {
    openingCash,
    closingCash,
    expectedClosingCash,
    reconciliationDiff,
    isReconciled: Math.abs(reconciliationDiff) <= 0.05,
    netCashMovement,
    excludedTransferCount,
    excludedTransferGrossVolume: round2(excludedTransferGrossVolume),
    sections: {
      operating,
      investing,
      financing,
      fx_effect,
      unclassified,
    },
  };
}
