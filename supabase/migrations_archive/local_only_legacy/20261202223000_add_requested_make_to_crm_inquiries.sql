-- Add structured requested_make column to crm_inquiries to permanently preserve
-- the customer's originally requested manufacturer separately from offered alternatives
-- in crm_inquiry_pricing_options.offered_make and active crm_inquiries.supplier_name.

ALTER TABLE public.crm_inquiries
  ADD COLUMN IF NOT EXISTS requested_make text;

CREATE INDEX IF NOT EXISTS idx_crm_inquiries_requested_make
  ON public.crm_inquiries (requested_make)
  WHERE requested_make IS NOT NULL;

-- Safe, idempotent historical backfill (never overwrites remarks or existing requested_make):
-- Backfill ONLY from explicit, trustworthy `Requested Make: <value>` markers in remarks.
-- Do NOT infer from pricing_ledger.preferred_make or crm_inquiries.supplier_name, as those
-- may hold an offered or previously selected supplier rather than the original request.
-- Uncertain historical records remain NULL for manual review.
UPDATE public.crm_inquiries AS ci
SET requested_make = NULLIF(
  BTRIM(
    (regexp_match(COALESCE(ci.remarks, ''), 'requested\s*make\s*:\s*([^,;\n|]+)', 'i'))[1]
  ),
  ''
)
WHERE ci.requested_make IS NULL
  AND ci.remarks ~* 'requested\s*make\s*:'
  AND NULLIF(
    BTRIM(
      (regexp_match(COALESCE(ci.remarks, ''), 'requested\s*make\s*:\s*([^,;\n|]+)', 'i'))[1]
    ),
    ''
  ) IS NOT NULL
  AND LOWER(
    BTRIM(
      (regexp_match(COALESCE(ci.remarks, ''), 'requested\s*make\s*:\s*([^,;\n|]+)', 'i'))[1]
    )
  ) NOT IN ('-', 'na', 'n/a', 'any', 'any make', 'any supplier', 'tbd', 'none');
