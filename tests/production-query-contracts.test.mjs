import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('FXBusinessDashboard uses authoritative GL 5100 credit_note_cogs instead of nonexistent return_cogs_total', () => {
  const src = fs.readFileSync(
    new URL('../src/components/finance/FXBusinessDashboard.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(src.includes('return_cogs_total'), false);
  assert.match(src, /credit_note_cogs/);
  assert.match(src, /credit_note_cogs_adjustment/);
  assert.match(src, /chart_of_accounts!inner\(code\)/);
});

test('Customer360Panel does not query nonexistent crm_inquiries.target_close_date or probability_percent', () => {
  const src = fs.readFileSync(
    new URL('../src/components/crm/Customer360Panel.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(src.includes('target_close_date'), false);
  assert.equal(src.includes('probability_percent'), false);
  assert.match(src, /delivery_date_expected/);
});

test('ImportShipmentsPanel queries import_courier_packages.actual_delivery_date instead of received_date', () => {
  const src = fs.readFileSync(
    new URL('../src/components/import-control/ImportShipmentsPanel.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(src.includes('received_date'), false);
  assert.match(src, /actual_delivery_date/);
});
