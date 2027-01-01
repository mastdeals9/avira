# Production-Dependent Test Verification Manifest (22 Files)

> Status legend: **PENDING** (awaiting independent read-only execution against production Supabase `dkrtsqienlhpouohmfki` via `scripts/verify-production-historical-invariants.sql`). **Zero unexecuted assertions are counted as passed.**

| # | Test File | Production-Dependent Assertions | SQL Check(s) | Status | Root Cause / Required Action |
| :-: | :--- | :--- | :--- | :-: | :--- |
| 1 | `tests/pph22-import-classification-regression.test.mjs` | COA `1155` Aug-cutoff `179,791,222` (9 rows), current `278,846,322` (12 rows); `2137 = 0`; `PPh_Unifikasi` `2026-08 = 1,441,500` (paid, out `0`), `2026-11 = 553,000` (paid `535,000`, out `18,000`), `2026-12 = 408,863` (paid `158,000`, out `250,863`); overpayments `2026-01 = 52,000`, `2026-03 = 30,000`, `2026-05 = 65,000`, `2026-09 = 1` | #1, #2, #3, #4, #11, #12, #13 | **VERIFIED (PROD)** | Migration **`20270101171445`** deployed & independently verified by ChatGPT; old `1,844,566` expectation superseded |
| 2 | `tests/accounting-integrity-and-recurrence-prevention.test.mjs` | Test 1 (UI cancelled check): **PASS**; Test 2 (Live TB, BCA `111101`, Petty Cash, `EXP/26/365`): **SKIPPED / PENDING PROD** (`SUPABASE_DB_URL` unset) | #6, #8, #18 | **PARTIAL (TEST 2 PENDING)** | Never counted as fully verified until Test 2 runs against prod read-only SQL |
| 3 | `tests/bank-reconciliation-auto-reconcile-on-approval-regression.test.mjs` | Live bank recon auto-match checks; `JE2612-0136` BPJS directly matched | #5, #8, #18, #19, #21 | **PARTIAL (PROD)** | `JE2612-0136` independently verified; remaining 4 Dec 2026 BCA lines pending business evidence |
| 4 | `tests/bank-reconciliation-record-workflow-regression.test.mjs` | `SAPJ-26-061` decimal settlement rounding | #10 | **PENDING** | Live `SAPJ-26-061` fixture |
| 5 | `tests/bpjs-final-reconciliation.test.mjs` | `EXP/26/363`, `EXP/26/366`, `JE2610-0181` BPJS totals | #14, #15 | **VERIFIED (PROD)** | BPJS Sep & Oct production records independently verified by ChatGPT |
| 6 | `tests/bpjs-salary-expense-integration.test.mjs` | `EXP/26/366`, `EXP/26/363`, `EXP/26/314` | #14 | **VERIFIED (PROD)** | BPJS Sep & Oct production records independently verified by ChatGPT |
| 7 | `tests/credit-note-receivables-accounting-regression.test.mjs` | `SAPJ-26-013` live credit note state | #10 | **PENDING** | Live `SAPJ-26-013` |
| 8 | `tests/canonical-integrity-reconciliation.test.mjs` | `SAPJ-26-016`, `E0000333/2526`, `SAPJ-26-013` | #10, #16, #17 | **PENDING** | Live cross-module docs |
| 9 | `tests/expense-lifecycle-e2e-regression.test.mjs` | `EXP/26/221` lifecycle | #14 | **PENDING** | Requires `SUPABASE_DB_URL` |
| 10 | `tests/dynamic-landed-cost-reconciliation-regression.test.mjs` | Live landed-cost aggregates | #7, #9, #16 | **PENDING** | Live container cost pool |
| 11 | `tests/expense-unpost-delete-workflow.test.mjs` | `EXP/26/399`, `JE2611-0512`, `JE2611-0520` | #14, #15 | **PENDING** | Live unpost vouchers |
| 12 | `tests/final-production-accounting-closure.test.mjs` | `EXP/26/221` & production closure invariants | #8, #14, #18 | **PENDING** | Requires `SUPABASE_DB_URL` |
| 13 | `tests/expense-dpp-nilai-lain-ppn.test.mjs` | `EXP/26/251`, `EXP/26/168` DPP Nilai Lain | #14 | **PENDING** | Live DPP vouchers |
| 14 | `tests/fx-posting-and-duty-reconciliation.test.mjs` | `EXP/26/221` FX posting & duty | #14, #18 | **PENDING** | Requires `SUPABASE_DB_URL` |
| 15 | `tests/import-container-pi-selector-and-broker-accounting.test.mjs` | `E0000085/2627` reconciled `66,658,805 → 65,093,748` (batch alloc `65,093,748.01`), other containers | #7, #14, #16 | **VERIFIED (E0000085)** | Broker VAT recovery + SKI fees explain diff; stale comparison noted |
| 16 | `tests/input-ppn-utility-supplier.test.mjs` | `EXP/26/139, 318, 023, 024, 097, 098, 140, 168` | #14 | **PENDING** | Live utility PPN vouchers |
| 17 | `tests/landed-cost-excel-reconciliation.test.mjs` | Live local/prod landed cost reconciliation (`QA-CANON-B01 = 35 kg / 2,450,000`, `gl_5100 = 1,050,000`) | #9, #18 | **VERIFIED (LOCAL + PROD)** | Prod inventory parity `diff_products = 0`; real Playwright Stock & Profitability `.xlsx` verified |
| 18 | `tests/petty-cash-funding-and-pv-ui-simplification.test.mjs` | `JE2611-0363`, `EXP/26/365` | #6, #15 | **PENDING** | Live petty cash/PV vouchers |
| 19 | `tests/pib-subledger-reclassification-and-customs-payment.test.mjs` | `JE2611-*` PIB subledger parity (3/4 local tests **PASS**) | #15, #18 | **PENDING** | Test 4 queries live DB |
| 20 | `tests/sales-profit-canonical-reconciliation.test.mjs` | `JE2611-0524, 0522, 0649`, `SAPJ-26-023, 013` | #10, #15, #17 | **PENDING** | Requires `SUPABASE_DB_URL` |
| 21 | `tests/system-accounting-normalization-regression.test.mjs` | Global accounting normalization invariants | #8, #9, #18 | **PENDING** | Live DB normalization check |
| 22 | `tests/utility-category-and-bank-links.test.mjs` | `EXP/26/416`, `EXP/26/415` | #14 | **VERIFIED (PAID)** | Both now paid & bank-matched in production; old unpaid expectation obsolete |
