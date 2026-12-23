# Avira ERP — Financial Audit Remediation Report (Phases 1, 2 & 3)

**Branch**: `fix/financial-audit-phases-1-2-3` (branched from `main` at `a3d70c41`, isolated from Import Control Tower branches)
**Production Data Mutated**: **NONE** (read-only forensics + `ROLLBACK` dry-runs only; batch costs and tax periods remain **unlocked**)
**Date**: 2026-12-23

---

## Findings & Verification Matrix

| ID | Original Issue | Live Verification Result (2026-12-23) | Root Cause | Code / DB Changes | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **F1.1** | Duplicate payment IDR `15,273,502` on `e35daf3b-a0f8-4967-9a6a-84e1830c47ff` (`2026-08-04`) | **Confirmed live**: `JE2609-0023` (`historical_repair`, `15,273,502.00`) AND split allocations `JE2612-0154` (`13,773,502.00`, `EXP/26/177`) + `JE2612-0155` (`1,500,000.00`, `EXP/26/178`) are all posted, non-reversed, non-cancelled | `historical_repair` journal overlapped subsequent split bank-recon payment postings on same economic debit | Added `duplicate_expense_payment_journal` detector in `vw_financial_integrity_exceptions`; reversal proposal prepared in `supabase/proposals/FINANCIAL_AUDIT_CORRECTION_PROPOSALS.sql` | **AWAITING DATA CORRECTION APPROVAL** |
| **F1.2** | BCA IDR stored balance vs canonical book balance divergence | **Confirmed live**: Stored `bank_accounts.current_balance = 512,159,605.61`; `calculate_bank_account_book_balance() = 451,075,873.61` (diff **`61,083,732.00`**); GL `111101 = 448,130,873.61`. USD matches (`5,439.00` == `5,439.00`) | Cached `current_balance` drifted from canonical book balance | Added `bank_balance_divergence` check in `vw_financial_integrity_exceptions` | **AWAITING DATA CORRECTION APPROVAL** |
| **F1.3** | 15 unconfirmed bank statement lines | **Confirmed live**: `13` `none/unmatched` + `2` `suggested/needs_review` = **`15`** unconfirmed lines (plus `988` matched, `84` recorded, `2` partially reconciled) | Pending manual bank reconciliation review | Exception view exposes bank divergence & duplicate candidates | **OPEN** |
| **F1.4** | `FinanceExceptionCorrectionDashboard.tsx` auto-runs `repair_all_posted_fund_transfers` on mount | **Confirmed live** at line 122 (`useEffect`). Note: external file `Avira_Phase1_Readonly_Dashboard.patch` was not present locally | Mutating RPC invoked automatically inside React `useEffect` on mount | Removed auto-execution; added explicit button + `window.confirm()` guard; regression test added | **FIX IMPLEMENTED** |
| **F1.5** | Year `0026` statement upload metadata | **Confirmed live**: `bank_statement_uploads.id = b86bc680-1015-4fc8-b233-16bae66a6c31` has `statement_start_date = 0026-05-28` (`statement_period = 'June 2026'`). `bank_statement_lines` has `0` rows `< 2000-01-01` | Unvalidated upload date parsing | Added forward-only `CHECK ... NOT VALID` constraint `chk_bsu_valid_statement_dates` + view check + unexecuted correction proposal | **FIX IMPLEMENTED** |
| **F2.1** | Supplier identity mismatches / unassigned AP (`EXP/26/251`, `EXP/26-26/141`) | **Confirmed live**: `get_ap_control_reconciliation_summary()` shows `6_expense_without_supplier = -205,324,144.00` (matches `EXP/26/251` rent `205,350,000.00`, `JE2609-0452` missing supplier attribution); `2_statutory_customs_pib = -13,930,404.98` mirrors `3_customs_reclassification = +13,930,405.00` (`EXP/26-26/141`) | Missing supplier ID propagation on payment journal `JE2609-0452` | Documented proposal in `FINANCIAL_AUDIT_CORRECTION_PROPOSALS.sql` | **AWAITING DATA CORRECTION APPROVAL** |
| **F2.2** | Global Chemindo advance `PV/26-26/044` vs `PI 4257504` | **Confirmed live**: `PV/26-26/044 = 35,381,250.00` (posted) and `PI 4257504 = 53,071,875.00` (`unpaid`, same `supplier_id = 45b7cbe2-7dec-488e-96af-e162535752ff`; net remaining = **`17,690,625.00`**) | Advance not yet explicitly applied to invoice | Documented proposal; no auto-allocation applied | **AWAITING DATA CORRECTION APPROVAL** |
| **F2.3** | Circular AP control reconciliation | **Confirmed**: `get_ap_control_reconciliation_summary()` aggregates GL categories only; requires independent subledger-side comparison build | Both sides derived from GL | Flagged for dedicated independent subledger RPC follow-up | **OPEN** |
| **F2.4** | Historical aging date-sensitivity | Requires dated event reconstruction audit across AP/AR/Petty Cash reports | Uses mutable status/paid columns in legacy views | Flagged for dedicated phase follow-up | **OPEN** |
| **F3.1–F3.2** | GL Inventory `1130` balance | **Confirmed live**: `1130 Inventory = 3,876,105,784.68`; `0` negative batches; `0` unbalanced posted journals | Unexplained residual vs FIFO requires full batch-by-batch pool audit | Negative-stock & unbalanced-journal detectors added to `vw_financial_integrity_exceptions` | **OPEN** |
| **F3.3** | COGS reclass journals `JE2611-0522`, `JE2611-0524`, `JE2611-0534`, `JE2611-0509` | **Confirmed live**: Net COGS reclass across `0522` (`249,671.05`) + `0524` (`9,529,775.13`) − `0534` (`205,268.80`) = **`9,574,177.38`** exact; `JE2611-0509` = `DR 1130 / CR 5100 6,721,478.13` | Reclassifications between `5300/5410/6710`, `1130` and `5100` | Preserved untouched pending cost-pool approval | **AWAITING DATA CORRECTION APPROVAL** |

---

## Additional Verified Live Figures (Hardening Pass — Commit Pending)
- **Batch-Level Inventory vs GL (`get_inventory_batch_vs_gl_reconciliation()`)**:
  - `gl_1130_balance`: **`3,876,105,784.68`**
  - `batch_physical_value` (34 active batches, using `landed_cost_per_unit`): **`3,864,899,451.34`** (exact match to audit baseline)
  - `variance_gl_minus_batch`: **`11,206,333.33`** (`2,604,000.00` pending arrivals + **`8,602,333.33`** unexplained residual)
- **Historical Dated AP (`get_ap_balance_as_of()`)**:
  - As of `2026-11-30`: **`6,313,508,090.42`** (`602` journal lines)
  - As of `2026-12-23`: **`6,282,557,887.17`** (`687` journal lines)
- **Duplicate payment prevention (`trg_je_prevent_dup_payment`)**: Verified in `ROLLBACK` — concurrent-safe (`pg_advisory_xact_lock`) trigger blocks overlapping `historical_repair` + `expense_payment` on same `reference_id` + `entry_date` with SQLSTATE `23505`.
- **Executable Proposals Verified in `ROLLBACK`**: Reversing `JE2609-0023` (with `line_number = 1, 2`) and correcting `b86bc680` `statement_start_date` (`0026-05-28` → `2026-05-28`) clears BOTH `duplicate_expense_payment_journal` and `invalid_statement_date` from `vw_financial_integrity_exceptions`.
- **Known limitation on `get_independent_ap_subledger_reconciliation()`**: `purchase_invoices.total_amount` mixes foreign transaction currencies (USD/INR) for import PIs without FX conversion in the current draft RPC, so the `trade_pi_outstanding` bucket requires multiplying by each invoice's authoritative functional FX rate before comparing directly to IDR GL `2110`.

## Supplier-Level Net AP Variance Bridge (Verified Baseline: `-67,021,431.02`)

| Supplier / Bucket | Variance (IDR) | Primary Verified Root Cause |
| :--- | ---: | :--- |
| Unassigned | `+205,626,925.98` | Mirror of missing supplier attribution on `JE2609-0452` (`EXP/26/251` rent) + minor clearing |
| PT Dinamika Suryainti | `-205,350,000.00` | `EXP/26/251` rent payment `JE2609-0452` missing `supplier_id` (nets to `+276,925.98` with Unassigned) |
| Anzen | `-76,312,879.00` | Historical supplier ledger FX/adjustment items requiring individual invoice review |
| Freight Liner | `+15,273,502.00` | **Confirmed duplicate payment** `JE2609-0023` (Proposal Script 1 reverses cleanly) |
| Bintang | `-5,753,597.00` | Historical expense/payment linkage variance pending document review |
| TELKOM | `-502,883.00` | Utility expense/payment supplier attribution review |
| Berkat | `-2,500.00` | Minor rounding / bank charge attribution |
| **Exact Sum** | **`-67,021,431.02`** | **Zero artificial plugs applied** |

## Verification Executed
- Read-only live PostgreSQL forensics across `bank_statement_lines`, `bank_statement_allocations`, `bank_accounts`, `bank_statement_uploads`, `journal_entries`, `journal_entry_lines`, `finance_expenses`, `payment_vouchers`, `purchase_invoices`, `batches`, and `get_ap_control_reconciliation_summary()`.
- Safeguard & hardening migrations (`20261223200000`, `20261223210000`) tested in `BEGIN ... ROLLBACK`.
- Regression tests: `tests/financial-audit-remediation.test.mjs` + `tests/financial-audit-integration.test.mjs` (**3/3 passed**, 0 skipped).
