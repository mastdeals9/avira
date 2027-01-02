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

- **Cost-Locked Layered Protection:** `apply_batch_receipt_weighted_average` locks the batch row (`FOR UPDATE`) and returns immediately when `COALESCE(b.cost_locked, false) = true` **before** checking `purchase_batch_cost_layers` or calling `sync_batch_cost_summary_from_layers(p_batch_id)` (preventing `sync_batch_cost_summary_from_layers` or `propagate_batch_cost_change` from overwriting locked batch costs or historical COGS).
- **Targeted Regression Results:**
  - `node --test --test-reporter=spec tests/p2-2-inventory-reconciliation-and-receiving.test.mjs`: **`5/5 PASS`** (`0 FAIL`, `0 SKIP`)
  - Includes layered `cost_locked = true` batch fixture (`180,000` locked batch with existing `250,000` FIFO layer remains `180,000`), `240,000` partial & `270,000` full weighted average, idempotency, unlayered legacy fallback (`240,000`), and before/after + exact rollback parity (`280,000` -> `240,000` -> `280,000`).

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
