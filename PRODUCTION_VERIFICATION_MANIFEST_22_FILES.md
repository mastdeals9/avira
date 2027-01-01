# Production-Dependent Test Verification Manifest (22 Files)

> Status legend: **PENDING** (awaiting independent read-only execution against production Supabase `dkrtsqienlhpouohmfki` via `scripts/verify-production-historical-invariants.sql`). **Zero unexecuted assertions are counted as passed.**

| # | Test File | Production-Dependent Assertions | SQL Check(s) | Status | Root Cause / Required Action |
| :-: | :--- | :--- | :--- | :-: | :--- |
| 1 | `tests/pph22-import-classification-regression.test.mjs` | COA `1155` Aug-cutoff `179,791,222` (9 rows), current `278,846,322` (12 rows); `2137 = 0`; `PPh_Unifikasi` Aug `1,844,566` *(unsubstantiated vs paid `1,441,500` / canonical `1,254,000`)* | #1, #2, #3, #4, #11, #12, #13 | **PARTIAL PASS** | PPh22 cutoff independently verified; Aug PPh proposal **DO NOT DEPLOY** (Aug `1,341,500` vs `1,441,500`, Nov `898,438` vs `553,000`) |
| 2 | `tests/accounting-integrity-and-recurrence-prevention.test.mjs` | TB, BCA `111101`, Petty Cash, `EXP/26/365` reconcile to the cent; `PphRegisterPanel` cancelled check | #6, #8, #18 | **PENDING** | Expects live `EXP/26/365` & `SUPABASE_DB_URL` |
| 3 | `tests/bank-reconciliation-auto-reconcile-on-approval-regression.test.mjs` | Live bank recon auto-match checks | #5, #8, #18 | **PENDING** | Historical bank recon state |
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
| 17 | `tests/landed-cost-excel-reconciliation.test.mjs` | Live local/prod landed cost reconciliation | #9, #18 | **PENDING** | `QA-CANON-B01` left at `35 kg` verified Excel state |
| 18 | `tests/petty-cash-funding-and-pv-ui-simplification.test.mjs` | `JE2611-0363`, `EXP/26/365` | #6, #15 | **PENDING** | Live petty cash/PV vouchers |
| 19 | `tests/pib-subledger-reclassification-and-customs-payment.test.mjs` | `JE2611-*` PIB subledger parity (3/4 local tests **PASS**) | #15, #18 | **PENDING** | Test 4 queries live DB |
| 20 | `tests/sales-profit-canonical-reconciliation.test.mjs` | `JE2611-0524, 0522, 0649`, `SAPJ-26-023, 013` | #10, #15, #17 | **PENDING** | Requires `SUPABASE_DB_URL` |
| 21 | `tests/system-accounting-normalization-regression.test.mjs` | Global accounting normalization invariants | #8, #9, #18 | **PENDING** | Live DB normalization check |
| 22 | `tests/utility-category-and-bank-links.test.mjs` | `EXP/26/416`, `EXP/26/415` | #14 | **VERIFIED (PAID)** | Both now paid & bank-matched in production; old unpaid expectation obsolete |
