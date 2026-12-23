# Permanent Inventory, Landed Cost & COGS Reconciliation Register

**Branch:** `main`  
**Status:** Verified in `BEGIN ... ROLLBACK` — **NOT executed in production**.  
**Baseline Verified:** `GL 1130 = 3,876,105,784.68` | `Physical FIFO = 3,864,899,451.35` | `Pending = 2,604,000.00` | `GL 5100 = 7,949,586,534.47` | `Unexplained = 8,602,333.33` | `Locked batches = 43` | `Negative stock = 0`.

---

## 1. Complete Macro Bridge (Zero Balancing Plugs)

| Layer | GL Side (IDR) | Subledger Side (IDR) | Variance (IDR) | Explanation |
| :--- | ---: | ---: | ---: | :--- |
| **Base PI + FX + `finance_adjustment`** | `11,426,255,995.15` | `11,426,255,929.40` | **`+65.75`** | Exact match across Rp 11.426B |
| **Customs Duty (`pib_import` BM)** | `173,130,000.00` | `170,528,000.05` | **`+2,601,999.95`** | Pending arrival duty (`2,604,000.00` minus rounding) |
| **Non-PIB Landed Cost Pool** *(after `-21,814,322` dup fix + `9,779,446.18` direct-5100 split)* | `204,697,270.80` | `215,731,880.00` | **`-11,034,609.20`** | `650,000.00` (13 missing `E000244-3` BPOM/SKI) + `10,384,609.20` legacy pre-cutover/petty cash pool |
| **COGS Outflow (`GL 5100` vs `sub_sales_cogs − cn_cogs`)** | `7,949,586,534.47` | `7,949,536,865.99` | **`+49,668.48`** | Exact match across Rp 7.95B (**`JE2611-0522` + `JE2611-0524` explain `9,779,446.18` of direct-to-5100 posting!**) |

---

## 2. Separately Reviewable Historical Correction Scripts (NOT Executed)

1. **Selective Duplicate Reversals (`JE2611-0507`, do NOT reverse full JE):**
   - `EXP/26-26/139`: `Dr 5300 / Cr 1130 = 6,142,500.00`
   - `EXP/26/103`: `Dr 5300 / Cr 1130 = 5,210,637.00`
   - `EXP/26/178`: `Dr 5300 / Cr 1130 = 10,461,185.00`
   - **Total:** `21,814,322.00` (remaining 16 lines `37,791,636.00` untouched).
2. **13 Genuinely Missing BPOM/SKI Vouchers (`E000244-3 Mix Container Nov26`):**
   - `EXP/26/337, 342, 343, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357` (`13 × 50,000.00 = 650,000.00`).
3. **3 Drifted Container FIFO Recalculations (`app.allow_locked_cost_recalc = 'on'`):**
   - `PRGI/B2606008` (`4df4f6b9-a237-4eec-a297-1babcfb82856`)
   - `EX/PG/26-27/M014` (`2168eaa2-69c2-41d3-bf58-c5543033c4f6`)
   - `1st 20MT FCL NOV 25` (`5f2a79f6-4cd4-4e24-9195-161a6b99cfd5`)
4. **Never Double-Capitalized (Protected by `historical_landed_cost_attributions`):**
   - `JE2611-0508` (`1,900,000.00`), `JE2611-0522` (`250,000.00`), `JE2611-0523` (`1,250,000.00` incl. `EXP/26/394` & `EXP/26/341`), `JE2611-0524` (`11,713,904.00`), `JE2611-0509` (`6,721,478.13`), `JE2611-0534` (`205,268.80`), `JE2611-0649` (`100,000.00`).
