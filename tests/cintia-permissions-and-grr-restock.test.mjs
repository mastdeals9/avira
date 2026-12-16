import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function loadPermissionsModule() {
  const catSrc = read('src/utils/permissionCatalog.ts');
  const catJs = ts.transpileModule(catSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const catUrl = `data:text/javascript;base64,${Buffer.from(catJs, 'utf8').toString('base64')}`;

  const src = read('src/utils/permissions.ts').replace(/['"]\.\/permissionCatalog['"]/g, `'${catUrl}'`);
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`;
  return await import(dataUrl);
}

test('resolveEffectivePermissions grants Cintia BM Duty & NDPBM overrides while preserving warehouse role', async () => {
  const { resolveEffectivePermissions } = await loadPermissionsModule();

  const resolved = resolveEffectivePermissions({
    role: 'warehouse',
    userId: 'cd7b9d5f-d45c-4b5f-b113-68505a8cae27',
    email: 'accounts@avira.co.id',
    isActive: true,
    legacyModules: [],
    overrides: [
      { permission_key: 'sensitive.batches.edit_bm_duty', effect: 'allow' },
      { permission_key: 'sensitive.batches.edit_ndpbm', effect: 'allow' },
    ],
  });

  assert.equal(resolved.get('sensitive.batches.edit_bm_duty')?.allowed, true);
  assert.equal(resolved.get('sensitive.batches.edit_ndpbm')?.allowed, true);
  assert.equal(resolved.get('action.batches.create')?.allowed, true);
  assert.equal(resolved.get('action.batches.edit')?.allowed, true);
  assert.equal(resolved.get('sensitive.batches.purchase_price')?.allowed, false);
  assert.equal(resolved.get('sensitive.batches.landed_cost')?.allowed, false);
});

test('AuthContext refreshes permissions on session recovery and permission override realtime changes', () => {
  const authSrc = read('src/contexts/AuthContext.tsx');

  assert.match(authSrc, /recoverSession[\s\S]*?loadProfileAndPermissions\(session\.user\.id\)/);
  assert.match(authSrc, /table:\s*'user_permission_overrides'/);
  assert.match(authSrc, /table:\s*'user_permissions'/);
  assert.match(authSrc, /table:\s*'user_profiles'/);
});

test('MaterialReturns allows warehouse role to approve/reject pending returns matching RLS', () => {
  const mrSrc = read('src/pages/MaterialReturns.tsx');

  assert.match(mrSrc, /canApproveReturn\s*=\s*[\s\S]*?profile\?\.role\s*===\s*'warehouse'/);
  assert.match(mrSrc, /\{canApproveReturn && ret\.status === 'pending_approval' && \(/);
  assert.doesNotMatch(mrSrc, /\{isManager && ret\.status === 'pending_approval'/);
});

test('CreditNotes distinguishes commercial credit (no stock movement) from physical return (auto-restock)', () => {
  const cnSrc = read('src/pages/CreditNotes.tsx');
  const migSrc = read('supabase/migrations/20261216050718_credit_note_approval_auto_restock_physical_returns.sql');

  assert.match(cnSrc, /isCommercialCredit\s*=\s*targetNote\?\.credit_note_type\s*===\s*'commercial_credit'/);
  assert.match(cnSrc, /no physical inventory movement/);
  assert.match(migSrc, /IF NEW\.credit_note_type = 'commercial_credit' THEN\s*RETURN NEW;/);
  assert.match(migSrc, /CN-26-0023/);
  assert.match(migSrc, /CN-26-0024/);
});
