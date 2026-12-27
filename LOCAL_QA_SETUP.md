# Avira ERP — Isolated Local QA Environment Setup

Because there is only **one** production Supabase project (`dkrtsqienlhpouohmfki`), all destructive tests, write-workflow tests, and authenticated Playwright sweeps must run against an **isolated local Supabase stack** (`127.0.0.1`).

## Prerequisites (All Verified Installed & Cached Locally)
- Docker Desktop `29.4.0` (running)
- Supabase CLI `2.109.0`
- **All 13 Supabase Docker images (`153/153` layers including `gotrue:v2.196.0`) are pulled and cached locally!**
- `psql`
- Playwright `1.65.2` + Chromium `1259` at `~/Library/Caches/ms-playwright/chromium_headless_shell-1259`

## Verified Migration Replay Finding (Empty Local DB)
When running `supabase start` against a brand-new empty local database, two repository-level findings occur:
1. `20260905140000_canonical_baseline.sql` (52,446 lines) includes newer `pg_dump` meta-commands (`\restrict` / `\unrestrict` on lines 5 & 52446) and `CREATE SCHEMA "public";` (line 26). Removing those 2 meta-commands and using `CREATE SCHEMA IF NOT EXISTS "public";` lets the entire 52,446-line schema baseline apply cleanly in ~30 seconds.
2. Subsequent one-off **production data-repair migrations** (starting at `20260905160000_repair_expense_bank_allocations.sql`) assert specific production rows/UUIDs (e.g., `Accounts Payable account 2110` and 7 hardcoded `bank_statement_allocations` UUIDs) and **cannot replay on an empty local database without first seeding production data** (which we deliberately do NOT do).

*Historical migration files remain untouched on `fix/stabilization-rectification-20261227`.*

## Recommended Clean Local Bootstrap
To boot an isolated local DB without modifying historical migrations:
1. Dump a **schema-only** copy of `20260905140000_canonical_baseline.sql` into a scratch directory (strip `\restrict`/`\unrestrict`, use `CREATE SCHEMA IF NOT EXISTS "public";`).
2. Boot Supabase with empty migrations (`supabase start`) or apply schema-only migrations + `supabase/seed.local-qa.sql` via:
   ```bash
   LOCAL_QA_DB_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
   LOCAL_QA_SUPABASE_URL="http://127.0.0.1:54321" \
   npm run qa:seed-local
   ```
3. Create local QA auth users in Studio (`http://127.0.0.1:54323` → Authentication → Users):
   - `qa.admin@local.test`, `qa.finance@local.test`, `qa.sales@local.test`, `qa.warehouse@local.test`, `qa.pharmacist@local.test`, `qa.importops@local.test`.
4. Keep outbound integrations disabled locally (`IMPORT_OUTBOX_ALLOW_SEND=false`, no `GEMINI_API_KEY`/`OPENAI_API_KEY`/Gmail tokens).
5. Use `npm run qa:test-local` and `npm run qa:e2e-local` — both automatically invoke `scripts/assert-local-qa-db.mjs` first and hard-abort on any production URL or conflicting env var.

## Never Do
- Never run `supabase db reset`, `seed.local-qa.sql`, or write-heavy test suites (`discovered-bank-finance-logic-regression.test.mjs`, `finance-settlement-rounding-regression.test.mjs`) against `dkrtsqienlhpouohmfki`.
