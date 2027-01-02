# Standalone Deployment Package — Proposal 03 (`20270102_03`)

> **Target Production Project:** `dkrtsqienlhpouohmfki`
> **SQL File:** [20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql)
> **Status:** **NOT DEPLOYED ON PRODUCTION — READY FOR OWNER APPROVAL**
> **Important:** **Proposals 01 (`20270102_01`) and 02 (`20270102_02`) are ALREADY DEPLOYED on production and MUST NOT be reapplied.**

---

## 1. Live Production Verification (Read-Only)

- **Function:** `public.apply_batch_receipt_weighted_average(p_batch_id uuid, p_received_quantity numeric, p_receipt_unit_cost numeric)` (`oid = 185109`)
- **Security & `search_path`:**
  - `prosecdef`: `true` (`SECURITY DEFINER`)
  - `proconfig`: `["search_path=public, pg_temp"]`
  - `proacl`: `{postgres=X/postgres,service_role=X/postgres}` (preserved by `CREATE OR REPLACE FUNCTION`)
- **Dependencies & Callers:**
  - Calls: `public.sync_batch_cost_summary_from_layers(uuid)` (verified live: `prosecdef = true`, `proconfig = ["search_path=public, pg_temp"]`)
  - Only caller in live database: `private.receive_purchase_invoice_item_impl_182046`
- **Rollback Parity:** The `ROLLBACK SQL` block in [20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql](file:///Users/Kunal/Documents/anzen-main/scripts/proposals/20270102_03_fix_double_weighted_avg_on_existing_batch_receipt.sql) matches the exact live `pg_get_functiondef` verbatim, including `SET search_path TO 'public', 'pg_temp'`.

---

## 2. Targeted Regression Results

- `node --test --test-reporter=spec tests/p2-2-inventory-reconciliation-and-receiving.test.mjs`: **`5/5 PASS`** (`0 FAIL`, `0 SKIP`, `6.71s`)
  - Partial receiving into existing batch (`100 @ Rp 180,000 + 50 @ Rp 360,000`) computes exact **`Rp 240,000`** (preventing the `Rp 280,000` double-weighting defect).
  - Full completion (`100 @ Rp 180,000 + 100 @ Rp 360,000`) computes exact **`Rp 270,000`**.
  - Idempotency: repeated `apply_batch_receipt_weighted_average` calls preserve **`Rp 270,000`**.
  - Cost-locked batch (`cost_locked = true`) remains protected at **`Rp 180,000`**.
  - Unlayered legacy batch fallback preserves weighted-average **`Rp 240,000`**.
  - Explicit before/after & rollback verification confirms pre-proposal `280,000` -> forward `240,000` -> exact rollback `280,000`.
- Latest full finance regression suite on `main` (`68e2e251`): **`215/215 PASS`** (`0 FAIL`, `0 SKIP`), `0` TypeScript errors, clean Vite production build.

---

## 3. Post-Deployment Read-Only Verification SQL

```sql
SELECT
  p.proname,
  p.prosecdef,
  p.proconfig,
  p.proacl::text AS acl
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'apply_batch_receipt_weighted_average';
```

Expected: `prosecdef = true`, `proconfig = ["search_path=public, pg_temp"]`, `acl = "{postgres=X/postgres,service_role=X/postgres}"`.
