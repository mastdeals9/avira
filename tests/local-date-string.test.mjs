import assert from 'node:assert/strict';
import test from 'node:test';
import { getLocalDateString } from '../src/utils/dateFormat.ts';

test('getLocalDateString uses local calendar date instead of UTC shift', () => {
  // Construct a local Date representing 2026-12-01 01:30:00 in the runtime's local zone
  const earlyMorning = new Date(2026, 11, 1, 1, 30, 0);
  assert.equal(getLocalDateString(earlyMorning), '2026-12-01');

  const endOfMonth = new Date(2026, 11, 31, 23, 59, 59);
  assert.equal(getLocalDateString(endOfMonth), '2026-12-31');

  const janSingleDigit = new Date(2027, 0, 5, 0, 5, 0);
  assert.equal(getLocalDateString(janSingleDigit), '2027-01-05');
});
