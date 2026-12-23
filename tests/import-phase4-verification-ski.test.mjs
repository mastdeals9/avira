import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareDocumentField,
  computeAffectedApprovals,
  evaluateShipmentAuthorization,
} from '../src/utils/importDocumentVerification.ts';

test('Phase 4: HS code 6-digit vs 8-digit permitted only when explicitly authorized', () => {
  assert.equal(compareDocumentField('hs_code', '2924.29', '29242990').result, 'discrepancy');
  assert.equal(
    compareDocumentField('hs_code', '2924.29', '29242990', { allowSixDigitHsMatch: true }).result,
    'permitted_difference'
  );
  assert.equal(
    compareDocumentField('hs_code', '1108.12', '29242990', { allowSixDigitHsMatch: true }).result,
    'discrepancy'
  );
});

test('Phase 4: third-party invoicing requires explicit rule', () => {
  assert.equal(compareDocumentField('invoice_issuer', 'India Exporter', 'China Plant').result, 'discrepancy');
  assert.equal(
    compareDocumentField('invoice_issuer', 'India Exporter', 'China Plant', { approvedThirdPartyInvoice: true }).result,
    'permitted_difference'
  );
});

test('Phase 4: revising BL reopens only BL-dependent approvals, preserving COA', () => {
  const deps = [
    { approval_gate_id: 'g-form-a1', gate_type: 'form_a1', depends_on_document_id: 'doc-bl' },
    { approval_gate_id: 'g-form-e', gate_type: 'form_e_coo', depends_on_document_id: 'doc-bl' },
    { approval_gate_id: 'g-coa', gate_type: 'coa', depends_on_document_id: 'doc-coa' },
  ];
  const affected = computeAffectedApprovals('doc-bl', deps);
  assert.deepEqual(affected.map((d) => d.approval_gate_id), ['g-form-a1', 'g-form-e']);
});

test('Phase 4: COA approval alone never authorizes shipment; active hold blocks everything', () => {
  const onlyCoa = evaluateShipmentAuthorization([{ gate_type: 'coa', status: 'approved' }], ['coa', 'ski', 'final_bl']);
  assert.equal(onlyCoa.authorized, false);
  assert.equal(onlyCoa.blockers.length, 2);

  const held = evaluateShipmentAuthorization(
    [
      { gate_type: 'coa', status: 'approved' },
      { gate_type: 'ski', status: 'approved' },
      { gate_type: 'final_bl', status: 'approved' },
      { gate_type: 'shipment_authorization', status: 'on_hold' },
    ],
    ['coa', 'ski', 'final_bl']
  );
  assert.equal(held.authorized, false);
  assert.equal(held.has_active_hold, true);
});
