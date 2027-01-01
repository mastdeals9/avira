# Accountant Approval Package — 5 Unallocated Petty Cash Sales Expenses (`Rp 521,265`)

> **Status:** PROPOSAL ONLY — **no production writes executed**. Requires explicit owner / accountant approval before applying allocations.
> **Source:** Live read-only production query on `dkrtsqienlhpouohmfki` (`2027-01-02`).

| # | Voucher | Date | Category | Unallocated (IDR) | Evidence in Description | Exact Matching Invoice(s) | Recommended Action |
| :-: | :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| 1 | **`PC-202610-018`** | `2026-10-13` | `delivery_sales` | **`320,000`** *(of `895,000`; `575,000` Erela Cetirizine allocated)* | `Send Invoice to LAPI (10.000), Send invoice to AVB (10.000), Bensin/Fuel (300.000)` | *None (shared courier + general fuel)* | **Reclassify `320,000` as general office/delivery overhead** (do not force onto a single sales invoice). |
| 2 | **`PC-202612-009`** | `2026-12-04` | `loading_sales` | **`30,000`** | `Unloading PT Kairos & Loading PT Rania SAPJ-26-0087 & SAPJ-26-0088` | `SAPJ-26-087` (`d7b1b80a-3e36-4202-9fd0-0307f239e0c0`, PT. Rania, Mefenamic Acid 200 kg)<br>`SAPJ-26-088` (`1e1fdf53-e0c9-4e14-b85b-d71b240dd255`, PT. Rania, Diclofenac Sodium 150 kg) | Allocate **`15,000` each** (or by weight: `17,143` / `12,857`) upon accountant confirmation. |
| 3 | **`PC-202612-014`** | `2026-12-07` | `loading_sales` | **`50,000`** | `(CASH) Paid Coolie for Loading Goods SAPJ-26-089` | `SAPJ-26-089` (`24354f09-f5e6-4e2a-9b1c-9ba7ed596fd0`, PT. Rania, Paracetamol USP 500 kg) | Allocate **`50,000`** to **`SAPJ-26-089`**. |
| 4 | **`PC-202612-033`** | `2026-12-15` | `delivery_sales` | **`91,265`** | `BANK Paid Lalamove Seng 25kg Corn Starch` | `SAPJ-26-092` (`b0553abe-d99e-420d-8a08-9448cc85fc1e`, PT Dian Cipta Perkasa, **Corn Starch BP `25.000 kg`**) | Allocate **`91,265`** to **`SAPJ-26-092`**. |
| 5 | **`PC-202612-076`** | `2026-12-29` | `loading_sales` | **`30,000`** | `CASH Pay Coolie for Loading PT Rania Goods` | `SAPJ-26-107` (`7d5217b1-5e60-47ab-9e35-3576147c0dc4`, MCC PH-101 75 kg)<br>`SAPJ-26-108` (`8e2759e2-15ab-435d-83dd-74cd10be427f`, Diclofenac Sodium 125 kg) | Confirm split between **`SAPJ-26-107`** & **`SAPJ-26-108`** (e.g., `11,250` / `18,750` by weight, or `15,000` / `15,000`). |
| | **Total** | | | **`521,265`** | | | **`201,265`** invoice-attributable · **`320,000`** general overhead |

## Pending Production SQL Correction Proposals (NOT Executed)
1. **Inventory GL `1130` `Rp 30.76` Rounding (`BDM/2609056` `Rp 29.93` + `Rp 0.83` sub-rupiah):** No stock quantity change and no balancing journal. Align `inventory_supported_valuation` precision to exact remaining FIFO layer cost (`purchase_batch_cost_layers.final_functional_unit_cost * remaining_qty`) instead of rounded batch-average `landed_cost_per_unit` inside `get_sales_profitability_summary`.
2. **Return COGS Certification (`CN-26-0001`, `CN-26-0024`, `CN-26-0023`):** In `20270101135858_fix_non_container_landed_cost_and_return_cogs.sql` lines 199–202, align `cn_item_totals.resolved_return_cogs` with legitimate posted `credit_note_cogs_adjustment` deltas (`JE2612-0351` `-0.39`, `JE2612-0332` `-636.19`, `JE2612-0350` `-563.66`) while keeping the strict `0.05` mismatch threshold intact.
3. **Rollback:** Restore previous `get_sales_profitability_summary` definition via `CREATE OR REPLACE FUNCTION` from `supabase/migrations/20270101135858_fix_non_container_landed_cost_and_return_cogs.sql`.
