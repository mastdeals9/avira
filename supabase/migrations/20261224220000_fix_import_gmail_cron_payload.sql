-- =============================================================================
-- AVIRA ERP — Fix Import Gmail Sync 08:00 WIB Cron Payload (dryRun = false)
--
-- Previously omitted 'dryRun', causing import-gmail-sync-worker to default to
-- dryRun=true (body.dryRun !== false) and skip persisting emails/attachments.
-- Also keeps kunal@avira.co.id-only scope and vault-based x-worker-secret auth.
-- =============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM cron.unschedule('import-gmail-sync-kunal-0800-wib')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'import-gmail-sync-kunal-0800-wib');

    PERFORM cron.schedule(
      'import-gmail-sync-kunal-0800-wib',
      '0 1 * * *',
      $cron$
      SELECT net.http_post(
        url := 'https://dkrtsqienlhpouohmfki.supabase.co/functions/v1/import-gmail-sync-worker',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-worker-secret', COALESCE(
            (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'import_gmail_worker_secret' LIMIT 1),
            (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'bulk_email_worker_secret' LIMIT 1),
            ''
          )
        ),
        body := jsonb_build_object(
          'mailboxEmail', 'kunal@avira.co.id',
          'mode', 'incremental',
          'dryRun', false
        )
      );
      $cron$
    );
  END IF;
END;
$$;
