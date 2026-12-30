export type AgeingBucketKey =
  | 'due_date_missing'
  | 'not_yet_due'
  | 'due_today'
  | 'days_1_30'
  | 'days_31_60'
  | 'days_61_90'
  | 'days_91_plus';

export const AGEING_BUCKET_LABELS: Record<AgeingBucketKey, string> = {
  due_date_missing: 'Due Date Missing',
  not_yet_due: 'Not Yet Due',
  due_today: 'Due Today',
  days_1_30: '1–30d',
  days_31_60: '31–60d',
  days_61_90: '61–90d',
  days_91_plus: '91+d',
};

function parseIsoDayUtc(iso: string): number | null {
  const clean = String(iso).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
  const [y, m, d] = clean.split('-').map(Number);
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return null;
  return Date.UTC(y, m - 1, d);
}

/**
 * Signed calendar-day difference: (asOfDate - dueDate).
 * Returns `null` when dueDate is missing/blank/invalid — NEVER returns 0 (Due Today).
 * Negative = future due date (Not Yet Due), 0 = Due Today, positive = days past due.
 */
export function computeDaysPastDue(dueDate: string | null | undefined, asOfDate: string): number | null {
  if (!dueDate || !String(dueDate).trim()) return null;
  const dueMs = parseIsoDayUtc(dueDate);
  const asOfMs = parseIsoDayUtc(asOfDate);
  if (dueMs === null || asOfMs === null) return null;
  return Math.round((asOfMs - dueMs) / 86_400_000);
}

export function classifyAgeingBucket(daysPastDue: number | null): AgeingBucketKey {
  if (daysPastDue === null || !Number.isFinite(daysPastDue)) return 'due_date_missing';
  if (daysPastDue < 0) return 'not_yet_due';
  if (daysPastDue === 0) return 'due_today';
  if (daysPastDue <= 30) return 'days_1_30';
  if (daysPastDue <= 60) return 'days_31_60';
  if (daysPastDue <= 90) return 'days_61_90';
  return 'days_91_plus';
}
