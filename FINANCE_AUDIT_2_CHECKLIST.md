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

## Remaining Open / Owner-Decision / Blocked
- [ ] **Section 3:** Comparative P&L / Balance Sheet variance columns & `BS_LONGTERM_GROUPS` loan classification review (requires Kunal approval on repayment terms).
- [ ] **Section 6:** Tax Compliance metadata (`filed_at` timestamps, `document_attached` flags, `NTPN` verification — never fabricate!).
- [ ] **Section 8:** Mobile summary/expandable views for `Trial Balance`, `Account Ledger`, `Journal Register`, `FX`, `Tax Reports`, `CA Reports`.
- [ ] **Pending Production Migration (separate approval):** `20261227180000_fix_trial_balance_view_exclude_cancelled.sql`.
- [ ] **Paused:** Historical bank/AP/COGS reconciliation.
