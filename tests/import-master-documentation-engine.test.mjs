import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UNIVERSAL_IMPORT_DOCUMENTS,
  resolveOriginDocument,
  buildConsolidatedImportChecklist,
} from '../src/utils/importRegulatoryRules.ts';
import { formatShortDocLabel } from '../src/utils/importDocumentChecklist.ts';

test('universal defaults always include 3 shipment-level + 2 product-level mandatory docs', () => {
  const ship = UNIVERSAL_IMPORT_DOCUMENTS.filter((d) => d.document_scope === 'shipment').map((d) => d.document_type).sort();
  const prod = UNIVERSAL_IMPORT_DOCUMENTS.filter((d) => d.document_scope === 'product').map((d) => d.document_type).sort();
  assert.deepEqual(ship, ['COMMERCIAL INVOICE', 'FINAL BL', 'PACKING LIST']);
  assert.deepEqual(prod, ['COA', 'MSDS']);
});

test('country-of-origin matrix keeps FORM A1, FORM E, and COO strictly separate', () => {
  assert.equal(resolveOriginDocument('India').document_type, 'FORM A1');
  assert.equal(resolveOriginDocument('India').is_preferential, true);
  assert.equal(resolveOriginDocument('India').approval_workflow, 'draft_controlled');

  assert.equal(resolveOriginDocument('China').document_type, 'FORM E');
  assert.equal(resolveOriginDocument('China').is_preferential, true);

  assert.equal(resolveOriginDocument('Türkiye').document_type, 'COO');
  assert.equal(resolveOriginDocument('Turkey').document_type, 'COO');
  assert.equal(resolveOriginDocument('Türkiye').is_preferential, false);

  assert.equal(resolveOriginDocument('Germany').document_type, 'COO');
  assert.equal(resolveOriginDocument('Germany').is_preferential, false);
});

test('regression: China never gets Form A1 and Türkiye never gets Form E even from conflicting rules', () => {
  const chinaChecklist = buildConsolidatedImportChecklist({
    originCountry: 'China',
    productResolvedRules: [
      {
        document_type: 'FORM A1',
        effective_status: 'required',
        winning_rule: { document_scope: 'shipment', original_required: true },
        inherited_from: 'shipment_override',
        source_label: 'misconfigured',
        has_conflict: false,
        contributing_rules: [],
      },
      {
        document_type: 'CPP',
        effective_status: 'required',
        winning_rule: { document_scope: 'product', original_required: false },
        inherited_from: 'product',
        source_label: 'bpom_regulation',
        has_conflict: false,
        contributing_rules: [],
      },
    ],
  });
  assert.ok(chinaChecklist.some((x) => x.document_type === 'FORM E'));
  assert.ok(!chinaChecklist.some((x) => x.document_type === 'FORM A1'));
  assert.ok(chinaChecklist.some((x) => x.document_type === 'CPP'));

  const trChecklist = buildConsolidatedImportChecklist({
    originCountry: 'Türkiye',
    productResolvedRules: [
      {
        document_type: 'FORM E',
        effective_status: 'required',
        winning_rule: { document_scope: 'shipment', original_required: true },
        inherited_from: 'shipment_override',
        source_label: 'misconfigured',
        has_conflict: false,
        contributing_rules: [],
      },
    ],
  });
  assert.ok(trChecklist.some((x) => x.document_type === 'COO'));
  assert.ok(!trChecklist.some((x) => x.document_type === 'FORM E'));
});

test('regression: India Corn Starch gets 5 universal + FORM A1 with no duplicate shipment rows', () => {
  const list = buildConsolidatedImportChecklist({ originCountry: 'India' });
  assert.equal(list.length, 6);
  const shipDocs = list.filter((x) => x.document_scope === 'shipment').map((x) => x.document_type).sort();
  assert.deepEqual(shipDocs, ['COMMERCIAL INVOICE', 'FINAL BL', 'FORM A1', 'PACKING LIST']);
});

test('regression: formatShortDocLabel keeps origin certs and BL stages strictly distinct', () => {
  assert.equal(formatShortDocLabel('FORM A1'), 'Form A1');
  assert.equal(formatShortDocLabel('FORM E'), 'Form E');
  assert.equal(formatShortDocLabel('COO'), 'COO');
  assert.equal(formatShortDocLabel('CERTIFICATE OF ORIGIN'), 'COO');
  assert.equal(formatShortDocLabel('BL INSTRUCTIONS'), 'BL Instructions');
  assert.equal(formatShortDocLabel('DRAFT BL'), 'Draft BL');
  assert.equal(formatShortDocLabel('FINAL BL'), 'Final BL');
  assert.equal(formatShortDocLabel('SEA WAYBILL'), 'Sea Waybill');
  assert.equal(formatShortDocLabel('TELEX RELEASE'), 'Telex Release');
  assert.equal(formatShortDocLabel('FREE SALE CERTIFICATE'), 'FSC');
  assert.equal(formatShortDocLabel('PHYTOSANITARY'), 'Phyto');
});
