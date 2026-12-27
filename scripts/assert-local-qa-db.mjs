/**
 * Safety guard preventing automated write/destructive tests from running
 * against the production Supabase project (dkrtsqienlhpouohmfki) or any
 * remote host. Checks EVERY configured DB/API env var so conflicting
 * production variables can never slip past a local override.
 */

const BLOCKED_PROJECT_REFS = ['dkrtsqienlhpouohmfki'];
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', 'host.docker.internal']);

const DB_ENV_KEYS = ['LOCAL_QA_DB_URL', 'DATABASE_URL', 'SUPABASE_DB_URL'];
const API_ENV_KEYS = ['LOCAL_QA_SUPABASE_URL', 'SUPABASE_URL', 'VITE_SUPABASE_URL'];

function assertLocalUrl(label, rawUrl) {
  const lower = rawUrl.toLowerCase();
  for (const ref of BLOCKED_PROJECT_REFS) {
    if (lower.includes(ref)) {
      throw new Error(`[SAFETY] Refusing execution: production project ref "${ref}" detected in ${label}!`);
    }
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`[SAFETY] Invalid URL in ${label}.`);
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `[SAFETY] Refusing non-local host "${parsed.hostname}" in ${label}. Allowed: ${[...ALLOWED_HOSTS].join(', ')}`
    );
  }
}

export function assertLocalQaEnvironment(env = process.env) {
  const dbEntries = DB_ENV_KEYS.map((k) => [k, (env[k] || '').trim()]).filter(([, v]) => Boolean(v));
  const apiEntries = API_ENV_KEYS.map((k) => [k, (env[k] || '').trim()]).filter(([, v]) => Boolean(v));

  if (dbEntries.length === 0) {
    throw new Error(
      `[SAFETY] No local database URL set. Configure one of: ${DB_ENV_KEYS.join(', ')} pointing to 127.0.0.1.`
    );
  }

  // Validate EVERY set DB and API variable — rejects conflicting production env vars
  for (const [key, val] of [...dbEntries, ...apiEntries]) {
    assertLocalUrl(key, val);
  }

  return {
    dbUrl: dbEntries[0][1],
    apiUrl: apiEntries[0]?.[1] || '',
    checkedKeys: [...dbEntries, ...apiEntries].map(([k]) => k),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const res = assertLocalQaEnvironment();
    console.log(`[SAFETY] Local QA environment verified (${res.checkedKeys.join(', ')} → localhost only).`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
