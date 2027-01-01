# Separation of Remaining 39 Finance Regression Files (`origin/main` @ `fd35aca2`)

> **Zero `supabase db query --linked` calls should be attempted in local CI** — this CLI token returns `403 LegacyDbConfigLoginRoleStatusError`. ChatGPT can execute **`scripts/prod-verification-package-39.sql`** + **`scripts/verify-production-historical-invariants.sql`** directly against production `dkrtsqienlhpouohmfki` (strictly read-only).

## 1. CLI `--linked` Blocked (`10` files — **all 10 require direct Supabase read-only access**)
1. `tests/batch-stock-movements-ledger.test.mjs`
2. `tests/director-related-party-finance-simplification-regression.test.mjs`
3. `tests/dynamic-landed-cost-reconciliation-regression.test.mjs`
4. `tests/final-accounting-reconciliation-regression.test.mjs`
5. `tests/landed-cost-stabilization.test.mjs` *(all TypeScript PIB assertions pass locally in `fd35aca2`)*
6. `tests/loan-accounting-workflow-regression.test.mjs`
7. `tests/pph22-import-classification-regression.test.mjs` *(independently verified via migration **`20270101171445`**)*
8. `tests/receipt-voucher-cancellation-and-reallocation-regression.test.mjs`
9. `tests/sales-order-commercial-fx-integrity-regression.test.mjs`
10. `tests/supplier-payable-party-ledger-regression.test.mjs`

## 2. Historical Production Env-Var DB Tests (`24` files — require `SUPABASE_DB_URL` / live records)
`bank-reconciliation-receipt-settlement-amount-regression`, `bpjs-final-reconciliation`, `bpjs-salary-expense-integration`, `canonical-integrity-reconciliation`, `cross-module-document-bank`, `expense-category-vocabulary-consistency`, `expense-dpp-nilai-lain-ppn`, `expense-lifecycle-e2e-regression`, `expense-unpost-delete-workflow`, `final-production-accounting-closure`, `forensic-inventory-cogs-reconciliation`, `fx-posting-and-duty-reconciliation`, `import-container-pi-selector-and-broker-accounting`, `input-ppn-utility-supplier`, `journal-voucher-view-and-bank-link` *(3/3 UI contracts PASS)*, `live-finance-closeout-20261201`, `p2-2-inventory-reconciliation-and-receiving`, `payment-voucher-staff-foreign-key-regression`, `pib-subledger-reclassification-and-customs-payment` *(3/4 local tests PASS)*, `pnl-summary-contra-revenue-reconciliation`, `sales-profit-canonical-reconciliation`, `sandi-salary-advance-petty-cash`, `universal-document-bank`, `utility-category-and-bank-links`.

## 3. Local-Only Non-CLI Files (`5` files)
1. `tests/historical-inventory-salary-repair-regression.test.mjs` *(tests 1 & 2 PASS; test 3 expects `inventory_v1_effective_ledger` in `Batches.tsx`)*
2. `tests/landed-cost-excel-reconciliation.test.mjs` *(expects clean pre-seed `50 kg` `QA-CANON-B01`; local QA currently holds verified `35 kg / 2,450,000` state)*
3. `tests/landed-cost-non-container-lifecycle.test.mjs` *(expects clean pre-seed `50 kg` `QA-CANON-B01`; local QA currently holds verified `35 kg / 2,450,000` state)*
4. `tests/petty-cash-funding-and-pv-ui-simplification.test.mjs` *(expects full `expense_categories` master seed)*
5. `tests/system-accounting-normalization-regression.test.mjs` *(historical production normalization assertions)*

## Summary
- **Automated Local PASS:** **`161 / 200`** (`155` direct + `6` ephemeral PG 54329 `114/114` tests)
- **CLI `--linked` 403 Blocked:** **`10`**
- **Historical Prod Env-Var DB:** **`24`**
- **Local-Only Remaining:** **`5`**
- **Total:** **`200`** *(zero assertions weakened, deleted, or skipped; zero production writes)*
