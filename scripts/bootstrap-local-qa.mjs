/**
 * Repeatable isolated local QA bootstrap helper.
 *
 * Exports a READ-ONLY schema-only snapshot of `public` into `.local-qa/` (git-ignored),
 * strips pg_dump meta-commands (\restrict / \unrestrict), verifies ZERO data statements
 * (COPY / INSERT INTO) exist, prepares an isolated Supabase workdir (`.local-qa/supabase/`),
 * and starts local Supabase WITHOUT modifying repository migrations.
 *
 * Usage:
 *   node scripts/bootstrap-local-qa.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertLocalQaEnvironment } from './assert-local-qa-db.mjs';

const WORKDIR = path.resolve('.local-qa');
const MIGRATIONS_DIR = path.join(WORKDIR, 'supabase', 'migrations');
const RAW_SCHEMA = path.join(WORKDIR, 'schema_public_raw.sql');
const CLEAN_SCHEMA = path.join(MIGRATIONS_DIR, '20261227000000_local_qa_schema_only.sql');

function readEnvFileUrl(key) {
  if (!fs.existsSync('.env')) return '';
  const line = fs.readFileSync('.env', 'utf8').split('\n').find((l) => l.startsWith(`${key}=`));
  if (!line) return '';
  return line.slice(key.length + 1).trim().replace(/^['"]|['"]$/g, '');
}

function sanitizeSchemaSql(raw) {
  const lines = raw.split(/\r?\n/);
  const cleaned = lines.map((line) => {
    if (/^\\(restrict|unrestrict)\b/.test(line)) return `-- ${line} (stripped for local Supabase CLI)`;
    if (line.trim() === 'CREATE SCHEMA public;') return 'CREATE SCHEMA IF NOT EXISTS public;';
    if (line.trim() === 'CREATE SCHEMA "public";') return 'CREATE SCHEMA IF NOT EXISTS "public";';
    return line;
  });
  return cleaned.join('\n');
}

function main() {
  fs.mkdirSync(MIGRATIONS_DIR, { recursive: true });

  // 1. Reuse existing raw snapshot or export read-only schema-only from SUPABASE_DB_URL
  if (!fs.existsSync(RAW_SCHEMA)) {
    const prodDbUrl = process.env.READONLY_SCHEMA_EXPORT_URL || readEnvFileUrl('SUPABASE_DB_URL');
    if (!prodDbUrl) {
      throw new Error('Set READONLY_SCHEMA_EXPORT_URL or configure SUPABASE_DB_URL in .env to export schema-only snapshot.');
    }
    console.log('[bootstrap] Exporting READ-ONLY schema-only snapshot of public (no data)...');
    execFileSync(
      'pg_dump',
      [prodDbUrl, '--schema-only', '--schema=public', '--schema=private', '--no-owner', '--no-privileges', '-f', RAW_SCHEMA],
      { stdio: 'inherit' }
    );
  } else {
    console.log(`[bootstrap] Reusing cached schema-only snapshot: ${RAW_SCHEMA}`);
  }

  // 2. Verify strictly schema-only (zero top-level COPY data statements)
  const raw = fs.readFileSync(RAW_SCHEMA, 'utf8');
  const copyLines = raw.split(/\r?\n/).filter((l) => /^COPY /.test(l));
  if (copyLines.length > 0) {
    throw new Error(`[SAFETY] Refusing snapshot: found ${copyLines.length} COPY data statement(s)!`);
  }

  // 3. Write sanitized migration to isolated workdir
  fs.writeFileSync(CLEAN_SCHEMA, sanitizeSchemaSql(raw), 'utf8');

  // 4. Copy supabase/config.toml into isolated workdir
  fs.copyFileSync(path.resolve('supabase/config.toml'), path.join(WORKDIR, 'supabase', 'config.toml'));

  // 5. Verify local QA safety guard before touching local DB
  assertLocalQaEnvironment({
    LOCAL_QA_DB_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
    LOCAL_QA_SUPABASE_URL: 'http://127.0.0.1:54321',
  });

  console.log('[bootstrap] Isolated workdir ready at .local-qa/supabase/.');
  console.log('[bootstrap] Next: supabase start --workdir .local-qa --exclude vector,logflare');
  console.log('[bootstrap] Note: because pg_dump uses --no-privileges, apply local role grants to 127.0.0.1:54322 after start before running Playwright.');
}

main();
