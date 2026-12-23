# Project memory

## Product intent & audience

- Avira ERP — a production ERP; this workstream concerns the Import Container Tracker module (already developed and merged to GitHub main; DB migrations already applied).
- Goal: activate production Supabase backend (`dkrtsqienlhpouohmfki`) and populate the tracker with genuine historical Gmail shipment data for three shipments: Everest, Universal, Lactose (Turkey). No frontend changes or workflow modifications allowed.
- Audience: internal ERP users who need live email conversation history, shipment documents, missing documents, and pending responsibilities at a glance.

## Brand personality & voice

- Not applicable / not yet inferred.

## Visual design & UX direction

- Not applicable / not yet inferred (frontend is off-limits for this task).

## Decisions, constraints & rationale

- Strict production safety: never rebuild the module, alter ERP workflows, or touch Purchase Orders/Invoices, batches, inventory, accounting, landed costs, FIFO/COGS, or existing Document Bank records. No external emails (`IMPORT_OUTBOX_ALLOW_SEND` stays false), no partner portal invitations/OTPs, portal access stays disabled.
- Only two mailboxes may sync: `kunal@avira.co.id` and `sales@avira.co.id`; `sales@sapharmajaya.co.id` permanently excluded. Existing CRM Gmail sync must not be modified.
- Historical import must use full conversation threads (message IDs, participants, references, attachments), not subject-line matching; dedupe by file hash; preserve threading, filenames, and email source references; link documents only where evidence supports it; never cross-assign Everest/Universal manufacturer documents; extracted documents stay unverified (pending human review).
- Sync worker (`supabase/functions/import-gmail-sync-worker/`) reviewed end to end: mailbox allowlist enforced, atomic lock acquisition, retries with exponential backoff + dead-letter after 5 attempts, SHA-256 dedup, PDF extraction with OCR fallback, sync cursors never advance on failure. Send path gated on outbox flag.
- Worker DB dependencies (must exist before deploy): RPCs `user_has_permission`, `claim_import_email_outbox_batch`, `register_import_document_idempotent`; tables `import_gmail_sync_state`, `import_gmail_messages`, `import_shipment_communications`, `import_shipment_events`, `import_discovery_candidates`, `import_attachment_extractions`.
- Deployment config: added `[functions.import-gmail-sync-worker]` with `verify_jwt = true`, plus config entries for ~10 other functions using each existing function's live JWT settings (including `restore-database`). Partner portal API marked JWT-verified so it stays inaccessible.
- Open sync-behavior decisions: no cron trigger configured — incremental sync schedule must be decided (avoid uncontrolled background jobs); worker `dryRun` defaults to true — first real run must explicitly pass `dryRun: false`.
- Never invent credentials or expose secrets; if a required secret is missing, request it by exact name.
- Final deliverable requires real database evidence (12-point verification), not mocked tests or code inspection.
- BLOCKER (unresolved): Bolt lost the connection details for project `dkrtsqienlhpouohmfki`; all database, secrets, and Edge Function deploy tools fail until the user reconnects the database from the Supabase panel. All verification/import/deployment work is paused; local worker inspection and config are complete and will apply on next deploy.

## Open questions & assumptions

- Assumption: all 11 Import Tracker migrations (`20261223120000`–`20261223233000`) and the three shipment records are already applied in production — unverified while DB is disconnected.
- Unresolved: incremental sync schedule (cron vs. manual/`discover_pilot`-only) after historical import.
- Unresolved: which Edge Function secrets are actually configured vs. missing (cannot list while blocked); whether existing Google OAuth credentials from the CRM Gmail integration can be reused.
- Unresolved: exact historical email thread matching per shipment and document availability — to be determined only from real Gmail data.