# FINANCE AUDIT 2 — Comprehensive Checklist (2026-12-27)

## Completed & Verified on `main`
- [x] **1. `AccountLedger.tsx` Deterministic Pagination & Chunking:**
  - Opening balance & movement queries use `.order('id', { ascending: true }).range(from, from + 999)` + `Set` deduplication by `id`.
  - Counterpart journal-line lookup chunked at `CHUNK_SIZE = 200` IDs.
  - Chronological sort after retrieval: `entry_date` → `entry_number` → `line_number` → `id`.
  - Explicit `Dr` / `Cr` indicators on Opening, every Running Balance row, and Closing Balance using hoisted `isDebitNormal`.
  - **Live proof (`127.0.0.1:54322`):** 2,500 journals on `2026-12-15` all sharing `line_number = 1` → `pages=3, retrieved=2500, dupes=0, totalDebit=2500000` (**PASS**).
- [x] **2. `AgeingReport.tsx` Reliability & Cutoff:**
  - Added `.lte('invoice_date', asOfDate)` so post-cutoff invoices never appear.
  - Surfaced `get_invoice_paid_amount` RPC errors instead of silently treating failures as `0`.
  - Added `loadError` state, visible Retry banner, `loadSeqRef` stale-response guard, and disabled `Export CSV` during `loading || !!loadError`.
  - Compacted `Export CSV` button from `min-h-[38px]` → `min-h-[32px]`.
  - **Live proof:** `PRE_1.234.567=true POST_9.876.543_EXCL=true` (**PASS**).
- [x] **3. `trial_balance_view` Forward Migration:**
  - Confirmed zero active frontend consumers (`src/` uses `get_trial_balance` RPC).
  - Prepared [20261227180000_fix_trial_balance_view_exclude_cancelled.sql](supabase/migrations/20261227180000_fix_trial_balance_view_exclude_cancelled.sql) (tested locally; NOT applied to production).
- [x] **4. `PartyLedger.tsx`:** Canonical `document_status` & `is_draft` exclusions added alongside legacy note markers.
- [x] **5. FX Read-Only Investigation (Complete):**
  - **`JE2609-0054` (`Rp 41,184,641.50`, posted `2026-06-22`):** Legitimate balanced realized FX loss on `PV/26-26/005` (`DR 7300` / `CR 2110`).
  - **`JE2611-0312` (`Rp 96,548,560.50`, posted `2026-10-31`):** Legitimate balanced realized FX loss across 5 IDR-funded USD supplier payments — **explicitly excludes `PV/26-26/005` (no double conversion)**:
    - `PV/25-26/004 — E0000220/2526`: `5,187,000.00`
    - `PV/26-27/001 — E0000220/2526`: `3,752,560.50`
    - `PV/26-26/001 — E0000311/2526`: `39,984,000.00`
    - `PV/26-26/010 — E0000332/2526`: `22,425,000.00`
    - `PV/26-26/015 — E0000332/2526`: `25,200,000.00`
    - Exact sum: `96,548,560.50`.
  - **`JE2611-0314`:** Preserved untouched (already independently reconciled).
- [x] **8. Mobile Pinch Zoom Restored:**
  - Removed `maximum-scale=1.0, user-scalable=no` from [index.html](index.html).
- [x] **12. Production Migration History Reconciled:**
  - Already applied in production (do NOT reapply): `20261227152604`, `20261227153015`, `20261227172138`.
- [x] **2 (cont.). `FinancialReports.tsx` & `TaxReportsPanel.tsx` Error/Retry Hardening:**
  - Added `loadSeqRef` stale-response guard, visible `loadError` + Retry banner, `lastRefreshedAt` timestamp, and disabled Print/Excel/PDF exports when `loading || !!loadError`.
- [x] **7. Finance-Scoped Compact Desktop CSS (`src/index.css`):**
  - Removed `38px` minimum height on inline table buttons (`.finance-ui table tbody td button { min-height: 0 }`) and added `@media (min-width: 1024px)` compact targets (`button: 30px`, `input/select: 32px`, `th: 30px / 12px`, `td: 29px / 13px` with `tabular-nums`). Preserves mobile touch targets and print styles.
- [x] **8 (cont.). Mobile Finance Responsive CSS (`src/index.css` — Phase 1):**
  - Added `@media (max-width: 767px)` `.finance-ui` rules enabling smooth touch scrolling (`-webkit-overflow-scrolling: touch; max-width: 100%`) and sticky left identifying column (`th:first-child` / `td:first-child`) across Trial Balance, Account Ledger, Journal Register, FX Report, Tax Reports, and CA Reports.
  - Preserves all columns, Excel exports, balances, and desktop layouts unchanged.
- [x] **4 (cont.). `PartyLedger.tsx` Mixed-Currency Verification (Phase 2):**
  - Inspected `PartyLedger.tsx` (`supplier` branch): detects `isUsdSupplier` as fallback and evaluates `inv.currency || (isUsdSupplier ? 'USD' : 'IDR')` with per-invoice `exchange_rate`, respecting mixed-currency invoices without altering accounting formulas or allocation logic.
- [x] **3 (cont.). Comparative P&L / Balance Sheet Review (Phase 3):**
  - Confirmed `FinancialReports.tsx` uses single-period `get_trial_balance`, `get_pnl_summary_detailed`, and `get_balance_sheet` RPCs; no previous-period variance column is computed or invented. `BS_LONGTERM_GROUPS` loan classification intentionally left unchanged pending Kunal's confirmation of loan repayment terms.
- [x] **6. Tax Compliance Metadata — Read-Only Reconciliation (Corrected):**
  - Verified live production database (`dkrtsqienlhpouohmfki`, read-only — zero writes).
  - **Why earlier report saw filed periods with missing timestamps while previous query reported `0`:** The previous query grouped by `tax_periods.status` (`open` / `paid` / `payment_pending`), NOT `tax_periods.filing_status` (`filed` / `not_filed`). Exact breakdown across all `107` rows:
    - `status='open', filing_status='not_filed', filing_verified=false`: **`82`** (`filed_at IS NULL`: `82`, `filed_by IS NULL`: `82`)
    - `status='paid', filing_status='filed', filing_verified=false`: **`13`** (`filed_at IS NULL`: `13`, `filed_by IS NULL`: `13`)
    - `status='payment_pending', filing_status='filed', filing_verified=false`: **`7`** (`filed_at IS NULL`: `7`, `filed_by IS NULL`: `7`)
    - `status='paid', filing_status='not_filed', filing_verified=false`: **`3`** (`filed_at IS NULL`: `3`, `filed_by IS NULL`: `3`)
    - `status='payment_pending', filing_status='not_filed', filing_verified=false`: **`2`** (`filed_at IS NULL`: `2`, `filed_by IS NULL`: `2`)
    - Total: **`20` filed periods (`13 paid` + `7 payment_pending`), ALL `20` missing `filed_at` & `filed_by`**, and **`0/107` with `filing_verified = true`**.
  - **Why 2 `tax_payments` have linked files while `document_attached = false`:** `tax_payment_files` has **zero DB triggers** (`TAX_PAYMENT_FILES_TRIGGERS = []`) maintaining `tax_payments.document_attached`. Summary across `27` payments: `flag_true = 23`, `has_files = 25`, `flag_true_no_files = 0`, `files_no_flag = 2`, `has_ntpn = 10`, `ntpn_verified = 0`.
    - `622afdcb-f0d7-46e9-be78-173bee94a7ca` (`PPh21`, `Rp 535,000.00`, `2026-12-15`, `status='reconciled'`, `ntpn=null`): 3 linked files (`pasted-1797330131223.png`, `Id_Billing_Avira (PPh 21 - November).pdf`, `BPN_042703841870149_15122026161739.pdf`, all `kind='billing_code'`).
    - `7de0fbeb-55c6-4853-9e86-0e9cdeb93c64` (`PPh23`, `Rp 158,000.00`, `2026-12-15`, `status='reconciled'`, `ntpn=null`): 3 linked files (`BPN_042740964886056_15122026161748.pdf`, `Id_Billing_Avira (PPh Unifikasi - November).pdf`, `pasted-1797330418138.png`, all `kind='billing_code'`).
    - Left untouched pending Kunal's review (no production writes performed).

## Populated-Data Mobile Verification Limitations (Commit `24d7a182`)
- The 24-cell Playwright matrix (`1366×768`, `1440×900`, `768×1024`, `390×844`) proved `pageOverflow: false` and `pageErrors: 0` on all 6 Finance routes, and sticky `th:first-child` + `td:first-child` on **populated** rows in `journal-register` (`1` row) and `fx-report` (`8` rows).
- **Still requiring populated-data mobile testing** (synthetic local QA fixture had `0` rows/tables):
  - `Trial Balance` (`/finance/trial-balance`): header sticky verified, `0` `tbody` rows.
  - `Account Ledger` (`/finance/ledger`): `0` tables rendered in empty fixture.
  - `Tax Reports` (`/finance/tax`): `0` tables rendered in empty fixture.
  - `CA Reports` (`/finance/ca-reports`): `0` tables rendered in empty fixture.
- Do **not** claim populated-data mobile verification is complete for those four reports until tested against populated data (post-publish read-only live smoke or enriched local fixture).

## Consolidated Audit P0/P1 Reconciliation (`24d7a182`)
*(Note: Original `AVIRA ERP — Consolidated Application Audit Report` file is not present in the repository; findings reconciled directly against current code, git history, and live read-only DB.)*
- Expense category tax selections — `FIXED AND VERIFIED` (`src/utils/expenseCategoryTaxTransition.ts` wired into `ExpenseManager.tsx` `ExpenseCategorySelect.onChange`; clears incompatible PPN/PPh/stamp duty/PIB fields on repeated category switching; all 49 active posting categories verified by `tests/expense-category-tax-transition.test.mjs`)
- Approved PO ordered quantity (`Ord / Rcv / Pend`) — `FIXED BUT NOT RETESTED` on live (`3835b936` adds `Rcv:` / `Pend:` lines in `PurchaseOrders.tsx` lines 1215–1220)
- Dashboard financial shortcuts — `FIXED AND VERIFIED` (`4074d7cd`, `6a688f49`, `8a23600b`, `c005519b` wired `/finance/receivables?filter=overdue|outstanding`, `/crm?tab=inbox|inquiries|followups`, Payables `expense_bills` subset header)
- AP operational vs GL discrepancy — `REQUIRES OWNER DECISION` (bank reconciliation paused per instruction; non-circular diff logged in `STABILIZATION_CHECKLIST.md`)
- Sales profitability vs GL gross profit — `REQUIRES OWNER DECISION` (paused with historical financial reconciliation; `CanonicalSalesProfitReport.tsx` untouched)
- Cancelled orders in sales pipeline — `FIXED BUT NOT RETESTED` on live (`SalesOrders.tsx` excludes `cancelled`/`closed` from action controls; `Dashboard.tsx` excludes `cancelled`/`draft`/`void`/`voided`/`reversed` at line 189)
- External document portal permissions — `FIXED AND VERIFIED` (`import-partner-portal-api/index.ts` enforces `allowed_requirement_ids`, `allow_upload`, `allow_reply`, `allow_logistics_update`, expiry/revocation server-side)
- Country-specific certificate labels — `FIXED AND VERIFIED` (`f60cb3c0`: `formatShortDocLabel()` keeps `Form A1`, `Form E`, `COO`, `BL Instructions`, `Draft BL`, `Final BL`, `Sea Waybill`, `Telex Release` distinct)
- Product document sharing — `FIXED BUT NOT RETESTED` on live (shipment-scoped and doc-scoped links enforced server-side)
- Shipment switching & stale info — `FIXED BUT NOT RETESTED` on live (`loadDetailSeqRef` present in `ImportShipmentsPanel.tsx` line 379)
- CRM attention / follow-up counts — `FIXED AND VERIFIED` (live read-only DB proved `Dashboard.tsx` counts `18` open `crm_activities` meetings/follow-ups loaded into `CrmFollowupsWorkspace.loadMeetings()`; added `.neq('status', 'cancelled')` in `CrmFollowupsWorkspace.loadTasks()` so cancelled tasks never inflate pending/overdue/today/tomorrow counts)
- Kunal Pricing layout — `FIXED BUT NOT RETESTED` on live (`450864df`, `81a42e76` compact side-by-side manufacturer offer comparison table in `ManufacturerOptionsManagerModal.tsx`)
- Customer name variants — `REQUIRES OWNER DECISION` (deduplication/merge policy on live CRM/customer master)
- Attachment queue — `FIXED AND VERIFIED` (live read-only DB confirms `import_gmail_message_attachments`: `60 saved`; `import_attachment_extractions`: `53 pending_review`, **`0` stuck in `queued_for_extraction`**)
- Completed tasks showing overdue — `FIXED AND VERIFIED` (`Tasks.tsx` lines 158–160 & 189–196 explicitly require `t.status !== 'completed' && new Date(t.deadline) < now`)
- Date scope & production test customers — `FIXED BUT NOT RETESTED` on live for date scope (`getLocalDateString` / `loadSeqRef` commits `96c57d40`–`fc41753f`); **1 inactive synthetic test customer** confirmed in prod (`e2e-customer-TEST-1780479381949`, `is_active = false`) — `REQUIRES OWNER DECISION` to archive/delete or leave inactive.

## Remaining Open / Owner-Decision / Blocked
- [ ] **Section 3 (Owner Approval):** Comparative P&L / Balance Sheet previous-period variance specification & `BS_LONGTERM_GROUPS` loan classification review (depends on repayment terms).
- [ ] **Section 6 (Owner Data Input / Review):** `20` filed `tax_periods` missing `filed_at`/`filed_by`, `0/107` `filing_verified`, `2` historical `tax_payments` with linked files but `document_attached = false`, `10` NTPN payments with `ntpn_verified = false`. *(Application-layer sync helper `src/utils/taxPaymentAttachmentSync.ts` is now wired into `TaxAttachments.tsx` upload/delete flows and `TaxPaymentsPanel.tsx` `onChanged`; `5/5` unit tests pass. Historical 2 production rows were NOT updated, and no DB trigger/migration was added.)*
- [ ] **Pending Production Migration (separate approval):** `20261227180000_fix_trial_balance_view_exclude_cancelled.sql`.
- [ ] **Paused:** Historical bank/AP/COGS reconciliation.
