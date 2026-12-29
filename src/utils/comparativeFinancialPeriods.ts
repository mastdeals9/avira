export type ComparativeMode = 'none' | 'prev_period' | 'prev_year' | 'ytd';

export interface DatePeriodRange {
  startDate: string;
  endDate: string;
  label: string;
}

function parseIsoUtc(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
}

function toIsoUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function shiftYearIso(iso: string, deltaYears: number): string {
  const dt = parseIsoUtc(iso);
  dt.setUTCFullYear(dt.getUTCFullYear() + deltaYears);
  return toIsoUtc(dt);
}

/**
 * Compute comparative date ranges without timezone drift.
 */
export function resolveComparativeRange(
  startDate: string,
  endDate: string,
  mode: ComparativeMode,
): DatePeriodRange | null {
  if (mode === 'none') return null;

  if (mode === 'prev_year') {
    const prevStart = shiftYearIso(startDate, -1);
    const prevEnd = shiftYearIso(endDate, -1);
    return {
      startDate: prevStart,
      endDate: prevEnd,
      label: `Prior Year (${prevStart} to ${prevEnd})`,
    };
  }

  if (mode === 'ytd') {
    const endDt = parseIsoUtc(endDate);
    const ytdStart = `${endDt.getUTCFullYear()}-01-01`;
    return {
      startDate: ytdStart,
      endDate,
      label: `YTD (${ytdStart} to ${endDate})`,
    };
  }

  // prev_period: equal calendar-day span immediately preceding startDate
  const startDt = parseIsoUtc(startDate);
  const endDt = parseIsoUtc(endDate);
  const spanDays = Math.max(1, Math.round((endDt.getTime() - startDt.getTime()) / 86_400_000) + 1);
  const prevEndDt = new Date(startDt.getTime() - 86_400_000);
  const prevStartDt = new Date(prevEndDt.getTime() - (spanDays - 1) * 86_400_000);
  const prevStart = toIsoUtc(prevStartDt);
  const prevEnd = toIsoUtc(prevEndDt);
  return {
    startDate: prevStart,
    endDate: prevEnd,
    label: `Prev Period (${prevStart} to ${prevEnd})`,
  };
}

export function computeVariance(current: number, comparative: number): {
  abs: number;
  pct: number | null;
} {
  const abs = current - comparative;
  if (Math.abs(comparative) < 0.005) {
    return { abs, pct: null };
  }
  return { abs, pct: (abs / Math.abs(comparative)) * 100 };
}

export function formatVariancePct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}
