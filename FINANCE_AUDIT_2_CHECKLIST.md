# FINANCE AUDIT 2 — Checklist & Status (2026-12-27)

## Completed & Verified in Repository
- [x] **Section 2 — `AccountLedger.tsx`:**
  - Paginated opening balance AND period movement queries (`PAGE_SIZE = 1000`, `.range()`) to prevent silent 1,000-row truncation on high-volume accounts such as `1130` (1,125 opening + 1,105 movement lines).
  - Added explicit `Dr` / `Cr` accounting indicators on Opening Balance, every Running Balance row, and Closing Balance based on `isDebitNormal` (never relying on color alone).
- [x] **Section 3 — `trial_balance_view` Audit & Forward Migration:**
  - Confirmed zero active frontend consumers of legacy `trial_balance_view` (`src/` uses `get_trial_balance` RPC).
  - Verified live production `trial_balance_view` omitted `NOT COALESCE(j.is_cancelled, false)`.
  - Prepared [20261227180000_fix_trial_balance_view_exclude_cancelled.sql](supabase/migrations/20261227180000_fix_trial_balance_view_exclude_cancelled.sql) (tested locally; NOT applied to production).
- [x] **Section 4 — `PartyLedger.tsx`:**
  - Added canonical `document_status` (`cancelled`/`draft`/`void`/`voided`/`reversed`) and `is_draft` exclusions alongside legacy note cancellation markers.
- [x] **Section 5 — `AgeingReport.tsx` (High Priority):**
  - Added `.lte('invoice_date', asOfDate)` so invoices issued after the selected ageing cutoff (e.g., 21 invoices / Rp 998,766,757 issued after 30 Nov) are strictly excluded.
  - Surfaced `get_invoice_paid_amount` RPC errors instead of silently treating failures as `0`.
  - Excluded zero-balance settled invoices from ageing buckets.
- [x] **Section 12 — Migration History Reconciled:**
  - Confirmed production already applied `20261227152604` (`fix_products_rls_manager_accounts_select`), `20261227153015` (`restrict_import_product_labels_to_tracker_permissions`), and `20261227172138` (`fix_get_overdue_balances_exclude_cancelled`). Do NOT reapply.

## Open / Requires Business Decision or Further Dedicated Session
- [ ] **Section 1:** Stale-response sequence guard + Retry banner polish across `FinancialReports.tsx` & `TaxReportsPanel.tsx`.
- [ ] **Section 6/7:** Comparative P&L / Balance Sheet variance columns & `BS_LONGTERM_GROUPS` loan classification review (requires Kunal approval on repayment terms).
- [ ] **Section 8:** Read-only investigation of `JE2611-0312` (Rp 96,548,560.50) and `JE2609-0054` (Rp 41,184,641.50).
- [ ] **Section 9:** Tax Compliance status consistency (`filed_at` timestamps, `document_attached` flags, `NTPN` verification — never fabricate!).
- [ ] **Section 12:** Apply `20261227180000_fix_trial_balance_view_exclude_cancelled.sql` to production ONLY after separate owner approval.
