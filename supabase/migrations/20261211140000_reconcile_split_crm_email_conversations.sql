-- Forward migration: Reconcile historical split CRM email conversations
-- (including INQ-26-0150 Isotretinoin and INQ-26-0148 Zinc Oxide) by linking
-- unlinked crm_email_inbox / crm_email_activities records that share an exact
-- verified gmail_thread_id or message_id with an inquiry, without fabricating
-- thread IDs, altering genuine Gmail IDs, or creating duplicate activities.

BEGIN;

-- 1. Backfill missing email_inquiry_links from crm_email_activities that have
--    a real gmail_message_id / gmail_thread_id for an inquiry.
INSERT INTO public.email_inquiry_links (
  gmail_message_id,
  gmail_thread_id,
  inquiry_id,
  link_type
)
SELECT DISTINCT
  cea.gmail_message_id,
  COALESCE(cea.gmail_thread_id, cea.gmail_message_id),
  cea.inquiry_id,
  CASE
    WHEN lower(COALESCE(cea.from_email, '')) LIKE 'kunal@%' THEN 'india_rfq'
    ELSE 'generic'
  END
FROM public.crm_email_activities cea
WHERE cea.inquiry_id IS NOT NULL
  AND cea.gmail_message_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.email_inquiry_links eil
    WHERE eil.inquiry_id = cea.inquiry_id
      AND eil.gmail_message_id = cea.gmail_message_id
  )
ON CONFLICT DO NOTHING;

-- 2. Backfill missing email_inquiry_links for inbound crm_email_inbox messages
--    whose Gmail thread_id is already authoritatively linked to a single inquiry
--    (e.g. Aanvi/Kunal sourcing replies on thread 1a23aebb7f9fb886 for INQ-26-0150).
WITH single_thread_inquiry AS (
  SELECT
    gmail_thread_id,
    (array_agg(DISTINCT inquiry_id))[1] AS inquiry_id
  FROM public.email_inquiry_links
  WHERE gmail_thread_id IS NOT NULL
  GROUP BY gmail_thread_id
  HAVING count(DISTINCT inquiry_id) = 1
)
INSERT INTO public.email_inquiry_links (
  gmail_message_id,
  gmail_thread_id,
  inquiry_id,
  link_type
)
SELECT DISTINCT
  cei.message_id,
  cei.thread_id,
  sti.inquiry_id,
  CASE
    WHEN lower(COALESCE(cei.from_email, '')) LIKE '%@anzen.co.in'
      OR lower(COALESCE(cei.from_email, '')) LIKE '%@shubham.co.in'
      OR lower(COALESCE(cei.from_email, '')) LIKE '%@avira.co.id'
      THEN 'source_reply'
    ELSE 'source_reply'
  END
FROM public.crm_email_inbox cei
JOIN single_thread_inquiry sti
  ON sti.gmail_thread_id = cei.thread_id
WHERE cei.message_id IS NOT NULL
  AND cei.thread_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM public.email_inquiry_links eil
    WHERE eil.inquiry_id = sti.inquiry_id
      AND eil.gmail_message_id = cei.message_id
  )
ON CONFLICT DO NOTHING;

COMMIT;
