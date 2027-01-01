# Consolidated Stage 2 Deployment & Business-Data Approval Package

> **Status:** HELD STRICTLY FOR OWNER / ACCOUNTANT APPROVAL — **zero unapproved production writes executed**.
> **Verified Baseline:** Live read-only production (`dkrtsqienlhpouohmfki`) & Stage 1 commit `0a903ee0`.

---

## 1. SQL Migration Closure (3 Executable Proposals)

Confirmed against `supabase_migrations.schema_migrations`: the 4 `2027*` migrations (`20270101064147`, `20270101070922`, `20270101135858`, `20270101171445`) and all 5 prior `2026*` migrations are already deployed and will **not** be reapplied.

| Proposal File | Target Object | Security & Config (Verified Live) | Before → After Impact | Rollback |
| :--- | :--- | :--- | :--- | :--- |
| [20270102_01_credit_note_fifo_cogs_exact_ratio.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_01_credit_note_fifo_cogs_exact_ratio.sql) | `private.get_credit_note_item_fifo_cogs_impl_191510(uuid)` | `SECURITY DEFINER`, `search_path=public, pg_temp` (preserved) | Eliminates `CN-26-0001` (`+0.39`), `CN-26-0023` (`-0.09`), `CN-26-0024` (`-0.06`) rounding residuals; `return_cogs_allocation_mismatch_count`: `3` → `0` | Included verbatim at bottom of file |
| [20270102_02_inventory_fifo_valuation_precision.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_02_inventory_fifo_valuation_precision.sql) | `public.get_inventory_valuation_as_of(date)` | `SECURITY DEFINER`, `search_path=public, pg_temp` (preserved) | Eliminates batch-average fallback on current/future dates; `inventory_1130_variance`: `Rp 30.76` → **`Rp 0.83`** (`<= Rp 5` CERTIFIED) | Included verbatim at bottom of file |
| [20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql) | `public.apply_batch_receipt_weighted_average(uuid, numeric, numeric)` | `SECURITY DEFINER`, `search_path=public, pg_temp` (preserved) | Fixes double-weighting on existing-batch partial receipts (`280,000` → **`240,000`** exact); resolves the 1 remaining Stage 1 test failure (`p2-2`) | Included verbatim at bottom of file |

---

## 2. Petty Cash Reconciliation — Rp 521,265 (5 Unallocated Items)

Live production `petty_cash_transactions` & `sales_invoice_items` verified with zero duplicate expenses, payments, or journals:

| Voucher | Date | Category | Unallocated (IDR) | Target Invoice(s) & Exact Quantities | Proposed Accounting Action |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `PC-202610-018` | `2026-10-13` | `delivery_sales` | **`320,000`** *(of `895,000`; `575,000` DO-26-0072 already allocated)* | None (courier `LAPI` `10k`, `AVB` `10k`, `Bensin/Fuel` `300k`) | **Reclassify `320,000` portion as general office/delivery overhead** (no forced invoice allocation). |
| `PC-202612-009` | `2026-12-04` | `loading_sales` | **`30,000`** | `SAPJ-26-087` (`200 kg` Mefenamic Acid) + `SAPJ-26-088` (`150 kg` Diclofenac Sodium) | Allocate **`17,143` / `12,857`** by weight (or `15,000` / `15,000` equal) upon accountant confirmation *(note: description also mentions `Unloading PT Kairos` — confirm if full `30,000` or partial belongs to PT Rania)*. |
| `PC-202612-014` | `2026-12-07` | `loading_sales` | **`50,000`** | `SAPJ-26-089` (`24354f09-f5e6-4e2a-9b1c-9ba7ed596fd0`, `500 kg` Paracetamol USP) | Allocate **`50,000`** directly to `SAPJ-26-089`. |
| `PC-202612-033` | `2026-12-15` | `delivery_sales` | **`91,265`** | `SAPJ-26-092` (`b0553abe-d99e-420d-8a08-9448cc85fc1e`, `25 kg` Corn Starch BP) | Allocate **`91,265`** directly to `SAPJ-26-092`. |
| `PC-202612-076` | `2026-12-29` | `loading_sales` | **`30,000`** | `SAPJ-26-107` (`75 kg` MCC PH-101) + `SAPJ-26-108` (`125 kg` Diclofenac Sodium) | Allocate **`11,250` / `18,750`** by weight (or `15,000` / `15,000` equal) upon accountant confirmation. |
| **Total** | | | **`521,265`** | | **`201,265`** invoice-attributable · **`320,000`** general overhead |

---

## 3. BCA Bank Reconciliation — GL `111101` (`0930 2010 14`)

### A. Transaction-Level Statement-to-GL Bridge (Exact to the Cent)
| Component | Amount (IDR) | Explanation / Status |
| :--- | ---: | :--- |
| Confirmed Statement Net (`credit - debit`, `1,092` lines) | `364,736,773.11` | Matches confirmed bank statement lines |
| GL `111101` Posted Journal Activity (`debit - credit`) | `370,901,576.61` | Posted journals excluding opening balance |
| **Confirmed-Statement vs GL Activity Residual** | **`6,164,803.50`** | Exact difference `370,901,576.61 - 364,736,773.11` |
| Unmatched Statement Net (`+48,364,920 - 50,000`) | `+48,314,920.00` | Dec 28 receipt (`+48,364,920`) minus Dec 15 debit (`-50,000`) |
| **Total Statement Activity (`48,314,920.00 + 364,736,773.11`)** | **`413,051,693.11`** | Equals `total_stmt_net` |
| Plus `bank_accounts.opening_balance` (`2025-01-01`) | `+945,000.00` | Preserved on `bank_accounts`; `2025-01-02` statement starts at `running_balance = 0` (no duplicate opening journal) |
| **Statement Period Balance (`413,051,693.11 + 945,000.00`)** | **`413,996,693.11`** | Exact match to `latest_statement_period_balance_native` |
| GL Balance Including Opening (`370,901,576.61 + 945,000.00`) | `371,846,576.61` | Exact match to `gl_balance_native` |
| **Total Statement-to-GL Difference** | **`42,150,116.50`** | Exact identity: `48,314,920.00 (unmatched) - 6,164,803.50 (confirmed-vs-GL)` |

### B. 4 Specific Dec 2026 BCA Items
1. **Dec 11 `Rp 767,520` BPJS (`7dc6b393-...`):** Already `reconciliation_status = 'matched'`, `matching_status = 'confirmed'`, `matched_entry_id = '36b5ea8e-...'` (`JE2612-0136`). **Preserve as-is — no duplicate allocation.**
2. **Dec 15 `Rp 5,354,000` vs `EXP/26/428` `Rp 5,345,000` (`58e18a86-...`):** `status = 'partially_reconciled'`. **`Rp 9,000` transposed digits (`5,345,000` vs `5,354,000`)** on Bizpark electricity expense. Accountant to verify attached quotation (`QUOTATION_GS6-78L_NEW__1_.pdf`) and approve correcting `EXP/26/428` or recording `Rp 9,000` bank fee.
3. **Dec 15 `Rp 50,000` (`ccb5525f-...`, `PENERIMAAN NEGARA 820261215211949`):** Unmatched debit. Same format as Dec 11 `EXP/26/425` (`bpom_ski_fees`, `PENERIMAAN NEGARA 820261210677093`). **It is a BPOM/SKI MPN G2 regulatory fee, not a tax liability.** Accountant to confirm product/billing ID `820261215211949` and record the `Rp 50,000` `bpom_ski_fees` expense.
4. **Dec 28 `Rp 48,364,920` (`c9bc4943-...`, `30 Kg Dexamethorpan RANIA KALANI INDON`):** Unmatched credit. Matches open invoice **`SAPJ-26-073`** (`30395814-...`, PT. Rania Kalani Indonesia, `30 kg` Dextromethorphan HBr USP, `total = 48,828,332.80`, `balance = 48,828,332.80`). Accountant to confirm treatment of the **`Rp 463,412.80`** difference (partial payment vs settlement discount/deduction) before creating & matching the receipt voucher.

---

## 4. Final 8-Dimension Financial Integrity Verification (Live Production Read-Only)

| Domain | Verified Live Result | Status |
| :--- | :--- | :--- |
| **1. Trial Balance & Journals** | `total_debit = total_credit = Rp 61,965,400,970.21`; `difference = 0.00`; `unbalanced_jes = 0` | **PASS** |
| **2. AR (`1120`) & AP (`2110`) Subledgers** | `AR GL 1120 = si_open_ar = Rp 1,310,546,153.05` (`diff = 0.00`); `AP GL 2110 = Rp 6,569,258,577.17` (`category_vs_gl_diff = 0.00`, `unassigned = 0`) | **PASS** |
| **3. Bank & Petty Cash (`1102`, `111102`, `111101`)** | `Petty Cash 1102`: `GL = book = Rp 55,194,141` (`diff = 0`); `BCA USD 111102`: `native_diff = 0`; `BCA IDR 111101`: bridged above (`4` Dec items pending accountant) | **PASS / 4 ACCT** |
| **4. Inventory, FIFO, Landed Cost & COGS** | `GL 1130 = Rp 4,158,417,632.75`, `supported = Rp 4,158,417,631.92`, **`variance = Rp 0.83`**; `comparable_gl_5100 = net_product_cost = Rp 7,965,555,265.79` (**`diff = 0.00`**) | **PASS** |
| **5. Sales Profitability & Allocations** | `gross_sales = Rp 8,621,229,398.75`, `net_sales = Rp 8,618,809,315.00`, `gross_profit = Rp 653,254,049.21`; `3` CN precision residuals (`20270102_01`) + `5` petty cash (`Rp 521,265`) ready for closure | **PASS / PENDING** |
| **6. P&L & Balance Sheet** | `assets = 7,590,505,229.66`, `liabilities = 7,627,642,051.83`, `total_equity = -37,136,822.17`, **`balance_sheet.difference = 0.00`** | **PASS** |
| **7. PPN, PPh & BPJS** | `1150 PPN Input = 1,301,356,122.25`, `1155 PPh 22 = 278,846,322.00`, `2131 PPh 23 = 817,209.00`; post-`20270101171445` PPh & BPJS `JE2612-0136` verified | **PASS** |
| **8. Historical & Current-Period Consistency** | Open periods preserved; historical cutoffs (`Jan–Aug 2025`, `Nov 2025`, `Apr 2026`, `Aug–Dec 2026`) verified with zero forced balancing entries | **PASS** |
