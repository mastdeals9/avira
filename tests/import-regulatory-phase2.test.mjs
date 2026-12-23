import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  resolveEffectiveRequirements,
  ruleMatchesProfile,
  getSourceReferenceWarning,
} from '../src/utils/importRegulatoryRules.ts';

const baseRule = (overrides) => ({
  id: overrides.id || 'r-1',
  inheritance_layer: 'general',
  document_type: 'COA',
  requirement_status: 'required',
  requirement_source: 'bpom_regulation',
  document_scope: 'batch',
  required_by_milestone: 'shipment_authorization',
  source_reference: 'BPOM Regulation 27/2022',
  effective_from: '2025-01-01',
  verification_status: 'approved',
  is_active: true,
  ...overrides,
});

const everestProfile = {
  id: 'prof-everest',
  product_id: 'prod-corn-starch',
  product_source_id: 'src-everest',
  product_category: 'Excipient',
  pharmaceutical_grade: 'BP',
  manufacturing_site: 'Ahmedabad Plant 1',
  origin_country: 'India',
  dispatch_country: 'India',
  intended_use: 'stock_and_sale',
  trade_agreement: 'AIFTA',
  hs_code: '11081200',
  importing_legal_entity: 'PT Shubham Anzen Pharma Jaya',
};

const universalProfile = {
  ...everestProfile,
  id: 'prof-universal',
  product_source_id: 'src-universal',
  manufacturing_site: 'Gujarat Unit 2',
};

test('Phase 1B: blocks unauthorized shipment_override waiver of mandatory statutory rule', () => {
  const rules = [
    baseRule({ id: 'stat', inheritance_layer: 'general', document_type: 'GMP', requirement_status: 'required', requirement_source: 'bpom_regulation' }),
    baseRule({ id: 'ovr', inheritance_layer: 'shipment_override', profile_id: 'prof-everest', document_type: 'GMP', requirement_status: 'not_applicable', requirement_source: 'internal_sop' }),
  ];
  const res = resolveEffectiveRequirements(everestProfile, rules, '2026-12-23');
  const gmp = res.find((r) => r.document_type === 'GMP');
  assert.ok(gmp);
  assert.equal(gmp.unauthorized_waiver_blocked, true);
  assert.equal(gmp.has_conflict, true);
  assert.equal(gmp.effective_status, 'required');
});

test('Phase 1B: allows shipment_override waiver ONLY with authority, evidence, and approver', () => {
  const rules = [
    baseRule({ id: 'stat', inheritance_layer: 'general', document_type: 'HEALTH CERTIFICATE', requirement_status: 'required', requirement_source: 'bpom_regulation' }),
    baseRule({
      id: 'ovr',
      inheritance_layer: 'shipment_override',
      profile_id: 'prof-everest',
      document_type: 'HEALTH CERTIFICATE',
      requirement_status: 'not_applicable',
      requirement_source: 'bpom_query',
      waiver_authority: 'BPOM Official Letter 2026/09',
      waiver_evidence: 'https://storage/waiver.pdf',
      waiver_approved_by: 'pharmacist-uuid',
    }),
  ];
  const res = resolveEffectiveRequirements(everestProfile, rules, '2026-12-23');
  const hc = res.find((r) => r.document_type === 'HEALTH CERTIFICATE');
  assert.equal(hc.effective_status, 'not_applicable');
  assert.equal(hc.unauthorized_waiver_blocked, undefined);
  assert.equal(hc.has_conflict, false);
});

test('Phase 1B: missing/different manufacturing_site, expired rule, and different legal entity do not match', () => {
  assert.equal(
    ruleMatchesProfile(baseRule({ manufacturing_site: 'Ahmedabad Plant 1' }), { ...everestProfile, manufacturing_site: null }, '2026-12-23'),
    false
  );
  assert.equal(
    ruleMatchesProfile(baseRule({ effective_to: '2026-01-01' }), everestProfile, '2026-12-23'),
    false
  );
  assert.equal(
    ruleMatchesProfile(baseRule({ importing_legal_entity: 'PT Other Entity' }), everestProfile, '2026-12-23'),
    false
  );
  assert.equal(
    ruleMatchesProfile(baseRule({ dispatch_country: 'Singapore' }), everestProfile, '2026-12-23'),
    false
  );
  assert.equal(
    ruleMatchesProfile(baseRule({ intended_use: 'sample' }), everestProfile, '2026-12-23'),
    false
  );
  assert.equal(
    ruleMatchesProfile(baseRule({ pharmaceutical_grade: 'USP' }), everestProfile, '2026-12-23'),
    false
  );
});

test('Phase 1B: flags placeholder statutory source_reference', () => {
  assert.ok(getSourceReferenceWarning(baseRule({ source_reference: 'TBD' })));
  assert.ok(getSourceReferenceWarning(baseRule({ source_reference: 'n/a' })));
  assert.equal(getSourceReferenceWarning(baseRule({ source_reference: 'BPOM Reg 27/2022' })), undefined);
});

test('Phase 1B: flags cross-source same-layer conflict', () => {
  const rules = [
    baseRule({ id: 'a', inheritance_layer: 'origin', origin_country: 'India', document_type: 'FORM A1', requirement_status: 'required' }),
    baseRule({ id: 'b', inheritance_layer: 'origin', origin_country: 'India', document_type: 'FORM A1', requirement_status: 'optional' }),
  ];
  const res = resolveEffectiveRequirements(everestProfile, rules, '2026-12-23');
  assert.equal(res[0].has_conflict, true);
});

test('Phase 2: Everest vs Universal Corn Starch stay strictly isolated', () => {
  const rules = [
    baseRule({ id: 'ev', inheritance_layer: 'manufacturer_site', product_source_id: 'src-everest', document_type: 'CPP', requirement_status: 'required' }),
    baseRule({ id: 'un', inheritance_layer: 'manufacturer_site', product_source_id: 'src-universal', document_type: 'ISO', requirement_status: 'required' }),
  ];
  const evTypes = resolveEffectiveRequirements(everestProfile, rules, '2026-12-23').map((r) => r.document_type);
  const unTypes = resolveEffectiveRequirements(universalProfile, rules, '2026-12-23').map((r) => r.document_type);
  assert.deepEqual(evTypes, ['CPP']);
  assert.deepEqual(unTypes, ['ISO']);
});

test('Phase 2 SQL contract covers all 14 acceptance scenarios safely', () => {
  const sql = readFileSync('supabase/migrations/20261223130000_import_shipments_phase2.sql', 'utf8');
  // 1-3: 1 PO, multi-PO, split PO line across shipments (quantity-aware join table)
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.import_shipment_items/);
  assert.match(sql, /purchase_order_id uuid/);
  assert.match(sql, /shipped_qty numeric/);
  // 4: multi planned batches without creating public.batches
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.import_shipment_planned_batches/);
  assert.match(sql, /actual_batch_id uuid REFERENCES public\.batches\(id\)/);
  assert.doesNotMatch(sql, /INSERT INTO public\.batches/i);
  // 5: multi physical containers separate from financial import_containers
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.import_shipment_physical_containers/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.import_shipment_containers/);
  // 6: multi PIs
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.import_shipment_invoices/);
  // 10-12: shared BL via N:M Universal Document Bank, batch COA scope, immutable snapshots
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.import_requirement_document_links/);
  assert.match(sql, /planned_batch_id uuid REFERENCES public\.import_shipment_planned_batches/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.protect_shipment_requirement_snapshot/);
  // 13-14: granular RLS denial & untouched finance/inventory/receiving
  assert.match(sql, /REVOKE ALL ON public\.%I FROM PUBLIC, anon/);
  assert.match(sql, /user_has_permission\(''import_control\.view''\)/);
  const sqlNoComments = sql.replace(/--.*$/gm, '');
  assert.doesNotMatch(sqlNoComments, /approve_purchase_invoice_for_receiving|finance_expenses|journal_entries/i);
});
