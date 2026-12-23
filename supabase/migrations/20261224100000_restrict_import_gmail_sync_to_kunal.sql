-- =============================================================================
-- AVIRA ERP — Restrict Import Container Tracker Gmail Sync to kunal@avira.co.id
--
-- sales@avira.co.id is exclusively for CRM and must NOT be synchronized into
-- Import Container Tracker. This migration disables sales@avira.co.id in
-- import_gmail_sync_state ONLY — it does NOT modify CRM gmail_connections.
-- =============================================================================

UPDATE public.import_gmail_sync_state
   SET enabled = false,
       last_error = 'Disabled: sales@avira.co.id is CRM-only. Import Container Tracker uses kunal@avira.co.id exclusively.'
 WHERE lower(btrim(mailbox_email)) <> 'kunal@avira.co.id';
