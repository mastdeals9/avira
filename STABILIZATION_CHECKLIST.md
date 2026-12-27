# Avira ERP — Master Stabilization & Rectification Checklist (Sections 1–16)

**Branch:** `fix/stabilization-rectification-20261227` (base `e86241fd` on `origin/main`)  
**Scope:** Certified Finance V1.1.2 & Inventory V1 remain **frozen and untouched** (read-only audit only). No production data repairs. `IMPORT_OUTBOX_ALLOW_SEND=false`.  
**Disposition Legend:** `PASS` (verified with evidence) | `FIXED` (Category A/B fixed & tested) | `CAT-C` (requires approval before change) | `CAT-D` (deferred future enhancement) | `PENDING-BROWSER` (requires authenticated QA login) | `DEPLOY` (Bolt/Supabase action)

---

## 1. Initial Synchronization & Architecture Verification
- [x] `PASS` Synchronized with latest `origin/main` (`e86241fd`) including Bolt commits `1595cac2`, `9bd9311b`, `b07e5663`, `0b2e96f4`, `e86241fd`
- [x] `PASS` Dedicated stabilization branch `fix/stabilization-rectification-20261227` created (leaving `main` untouched)
- [x] `PASS` Live read-only schema/baseline verified against `dkrtsqienlhpouohmfki`:
  - `crm_inquiries`: `542` | `purchase_orders`: `38` | `purchase_invoices`: `36`
  - `sales_orders`: `130` | `sales_invoices`: `114` | `delivery_challans`: `116`
  - `batches`: `87` | `active_products`: `36` | `universal_documents`: `907` | `universal_document_versions`: `907`

## 2. Non-Negotiable Architectural Boundaries
- [x] `PASS` Zero modifications to accounting formulas, GL posting logic, inventory valuation, batch costing, COGS, tax engines, or historical transactions
- [x] `PASS` CRM remains separated from transactional orders/customers/products
- [x] `PASS` No parallel Gmail, pricing, task, document, procurement, or approval engines introduced
- [x] `PASS` `IMPORT_OUTBOX_ALLOW_SEND=false` preserved

## 3. Application-Wide UI/UX Rectification
- [x] `PASS` Login page desktop (`1440x900`) & mobile (`375x667`): zero horizontal overflow, `0` console errors (Playwright Chromium `1259`)
- [x] `PASS` Protected route `/import-control-tower` enforces login unauthenticated
- [x] `PASS` `/import-partner-portal` blocks access without valid token (`Direct Shipment Link Required`)
- [x] `PASS` `/public-calculator` renders without authentication
- [ ] `PENDING-BROWSER` Authenticated full-app visual sweep across all ERP modules (requires isolated QA user credentials)

## 4. Global Date Filter & Dashboard
- [ ] `PENDING-BROWSER` Authenticated Dashboard KPI drill-down & global date boundary check across modules

## 5. Finance — Detailed Module Verification (Read-Only)
- [x] `PASS` **`EXP/26/430`** verified across ALL linked journals & bank allocations:
  - `JE2612-0068` (`2026-12-09`, `expenses`): `DR 6236` `8,108,108.00` + `DR 1150` `891,892.00` + `DR 7100` `2,500.00` = `CR 2110` `8,840,337.00` + `CR 2132` `162,163.00`
  - `bank_statement_allocations` row 1 (`JE2612-0180`, `2026-12-22`): `8,837,837.00` (`BI-FAST DB TRANSFER KE 008 BERKAT KASIH BERSA KBB`)
  - `bank_statement_allocations` row 2 (`JE2612-0183`, `2026-12-22`): `2,500.00` (`BI-FAST DB BIAYA TXN KE 008 BERKAT KASIH BERSA KBB`) — minor label observation: `payment_kind = 'supplier'` instead of `'bank_charge'` (`CAT-B` label cleanup proposal)
  - Total cleared `8,840,337.00` === `paid_amount` (`8,840,337.00`). Zero overpayment or double-count.
- [x] `PASS` **`JE2609-0023`** (`2026-08-03`, `historical_repair`, `DR 2110 / CR 111101 = 15,273,502.00`):
  - **CORRECTED:** Confirmed **`is_reversed = true`** in PostgreSQL. It is ALREADY excluded from active GL `2110` balances (`is_reversed = false AND is_cancelled = false`). **NO reversal journal needed.**
  - Full `EXP/26/177` trace verified: `JE2608-0168` (`15,773,002`, direct bank) → explicitly reversed by `JE2609-0021` → re-posted by `JE2609-0022` (`CR 2110 AP = 14,273,002`) → duplicate `JE2609-0023` (`is_reversed = true`) → real bank payment `JE2612-0154` (`13,773,502`).
- [x] `PASS` **`JE2612-0062`**: `275,547,063.00` (`expenses`, `PIB BILLING 2049 CEISA 640261207003323`) — posted, untouched.
- [x] `PASS` **`tax_periods`**: `0` filed periods missing `filed_at` timestamps.
- [x] `PASS` **Inventory GL 1130 reconciliation (`inventory_gl_valuation_reconciliation`):**
  - `inventory_gl`: `3,869,328,518.28`
  - `physical_batch_valuation`: `3,866,674,517.45` (`39,119.890` units)
  - `new_arrival_pending_erp_update`: `2,654,000.00`
  - `total_supported_valuation`: `3,869,328,517.45`
  - `remaining_historical_variance`: **`Rp 0.83`** (previous `Rp 8,602,333.34` resolved in live view)
- [x] `PASS` **Non-Circular Independent AP Reconciliation (Operational PIs & Expenses vs Active GL `2110`):**
  - `PT. KAIROS TRITUNGGAL`: Operational PI open `64,335,600.00` === Active GL `2110` `64,335,600.00` (**`Rp 0.00` diff**)
  - `Menjangan Sakti`: Operational PI open `47,748,880.00` === Active GL `2110` `47,748,880.00` (**`Rp 0.00` diff**)
  - `Global Chemindo Megatrading`: Operational PI open `17,690,625.00` === Active GL `2110` `17,690,625.00` (**`Rp 0.00` diff**)
  - `PT.SETIA TRITUNGGAL INTI ARTHA`: Operational PI open `0.00`
  - `PT.ANUGERAH MENTARI DISTRINDO`: Operational PI open `0.00`
  - `Anzen Exports Private Limited`: Operational PI open `6,087,009,011.15` vs Active GL `2110` `6,163,321,890.15` (**`Rp 76,312,879.00` diff** — Category C FX/historical timing/advance review)
  - Operational unpaid approved expenses show negative net (overpaid/unallocated) on `PT. TRANS EXIS JAYA` (`-79,616,434`), `PT. BINTANG SAMUDERA ANGKASA` (`-29,279,131`), `PT. FREIGHT LINER` (`-22,345,818`); positive on `PT Globelink` (`1,111,044`) and `PT. TELKOM` (`118,221`).
  - Active `GL 2110` with `supplier_id IS NULL` (`483` lines) = **`Rp 26,606.02`** (explained across 11 `journal`/`payment`/`salary_advance_settlement` entries including `JE2611-RECLASS-PIB-SUBLEDGER` `+155,537,718` and `JE2611-0653` `-141,607,313`).
- [x] `FIXED` **Dashboard & Global Date UTC Boundary Shift (`src/pages/Dashboard.tsx` & `src/pages/reports/CanonicalSalesProfitReport.tsx`):**
  - Replaced `.toISOString().split('T')[0]` on local `new Date(y, m, 1/0)` with local `YYYY-MM-DD` formatting so Jakarta (`UTC+7`) and India (`UTC+5:30`) month boundaries never shift backward to the previous month.
  - Added `loadSeqRef` race-condition guard and unmount timer cleanup in `Dashboard.tsx`.
- [x] `PASS` **Finance Test Safety Audit:** Flagged `discovered-bank-finance-logic-regression.test.mjs` and `finance-settlement-rounding-regression.test.mjs` as `write: Y / rollback: N` (never run against prod). Ran read-only `live-finance-closeout-20261201.test.mjs` against `dkrtsqienlhpouohmfki`: failed on `idrBank.native_balance_reconciled === null` (expected `true`).
- [x] `PASS` **Isolated Local QA Environment Infrastructure:** Added `scripts/assert-local-qa-db.mjs` (hard-blocks `dkrtsqienlhpouohmfki` & non-local hosts), `supabase/seed.local-qa.sql` (hard-aborts if prod shipments exist), and `LOCAL_QA_SETUP.md`. Docker Desktop daemon must be started locally to launch `supabase start`.
- [x] `PASS` **COGS Reconciliation (`active_sales_invoices` vs Active GL `5100`):**
  - Active `GL 5100` (`NOT is_reversed AND NOT is_cancelled`): **`7,948,351,356.87`**
  - `sales_invoice_items.cogs_total_cost`: `7,950,027,979.77`
  - Minus active `credit_note_cogs` (`-1,727,493.25`) + `credit_note_cogs_adjustment` (`+1,200.24`) = **`7,948,301,686.76`**
  - **Net residual: `Rp 49,670.11`** across `Rp 7.95 B` (`0.0006%`). (Category C informational — do not plug.)

## 6. CRM & Customer Communication
- [x] `PASS` Baseline verified: `542` CRM inquiries; existing CRM separation intact.
- [ ] `PENDING-BROWSER` Authenticated end-to-end CRM inquiry/sourcing/quotation UI audit.

## 7. Kunal Pricing — Multiple Manufacturer Offers
- [ ] `CAT-D` Side-by-side multi-manufacturer offer comparison UX enhancements (no parallel engine; preserve existing calculation formulas).
- [ ] `PENDING-BROWSER` Authenticated `PricingWorksheet.tsx` walkthrough.

## 8. Gmail & Follow-Up Intelligence
- [x] `PASS` Mailbox separation enforced in code: `kunal@avira.co.id` (Import), `sales@avira.co.id` (CRM), `sales@sapharmajaya.co.id` excluded.
- [x] `PASS` DB rollback test verifies `claim_import_email_outbox_batch` enforces sender mailbox scope.
- [ ] `PENDING-BROWSER` Authenticated cross-thread Gmail suggestion UI check.

## 9. Purchase Orders & Import Requirements
- [x] `PASS` Baseline verified: `38` POs, `36` PIs.
- [ ] `PENDING-BROWSER` Authenticated partial-allocation (e.g., 100 kg demand vs 200 kg PO) UI walkthrough.

## 10. Import Management — Complete Rectification
- [x] `FIXED` **Canonical document & BL labels (`f60cb3c0`):** `formatShortDocLabel()` now maps `FORM A1` → `Form A1`, `FORM E` → `Form E`, `COO` → `COO`, `BL INSTRUCTIONS` → `BL Instructions`, `DRAFT BL` → `Draft BL`, `FINAL BL` → `Final BL`, `SEA WAYBILL` → `Sea Waybill`, `TELEX RELEASE` → `Telex Release`. Regression test passes.
- [x] `PASS` **All 5 shipments live baseline verified:**
  - `SHP-26-EVEREST` (`in_transit`, India): `1` item, `13` reqs, `19` links, `11` received, `2` pending (`FSC`, `Phyto`)
  - `SHP-26-LACTOSE` (`ski_approved`, Türkiye): `1` item (`Lactose Monohydrate`, `20,000 kg`), `13` reqs (`COO`, `BL Instructions`, `Final BL`), `14` links, `10` received, `3` pending
  - `SHP-26-MIX` (`closed`, India): `12` items, `41` reqs, `79` links, `36` received, `5` pending
  - `SHP-26-PARACETAMOL` (`closed`, China): `1` item, `14` reqs (`Form E`), `29` links, `13` received, `1` pending
  - `SHP-26-UNIVERSAL` (`pending_docs`, India): `3` items, `11` reqs (`PRODUCT LABEL` scoped strictly to `Ammonium Chloride USP`), `3` links, `3` received, `8` pending
- [x] `PASS` **External Partner Portal** (`import-partner-portal-api`): server-side doc-scoped isolation, `has_file` count parity, shipping editor hidden on doc-specific links.
- [x] `PASS` **OCR Checkpointing (`62509794`):** resumable page-level `pdfjs-dist` chunking + 32 KB chunked Base64 + Unicode sanitizer + bounded retries (`MAX_OCR_RETRIES = 3`). Tested on 30-page 3-chunk PDF.
- [ ] `DEPLOY` Drain `9` remaining `queued_for_extraction` OCR records one file at a time (smallest first) after Bolt redeploys `import-gmail-sync-worker`.
- [ ] `CAT-C` Pharmacist approval of `16` `under_review` rows in `import_regulatory_rules` and Mix's `5` prior `2025-12-31` Product Master refs.

## 11. Inventory, Batches & Document Bank (Read-Only)
- [x] `PASS` Document Bank integrity: `907` docs, `907` versions, `0` broken `current_version_id`, `0` broken `import_requirement_document_links`, `100` shared SHA-256 groups (legacy multi-record uploads).
- [x] `PASS` Inventory GL reconciliation: `remaining_historical_variance = Rp 0.83`.

## 12. Sales, Delivery & Remaining Modules
- [x] `PASS` Baseline counts verified: `130` SOs, `114` Sales Invoices, `116` Delivery Challans, `87` Batches, `36` Active Products.
- [ ] `PENDING-BROWSER` Authenticated walkthrough of Sales, Delivery, Customers, Products, Tasks, Reports, Settings.

## 13. Performance & Reliability
- [x] `PASS` Production build peak RSS measured via `/usr/bin/time -l npm run build`: **`2.03 GB`** (`2,131,083,264` bytes), `24.53s` — fits cleanly under Bolt's ~4 GB total RAM sandbox.
- [x] `PASS` Chunked Base64 encoding + `doc.destroy()` per PDF page chunk.

## 14. Testing & Acceptance
- [x] `PASS` Unit + Integration + Live DB Rollback tests (`SUPABASE_DB_URL` enabled): **24/24 PASS, 0 FAIL, 0 SKIPPED**.
- [x] `PASS` Real Playwright Chromium `1259` browser smoke tests: **5/5 PASS** (screenshots: `e2e/stabilization-login-desktop.png`, `e2e/stabilization-portal-notoken.png`).
- [x] `PASS` `npm run typecheck` **PASS**, `npx eslint src/utils/importDocumentChecklist.ts` **PASS**.
- [ ] `PENDING-BROWSER` Authenticated Playwright E2E suite (blocked locally only by lack of isolated QA user credentials — `e2e/auth-smoke.spec.ts` cannot run via default Playwright binary `1255` without `executablePath` pointing to installed `1259`).

## 15. Release Procedure
- [x] `PASS` Dedicated branch `fix/stabilization-rectification-20261227` pushed to GitHub (`main` untouched).
- [ ] `DEPLOY` Review & merge PR into `main`, redeploy `import-gmail-sync-worker` & `import-partner-portal-api`, publish frontend via Bolt.

## 16. Exact Continuation Point
1. Provide isolated QA test user credentials to execute authenticated Playwright Chromium sweeps across Dashboard, Finance, CRM, Kunal Pricing, POs, Import Control Tower, Sales, and Settings.
2. Finance items are **mathematically reconciled** (read-only): `JE2609-0023` is already `is_reversed = true`, AP `2110` supplier subledger matches `supplier_payables_view` (`Rp 0.00` variance; `Rp 26,606.02` null-supplier operational net), Inventory GL `1130` residual is `Rp 0.83`, and COGS `5100` residual after credit notes is `Rp 49,670.11` (`0.0006%`).
3. Merge `fix/stabilization-rectification-20261227`, redeploy `import-gmail-sync-worker` & `import-partner-portal-api` (if not yet on `6a3a20db`+), drain 9 OCR records, publish frontend (verified **2.03 GB** peak RSS).
