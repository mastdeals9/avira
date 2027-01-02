# Final Release & Owner Approval Package — Stage 3 of 3

> **Branch:** `main` (includes Stage 1 `0a903ee0`, Stage 2 `77f5ce82`, and Stage 3 closure).
> **Safety:** Zero unapproved production writes executed. None of the 9 previously deployed migrations are reapplied.

---

## 1. Consolidated Owner & Accountant Approval Table

| # | Item | Exact Scope / Amount | Proposed Action | Status / Decision Required |
| :-: | :--- | :--- | :--- | :--- |
| **1** | SQL Proposal 01 | [20270102_01_credit_note_fifo_cogs_exact_ratio.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_01_credit_note_fifo_cogs_exact_ratio.sql) | Fix `get_credit_note_item_fifo_cogs_impl_191510(uuid)` exact ratio; eliminates `CN-26-0001/23/24` residuals (`3` → `0` mismatches) | **ALREADY DEPLOYED — DO NOT REAPPLY** |
| **2** | SQL Proposal 02 | [20270102_02_inventory_fifo_valuation_precision.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_02_inventory_fifo_valuation_precision.sql) | Fix `get_inventory_valuation_as_of(date)` FIFO layer precision; `1130` variance `Rp 30.76` → **`Rp 0.83`** (`<= Rp 5` CERTIFIED) | **ALREADY DEPLOYED — DO NOT REAPPLY** |
| **3** | SQL Proposal 03 | [20270102061844_fix_double_weighted_avg_on_existing_batch_receipt.sql](file:///Users/Kunal/Documents/anzen-main/supabase/migrations/20270102061844_fix_double_weighted_avg_on_existing_batch_receipt.sql) | Fix `apply_batch_receipt_weighted_average(uuid, numeric, numeric)` double-weighting (`280k` → **`240k`**) with early `cost_locked` guard before layer sync — see [PROPOSAL_03_DEPLOYMENT_PACKAGE.md](file:///Users/Kunal/Documents/anzen-main/PROPOSAL_03_DEPLOYMENT_PACKAGE.md) | **DEPLOYED & VERIFIED (`20270102061844`) — DO NOT REAPPLY** |
| **3b** | SQL Proposal 04 | [20270102130500_settle_approved_expense_on_bank_only.sql](file:///Users/Kunal/Documents/anzen-main/supabase/migrations/20270102130500_settle_approved_expense_on_bank_only.sql) | Preserves strict `enforce_tax_period_lock()`, repairs existing accrual-only allocation (`13f5a721-...` -> `JE2602-0201`) in-place, preserves `supplier_id` & filed `Rp 18,000` PPh23, validates outstanding `2110` AP & period locks for `EXP/26/103` (`Rp 5,753,597`) | **DEPLOYED & VERIFIED (`20270102130500`) — `EXP/26/103` settlement awaits separate approval** |
| **3c** | SQL Proposal 05 | [20270102130501_petty_cash_allocation_validation.sql](file:///Users/Kunal/Documents/anzen-main/supabase/migrations/20270102130501_petty_cash_allocation_validation.sql) | Server-side rejection of negative allocations and nonexistent `delivery_challan_item_id` references in `private.update_petty_cash_analytical_allocation_impl_263054` while preserving `general_overhead` & original journals | **DEPLOYED & VERIFIED (`20270102130501`) — business edits await accountant approval** |
| **4** | Petty Cash `PC-202610-018` | `Rp 320,000` (of `895,000`; `575,000` already on `DO-26-0072`) | Reclassify `320,000` (courier `LAPI`/`AVB` + `Bensin/Fuel`) as general office/delivery overhead | **Accountant Confirmation** |
| **5** | Petty Cash `PC-202612-009` | `Rp 30,000` (`SAPJ-26-087` `200 kg` & `SAPJ-26-088` `150 kg`) | Allocate **`17,143` / `12,857`** by weight (or `15k` / `15k` equal); confirm `Unloading PT Kairos` note | **Accountant Confirmation** |
| **6** | Petty Cash `PC-202612-014` | `Rp 50,000` (`SAPJ-26-089`, PT Rania, `500 kg` Paracetamol) | Allocate **`50,000`** directly to `SAPJ-26-089` (`24354f09-f5e6-4e2a-9b1c-9ba7ed596fd0`) | **Accountant Confirmation** |
| **7** | Petty Cash `PC-202612-033` | `Rp 91,265` (`SAPJ-26-092`, PT Dian Cipta Perkasa, `25 kg` Corn Starch) | Allocate **`91,265`** directly to `SAPJ-26-092` (`b0553abe-d99e-420d-8a08-9448cc85fc1e`) | **Accountant Confirmation** |
| **8** | Petty Cash `PC-202612-076` | `Rp 30,000` (`SAPJ-26-107` `75 kg` & `SAPJ-26-108` `125 kg`) | Allocate **`11,250` / `18,750`** by weight (or `15k` / `15k` equal) | **Accountant Confirmation** |
| **9** | BCA Dec 15 Electricity | `Rp 5,354,000` stmt vs `EXP/26/428` `Rp 5,345,000` (`Rp 9,000` diff) | Verify `QUOTATION_GS6-78L_NEW__1_.pdf` and correct `EXP/26/428` to `5,354,000` or book `9,000` bank fee | **Accountant Evidence** |
| **10** | BCA Dec 15 MPN G2 | `Rp 50,000` (`PENERIMAAN NEGARA 820261215211949`) | Confirm product/application and record `Rp 50,000` `bpom_ski_fees` expense (same as Dec 11 `EXP/26/425`) | **Accountant Evidence** |
| **11** | BCA Dec 28 Receipt | `Rp 48,364,920` (`30 Kg Dexamethorpan RANIA KALANI`) vs `SAPJ-26-073` (`48,828,332.80`) | Confirm **`Rp 463,412.80`** diff (partial payment open AR vs settlement discount) & post receipt | **Accountant Evidence** |
| **12** | BCA Opening Balance | `Rp 945,000` (`bank_accounts.opening_balance`, `2025-01-01`) | Confirm preserving `945,000` on `bank_accounts` (`2025-01-02` earliest statement starts at `0`, no duplicate JE) | **Owner / Accountant Sign-Off** |
| **—** | BCA Dec 11 BPJS | `Rp 767,520` (`JE2612-0136`, line `7dc6b393-...`) | **Already matched & confirmed.** Preserve as-is — **do not duplicate**. | **No Action (Verified)** |

---

## 2. Transaction-Level BCA `111101` (`0930 2010 14`) Reconciliation Bridge

| Transaction / Category | Statement Impact (IDR) | GL `111101` Impact (IDR) | Variance (Stmt − GL) | Evidence / Document Reference |
| :--- | ---: | ---: | ---: | :--- |
| **All Matched & Posted Confirmed Lines (`1,086` lines)** | `+370,892,577.11` | `+370,892,576.61` | **`+0.50`** | `JE2612-0026` (`PV/26-26/040` GCM: stmt `-35,323,918.50` vs JE `-35,323,919.00`) |
| `2026-01-15` Telkom `02165832426` (`02a6a169-...`) | `-186,525.00` | `0.00` | `-186,525.00` | Linked `JE2608-0115` (`3bcb982e-...`) posted to non-`111101` COA |
| `2026-02-20` Bintang Samudera (`57707205-...`) | `-5,753,597.00` | `0.00` | `-5,753,597.00` | Linked `JE2602-0201` (`6c52ec6f-...`) posted to non-`111101` COA |
| `2026-04-21` Telkom `02165832426` (`df8e9db6-...`) | `-95,605.00` | `0.00` | `-95,605.00` | Linked `JE2608-0151` (`f476f51c-...`) posted to non-`111101` COA |
| `2026-07-20` Telkom `02165832426` (`67e29098-...`) | `-120,077.00` | `0.00` | `-120,077.00` | Linked `JE2608-0129` (`51cb41ef-...`) posted to non-`111101` COA |
| `2026-12-15` Bizpark Electricity (`58e18a86-...`) | `-5,354,000.00` | `-5,345,000.00` | `-9,000.00` | `EXP/26/428` / `JE2612-0169` transposed digits (`5,345,000` vs `5,354,000`) |
| **Subtotal — Confirmed Statement vs GL `111101`** | **`364,736,773.11`** | **`370,901,576.61`** | **`-6,164,803.50`** | Exact `-(186,525 + 5,753,597 + 95,605 + 120,077 + 9,000 - 0.50)` |
| `2026-12-15` MPN G2 `820261215211949` (`ccb5525f-...`) | `-50,000.00` | `0.00` | `-50,000.00` | Unmatched debit (BPOM/SKI fee) |
| `2026-12-28` PT Rania Receipt (`c9bc4943-...`) | `+48,364,920.00` | `0.00` | `+48,364,920.00` | Unmatched credit (`SAPJ-26-073`) |
| `2025-01-01` Bank Opening Balance | `+945,000.00` | `+945,000.00` | `0.00` | `bank_accounts.opening_balance` (`2025-01-02` statement starts at `0`) |
| **Total Statement Period Balance vs GL** | **`413,996,693.11`** | **`371,846,576.61`** | **`+42,150,116.50`** | **`0.00` Unexplained** |

---

## 3. Exact Production Deployment Sequence & Verification Queries

1. **Pre-Deployment Check:** Target database `dkrtsqienlhpouohmfki` already has Proposals 01–05 deployed and synchronized in `supabase_migrations.schema_migrations` (`20270102033918`, `20270102033924`, `20270102061844`, `20270102130500`, `20270102130501`). Do **not** reapply any of them.
2. **Executed & Verified Schema Migrations (Do Not Reapply):**
   1. `supabase/migrations/20270102061844_fix_double_weighted_avg_on_existing_batch_receipt.sql` (Proposal 03 — **DEPLOYED & VERIFIED**)
   2. `supabase/migrations/20270102130500_settle_approved_expense_on_bank_only.sql` (Proposal 04 — **DEPLOYED & VERIFIED**; `EXP/26/103` settlement remains unexecuted pending separate owner/accountant approval)
   3. `supabase/migrations/20270102130501_petty_cash_allocation_validation.sql` (Proposal 05 — **DEPLOYED & VERIFIED**; petty cash business edits remain unexecuted pending accountant approval)
3. **Post-Deployment Verification Queries (Read-Only):**
```sql
-- 1. Verify Return COGS mismatches = 0 & Inventory 1130 variance <= Rp 5 (Rp 0.83)
SELECT
  (s->'company'->>'return_cogs_allocation_mismatch_count')::int AS cn_mismatches,
  (s->'company'->>'inventory_1130_variance')::numeric AS inv_1130_var,
  (s->'company'->>'gl_cogs_variance')::numeric AS gl_5100_var,
  (s->'company'->>'certification_status') AS cert_status
FROM (SELECT public.get_sales_profitability_summary('2025-01-29', CURRENT_DATE) AS s) t;

-- 2. Verify Trial Balance, AR, AP, BS = 0.00
SELECT
  (r->'trial_balance'->>'difference')::numeric AS tb_diff,
  (r->'balance_sheet'->>'difference')::numeric AS bs_diff,
  (r->'accounts_receivable_1120'->>'difference')::numeric AS ar_diff,
  (r->'accounts_payable_2110'->>'category_vs_gl_difference')::numeric AS ap_diff
FROM (SELECT public.get_accounting_subledger_reconciliation(CURRENT_DATE) AS r) t;
```
4. **Rollback:** Each of the 3 proposal files ends with a complete verbatim `BEGIN; ... COMMIT;` rollback block restoring the exact prior production `pg_proc` definition.

---

## 4. Release Safety Correction & Verification Evidence

- **Proposal 03 `search_path` Parity:** `scripts/proposals/20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql` preserves exact live `SECURITY DEFINER` and `SET search_path TO 'public', 'pg_temp'` in both forward and rollback definitions.
- **`p2-2-inventory-reconciliation-and-receiving.test.mjs` (`5/5 PASS`):**
  - Live production `inventory_gl_valuation_reconciliation` verified at `remaining_historical_variance <= Rp 5` (`Rp 0.83`) with exact accounting equation parity.
  - Restored exact quantitative assertions across weighted average (`Rp 240,000` partial, `Rp 270,000` completed), idempotent layered calls, `cost_locked = true` protection (`Rp 180,000` unchanged), unlayered legacy batch weighted average (`Rp 240,000`), separate `pib_import` vs `freight_import` pool accounting (`0` vs `3,000,000`), and exact pending PIB assertions (`+6,000,000`, `+10,000,000`, `+12,500,000`).
  - Added before/after + exact rollback regression verification for Proposals `20270102_01`, `20270102_02`, and `20270102_03` inside isolated `BEGIN ... ROLLBACK` transactions (confirming pre-proposal `280,000` bug, forward `240,000` fix, and exact rollback restoration).
- **Full Verification Gates:**
  - `npm run test:finance-suite`: **`TOTAL=214 PASS=214 (208 direct + 6 ephemeral) SKIPPED_FILES=0 (SKIPPED_TESTS=0) FAIL=0`**.
  - `npm run typecheck`: **`0` TypeScript errors**.
  - `npm run build`: **Succeeded (`3771` modules transformed, `37.23s`)**.
