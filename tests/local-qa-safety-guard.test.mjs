import assert from 'node:assert/strict';
import test from 'node:test';
import { assertLocalQaEnvironment } from '../scripts/assert-local-qa-db.mjs';

test('assertLocalQaEnvironment accepts localhost URLs', () => {
  const res = assertLocalQaEnvironment({
    LOCAL_QA_DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    LOCAL_QA_SUPABASE_URL: 'http://127.0.0.1:54321',
  });
  assert.equal(res.checkedKeys.length, 2);
});

test('assertLocalQaEnvironment rejects production project ref even when local override is present', () => {
  assert.throws(
    () => assertLocalQaEnvironment({
      LOCAL_QA_DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
      SUPABASE_DB_URL: 'postgresql://postgres:pw@db.dkrtsqienlhpouohmfki.supabase.co:5432/postgres',
    }),
    /production project ref/i
  );
});

test('assertLocalQaEnvironment rejects conflicting remote VITE_SUPABASE_URL', () => {
  assert.throws(
    () => assertLocalQaEnvironment({
      LOCAL_QA_DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
      VITE_SUPABASE_URL: 'https://dkrtsqienlhpouohmfki.supabase.co',
    }),
    /production project ref/i
  );
});

test('assertLocalQaEnvironment rejects any non-local host', () => {
  assert.throws(
    () => assertLocalQaEnvironment({
      DATABASE_URL: 'postgresql://user:pw@example.com:5432/postgres',
    }),
    /non-local host/i
  );
});
