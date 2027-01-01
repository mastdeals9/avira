#!/usr/bin/env node
/**
 * Deadlock-free 200-file Finance Regression Suite Runner.
 * - Pure static/unit tests run in parallel (8 workers).
 * - Local QA PostgreSQL tests run sequentially (--test-concurrency=1) so
 *   ROLLBACK-isolated DDL tests never deadlock on 127.0.0.1:54322.
 * - Ephemeral 54329 cluster tests run via scripts/run-ephemeral-pg-tests.sh.
 */
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const EPHEMERAL_54329 = new Set([
  'tests/credit-note-complete-accounting-integration.test.mjs',
  'tests/receipt-voucher-posting-and-gl-integration.test.mjs',
  'tests/sales-profitability-performance-optimization.test.mjs',
  'tests/sales-profitability-unallocated-expenses-hotfix.test.mjs',
  'tests/supplier-advance-and-multi-document-bank-reconciliation.test.mjs',
  'tests/unified-party-settlement-and-vouchers.test.mjs',
]);

const dbUrl = process.env.LOCAL_QA_DB_URL || 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
if (/dkrtsqienlhpouohmfki|supabase\.co|supabase\.com|pooler\.supabase/i.test(dbUrl)) {
  throw new Error('[SAFETY] Refusing to run Finance suite against non-local database URL.');
}

const env = {
  ...process.env,
  PGHOST: '127.0.0.1',
  PGPORT: '54322',
  PGUSER: 'postgres',
  PGPASSWORD: 'postgres',
  PGDATABASE: 'postgres',
  LOCAL_QA_DB_URL: dbUrl,
  DATABASE_URL: dbUrl,
};

// Apply deterministic local QA extras idempotently
spawnSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', 'scripts/seed-local-qa-extras.sql'], {
  env,
  stdio: 'ignore',
});

const allFiles = fs.readdirSync('tests')
  .filter((f) => f.endsWith('.test.mjs'))
  .filter((f) => /finance|accounting|journal|ledger|trial|balance|pnl|profit|cash|expense|petty|bank|tax|ppn|pph|payable|receivable|ageing|fx|reconcil|landed|cost|cogs|credit-note|voucher|salary|bpjs|fixed-asset/i.test(f))
  .sort()
  .map((f) => `tests/${f}`);

const isDbTest = (f) => {
  const s = fs.readFileSync(f, 'utf8');
  return /createLocalPgClient|localQaDb|new\s+(?:pg\.)?(?:Client|Pool)|psql|DATABASE_URL|SUPABASE_DB_URL|READONLY_AUDIT_DB_URL/.test(s);
};

const staticFiles = allFiles.filter((f) => !EPHEMERAL_54329.has(f) && !isDbTest(f));
const dbFiles = allFiles.filter((f) => !EPHEMERAL_54329.has(f) && isDbTest(f));

const passed = [];
const failed = [];
const skippedFiles = [];
let totalSkippedTests = 0;

function runFile(f, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn('node', ['--test', f], { env });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      const combined = out + '\n' + err;
      const skipMatch = combined.match(/^# skipped (\d+)/m) || combined.match(/^ℹ skipped (\d+)/m);
      const skipCount = skipMatch ? Number(skipMatch[1]) : 0;
      if (skipCount > 0) {
        totalSkippedTests += skipCount;
        skippedFiles.push({ file: f, skippedTests: skipCount });
      }
      if (code === 0 && skipCount === 0) {
        passed.push(f);
      } else if (code === 0 && skipCount > 0) {
        failed.push({ file: f, reason: `${skipCount} skipped test(s) — skipped tests are NOT counted as passes`, category: 'skipped' });
      } else {
        const lines = combined.split('\n').map((l) => l.trim()).filter(Boolean);
        const msg =
          lines.find((l) => /^error:\s*['"]/i.test(l)) ||
          lines.find((l) => /(ECONNREFUSED|SUPABASE_DB_URL|permission denied|must be owner|Cannot read properties|does not exist|AssertionError|timeout)/i.test(l)) ||
          (sig ? `terminated (${sig})` : `exit ${code}`);
        failed.push({ file: f, reason: msg.slice(0, 160), category: 'unresolved' });
      }
      resolve();
    });
  });
}

// 1. Static/unit tests in parallel (8 workers)
let idx = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (idx < staticFiles.length) await runFile(staticFiles[idx++], 10000);
}));

// 2. Local DB tests strictly sequential (zero DDL deadlocks; 60s timeout for DB-enforced read-only prod CLI tests)
for (const f of dbFiles) {
  await runFile(f, 60000);
}

// 3. Disposable 54329 cluster suites (must NOT inherit PGHOST=127.0.0.1 / PGPORT=54322)
const ephemEnv = { ...process.env };
delete ephemEnv.PGHOST;
delete ephemEnv.PGPORT;
delete ephemEnv.PGUSER;
delete ephemEnv.PGPASSWORD;
delete ephemEnv.PGDATABASE;
const ephemRes = spawnSync('bash', ['scripts/run-ephemeral-pg-tests.sh'], { env: ephemEnv, encoding: 'utf8' });
const ephemPassed = ephemRes.status === 0 ? EPHEMERAL_54329.size : 0;
if (ephemRes.status !== 0) {
  for (const f of EPHEMERAL_54329) {
    failed.push({ file: f, reason: 'run-ephemeral-pg-tests.sh failed', category: 'ephemeral_pg_54329' });
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  total: allFiles.length,
  staticCount: staticFiles.length,
  dbCount: dbFiles.length,
  ephemeralPgCount: EPHEMERAL_54329.size,
  directPass: passed.length,
  ephemeralPgPass: ephemPassed,
  effectivePass: passed.length + ephemPassed,
  skippedFileCount: skippedFiles.length,
  skippedTestCount: totalSkippedTests,
  skippedFiles,
  unresolvedCount: failed.length,
  failed: failed.sort((a, b) => a.file.localeCompare(b.file)),
};

fs.writeFileSync('reports/finance-failure-report.json', JSON.stringify(report, null, 2));
console.log(
  `FINANCE_SUITE: TOTAL=${report.total} PASS=${report.effectivePass} (${report.directPass} direct + ${report.ephemeralPgPass} ephemeral) SKIPPED_FILES=${report.skippedFileCount} (SKIPPED_TESTS=${report.skippedTestCount}) FAIL=${report.unresolvedCount}`,
);
process.exit(report.unresolvedCount === 0 ? 0 : 1);
