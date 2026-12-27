# Avira ERP — Next Actions & Continuation Point

**Branch:** `fix/stabilization-rectification-20261227`  
**Base (`origin/main`):** `e86241fd`  
**Latest commits on branch:** `f60cb3c0` → `9d235da4` → `570f0823` → `fc41753f` → `96c57d40` → `c3797e9b` → `abfaff87` → `68cb8be0` → (AgeingReport/BankLedger commit)

## Immediate Local QA Actions (Once `supabase start` Finishes)
1. **Docker Desktop `29.4.0`** is running and pulling Supabase container images (`task-90197`). If `gotrue:v2.196.0` hits transient ECR `429 Too Many Requests`, re-run `supabase start` after the other images finish caching.
2. Verify safety guard & load synthetic fixtures:
   ```bash
   LOCAL_QA_DB_URL="postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
   LOCAL_QA_SUPABASE_URL="http://127.0.0.1:54321" \
   npm run qa:seed-local
   ```
3. Create local QA auth users in Studio (`http://127.0.0.1:54323`):
   - `qa.admin@local.test`, `qa.finance@local.test`, `qa.sales@local.test`, `qa.warehouse@local.test`, `qa.pharmacist@local.test`, `qa.importops@local.test`.
4. Run full authenticated Playwright E2E sweeps against `http://127.0.0.1:54321` (never production).

## Minimal Bolt Publication Steps (After PR Review & Merge to `main`)
1. Merge `fix/stabilization-rectification-20261227` into `main`.
2. Sync Bolt from `origin/main` and publish frontend (verified **2.03 GB** peak RSS).
3. Redeploy `import-gmail-sync-worker` (includes resumable page-level PDF checkpointing + 32 KB chunked Base64 + Bolt's Unicode sanitizer) and `import-partner-portal-api` (server-side document-scoped isolation + `has_file` count parity).
4. Drain the 9 remaining `queued_for_extraction` OCR records one file at a time (smallest first) via `mode: 'reextract'`.
5. Keep `IMPORT_OUTBOX_ALLOW_SEND=false` until one controlled test send from `kunal@avira.co.id` succeeds.

## Human Business Decisions (Paused Financial Items + Regulatory)
- Pharmacist approval of the 16 `under_review` rows in `import_regulatory_rules`.
- Confirm reuse vs. new batch docs for Mix's 5 prior `2025-12-31` Product Master references.
- Supplier follow-up for Paracetamol `FORM E`, Everest `FSC`/`Phyto`, Lactose `GMP`/`FSC`/`Final BL`.
- Financial reconciliation review deferred until ongoing bank reconciliation completes (retained findings: `JE2609-0023` is already `is_reversed = true`; Inventory GL `1130` residual `Rp 0.83`; COGS `5100` residual `Rp 49,670.11`; `Kairos`/`Menjangan`/`Global Chemindo` PIs match active GL `2110` to `Rp 0.00`).
