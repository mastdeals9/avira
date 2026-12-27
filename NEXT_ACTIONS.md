# NEXT_ACTIONS — Release Closure (2026-12-27)

All locally achievable stabilization work is consolidated on `main`.

## 1. Least-Privilege Production Migration (Separate Approval Required)
- File: `supabase/migrations/20261227120000_fix_products_rls_manager_accounts_select.sql`
- **No broad `public.products` SELECT expansion.** Original `products` role scope (`admin`, `sales`, `warehouse`, `auditor_ca`) is preserved.
- Adds narrow `SECURITY DEFINER` RPC `public.get_import_shipment_product_labels(p_shipment_id uuid DEFAULT NULL)` returning **only** `(product_id, product_name, product_code)` for products linked to `import_shipment_items`.
- `anon` and `PUBLIC` execution revoked (`401` verified locally). Active `manager`, `accounts`, `admin`, `sales`, `warehouse`, `auditor_ca` (or `import_control.view` override) authorized.
- Apply **only** after separate owner approval on `dkrtsqienlhpouohmfki`.

## 2. Exact Safe Procedure for 9 Pending Production OCR Files
*(Do NOT execute from local QA or auto-approve documents.)*
1. Confirm `import-gmail-sync-worker` is `ACTIVE` and `IMPORT_OUTBOX_ALLOW_SEND=false`.
2. In the published ERP (**Import Container Tracker** → shipment workspace or `Email Attachments`), trigger extraction **one document at a time** (or bounded batch via the worker's resumable checkpoint mode: `startPage`, `maxPagesPerChunk`, `MAX_OCR_RETRIES = 3`).
3. Verify each result lands in `pending_review` / `received` with `ocr_provider`, `confidence`, and extracted business fields.
4. Route product regulatory certificates (COA, GMP, Health, Halal, FSC, Phytosanitary, SKI) to the authorized **Pharmacist** for manual approval. Never auto-approve.

## 3. Edge Functions
- Both `import-gmail-sync-worker` and `import-partner-portal-api` are already `ACTIVE` in production Supabase.
- Zero Edge Function source changes in this release; no redundant redeployment required.

## 4. Minimal Bolt Publication Instruction
> Pull latest `main` from `mastdeals9/avira` and publish the production frontend build. Do not run migrations or redeploy Edge Functions.

## 5. Paused Scope
- Historical bank/AP/COGS reconciliation (`director-related-party-finance-simplification-regression.test.mjs`) remains paused pending business bank reconciliation.
- `canSeeInternalPricing()` intentionally remains gated strictly to Kunal's identity (`kunal@avira.co.id`).
