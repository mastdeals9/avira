import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

let svcCache;
async function loadService() {
  if (!svcCache) {
    const res = await build({
      entryPoints: ['src/services/documents/universalDocumentBankService.ts'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      define: {
        'import.meta.env.VITE_SUPABASE_URL': '"https://example.supabase.co"',
        'import.meta.env.VITE_SUPABASE_ANON_KEY': '"anon-key"',
      },
    });
    svcCache = await import(
      `data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`
    );
  }
  return svcCache;
}

test('isSupplierNotManufacturer rejects supplier/salesperson placeholders', async () => {
  const svc = await loadService();
  assert.equal(svc.isSupplierNotManufacturer('Sonal Gangawane'), true);
  assert.equal(svc.isSupplierNotManufacturer('Devansh - Shubham Pharmachem Pvt Ltd'), true);
  assert.equal(svc.isSupplierNotManufacturer('Logistics Import- Shubham Pharmachem Pvt Ltd'), true);
  assert.equal(svc.isSupplierNotManufacturer('Supplier'), true);
  assert.equal(svc.isSupplierNotManufacturer('Pharcos Speciality'), false);
  assert.equal(svc.isSupplierNotManufacturer('Hindustan Phosphates Pvt Ltd'), false);
});

test('isTechnicalDocument excludes transaction docs, inline images, and zero-byte tests while retaining technical declarations', async () => {
  const svc = await loadService();

  // Retained technical docs
  assert.equal(svc.isTechnicalDocument({ document_type: 'COA', title: 'CoA_PEG1000.pdf', original_file_name: 'CoA_PEG1000.pdf', mime_type: 'application/pdf', file_size: 587187, storage_path: 'p/coa.pdf' }), true);
  assert.equal(svc.isTechnicalDocument({ document_type: 'HALAL', title: 'Halal.pdf', original_file_name: 'Halal.pdf', mime_type: 'application/pdf', file_size: 870307, storage_path: 'p/halal.pdf' }), true);
  assert.equal(svc.isTechnicalDocument({ document_type: 'OTHER', title: 'NON GMO DECLARATION (1).PDF', original_file_name: 'NON GMO DECLARATION (1).PDF', mime_type: 'application/pdf', file_size: 86204, storage_path: 'p/nongmo.pdf' }), true);

  // Excluded transaction docs
  assert.equal(svc.isTechnicalDocument({ document_type: 'PURCHASE ORDER', title: 'PO 1305.pdf', original_file_name: 'PO 1305.pdf', mime_type: 'application/pdf', file_size: 342479, storage_path: 'p/po.pdf' }), false);
  assert.equal(svc.isTechnicalDocument({ document_type: 'SALES INVOICE', title: 'INV-001.pdf', original_file_name: 'INV-001.pdf', mime_type: 'application/pdf', file_size: 120000, storage_path: 'p/inv.pdf' }), false);
  assert.equal(svc.isTechnicalDocument({ document_type: 'OTHER', title: 'BL 799610604738(TELEX).pdf', original_file_name: 'BL 799610604738(TELEX).pdf', mime_type: 'application/pdf', file_size: 211137, storage_path: 'p/bl.pdf' }), false);
  assert.equal(svc.isTechnicalDocument({ document_type: 'OTHER', title: 'COO draft.pdf', original_file_name: 'COO draft.pdf', mime_type: 'application/pdf', file_size: 389006, storage_path: 'p/coo.pdf' }), false);

  // Retained image-based certificates
  assert.equal(svc.isTechnicalDocument({ document_type: 'COA', title: 'udpg0j7KCQrUAi5J.png', original_file_name: 'udpg0j7KCQrUAi5J.png', mime_type: 'image/png', file_size: 202783, storage_path: 'p/coa.png' }), true);
  assert.equal(svc.isTechnicalDocument({ document_type: 'HALAL', title: 'Universal_Halal_CornStarch.jpeg', original_file_name: 'Universal_Halal_CornStarch.jpeg', mime_type: 'image/jpeg', file_size: 354590, storage_path: 'p/halal.jpeg' }), true);
  assert.equal(svc.isTechnicalDocument({ document_type: 'HALAL', title: 'HALAL.jpg', original_file_name: 'HALAL.jpg', mime_type: 'image/jpeg', file_size: 1774006, storage_path: 'p/halal.jpg' }), true);

  // Excluded inline email images & zero-byte test artifacts
  assert.equal(svc.isTechnicalDocument({ document_type: 'OTHER', title: 'inline-b4acdc6b', original_file_name: 'inline-b4acdc6b', mime_type: 'image/jpeg', file_size: 474, storage_path: 'p/inline' }), false);
  assert.equal(svc.isTechnicalDocument({ document_type: 'OTHER', title: 'image003.jpg', original_file_name: 'image003.jpg', mime_type: 'image/jpeg', file_size: 1516, storage_path: 'p/img.jpg' }), false);
  assert.equal(svc.isTechnicalDocument({ document_type: 'COA', title: 'test-coa.pdf', original_file_name: 'test-coa.pdf', mime_type: 'application/pdf', file_size: 0, storage_path: 'documents/test-coa.pdf' }), false);
});

test('deduplicateUniversalDocumentRows keeps 3 PEG COAs separate and consolidates shared HALAL/GMP/MSDS masters by storage_path', async () => {
  const svc = await loadService();
  const rows = [
    { id: 'u1', title: 'CoA_PEG1000.pdf', document_type: 'COA', lifecycle_status: 'TEMP', product_name: 'PEG 1000', make_name: 'Pharcos', storage_bucket: 'crm-documents', storage_path: 'p/coa1000.pdf', link_count: 1 },
    { id: 'u2', title: 'CoA_PEG1500.pdf', document_type: 'COA', lifecycle_status: 'TEMP', product_name: 'PEG 1500', make_name: 'Pharcos', storage_bucket: 'crm-documents', storage_path: 'p/coa1500.pdf', link_count: 1 },
    { id: 'u3', title: 'CoA_PEG3350.pdf', document_type: 'COA', lifecycle_status: 'TEMP', product_name: 'PEG 3350', make_name: 'Pharcos', storage_bucket: 'crm-documents', storage_path: 'p/coa3350.pdf', link_count: 1 },
    { id: 'h1', title: 'Halal.pdf', document_type: 'HALAL', lifecycle_status: 'TEMP', product_name: 'PEG 1000', make_name: 'Pharcos', storage_bucket: 'crm-documents', storage_path: 'p/halal.pdf', link_count: 1 },
    { id: 'h2', title: 'Halal.pdf', document_type: 'HALAL', lifecycle_status: 'TEMP', product_name: 'PEG 1500', make_name: 'Pharcos', storage_bucket: 'crm-documents', storage_path: 'p/halal.pdf', link_count: 1 },
    { id: 'h3', title: 'Halal.pdf', document_type: 'HALAL', lifecycle_status: 'TEMP', product_name: 'PEG 3350', make_name: 'Pharcos', storage_bucket: 'crm-documents', storage_path: 'p/halal.pdf', link_count: 1 },
  ];

  const deduped = svc.deduplicateUniversalDocumentRows(rows);
  assert.equal(deduped.length, 4); // 3 separate COAs + 1 consolidated HALAL
  const halal = deduped.find((d) => d.document_type === 'HALAL');
  assert.equal(halal.link_count, 3);
  assert.equal(halal.product_name, 'PEG 1000, PEG 1500, PEG 3350');
});

test('Bank UI defaults to Product COAs, separates Pending Review, supports Approve as Banked, and uploadUniversalDocument reuses existing master', () => {
  const tableSrc = fs.readFileSync(path.resolve('src/components/documents/UniversalDocumentBankTable.tsx'), 'utf8');
  const svcSrc = fs.readFileSync(path.resolve('src/services/documents/universalDocumentBankService.ts'), 'utf8');
  const migSrc = fs.readFileSync(path.resolve('supabase/migrations/20261208100000_universal_document_bank_redesign.sql'), 'utf8');

  assert.equal(tableSrc.includes("useState<TechnicalBankSection>('PRODUCT_COAS')"), true);
  assert.equal(tableSrc.includes('Manufacturer Certificates'), true);
  assert.equal(tableSrc.includes('Product Technical Documents'), true);
  assert.equal(tableSrc.includes('Batch Documents'), true);
  assert.equal(tableSrc.includes('Pending Review'), true);
  assert.equal(tableSrc.includes('Approve as Banked'), true);

  assert.equal(svcSrc.includes('const documentId = existingFile.document_id;'), true);
  assert.equal(migSrc.includes('universal_documents_backup_20261208'), true);
  assert.equal(migSrc.includes('universal_document_versions_backup_20261208'), true);
  assert.equal(migSrc.includes('universal_document_links_backup_20261208'), true);
  assert.equal(migSrc.includes('crm_product_documents_backup_20261208'), true);
  assert.equal(migSrc.includes('WHERE uv.storage_bucket = v_bucket AND uv.storage_path = v_path'), true);

  const rollbackSrc = fs.readFileSync(path.resolve('supabase/migrations_archive/local_only_legacy/20261208100000_universal_document_bank_redesign.rollback.sql'), 'utf8');
  assert.equal(rollbackSrc.includes('FROM private.universal_documents_backup_20261208'), true);
  assert.equal(rollbackSrc.includes('FROM private.universal_document_versions_backup_20261208'), true);
  assert.equal(rollbackSrc.includes('FROM private.universal_document_links_backup_20261208'), true);
  assert.equal(rollbackSrc.includes('FROM private.crm_product_documents_backup_20261208'), true);
  assert.equal(rollbackSrc.includes('CREATE OR REPLACE FUNCTION public.fn_sync_crm_doc_to_universal()'), true);
});
