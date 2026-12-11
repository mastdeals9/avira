UPDATE public.suppliers
SET default_expense_category = 'electricity',
    updated_at = now()
WHERE id = '21cec90f-5a2a-415b-8562-fa65a54c647e'
  AND company_name = 'PT PLN (Persero)'
  AND default_expense_category = 'utilities';
