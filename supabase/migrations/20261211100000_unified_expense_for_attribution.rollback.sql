-- Rollback: 20261211100000_unified_expense_for_attribution.rollback.sql
-- Removes the additive Expense For columns, indexes, and constraints from
-- finance_expenses and petty_cash_transactions.
-- Note: if save_finance_expense / edit_approved_finance_expense_atomic were
-- modified, restore their prior definitions from 20261114160000 / 20261117173000
-- before dropping the columns.

BEGIN;

DROP INDEX IF EXISTS public.idx_finance_expenses_expense_for_type;
DROP INDEX IF EXISTS public.idx_finance_expenses_expense_for_staff_id;
DROP INDEX IF EXISTS public.idx_finance_expenses_expense_for_department;

ALTER TABLE public.finance_expenses
  DROP CONSTRAINT IF EXISTS finance_expenses_expense_for_consistency_check,
  DROP COLUMN IF EXISTS expense_for_type,
  DROP COLUMN IF EXISTS expense_for_staff_id,
  DROP COLUMN IF EXISTS expense_for_department;

DROP INDEX IF EXISTS public.idx_petty_cash_transactions_expense_for_type;
DROP INDEX IF EXISTS public.idx_petty_cash_transactions_expense_for_staff_id;
DROP INDEX IF EXISTS public.idx_petty_cash_transactions_expense_for_department;
DROP INDEX IF EXISTS public.idx_petty_cash_transactions_book_id;

ALTER TABLE public.petty_cash_transactions
  DROP CONSTRAINT IF EXISTS petty_cash_transactions_expense_for_consistency_check,
  DROP COLUMN IF EXISTS expense_for_type,
  DROP COLUMN IF EXISTS expense_for_staff_id,
  DROP COLUMN IF EXISTS expense_for_department;

COMMIT;
