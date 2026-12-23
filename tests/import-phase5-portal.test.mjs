import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildExternalShipmentDto,
  validateExternalUpload,
  sanitizeUploadFilename,
  isInvitationUsable,
} from '../src/utils/importExternalPortal.ts';

test('Phase 5: external DTO strictly strips internal costs, notes, margins, bank and BCC fields', () => {
  const dto = buildExternalShipmentDto({
    shipment_number: 'AV-IMP-2026-0041',
    transport_mode: 'sea',
    origin_country: 'India',
    port_of_loading: 'Nhava Sheva',
    port_of_discharge: 'Tanjung Priok',
    etd: '2026-12-20',
    eta: '2027-01-08',
    status: 'in_transit',
    internal_notes: 'SECRET MARGIN 42%',
    purchase_cost_usd: 120000,
    bank_account_id: 'bank-secret',
    bcc_emails: ['ceo@avira.co.id'],
  });
  assert.equal(dto.shipment_number, 'AV-IMP-2026-0041');
  assert.equal('internal_notes' in dto, false);
  assert.equal('purchase_cost_usd' in dto, false);
  assert.equal('bank_account_id' in dto, false);
  assert.equal('bcc_emails' in dto, false);
});

test('Phase 5: upload validation blocks executable HTML/SVG/JS, oversized files, and traversal', () => {
  assert.equal(validateExternalUpload({ name: 'coa.pdf', type: 'application/pdf', size: 1024 }).ok, true);
  assert.equal(validateExternalUpload({ name: 'evil.html', type: 'text/html', size: 100 }).ok, false);
  assert.equal(validateExternalUpload({ name: 'xss.svg', type: 'image/svg+xml', size: 100 }).ok, false);
  assert.equal(validateExternalUpload({ name: 'big.pdf', type: 'application/pdf', size: 30 * 1024 * 1024 }).ok, false);
  assert.equal(sanitizeUploadFilename('../../etc/passwd.pdf'), 'passwd.pdf');
});

test('Phase 5: invitation rejects revoked and expired links', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  assert.equal(isInvitationUsable({ expires_at: '2026-12-25T00:00:00Z', revoked_at: null }, now).usable, true);
  assert.equal(isInvitationUsable({ expires_at: '2026-12-25T00:00:00Z', revoked_at: '2026-12-22T00:00:00Z' }, now).usable, false);
  assert.equal(isInvitationUsable({ expires_at: '2026-12-20T00:00:00Z', revoked_at: null }, now).usable, false);
});
