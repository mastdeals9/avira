/**
 * Safety guard preventing automated write/destructive tests from running
 * against the production Supabase project (dkrtsqienlhpouohmfki) or any
 * remote host. Only localhost / 127.0.0.1 / host.docker.internal are allowed.
 */

const BLOCKED_PROJECT_REFS = ['dkrtsqienlhpouohmfki'];
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', 'host.docker.internal']);

function assertLocalUrl(label, rawUrl) {
  if (!rawUrl) {
    throw new Error(`[SAFETY] ${label} is not set. Point it to local Supabase (127.0.0.1) before running write tests.`);
  }
  const lower = rawUrl.toLowerCase();
  for (const ref of BLOCKED_PROJECT_REFS) {
    if (lower.includes(ref)) {
      throw new Error(`[SAFETY] Refusing to run write tests against production project ref "${ref}" in ${label}!`);
    }
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`[SAFETY] Invalid URL in ${label}.`);
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(`[SAFETY] Refusing non-local host "${parsed.hostname}" in ${label}. Allowed: ${[...ALLOWED_HOSTS].join(', ')}`);
  }
}

export function assertLocalQaEnvironment(env = process.env) {
  const dbUrl = env.LOCAL_QA_DB_URL || env.DATABASE_URL || env.SUPABASE_DB_URL || '';
  const apiUrl = env.LOCAL_QA_SUPABASE_URL || env.VITE_SUPABASE_URL || '';
  assertLocalUrl('DB URL', dbUrl);
  if (apiUrl) assertLocalUrl('Supabase API URL', apiUrl);
  return { dbUrl, apiUrl };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    assertLocalQaEnvironment();
    console.log('[SAFETY] Local QA environment verified (localhost only).');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
