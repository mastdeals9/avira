import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function loadBatchInwardUtils() {
  const src = read('src/utils/batchInwardUtils.ts');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`;
  return await import(dataUrl);
}

test('Same product, same batch, separate invoice lines: 225 kg received leaves 24.890 kg pending', async () => {
  const { buildPendingInwardRows } = await loadBatchInwardUtils();

  const invoices = [
    {
      id: '88af074d-4ec2-44f0-b938-0c7c8b4dd8ca',
      invoice_number: 'E0000244/2627',
      receiving_approval_status: 'approved',
      invoice_date: '2026-10-15',
      currency: 'USD',
      exchange_rate: 18105,
      suppliers: { company_name: 'Supplier A' },
      purchase_invoice_items: [
        {
          id: '413be542-afc3-4fdf-badf-971b9df0a687',
          item_type: 'inventory',
          product_id: '4ca5add5-60cd-45ec-9624-462fdcf785e6',
          batch_id: '34d352ef-26a9-482f-81a4-b83f11ad6a7d',
          receiving_batch_number: 'BDM/2609056',
          quantity: 225,
          unit: 'kg',
          unit_price: 42.03,
          products: { product_name: 'Domperidone Maleate BP', unit: 'kg' },
        },
        {
          id: 'c3bfa9da-f0b1-4ea8-b53e-dd862da252a3',
          item_type: 'inventory',
          product_id: '4ca5add5-60cd-45ec-9624-462fdcf785e6',
          batch_id: '34d352ef-26a9-482f-81a4-b83f11ad6a7d',
          receiving_batch_number: 'BDM/2609056',
          quantity: 24.89,
          unit: 'kg',
          unit_price: 42.03,
          products: { product_name: 'Domperidone Maleate BP', unit: 'kg' },
        },
      ],
    },
  ];

  const pending = buildPendingInwardRows(invoices, {
    '413be542-afc3-4fdf-badf-971b9df0a687': 225,
    'c3bfa9da-f0b1-4ea8-b53e-dd862da252a3': 0,
  });

  assert.equal(pending.length, 1);
  assert.equal(pending[0].item_id, 'c3bfa9da-f0b1-4ea8-b53e-dd862da252a3');
  assert.equal(pending[0].quantity, 24.89);
  assert.equal(pending[0].received, 0);
  assert.equal(pending[0].pending, 24.89);
  assert.equal(pending[0].batch_number, 'BDM/2609056');
});

test('Storage upload failure reports exact failing filename and error without swallowing', async () => {
  const { uploadBatchDocumentsWithVerification } = await loadBatchInwardUtils();

  const res = await uploadBatchDocumentsWithVerification({
    batchId: '34d352ef-26a9-482f-81a4-b83f11ad6a7d',
    files: [
      {
        file: { name: 'coa.pdf', size: 1234 },
        file_name: 'coa.pdf',
        file_type: 'coa',
        file_size: 1234,
      },
    ],
    uploadToStorage: async () => ({
      data: null,
      error: { message: 'Storage quota exceeded' },
      publicUrl: '',
    }),
    insertDocumentRow: async () => {
      throw new Error('Must not insert DB row when storage upload fails');
    },
  });

  assert.equal(res.allSucceeded, false);
  assert.equal(res.succeededCount, 0);
  assert.deepEqual(res.failed, [{ fileName: 'coa.pdf', error: 'Storage quota exceeded' }]);
  assert.equal(res.updatedFiles[0].id, undefined);
  assert.equal(res.updatedFiles[0].storageUploaded, undefined);
  assert.equal(res.updatedFiles[0].error, 'Storage quota exceeded');
});

test('Database insert failure after successful Storage upload preserves storageUploaded and retries DB insert only', async () => {
  const { uploadBatchDocumentsWithVerification } = await loadBatchInwardUtils();

  let storageCalls = 0;
  let dbCalls = 0;
  const insertedRows = [];

  const attempt1 = await uploadBatchDocumentsWithVerification({
    batchId: '2fde6ba1-659c-4b29-a9fe-f01a25ede29b',
    files: [
      {
        file: { name: 'packing_list.pdf', size: 4567 },
        file_name: 'packing_list.pdf',
        file_type: 'packing_list',
        file_size: 4567,
      },
    ],
    uploadToStorage: async (storagePath) => {
      storageCalls += 1;
      return {
        data: { path: storagePath },
        error: null,
        publicUrl: `https://example.supabase.co/storage/v1/object/public/batch-documents/${storagePath}`,
        optimizedSize: 4567,
      };
    },
    insertDocumentRow: async () => {
      dbCalls += 1;
      return { data: null, error: { message: 'RLS insert violation' } };
    },
  });

  assert.equal(attempt1.allSucceeded, false);
  assert.equal(storageCalls, 1);
  assert.equal(dbCalls, 1);
  assert.equal(attempt1.updatedFiles[0].storageUploaded, true);
  const stablePath = attempt1.updatedFiles[0].storagePath;
  const stableClientId = attempt1.updatedFiles[0].clientUploadId;
  assert.ok(stablePath && stableClientId);

  // Retry: should NOT re-upload to Storage, should retry DB insert and succeed
  const attempt2 = await uploadBatchDocumentsWithVerification({
    batchId: '2fde6ba1-659c-4b29-a9fe-f01a25ede29b',
    files: attempt1.updatedFiles,
    uploadToStorage: async () => {
      storageCalls += 1;
      throw new Error('Should not re-upload already stored file');
    },
    insertDocumentRow: async (row) => {
      dbCalls += 1;
      insertedRows.push(row);
      return { data: { id: 'doc-uuid-1' }, error: null };
    },
  });

  assert.equal(attempt2.allSucceeded, true);
  assert.equal(attempt2.succeededCount, 1);
  assert.equal(storageCalls, 1);
  assert.equal(dbCalls, 2);
  assert.equal(insertedRows.length, 1);
  assert.equal(attempt2.updatedFiles[0].id, 'doc-uuid-1');
  assert.equal(attempt2.updatedFiles[0].storagePath, stablePath);
  assert.equal(attempt2.updatedFiles[0].clientUploadId, stableClientId);
});

test('Partial upload followed by successful retry does not duplicate already-saved documents', async () => {
  const { uploadBatchDocumentsWithVerification } = await loadBatchInwardUtils();

  const savedDocIds = [];
  let failSecond = true;

  const attempt1 = await uploadBatchDocumentsWithVerification({
    batchId: '34d352ef-26a9-482f-81a4-b83f11ad6a7d',
    files: [
      { file: { name: 'doc1.pdf', size: 100 }, file_name: 'doc1.pdf', file_type: 'coa', file_size: 100 },
      { file: { name: 'doc2.pdf', size: 200 }, file_name: 'doc2.pdf', file_type: 'invoice', file_size: 200 },
    ],
    uploadToStorage: async (storagePath, file) => {
      if (file.name === 'doc2.pdf' && failSecond) {
        return { data: null, error: { message: 'Network timeout' }, publicUrl: '' };
      }
      return {
        data: { path: storagePath },
        error: null,
        publicUrl: `https://example.supabase.co/storage/v1/object/public/batch-documents/${storagePath}`,
        optimizedSize: file.size,
      };
    },
    insertDocumentRow: async (row) => {
      const id = `doc-${savedDocIds.length + 1}`;
      savedDocIds.push({ id, ...row });
      return { data: { id }, error: null };
    },
  });

  assert.equal(attempt1.allSucceeded, false);
  assert.equal(attempt1.succeededCount, 1);
  assert.equal(attempt1.failed.length, 1);
  assert.equal(attempt1.failed[0].fileName, 'doc2.pdf');
  assert.equal(savedDocIds.length, 1);

  // Retry second attempt
  failSecond = false;
  const attempt2 = await uploadBatchDocumentsWithVerification({
    batchId: '34d352ef-26a9-482f-81a4-b83f11ad6a7d',
    files: attempt1.updatedFiles,
    uploadToStorage: async (storagePath, file) => ({
      data: { path: storagePath },
      error: null,
      publicUrl: `https://example.supabase.co/storage/v1/object/public/batch-documents/${storagePath}`,
      optimizedSize: file.size,
    }),
    insertDocumentRow: async (row) => {
      const id = `doc-${savedDocIds.length + 1}`;
      savedDocIds.push({ id, ...row });
      return { data: { id }, error: null };
    },
  });

  assert.equal(attempt2.allSucceeded, true);
  assert.equal(attempt2.succeededCount, 1);
  assert.equal(savedDocIds.length, 2);
  assert.ok(attempt2.updatedFiles.every((f) => Boolean(f.id && f.file_url)));
});

test('Batches.tsx guards against duplicate stock movements on document retry and SQL excludes claimed operation_id', () => {
  const batchesSrc = read('src/pages/Batches.tsx');
  const migrationSrc = read('supabase/migrations/20261216090000_fix_purchase_invoice_item_received_qty_claimed_op.sql');

  assert.match(batchesSrc, /if\s*\(committedBatchId\)\s*\{[\s\S]*?uploadFilesToBatch\(committedBatchId\)/);
  assert.match(batchesSrc, /Inward completed; documents still need uploading\./);
  assert.match(batchesSrc, /handleRetryDocumentUpload/);
  assert.match(batchesSrc, /Retry Document Upload/);

  assert.doesNotMatch(
    migrationSrc,
    /WHERE\s+a\.purchase_invoice_item_id\s*=\s*p_item_id\s+AND\s+a\.status\s*=\s*'received'\s+AND\s+a\.operation_id\s*=\s*it\.operation_id/
  );
  assert.match(
    migrationSrc,
    /WHERE\s+a\.status\s*=\s*'received'\s+AND\s+a\.operation_id\s*=\s*it\.operation_id/
  );
});
