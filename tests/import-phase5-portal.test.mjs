import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  buildExternalShipmentDto,
  validateExternalUpload,
  sanitizeUploadFilename,
  isInvitationUsable,
  canReviewExternalUpload,
  validateExternalUploadForAcceptance,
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

test('Phase 5: quarantine acceptance validation, duplicate check & reviewer permissions', () => {
  assert.equal(canReviewExternalUpload(['import_control.verify_documents']), true);
  assert.equal(canReviewExternalUpload(['import_control.manage_shipments']), true);
  assert.equal(canReviewExternalUpload(['import_control.view']), false);
  assert.equal(canReviewExternalUpload([]), false);

  const base = {
    id: 'u1',
    shipment_id: 's1',
    safe_filename: 'coa_batch1.pdf',
    content_type: 'application/pdf',
    file_size_bytes: 2048,
    file_sha256: 'abc123',
    quarantine_status: 'pending_scan',
    review_status: 'pending_review',
  };
  assert.equal(validateExternalUploadForAcceptance(base).ok, true);
  assert.equal(validateExternalUploadForAcceptance(base, ['abc123']).duplicate, true);
  assert.equal(validateExternalUploadForAcceptance({ ...base, review_status: 'accepted' }).duplicate, true);
  assert.equal(validateExternalUploadForAcceptance({ ...base, review_status: 'rejected' }).ok, false);
  assert.equal(validateExternalUploadForAcceptance({ ...base, quarantine_status: 'quarantined' }).ok, false);
  assert.equal(validateExternalUploadForAcceptance({ ...base, safe_filename: 'malware.exe', content_type: 'application/x-msdownload' }).ok, false);
  assert.equal(validateExternalUploadForAcceptance({ ...base, file_size_bytes: 0 }).ok, false);
});

test('Phase 5 DB (ROLLBACK): quarantine upload accept, reject, replacement, duplicate & auth guards', (t) => {
  if (!process.env.SUPABASE_DB_URL) {
    t.skip('SUPABASE_DB_URL not set');
    return;
  }
  const sql = `
BEGIN;
\\i supabase/migrations/20261224160000_external_upload_quarantine_review_rpc.sql

DO $$
DECLARE
  v_sh_id uuid;
  v_item_id uuid;
  v_req_id uuid;
  v_inv_id uuid;
  v_u1 uuid;
  v_u_dup uuid;
  v_u_rej uuid;
  v_u_rep uuid;
  v_admin_uid uuid;
  v_sales_uid uuid;
  v_res jsonb;
  v_doc record;
  v_ver record;
  v_link record;
  v_req_status text;
  v_audit_cnt int;
BEGIN
  SELECT id INTO v_sh_id FROM public.import_shipments WHERE shipment_number = 'SHP-26-EVEREST' LIMIT 1;
  SELECT id INTO v_admin_uid FROM public.user_profiles WHERE is_active = true AND role = 'admin' LIMIT 1;
  SELECT id INTO v_sales_uid FROM public.user_profiles WHERE is_active = true AND role = 'sales'
   AND NOT public.user_has_permission('import_control.verify_documents', id)
   AND NOT public.user_has_permission('import_control.manage_shipments', id) LIMIT 1;

  INSERT INTO public.import_shipment_items (shipment_id, product_id, product_source_id, shipped_qty, uom)
  VALUES (v_sh_id, '76a03a5b-c02d-49b0-8ed3-6f53d61a62c9', '8ee8c4a7-49fb-4680-82ce-281ff2c9aa03', 1000, 'kg')
  RETURNING id INTO v_item_id;

  INSERT INTO public.import_shipment_requirements (shipment_id, shipment_item_id, document_type, effective_status, requirement_source, inherited_from, document_scope, fulfillment_status)
  VALUES (v_sh_id, v_item_id, 'COA', 'required', 'bpom_regulation', 'product', 'product', 'pending')
  RETURNING id INTO v_req_id;

  INSERT INTO public.import_external_invitations (shipment_id, participant_email, participant_name, token_hash, allowed_requirement_ids, expires_at)
  VALUES (v_sh_id, 'qa-partner@india.example', 'QA Partner India', md5(gen_random_uuid()::text), ARRAY[v_req_id], now() + interval '7 days')
  RETURNING id INTO v_inv_id;

  INSERT INTO public.import_external_uploads (invitation_id, shipment_id, requirement_id, storage_path, safe_filename, original_filename, content_type, file_size_bytes, file_sha256)
  VALUES (v_inv_id, v_sh_id, v_req_id, 'portal-quarantine/qa/u1.pdf', 'qa_coa_v1.pdf', 'QA COA v1.pdf', 'application/pdf', 1234, 'qa-sha-v1')
  RETURNING id INTO v_u1;

  INSERT INTO public.import_external_uploads (invitation_id, shipment_id, requirement_id, storage_path, safe_filename, original_filename, content_type, file_size_bytes, file_sha256)
  VALUES (v_inv_id, v_sh_id, v_req_id, 'portal-quarantine/qa/u_dup.pdf', 'qa_coa_dup.pdf', 'QA COA Dup.pdf', 'application/pdf', 1234, 'qa-sha-v1')
  RETURNING id INTO v_u_dup;

  INSERT INTO public.import_external_uploads (invitation_id, shipment_id, requirement_id, storage_path, safe_filename, original_filename, content_type, file_size_bytes, file_sha256)
  VALUES (v_inv_id, v_sh_id, v_req_id, 'portal-quarantine/qa/u_rej.pdf', 'qa_coa_bad.pdf', 'QA COA Bad.pdf', 'application/pdf', 555, 'qa-sha-bad')
  RETURNING id INTO v_u_rej;

  -- 1. Unauthorized user denied
  IF v_sales_uid IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_sales_uid, 'role', 'authenticated')::text, true);
    BEGIN
      PERFORM public.accept_external_shipment_upload(v_u1);
      RAISE EXCEPTION 'Unauthorized sales user should have been blocked';
    EXCEPTION WHEN insufficient_privilege THEN
      NULL;
    END;
  END IF;

  -- 2. Authorized admin accepts upload -> Document Bank + version + shipment/product/mfg link + received (NOT approved)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_uid, 'role', 'authenticated')::text, true);
  v_res := public.accept_external_shipment_upload(v_u1);
  IF (v_res->>'ok')::boolean IS NOT TRUE OR (v_res->>'lifecycle_status') <> 'TEMP' OR (v_res->>'requirement_status') <> 'received' THEN
    RAISE EXCEPTION 'Unexpected accept result: %', v_res;
  END IF;

  SELECT * INTO v_doc FROM public.universal_documents WHERE id = (v_res->>'document_id')::uuid;
  IF v_doc.lifecycle_status <> 'TEMP' OR v_doc.primary_product_id IS NULL OR v_doc.primary_product_source_id IS NULL THEN
    RAISE EXCEPTION 'Doc Bank linkage or non-auto-approve invariant failed: %', row_to_json(v_doc);
  END IF;

  SELECT * INTO v_ver FROM public.universal_document_versions WHERE id = (v_res->>'version_id')::uuid;
  IF v_ver.version_number <> 1 OR v_ver.sha256 <> 'qa-sha-v1' THEN
    RAISE EXCEPTION 'Version invariant failed: %', row_to_json(v_ver);
  END IF;

  SELECT * INTO v_link FROM public.universal_document_links WHERE document_id = v_doc.id AND entity_type = 'import_shipment' AND entity_id = v_sh_id;
  IF v_link.product_id IS NULL OR v_link.product_source_id IS NULL THEN
    RAISE EXCEPTION 'Document link product/mfg missing';
  END IF;

  SELECT fulfillment_status INTO v_req_status FROM public.import_shipment_requirements WHERE id = v_req_id;
  IF v_req_status <> 'received' THEN
    RAISE EXCEPTION 'Requirement status should be received, got %', v_req_status;
  END IF;

  -- 3. Re-accepting same upload is idempotent (duplicate = true)
  v_res := public.accept_external_shipment_upload(v_u1);
  IF (v_res->>'duplicate')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Expected idempotent duplicate=true, got %', v_res;
  END IF;

  -- 4. Different upload with identical SHA-256 is blocked
  BEGIN
    PERFORM public.accept_external_shipment_upload(v_u_dup);
    RAISE EXCEPTION 'Duplicate SHA-256 should have been blocked';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- 5. Reject requires non-empty reason, preserves upload, and records audit trail
  BEGIN
    PERFORM public.reject_external_shipment_upload(v_u_rej, '   ');
    RAISE EXCEPTION 'Blank rejection reason should have failed';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  v_res := public.reject_external_shipment_upload(v_u_rej, 'Illegible scan, please re-upload');
  IF (v_res->>'review_status') <> 'rejected' OR (v_res->>'quarantine_status') <> 'rejected' THEN
    RAISE EXCEPTION 'Unexpected reject result: %', v_res;
  END IF;

  -- 6. Replacement upload after rejection succeeds as version 2
  INSERT INTO public.import_external_uploads (invitation_id, shipment_id, requirement_id, storage_path, safe_filename, original_filename, content_type, file_size_bytes, file_sha256)
  VALUES (v_inv_id, v_sh_id, v_req_id, 'portal-quarantine/qa/u_rep.pdf', 'qa_coa_v2.pdf', 'QA COA v2.pdf', 'application/pdf', 2048, 'qa-sha-v2')
  RETURNING id INTO v_u_rep;

  v_res := public.accept_external_shipment_upload(v_u_rep);
  IF (v_res->>'version_number')::int <> 2 OR (v_res->>'lifecycle_status') <> 'TEMP' OR (v_res->>'requirement_status') <> 'received' THEN
    RAISE EXCEPTION 'Replacement should create v2 TEMP/received, got %', v_res;
  END IF;

  SELECT COUNT(*) INTO v_audit_cnt FROM public.import_portal_audit_log WHERE invitation_id = v_inv_id;
  IF v_audit_cnt < 3 THEN
    RAISE EXCEPTION 'Expected at least 3 audit events, got %', v_audit_cnt;
  END IF;
END $$;
ROLLBACK;
`;
  try {
    execFileSync('psql', [process.env.SUPABASE_DB_URL, '-v', 'ON_ERROR_STOP=1'], { input: sql, stdio: 'pipe' });
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr) : '';
    throw new Error(`psql ROLLBACK test failed:\n${stderr.slice(0, 1200)}`);
  }
});
