# Avira ERP — Consolidated Financial Audit Correction Register (Phases 1–3)

**Branch**: `fix/financial-audit-phases-1-2-3` (rebased/merged with `main` `b5ae98c7`)  
**Executable Proposals**: [FINANCIAL_AUDIT_CORRECTION_PROPOSALS.sql](supabase/proposals/FINANCIAL_AUDIT_CORRECTION_PROPOSALS.sql)  
**Detailed Report**: [FINANCIAL_AUDIT_PHASES_1_2_3.md](FINANCIAL_AUDIT_PHASES_1_2_3.md)  
**Production Mutations Executed**: **NONE** (all scripts default to `ROLLBACK`; batch costs and tax periods remain **unlocked**; zero forced plugs).

---

## Master Correction Register

| ID | Category | Exact Transaction Reference(s) | Original Accounting Treatment | Proposed Accounting Treatment | Supporting Evidence (Live Read-Only 2026-12-23) | Before → After Financial Impact (IDR) | Correction Path / Confirmation |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F1.1** | Duplicate Payment | `JE2609-0023` (`bda0b304-5978-4579-9faa-2cfeff77792f`, `historical_repair`, `2026-08-04`) vs `JE2612-0154` (`EXP/26/177`, `13,773,502.00`) + `JE2612-0155` (`EXP/26/178`, `1,500,000.00`) | All 3 posted, non-reversed, non-cancelled on bank line `e35daf3b-a0f8-4967-9a6a-84e1830c47ff` (`15,273,502.00`) | Marked `JE2609-0023` `is_reversed = true` | Verified live: `JE2609-0023.is_reversed = true` | BCA IDR book restored **`+15,273,502.00`** | **COMPLETED IN PRODUCTION** (do not repeat). |
| **F1.2** | Bank Cache Sync | BCA IDR `bfe79829-07d1-48ed-8965-ff9d367d758e` (`111101`); BCA USD `c7278ad8-1d49-4bc7-9d5b-18c2cfce0ff9` (`111102`) | Cached balance had diverged from canonical book balance | Synced `bank_accounts.current_balance` to canonical book balance | Verified live: IDR `465,749,375.61`, USD `5,439.00` | Divergence cleared | **COMPLETED IN PRODUCTION** (do not repeat). |
| **F1.3** | Unconfirmed Bank Lines | `15` unconfirmed `bank_statement_lines` (`13` `none/unmatched` + `2` `suggested/needs_review`) | Unmatched on statement | Match or classify via Bank Reconciliation UI | Verified `988` matched, `84` recorded, `2` partially reconciled, `15` unconfirmed | Depends on line classification | **Business Confirmation**: finance review of the 15 statement lines (WIP). |
| **F1.5** | Invalid Statement Metadata | `bank_statement_uploads.id = b86bc680-1015-4fc8-b233-16bae66a6c31` (`June 2026`) | `statement_start_date = 0026-05-28` | Update to `DATE '2026-05-28'` (forward-only `CHECK` constraint already prepared) | `0` rows in `bank_statement_lines` with date `< 2000-01-01` | GL / bank impact: **`0.00`** (metadata only) | **Executable Script 2** (`ROLLBACK`-verified). Confirm original PDF start date. |
| **F2.1** | Supplier Attribution Mismatch | `JE2609-0452` (`bd4fb832-48c4-4458-9697-150b92989bb3`, `EXP/26/251` rent, `205,350,000.00`) | `DR 2110 AP 205,350,000.00` had `supplier_id = NULL` | Backfilled `supplier_id = '2365e09f-0d4b-4396-b06b-7dde9ab13423'` (`PT DINAMIKA SURYAINTI`) | Verified live: `JE2609-0452 DR 2110 supplier_id = 2365e09f...` | GL `2110` impact: **`0.00`**; clears `±205,350,000.00` mirror | **COMPLETED IN PRODUCTION** (do not repeat). |
| **F2.2** | Unallocated Supplier Payment | `PV/26-26/044` (`e99497e8-440b-4a38-843f-975d378192c1`, `2026-12-13`, `35,381,250.00`) vs `PI 4257504` (`53,071,875.00` unpaid) | Posted `supplier_invoice_payment` with `0` rows in `voucher_allocations` | Allocated `35,381,250.00` to `PI 4257504` via standard Payment Voucher allocation | Verified live: `alloc_cnt = 1`, `alloc_sum = 35,381,250.00` | `PI 4257504` remaining: **`17,690,625.00`** | **COMPLETED IN PRODUCTION** (do not repeat). |
| **OPS-1** | Hotfix: `EXP/26/430` Timeout & Safari Blob | `main` `b5ae98c7` (`20261223235959_hotfix_exp_430_dedup_pph_recompute.sql`, `signedUrlCache.ts`) | Eager PPh trigger timeout (`57014`), summary label bug, Safari `WebKitBlobResource error 1` | Deferred PPh recomputes, corrected summary labels, fail-closed `blobMeta` opening | Deployed & verified on `main` `b5ae98c7` | `EXP/26/430` runs in `7.1s < 8s` | **COMPLETED IN PRODUCTION** (do not repeat). |
| **FX-1** | FX / Advance Verification (No Error) | `PV/26-26/030` (`PT. TRANS EXIS JAYA`, `1,669,000.00`, `general`) | Posted to `1170 Supplier Advances & Deposits` (not AP `2110`) | **No correction required** | Confirmed live: `1170` GL balance `0.00`, correctly excluded from AP `2110` | **`0.00`** | **Resolved / No Action**. |
| **FX-2** | FX / Multi-Allocation (No Error) | `PV/26-26/034` / `JE2611-0456` (`Anzen Exports`, `USD 55,852.40`) | `DR 2110 1,013,050,831.20` + `DR 7100 50,000.00` / `CR 4930 FX Gain 111,705.20` + `CR 111101 1,012,989,126.00` | **No correction required** | `alloc_count = 2`, fully allocated `USD 55,852.40`; FX gain properly posted to `4930` | **`0.00`** | **Resolved / No Action** (excluded by migration `20261224000500`). |
| **FX-3** | Minor FX Rounding (No Error) | `PV/26-26/040` (`Global Chemindo`, `35,323,919.00`, allocated `35,323,918.50`) | `IDR 0.50` posted to `7300 FX Loss` | **No correction required** | Confirmed live `alloc_count = 1`, `0.50` difference already posted to `7300` | **`0.00`** | **Resolved / No Action**. |
| **AP-RES** | Residual Supplier Variances | Anzen (`-76,312,879.00`), Bintang (`-5,753,597.00`), TELKOM (`-502,883.00`), Berkat (`-2,500.00`), Unassigned residual (`+276,925.98`) | Part of baseline `-67,021,431.02` supplier net variance | Review supporting invoices/FX settlements before proposing entries | Exact bridge sums to `-67,021,431.02` once `JE2609-0023` (`+15,273,502`) & `JE2609-0452` (`±205,350,000`) are resolved | Residual after Scripts 1 & 4: **`-82,294,933.02`** (no forced plugs) | **Business Confirmation**: invoice-by-invoice FX/attribution review for Anzen, Bintang, TELKOM, Berkat. |
| **INV-1** | Batch vs GL `1130` Inventory | `34` active batches (`13` open `import_containers`), `0` negative, `0` zero-cost | GL `1130 = 3,876,105,784.68`; batch value (`landed_cost_per_unit`) = `3,864,899,451.35` | Preserve unlocked batch costs; do **not** force inventory to GL | Variance **`11,206,333.33`** (`2,604,000.00` pending arrivals + **`8,602,333.33`** unexplained residual) | **`0.00`** (no forced adjustment) | **Business Confirmation**: review `8,602,333.33` residual & 13 open containers. |
| **COGS-1** | Historical COGS / Landed-Cost Reclasses | `JE2611-0509` (`6,721,478.13`), `JE2611-0522` (`249,671.05`), `JE2611-0524` (`9,529,775.13`), `JE2611-0534` (`205,268.80`) | GL `5100 COGS - Materials = 7,949,586,534.47`; net reclass across `0522/0524/0534 = 9,574,177.38` | Preserve existing entries untouched pending cost-pool sign-off | Verified posted, balanced, non-reversed in live DB (`2026-11-25` to `2026-11-28`) | **`0.00`** (preserved) | **Business Confirmation**: approve or request reclassification of landed-cost pools. |

---

## Safeguards Implemented in Code / Migrations (on this branch)
- Concurrent-safe duplicate-payment trigger `trg_je_prevent_dup_payment` (SQLSTATE `23505`, `pg_advisory_xact_lock`).
- Atomic bank balance sync RPC `sync_all_bank_account_balances_atomic()`.
- Forward-only `CHECK ... NOT VALID` constraint `chk_bsu_valid_statement_dates` preventing year-`0026` uploads.
- `SECURITY DEFINER` `42501` finance-role enforcement on `get_ap_balance_as_of`, `get_inventory_batch_vs_gl_reconciliation`, and `preview_fund_transfer_repairs`.
- `get_independent_ap_subledger_reconciliation()` using `voucher_allocations`, flagging missing FX rates instead of defaulting to `1`, and excluding posted FX gain/loss (`4930/7300/7310`).
- Removed mount-time auto-repair `useEffect` in `FinanceExceptionCorrectionDashboard.tsx` (now explicit button + confirmation).
- Integrated deployed `main` hotfix `b5ae98c7` (deferred PPh period recomputes, `EXP/26/430` summary labels, fail-closed Safari blob opening).

---

## Corrected Financial Migration Deployment Register (9 Migrations — Exact Order)

Verified against `git diff --name-only main..HEAD -- supabase/migrations/` and live `supabase_migrations.schema_migrations` (NONE of these 9 are applied in production yet; Import Control Tower migrations `20261223220000` and `20261223233000` are separate and already live):

1. `20261223200000_financial_audit_integrity_controls.sql` — `chk_bsu_valid_statement_dates` + `vw_financial_integrity_exceptions`
2. `20261223210000_financial_audit_hardening_complete.sql` — `trg_je_prevent_dup_payment` + `sync_all_bank_account_balances_atomic` + `get_ap_balance_as_of` + `get_inventory_batch_vs_gl_reconciliation`
3. `20261223230000_financial_audit_blocker_fixes.sql` — `42501` auth checks + FX-aware AP reconciliation
4. `20261223234500_financial_audit_final_corrections.sql` — `source_module = 'payment'` alignment + missing FX flagging
5. `20261223235500_fix_ap_recon_voucher_allocations.sql` — switches AP recon from `invoice_payment_allocations` to `voucher_allocations`
6. `20261223235900_ap_recon_exact_2110_classification.sql` — separates `2110` AP from `1170` Supplier Advances
7. `20261224000500_ap_recon_exclude_fx_gain_loss.sql` — excludes posted FX gain/loss (`4930/7300/7310`)
8. `20261224010000_financial_audit_phases_1_to_8_hardening.sql` — drops 15 broad storage write policies, revokes `anon` on 14 `SECURITY DEFINER` functions, requires `is_active` on `gmail_connections`, adds 17 FK indexes
9. `20261224020000_financial_audit_review_fixes.sql` — dated `AR`/`Petty Cash` RPCs, removes `COALESCE(NULLIF(pv.exchange_rate,0),1)` fallback, excludes reversed/cancelled PV journals, upgrades duplicate-payment trigger across all modules, restricts `batch-documents` / `product-documents` / `product-source-documents` READ access, requires `is_active=true` on storage owner UPDATE/DELETE, adds read-only inventory/COGS bridge & tax compliance audit RPCs
