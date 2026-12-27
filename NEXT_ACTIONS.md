# NEXT_ACTIONS — Post-Consolidation (2026-12-27)

Stabilization branch `fix/stabilization-rectification-20261227` is consolidated into `main`.

## 1. Optional Production Migration (Requires Separate Approval)
- Apply `supabase/migrations/20261227120000_fix_products_rls_manager_accounts_select.sql` to production Supabase (`dkrtsqienlhpouohmfki`) so active `manager` (Import Ops / Pharmacist) and `accounts` users can see linked product names inside Import Container Tracker instead of generic `Product <qty>`.
  - Verified locally against `qa.importops@local.test` and `qa.pharmacist@local.test`: resolves `Product 120 kg` → `QA Paracetamol USP 120 kg`.
  - Read-only `SELECT` scope only; does NOT grant `INSERT` / `UPDATE` / `DELETE`.

## 2. Edge Functions
- Both `import-gmail-sync-worker` and `import-partner-portal-api` are already `ACTIVE` in production Supabase.
- This consolidation contains **zero** Edge Function source changes; no redundant redeployment required.
- Keep `IMPORT_OUTBOX_ALLOW_SEND=false`.

## 3. Bolt Frontend Publication
Minimal instruction:
> Pull latest `main` from `mastdeals9/avira` and publish the production frontend build. Do not modify Supabase migrations or Edge Functions.

## 4. Paused Business Items
- Historical bank/AP/COGS reconciliation (`director-related-party-finance-simplification-regression.test.mjs`) remains paused pending ongoing business bank reconciliation.
- Nine pending production OCR documents remain separate from local development; process manually via the existing Import Control Tower worker when ready without auto-approving.
- `canSeeInternalPricing()` intentionally remains gated strictly to Kunal's identity (`kunal@avira.co.id`).
