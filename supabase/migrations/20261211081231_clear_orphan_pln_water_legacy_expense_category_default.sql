UPDATE public.suppliers
SET default_expense_category = NULL,
    updated_at = now()
WHERE id = 'daafdc82-7038-48bf-9e30-f181d4d21279'
  AND company_name = 'PLN - Water'
  AND default_expense_category = 'utilities';
