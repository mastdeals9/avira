import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

function loadTsModule(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(transpiled).toString('base64')}`);
}

const { syncTaxPaymentDocumentAttached } = await loadTsModule(
  new URL('../src/utils/taxPaymentAttachmentSync.ts', import.meta.url),
);

function createMockClient({ count = 0, countError = null, updateError = null } = {}) {
  const updates = [];
  return {
    updates,
    from(table) {
      return {
        select() {
          return {
            async eq() {
              assert.equal(table, 'tax_payment_files');
              return { count: countError ? null : count, error: countError };
            },
          };
        },
        update(values) {
          return {
            async eq(col, val) {
              assert.equal(table, 'tax_payments');
              assert.equal(col, 'id');
              updates.push({ id: val, values });
              return { error: updateError };
            },
          };
        },
      };
    },
  };
}

test('sets document_attached=true when one or more files exist', async () => {
  const client = createMockClient({ count: 2 });
  const res = await syncTaxPaymentDocumentAttached(client, 'tp-1');
  assert.deepEqual(res, { ok: true, hasFiles: true, count: 2, error: null });
  assert.deepEqual(client.updates, [{ id: 'tp-1', values: { document_attached: true } }]);
});

test('sets document_attached=false when zero files remain', async () => {
  const client = createMockClient({ count: 0 });
  const res = await syncTaxPaymentDocumentAttached(client, 'tp-2');
  assert.deepEqual(res, { ok: true, hasFiles: false, count: 0, error: null });
  assert.deepEqual(client.updates, [{ id: 'tp-2', values: { document_attached: false } }]);
});

test('does not overwrite document_attached when count query fails', async () => {
  const client = createMockClient({ countError: { message: 'boom' } });
  const res = await syncTaxPaymentDocumentAttached(client, 'tp-3');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'boom');
  assert.equal(client.updates.length, 0);
});

test('returns error when document_attached update fails', async () => {
  const client = createMockClient({ count: 1, updateError: { message: 'rls denied' } });
  const res = await syncTaxPaymentDocumentAttached(client, 'tp-4');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'rls denied');
});

test('rejects empty taxPaymentId without querying database', async () => {
  const client = createMockClient({ count: 1 });
  const res = await syncTaxPaymentDocumentAttached(client, '');
  assert.equal(res.ok, false);
  assert.equal(client.updates.length, 0);
});
