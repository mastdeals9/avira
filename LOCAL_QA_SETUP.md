# Avira ERP — Isolated Local QA Environment Setup

Because there is only **one** production Supabase project (`dkrtsqienlhpouohmfki`), all destructive tests, write-workflow tests, and authenticated Playwright sweeps must run against an **isolated local Supabase stack** (`127.0.0.1`).

## Prerequisites (Verified Installed Locally)
- Docker CLI `29.4.0` *(start Docker Desktop first — daemon is currently stopped)*
- Supabase CLI `2.109.0`
- `psql`
- Playwright `1.65.2` + Chromium `1259` at `~/Library/Caches/ms-playwright/chromium_headless_shell-1259`

## Step-by-Step Setup

1. **Start Docker Desktop** (wait until `docker info` succeeds).
2. **Start local Supabase stack** (uses repository migrations in `supabase/migrations/`):
   ```bash
   supabase start
   ```
   Local endpoints:
   - API: `http://127.0.0.1:54321`
   - Postgres: `postgresql://postgres:postgres@127.0.0.1:54322/postgres`
   - Studio: `http://127.0.0.1:54323`
3. **Verify safety guard BEFORE any write tests:**
   ```bash
   LOCAL_QA_DB_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
   LOCAL_QA_SUPABASE_URL="http://127.0.0.1:54321" \
   node scripts/assert-local-qa-db.mjs
   ```
   This script **hard-aborts** if any URL references `dkrtsqienlhpouohmfki` or a non-local host.
4. **Load synthetic QA fixtures** (hard-aborts if production shipments exist):
   ```bash
   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -f supabase/seed.local-qa.sql
   ```
5. **Create local QA auth users** via Studio (`http://127.0.0.1:54323` → Authentication → Users) using emails from `supabase/seed.local-qa.sql` (`qa.admin@local.test`, `qa.finance@local.test`, `qa.sales@local.test`, `qa.warehouse@local.test`, `qa.pharmacist@local.test`, `qa.importops@local.test`). Never commit passwords to git.
6. **Keep outbound integrations disabled locally:**
   - Do **not** configure `GEMINI_API_KEY`, `OPENAI_API_KEY`, or Gmail refresh tokens locally.
   - Keep `IMPORT_OUTBOX_ALLOW_SEND=false`.
7. **Run tests against local stack only:**
   ```bash
   VITE_SUPABASE_URL="http://127.0.0.1:54321" \
   DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
   npm run test
   ```
8. **Run Playwright Chromium** using the installed binary if version `1255` is absent:
   ```bash
   npx playwright install chromium   # or pass executablePath to chromium_headless_shell-1259
   ```

## Never Do
- Never run `supabase db reset`, `seed.local-qa.sql`, or write-heavy test suites (`discovered-bank-finance-logic-regression.test.mjs`, `finance-settlement-rounding-regression.test.mjs`) against `dkrtsqienlhpouohmfki`.
