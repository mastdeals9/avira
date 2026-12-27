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
- [x] `CAT-C` **`JE2609-0023`** (`2026-08-03`, `historical_repair`, `is_posted = true`, `DR 2110 / CR 111101 = 15,273,502.00`):
  - **CRITICAL:** NO reversing journal entry exists (`0` rows with `CR 2110` or `DR 111101` = `15,273,502.00`). Only a text note `[AUDIT: duplicate of JE2612-0154 + ...]` exists in `description`.
  - Meanwhile `JE2612-0154` (`2026-08-03`, `expense_payment`, `13,773,502.00`) is posted for `EXP/26/177`.
  - **Action:** Requires Kunal's explicit approval before posting any historical reversal journal.
- [x] `PASS` **`JE2612-0062`**: `275,547,063.00` (`expenses`, `PIB BILLING 2049 CEISA 640261207003323`) — posted, untouched.
- [x] `PASS` **`tax_periods`**: `0` filed periods missing `filed_at` timestamps.
- [x] `PASS` **Inventory GL 1130 reconciliation (`inventory_gl_valuation_reconciliation`):**
  - `inventory_gl`: `3,869,328,518.28`
  - `physical_batch_valuation`: `3,866,674,517.45` (`39,119.890` units)
  - `new_arrival_pending_erp_update`: `2,654,000.00`
  - `total_supported_valuation`: `3,869,328,517.45`
  - `remaining_historical_variance`: **`Rp 0.83`** (previous `Rp 8,602,333.34` resolved in live view)
- [x] `CAT-C` **AP Control Reconciliation (`supplier_payables_view` vs GL `2110`):**
  - Subledger `payable_balance`: `6,299,462,696.15` (top: Anzen `6,163,321,890.15`, Kairos `64,335,600.00`, Menjangan `47,748,880.00`, Global Chemindo `17,690,625.00`, Bintang `5,753,597.00`, Telkom `612,104.00`)
  - GL `2110` (`credit - debit`): `6,344,817,937.15`
  - **Variance:** **`Rp 45,355,241.00`** (unreconciled; includes unreversed `JE2609-0023`). Requires Finance review & approval.
- [x] `CAT-C` **COGS Reconciliation (`active_sales_invoices` / `sales_invoice_items.cogs_total_cost` vs GL `5100`):**
  - `invoice_items_cogs`: `7,950,027,979.77`
  - `gl_5100_cogs`: `7,952,693,231.03`
  - **Variance:** **`Rp 2,665,251.26`** (historical `2,803,030.77` reduced slightly; still unreconciled). Requires Finance review & approval.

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
2. Kunal review of the **3 genuine Category C Finance items**:
   - `JE2609-0023` (`Rp 15,273,502.00` unreversed duplicate journal — approve reversal entry?).
   - AP GL `2110` vs `supplier_payables_view` variance (`Rp 45,355,241.00`).
   - COGS GL `5100` vs `active_sales_invoices` variance (`Rp 2,665,251.26`).
3. Merge `fix/stabilization-rectification-20261227`, redeploy Edge Functions, drain 9 OCR records, publish frontend.
