-- Forward migration: Reconcile CRM sourcing status for India/China outbox deliveries,
-- enforce quoted_inquiry_ids precedence on partial quotations, and backfill historical
-- delivered India/China outbox rows without creating duplicate activities.

BEGIN;

CREATE OR REPLACE FUNCTION public.process_crm_email_delivery_outbox(
  p_outbox_id uuid DEFAULT NULL
)
RETURNS TABLE (
  outbox_id uuid,
  status text,
  error_message text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.crm_email_delivery_outbox%ROWTYPE;
  v_inq_id uuid;
  v_act_id uuid;
  v_is_pending boolean;
  v_has_quoted_list boolean;
  v_is_quoted boolean;
  v_link_type text;
  v_event_title text;
  v_event_desc text;
  v_prev_quote_status text;
  v_new_quote_status text;
  v_next_attempt integer;
  v_err text;
  v_delivered_date date;
BEGIN
  IF NOT (
    session_user IN ('postgres', 'supabase_admin')
    OR auth.role() = 'service_role'
    OR EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.id = (SELECT auth.uid())
        AND COALESCE(up.is_active, true) = true
        AND up.role IN ('admin', 'manager', 'sales')
    )
  ) THEN
    RAISE EXCEPTION 'Forbidden: CRM access required'
      USING ERRCODE = '42501';
  END IF;

  FOR v_row IN
    SELECT *
    FROM public.crm_email_delivery_outbox o
    WHERE (p_outbox_id IS NOT NULL AND o.id = p_outbox_id)
       OR (
         p_outbox_id IS NULL
         AND o.crm_logging_status IN ('pending', 'retrying')
         AND (o.next_retry_at IS NULL OR o.next_retry_at <= now())
         AND o.attempt_count < 5
       )
    ORDER BY o.created_at ASC
    LIMIT 25
    FOR UPDATE SKIP LOCKED
  LOOP
    IF v_row.crm_logging_status = 'completed' THEN
      outbox_id := v_row.id;
      status := 'completed';
      error_message := NULL;
      RETURN NEXT;
      CONTINUE;
    END IF;

    BEGIN
      v_delivered_date := (v_row.delivered_at AT TIME ZONE 'UTC')::date;
      v_has_quoted_list := COALESCE(array_length(v_row.quoted_inquiry_ids, 1), 0) > 0;

      FOREACH v_inq_id IN ARRAY COALESCE(v_row.inquiry_ids, ARRAY[]::uuid[])
      LOOP
        v_is_pending := (v_inq_id = ANY(COALESCE(v_row.pending_inquiry_ids, ARRAY[]::uuid[])));
        v_is_quoted := CASE
          WHEN v_has_quoted_list THEN (v_inq_id = ANY(v_row.quoted_inquiry_ids)) AND NOT v_is_pending
          ELSE NOT v_is_pending
        END;

        -- 1. email_inquiry_links (idempotent)
        IF v_row.gmail_message_id IS NOT NULL OR v_row.gmail_thread_id IS NOT NULL THEN
          v_link_type := CASE
            WHEN v_row.mode = 'india' THEN 'india_rfq'
            WHEN v_row.mode = 'price' THEN
              CASE WHEN NOT v_is_quoted OR NOT v_row.is_customer_directed THEN 'customer_inquiry' ELSE 'customer_quote' END
            WHEN v_row.mode = 'followup' THEN 'customer_quote'
            ELSE 'generic'
          END;

          IF NOT EXISTS (
            SELECT 1 FROM public.email_inquiry_links eil
            WHERE eil.inquiry_id = v_inq_id
              AND eil.gmail_message_id = v_row.gmail_message_id
          ) THEN
            INSERT INTO public.email_inquiry_links (
              gmail_message_id, gmail_thread_id, inquiry_id, link_type
            ) VALUES (
              v_row.gmail_message_id, v_row.gmail_thread_id, v_inq_id, v_link_type
            )
            ON CONFLICT DO NOTHING;
          END IF;
        END IF;

        -- 2. crm_email_activities (composite-key idempotent per (gmail_message_id/send_attempt_id, inquiry_id))
        INSERT INTO public.crm_email_activities (
          inquiry_id, email_type, from_email, to_email, cc_email, bcc_email,
          subject, body, attachment_urls, sent_date, created_by,
          gmail_message_id, gmail_thread_id, send_attempt_id
        ) VALUES (
          v_inq_id,
          'sent',
          v_row.sender_mailbox,
          v_row.to_emails,
          NULLIF(v_row.cc_emails, ARRAY[]::text[]),
          NULLIF(v_row.bcc_emails, ARRAY[]::text[]),
          v_row.subject,
          COALESCE(v_row.body, ''),
          NULLIF(v_row.attachment_paths, ARRAY[]::text[]),
          v_row.delivered_at,
          v_row.created_by,
          v_row.gmail_message_id,
          v_row.gmail_thread_id,
          v_row.send_attempt_id
        )
        ON CONFLICT DO NOTHING;

        SELECT id INTO v_act_id
        FROM public.crm_email_activities cea
        WHERE cea.inquiry_id = v_inq_id
          AND (
            (v_row.gmail_message_id IS NOT NULL AND cea.gmail_message_id = v_row.gmail_message_id)
            OR cea.send_attempt_id = v_row.send_attempt_id
          )
        LIMIT 1;

        -- 3. Timeline & Activity Log (idempotent by inquiry_id + event_timestamp + event_type)
        SELECT COALESCE(ci.quote_status, 'not_sent') INTO v_prev_quote_status
        FROM public.crm_inquiries ci
        WHERE ci.id = v_inq_id;

        IF v_row.mode = 'price' AND NOT v_row.is_customer_directed THEN
          v_event_title := 'Internal email sent (quotation not marked sent)';
          v_event_desc := format('Internal/non-customer email sent. Quotation remains not sent. Subject: %s', v_row.subject);
          v_new_quote_status := v_prev_quote_status;
        ELSIF v_row.mode = 'price' AND NOT v_is_quoted THEN
          v_event_title := 'Partial quotation update sent (product pending)';
          v_event_desc := format('Customer informed that pricing is pending. Subject: %s', v_row.subject);
          v_new_quote_status := v_prev_quote_status;
        ELSIF v_row.mode = 'price' THEN
          v_event_title := 'Quotation email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := 'sent';
        ELSIF v_row.mode = 'followup' THEN
          v_event_title := 'Follow-up reminder email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSIF v_row.mode = 'coa' THEN
          v_event_title := 'COA/MSDS email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSIF v_row.mode = 'india' THEN
          v_event_title := 'Sent To India';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSIF v_row.mode = 'china' THEN
          v_event_title := 'Sent To China Team';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        ELSE
          v_event_title := 'Email sent';
          v_event_desc := format('Subject: %s', v_row.subject);
          v_new_quote_status := NULL;
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.crm_inquiry_timeline cit
          WHERE cit.inquiry_id = v_inq_id
            AND cit.event_timestamp = v_row.delivered_at
            AND cit.event_type = 'email_sent'
        ) THEN
          INSERT INTO public.crm_inquiry_timeline (
            inquiry_id, event_type, event_title, event_description,
            old_value, new_value, related_email_id, performed_by, event_timestamp
          ) VALUES (
            v_inq_id, 'email_sent', v_event_title, v_event_desc,
            v_prev_quote_status, v_new_quote_status, v_act_id, v_row.created_by, v_row.delivered_at
          );
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.crm_activity_logs cal
          WHERE cal.inquiry_id = v_inq_id
            AND cal.activity_date = v_row.delivered_at
            AND cal.activity_type = 'email_sent'
        ) THEN
          INSERT INTO public.crm_activity_logs (
            inquiry_id, activity_type, activity_title, activity_description,
            activity_date, attachments, created_by
          ) VALUES (
            v_inq_id, 'email_sent', v_event_title, v_event_desc,
            v_row.delivered_at, NULLIF(v_row.attachment_paths, ARRAY[]::text[]), v_row.created_by
          );
        END IF;

        -- 4. Product-specific status update (never mark internal-only or pending items as sent,
        --    and never downgrade received / partial_received / unavailable supplier statuses)
        IF v_row.mode = 'price' THEN
          IF v_row.is_customer_directed AND v_is_quoted THEN
            UPDATE public.crm_inquiries
            SET price_quoted = true,
                price_quoted_date = v_delivered_date,
                status = 'price_quoted',
                price_sent_at = v_row.delivered_at,
                quote_status = 'sent',
                quote_sent_at = v_row.delivered_at,
                last_contact_date = GREATEST(COALESCE(last_contact_date, v_row.delivered_at), v_row.delivered_at)
            WHERE id = v_inq_id;
          ELSE
            UPDATE public.crm_inquiries
            SET last_contact_date = GREATEST(COALESCE(last_contact_date, v_row.delivered_at), v_row.delivered_at)
            WHERE id = v_inq_id;
          END IF;
        ELSIF v_row.mode = 'followup' THEN
          UPDATE public.crm_inquiries
          SET last_reminder_sent_at = GREATEST(COALESCE(last_reminder_sent_at, v_row.delivered_at), v_row.delivered_at),
              last_contact_date = GREATEST(COALESCE(last_contact_date, v_row.delivered_at), v_row.delivered_at),
              reminder_count = COALESCE(reminder_count, 0) + 1
          WHERE id = v_inq_id;
        ELSIF v_row.mode = 'coa' THEN
          UPDATE public.crm_inquiries
          SET coa_sent = true,
              coa_sent_date = v_delivered_date,
              coa_sent_at = v_row.delivered_at
          WHERE id = v_inq_id;
        ELSIF v_row.mode = 'india' THEN
          UPDATE public.crm_inquiries
          SET sent_to_india = true,
              sent_to_india_at = GREATEST(COALESCE(sent_to_india_at, v_row.delivered_at), v_row.delivered_at),
              sent_to_india_by = CASE
                WHEN sent_to_india_at IS NULL OR v_row.delivered_at >= sent_to_india_at
                  THEN COALESCE(v_row.created_by, sent_to_india_by)
                ELSE sent_to_india_by
              END,
              last_sourcing_sent_at = LEAST(COALESCE(last_sourcing_sent_at, v_row.delivered_at), v_row.delivered_at),
              last_reminder_sent_at = CASE
                WHEN last_sourcing_sent_at IS NOT NULL AND v_row.delivered_at > last_sourcing_sent_at
                  THEN GREATEST(COALESCE(last_reminder_sent_at, v_row.delivered_at), v_row.delivered_at)
                ELSE last_reminder_sent_at
              END,
              source_status = CASE
                WHEN source_status IN ('received', 'partial_received', 'unavailable') THEN source_status
                WHEN COALESCE(source_status, 'not_sent') = 'not_sent' THEN 'sent'
                WHEN last_sourcing_sent_at IS NOT NULL AND v_row.delivered_at > last_sourcing_sent_at THEN 'waiting_reply'
                ELSE source_status
              END,
              last_contact_date = GREATEST(COALESCE(last_contact_date, v_row.delivered_at), v_row.delivered_at)
          WHERE id = v_inq_id;
        ELSIF v_row.mode = 'china' THEN
          UPDATE public.crm_inquiries
          SET last_sourcing_sent_at = LEAST(COALESCE(last_sourcing_sent_at, v_row.delivered_at), v_row.delivered_at),
              last_reminder_sent_at = CASE
                WHEN last_sourcing_sent_at IS NOT NULL AND v_row.delivered_at > last_sourcing_sent_at
                  THEN GREATEST(COALESCE(last_reminder_sent_at, v_row.delivered_at), v_row.delivered_at)
                ELSE last_reminder_sent_at
              END,
              source_status = CASE
                WHEN source_status IN ('received', 'partial_received', 'unavailable') THEN source_status
                WHEN COALESCE(source_status, 'not_sent') = 'not_sent' THEN 'sent'
                WHEN last_sourcing_sent_at IS NOT NULL AND v_row.delivered_at > last_sourcing_sent_at THEN 'waiting_reply'
                ELSE source_status
              END,
              last_contact_date = GREATEST(COALESCE(last_contact_date, v_row.delivered_at), v_row.delivered_at)
          WHERE id = v_inq_id;
        END IF;
      END LOOP;

      UPDATE public.crm_email_delivery_outbox
      SET crm_logging_status = 'completed',
          attempt_count = attempt_count + 1,
          last_error = NULL,
          next_retry_at = NULL,
          completed_at = now(),
          updated_at = now()
      WHERE id = v_row.id;

      outbox_id := v_row.id;
      status := 'completed';
      error_message := NULL;
      RETURN NEXT;
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
      v_next_attempt := v_row.attempt_count + 1;
      UPDATE public.crm_email_delivery_outbox
      SET crm_logging_status = CASE WHEN v_next_attempt >= 5 THEN 'failed' ELSE 'retrying' END,
          attempt_count = v_next_attempt,
          last_error = v_err,
          next_retry_at = CASE
            WHEN v_next_attempt >= 5 THEN NULL
            ELSE now() + make_interval(secs => LEAST(300, POWER(2, v_next_attempt)::int * 5))
          END,
          updated_at = now()
      WHERE id = v_row.id;

      outbox_id := v_row.id;
      status := CASE WHEN v_next_attempt >= 5 THEN 'failed' ELSE 'retrying' END;
      error_message := v_err;
      RETURN NEXT;
    END;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.process_crm_email_delivery_outbox(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.process_crm_email_delivery_outbox(uuid) TO authenticated, service_role;

-- Historical backfill: Apply missing India/China inquiry sourcing status updates from
-- already-delivered, completed crm_email_delivery_outbox rows without inserting duplicate
-- activities or downgrading supplier responses.
DO $$
DECLARE
  v_ob RECORD;
  v_inq_id uuid;
BEGIN
  FOR v_ob IN
    SELECT id, mode, delivered_at, created_by, inquiry_ids
    FROM public.crm_email_delivery_outbox
    WHERE mode IN ('india', 'china')
      AND crm_logging_status = 'completed'
      AND gmail_message_id IS NOT NULL
    ORDER BY delivered_at ASC, created_at ASC
  LOOP
    FOREACH v_inq_id IN ARRAY COALESCE(v_ob.inquiry_ids, ARRAY[]::uuid[])
    LOOP
      IF v_ob.mode = 'india' THEN
        UPDATE public.crm_inquiries
        SET sent_to_india = true,
            sent_to_india_at = GREATEST(COALESCE(sent_to_india_at, v_ob.delivered_at), v_ob.delivered_at),
            sent_to_india_by = CASE
              WHEN sent_to_india_at IS NULL OR v_ob.delivered_at >= sent_to_india_at
                THEN COALESCE(v_ob.created_by, sent_to_india_by)
              ELSE sent_to_india_by
            END,
            last_sourcing_sent_at = LEAST(COALESCE(last_sourcing_sent_at, v_ob.delivered_at), v_ob.delivered_at),
            last_reminder_sent_at = CASE
              WHEN last_sourcing_sent_at IS NOT NULL AND v_ob.delivered_at > last_sourcing_sent_at
                THEN GREATEST(COALESCE(last_reminder_sent_at, v_ob.delivered_at), v_ob.delivered_at)
              ELSE last_reminder_sent_at
            END,
            source_status = CASE
              WHEN source_status IN ('received', 'partial_received', 'unavailable') THEN source_status
              WHEN COALESCE(source_status, 'not_sent') = 'not_sent' THEN 'sent'
              WHEN last_sourcing_sent_at IS NOT NULL AND v_ob.delivered_at > last_sourcing_sent_at THEN 'waiting_reply'
              ELSE source_status
            END,
            last_contact_date = GREATEST(COALESCE(last_contact_date, v_ob.delivered_at), v_ob.delivered_at)
        WHERE id = v_inq_id;
      ELSIF v_ob.mode = 'china' THEN
        UPDATE public.crm_inquiries
        SET last_sourcing_sent_at = LEAST(COALESCE(last_sourcing_sent_at, v_ob.delivered_at), v_ob.delivered_at),
            last_reminder_sent_at = CASE
              WHEN last_sourcing_sent_at IS NOT NULL AND v_ob.delivered_at > last_sourcing_sent_at
                THEN GREATEST(COALESCE(last_reminder_sent_at, v_ob.delivered_at), v_ob.delivered_at)
              ELSE last_reminder_sent_at
            END,
            source_status = CASE
              WHEN source_status IN ('received', 'partial_received', 'unavailable') THEN source_status
              WHEN COALESCE(source_status, 'not_sent') = 'not_sent' THEN 'sent'
              WHEN last_sourcing_sent_at IS NOT NULL AND v_ob.delivered_at > last_sourcing_sent_at THEN 'waiting_reply'
              ELSE source_status
            END,
            last_contact_date = GREATEST(COALESCE(last_contact_date, v_ob.delivered_at), v_ob.delivered_at)
        WHERE id = v_inq_id;
      END IF;
    END LOOP;
  END LOOP;
END $$;

COMMIT;
