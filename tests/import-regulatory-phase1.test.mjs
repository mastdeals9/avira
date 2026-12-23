import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveEffectiveRequirements } from '../src/utils/importRegulatoryRules.ts';

const baseRule = {
  profile_id: null,
  product_id: null,
  product_source_id: null,
  product_category: null,
  origin_country: null,
  trade_agreement: null,
  hs_code_prefix: null,
  importing_legal_entity: null,
  document_scope: 'product_manufacturer',
  required_by_milestone: 'shipment_authorization',
  effective_from: '2026-01-01',
  effective_to: null,
  verification_status: 'approved',
  is_active: true,
};

test('1. Everest and Universal Corn Starch maintain independent manufacturer-specific requirements', () => {
  const everest = { id: 'p-ev', product_id: 'corn-starch', product_source_id: 'src-everest', origin_country: 'India', product_category: 'excipient' };
  const universal = { id: 'p-un', product_id: 'corn-starch', product_source_id: 'src-universal', origin_country: 'India', product_category: 'excipient' };

  const rules = [
    { ...baseRule, id: 'r1', inheritance_layer: 'general', document_type: 'COMMERCIAL INVOICE', requirement_status: 'required', requirement_source: 'customs_regulation', document_scope: 'shipment', source_reference: 'PMK' },
    { ...baseRule, id: 'r2', inheritance_layer: 'manufacturer_site', product_id: 'corn-starch', product_source_id: 'src-everest', document_type: 'HEALTH CERTIFICATE', requirement_status: 'required', requirement_source: 'bpom_query', source_reference: 'SKI query' },
    { ...baseRule, id: 'r3', inheritance_layer: 'manufacturer_site', product_id: 'corn-starch', product_source_id: 'src-universal', document_type: 'HEALTH CERTIFICATE', requirement_status: 'optional', requirement_source: 'internal_sop' },
  ];

  const evResolved = resolveEffectiveRequirements(everest, rules, '2026-12-23');
  const unResolved = resolveEffectiveRequirements(universal, rules, '2026-12-23');

  assert.equal(evResolved.find((r) => r.document_type === 'HEALTH CERTIFICATE')?.effective_status, 'required');
  assert.equal(unResolved.find((r) => r.document_type === 'HEALTH CERTIFICATE')?.effective_status, 'optional');
});

test('2. Lactose from Turkey and Paracetamol from China do not inherit Corn Starch or India Form A1 rules', () => {
  const lactoseTurkey = { id: 'p-lt', product_id: 'lactose', product_source_id: 'src-tr', origin_country: 'Turkey' };
  const paracetamolChina = { id: 'p-pc', product_id: 'paracetamol', product_source_id: 'src-cn', origin_country: 'China' };

  const rules = [
    { ...baseRule, id: 'r-in', inheritance_layer: 'origin', origin_country: 'India', document_type: 'FORM A1', requirement_status: 'required', requirement_source: 'customs_regulation', document_scope: 'shipment', source_reference: 'AIFTA' },
    { ...baseRule, id: 'r-cn', inheritance_layer: 'origin', origin_country: 'China', document_type: 'FORM E', requirement_status: 'required', requirement_source: 'customs_regulation', document_scope: 'shipment', source_reference: 'ACFTA' },
    { ...baseRule, id: 'r-cs', inheritance_layer: 'product', product_id: 'corn-starch', document_type: 'FREE SALE CERTIFICATE', requirement_status: 'required', requirement_source: 'bpom_query' },
  ];

  const trResolved = resolveEffectiveRequirements(lactoseTurkey, rules, '2026-12-23');
  const cnResolved = resolveEffectiveRequirements(paracetamolChina, rules, '2026-12-23');

  assert.equal(trResolved.length, 0);
  assert.deepEqual(cnResolved.map((r) => r.document_type), ['FORM E']);
});

test('3. Unverified AI-suggested and draft rules are excluded from effective resolution', () => {
  const profile = { id: 'p1', product_id: 'corn-starch', origin_country: 'India' };
  const rules = [
    { ...baseRule, id: 'r-ai', inheritance_layer: 'product', product_id: 'corn-starch', document_type: 'FREE SALE CERTIFICATE', requirement_status: 'required', requirement_source: 'bpom_query', verification_status: 'ai_suggested' },
    { ...baseRule, id: 'r-dr', inheritance_layer: 'product', product_id: 'corn-starch', document_type: 'ISO', requirement_status: 'required', requirement_source: 'internal_sop', verification_status: 'draft' },
  ];
  assert.equal(resolveEffectiveRequirements(profile, rules, '2026-12-23').length, 0);
});

test('4. Same-layer conflicting rules are explicitly flagged for review', () => {
  const profile = { id: 'p1', product_id: 'lactose', origin_country: 'Turkey' };
  const rules = [
    { ...baseRule, id: 'r1', inheritance_layer: 'origin', origin_country: 'Turkey', document_type: 'GMP', requirement_status: 'required', requirement_source: 'bpom_regulation', source_reference: 'Ref A' },
    { ...baseRule, id: 'r2', inheritance_layer: 'origin', origin_country: 'Turkey', document_type: 'GMP', requirement_status: 'not_applicable', requirement_source: 'bpom_query', source_reference: 'Exception B' },
  ];
  const resolved = resolveEffectiveRequirements(profile, rules, '2026-12-23');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].has_conflict, true);
  assert.match(resolved[0].conflict_reason || '', /Conflicting origin rules for GMP/);
});

test('5. Higher-specificity layer overrides lower layer while preserving provenance', () => {
  const profile = { id: 'p1', product_id: 'corn-starch', product_source_id: 'src-ev', origin_country: 'India' };
  const rules = [
    { ...baseRule, id: 'r-gen', inheritance_layer: 'general', document_type: 'COA', requirement_status: 'optional', requirement_source: 'internal_sop' },
    { ...baseRule, id: 'r-ovr', inheritance_layer: 'shipment_override', profile_id: 'p1', document_type: 'COA', requirement_status: 'required', requirement_source: 'bpom_query' },
  ];
  const resolved = resolveEffectiveRequirements(profile, rules, '2026-12-23');
  assert.equal(resolved[0].effective_status, 'required');
  assert.equal(resolved[0].inherited_from, 'shipment_override');
  assert.equal(resolved[0].contributing_rules.length, 2);
});
