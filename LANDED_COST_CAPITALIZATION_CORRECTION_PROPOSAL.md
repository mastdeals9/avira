# Landed-Cost GL Capitalization Audit & Correction Proposals

**Status:** Proposal Only — **NOT executed in production**.  
**Branch:** `main`  
**Audit Date:** 2026-12-23  
**Critical Safeguard:** Do **NOT** reverse `JE2611-0507` in its entirety. It contains 19 `1130` capitalization lines totaling `Rp59,605,958.00`; **16 lines (`Rp37,791,636.00`) are legitimate** reclassifications from `5300`/`6900`/`6950` and must remain intact.

---

## 1. Confirmed Duplicate Capitalization in `JE2611-0507` (`Rp21,814,322.00`)

Only **3** vouchers in the entire database have both a primary expense `1130` capitalization AND an overlapping `JE2611-0507` line:

| Source Voucher | Primary JE (`1130`) | `JE2611-0507` Line | Contra Account | Duplicate Amount (IDR) | Explanation |
| :--- | :--- | :--- | :--- | ---: | :--- |
| **`EXP/26-26/139`** | `JE2609-0018`: `5,950,000.00` | `#L9` / `#L10` | `5300 Freight In` | **`6,142,500.00`** | Primary already capitalized `2,400,000 + 1,800,000 + 1,750,000 = 5,950,000.00` (excl. PPN `192,500`). Reclass duplicated the entire voucher **plus** `192,500` PPN. |
| **`EXP/26/103`** | `JE2602-0201`: `5,199,637.00` | `#L21` / `#L22` | `5300 Freight In` | **`5,210,637.00`** | Primary already capitalized `2,748,000 + 2,351,637 + 100,000 = 5,199,637.00` (excl. PPN). Reclass duplicated the entire voucher **plus** `11,000` PPN. |
| **`EXP/26/178`** | `JE2608-0169`: `10,461,186.00` | `#L23` / `#L24` | `5300 Freight In` | **`10,461,185.00`** | Primary already capitalized `2,450,000 + 8,011,186 = 10,461,186.00`. Reclass duplicated the entire voucher (`-1.00` rounding). |
| **TOTAL DUPLICATES** | **`21,610,823.00`** | **3 of 19 lines** | `5300 Freight In` | **`21,814,322.00`** | Remaining 16 lines (`37,791,636.00`) stay untouched. |

### Proposed Selective Reversal Entries (Pending Approval)
1. **`EXP/26-26/139-LC-GL-RECON`** (`landed_cost_gl_reconciliation`, open period):
   - Dr `5300` Freight In: `6,142,500.00`
   - Cr `1130` Inventory: `6,142,500.00`
2. **`EXP/26/103-LC-GL-RECON`** (`landed_cost_gl_reconciliation`, open period):
   - Dr `5300` Freight In: `5,210,637.00`
   - Cr `1130` Inventory: `5,210,637.00`
3. **`EXP/26/178-LC-GL-RECON`** (`landed_cost_gl_reconciliation`, open period):
   - Dr `5300` Freight In: `10,461,185.00`
   - Cr `1130` Inventory: `10,461,185.00`

---

## 2. Separately Identified Missing Capitalization (`Rp3,200,000.00`)

Approved, container-linked non-BPOM/SKI vouchers with **`0.00` posted to `GL 1130`**:

| Voucher | Category | Container | `include_in_landed_cost` | Amount (IDR) | Proposed Entry (Pending Review) |
| :--- | :--- | :--- | :--- | ---: | :--- |
| **`EXP/26/394`** | `loading_import` | `HM000004/2627 - Para China` | `true` | `1,000,000.00` | Dr `1130` / Cr `5300` (or original expense acct) |
| **`EXP/26/433`** | `loading_import` | `E000244-3 Mix Container Nov26` | `null` | `1,700,000.00` | Confirm `include_in_landed_cost` flag, then Dr `1130` / Cr `5300` |
| **`EXP/26/434`** | `transport_import` | `E000244-3 Mix Container Nov26` | `null` | `500,000.00` | Confirm `include_in_landed_cost` flag, then Dr `1130` / Cr `5300` |

---

## 3. Legitimate `JE2611-0507` Lines Retained Untouched (`Rp37,791,636.00`)

All 16 remaining lines (`EXP/25/246`, `EXP/25/292`, `EXP/26-26/039`, `EXP/26-26/115`, `EXP/26/082`, `EXP/26/083`, `EXP/26/084`, `EXP/26/102` freight + stamp duty, `EXP/26/183`, `EXP/26/185`, `EXP/26/196`, `EXP/26/197`, `PC-202602-022`, `PC-202607-043`, `PC-202608-010`) have `primary_1130 = 0.00` and legitimately reclassified expenses into `1130 Inventory`.
