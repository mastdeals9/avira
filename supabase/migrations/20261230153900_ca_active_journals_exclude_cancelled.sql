-- Synced verbatim from live production (dkrtsqienlhpouohmfki) — ALREADY APPLIED.
-- Do NOT reapply. Version: 20261230153900 (ca_active_journals_exclude_cancelled).
CREATE OR REPLACE FUNCTION public.ca_report_journal_lines(p_date_from date, p_date_to date, p_account_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS TABLE(journal_entry_id uuid, entry_date date, entry_number text, source_module text, reference_number text, entry_description text, line_account_id uuid, line_number integer, debit numeric, credit numeric, line_description text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
SELECT
je.id            AS journal_entry_id,
je.entry_date,
je.entry_number,
je.source_module,
je.reference_number,
je.description   AS entry_description,
jel.account_id   AS line_account_id,
jel.line_number,
jel.debit,
jel.credit,
jel.description  AS line_description
FROM journal_entries je
JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
WHERE je.is_posted = true
AND NOT COALESCE(je.is_cancelled, false)
AND (je.is_reversed = false OR je.is_reversed IS NULL)
AND je.entry_date >= p_date_from
AND je.entry_date <= p_date_to
AND (p_account_ids IS NULL OR jel.account_id = ANY(p_account_ids))
ORDER BY je.entry_date, je.entry_number, je.id, jel.line_number, jel.id;
$function$;
