-- Migration: Add nullable inquiry_id FK to crm_activities for inquiry-level activity isolation
-- Forward-only additive migration (do not apply to production without separate approval).
--
-- Purpose:
--   1. Add crm_activities.inquiry_id referencing public.crm_inquiries(id) ON DELETE SET NULL
--      so inquiries sharing a crm_contact_id never mix activities, and inquiries without a
--      linked crm_contact_id can still create and retrieve their own activities.
--   2. Preserve customer-level activity history (customer_id remains intact).
--   3. Backfill historical crm_activities rows ONLY where subject/description unambiguously
--      matches a single crm_inquiries.inquiry_number (zero ambiguous rows are touched).

ALTER TABLE public.crm_activities
  ADD COLUMN IF NOT EXISTS inquiry_id uuid REFERENCES public.crm_inquiries(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_crm_activities_inquiry_id
  ON public.crm_activities(inquiry_id)
  WHERE inquiry_id IS NOT NULL;

-- Unambiguous backfill only: match rows whose subject or description contains a single
-- unique inquiry_number from crm_inquiries.
WITH unambiguous_matches AS (
  SELECT ca.id AS activity_id,
         (ARRAY_AGG(ci.id))[1] AS matched_inquiry_id
  FROM public.crm_activities ca
  JOIN public.crm_inquiries ci
    ON (
      COALESCE(ca.subject, '') ILIKE '%' || ci.inquiry_number || '%'
      OR COALESCE(ca.description, '') ILIKE '%' || ci.inquiry_number || '%'
    )
  WHERE ca.inquiry_id IS NULL
    AND ci.inquiry_number IS NOT NULL
    AND LENGTH(TRIM(ci.inquiry_number)) >= 4
  GROUP BY ca.id
  HAVING COUNT(DISTINCT ci.id) = 1
)
UPDATE public.crm_activities ca
SET inquiry_id = um.matched_inquiry_id
FROM unambiguous_matches um
WHERE ca.id = um.activity_id
  AND ca.inquiry_id IS NULL;
