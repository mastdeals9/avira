export type AgeingBucketKey =
  | 'not_yet_due'
  | 'due_today'
  | 'days_1_30'
  | 'days_31_60'
  | 'days_61_90'
  | 'days_91_plus';

export const AGEING_BUCKET_LABELS: Record<AgeingBucketKey, string> = {
  not_yet_due: 'Not Yet Due',
  due_today: 'Due Today',
  days_1_30: '1–30d',
  days_31_60: '31–60d',
  days_61_90: '61–90d',
  days_91_plus: '91+d',
};

function parseIsoDayUtc(iso: string): number {
  const clean = String(iso).slice(0, 10);
  const [y, m, d] = clean.split('-').map(Number);
  return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
}

/**
 * Signed calendar-day difference: (asOfDate - dueDate).
 * Negative = future due date (NOT YET DUE), 0 = DUE TODAY, positive = days past due.
 * Never clamps future-due invoices to zero.
 */
export function computeDaysPastDue(dueDate: string | null | undefined, asOfDate: string): number {
  if (!dueDate) return 0;
  return Math.round((parseIsoDayUtc(asOfDate) - parseIsoDayUtc(dueDate)) / 86_400_000);
}

export function classifyAgeingBucket(daysPastDue: number): AgeingBucketKey {
  if (daysPastDue < 0) return 'not_yet_due';
  if (daysPastDue === 0) return 'due_today';
  if (daysPastDue <= 30) return 'days_1_30';
  if (daysPastDue <= 60) return 'days_31_60';
  if (daysPastDue <= 90) return 'days_61_90';
  return 'days_91_plus';
}
