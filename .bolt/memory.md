# Project memory

## Product intent & audience

- Avira ERP — production ERP; workstream is the Import Container Tracker module.
- Current phase: deployment-only (no dev, no migrations, no tests, no OCR). Goal: sync GitHub main, deploy both Edge Functions from latest source, publish frontend to app.sapharmajaya.co.id.
- Audience: internal ERP users needing email conversation history, shipment documents, missing documents, and pending responsibilities.

## Brand personality & voice

- Not applicable / not yet inferred.

## Visual design & UX direction

- Not applicable / not yet inferred (frontend is off-limits for this task).

## Decisions, constraints & rationale

- Strict production safety: never alter ERP workflows, POs/invoices, batches, inventory, accounting, landed costs, FIFO/COGS, Finance module, shipment statuses, or existing Document Bank records. No outbound emails (`IMPORT_OUTBOX_ALLOW_SEND` false), portal access disabled, no partner portal invitations/OTPs.
- Gmail sync allowlist: only `kunal@avira.co.id` and `sales@avira.co.id`; `sales@sapharmajaja.co.id` excluded; existing CRM Gmail sync untouched.
- Historical import: full conversation threads, dedupe by SHA-256 file hash, no cross-assignment of Everest/Universal manufacturer docs, extracted docs stay unverified pending human review.
- Worker (`import-gmail-sync-worker`): mailbox allowlist, atomic locks, exponential backoff + dead-letter after 5 attempts, cursors never advance on failure, PDF extraction with OCR fallback. Unicode sanitizer fix (unpaired surrogates/NUL crash) deployed but not yet on GitHub.
- Latest run: GitHub main synced @ `62509794`; worker redeployed (version `8785dd96`); `import-partner-portal-api` already at identical source (version `1341ca22`). Both report verify_jwt=false.
- **Persistent blocker:** frontend production build killed by sandbox memory (~4 GB RAM; 3,125 modules), tried 5× incl. reduced heaps — app.sapharmajaya.co.id still runs the previous build. Needs higher-memory environment or Bolt's publish flow.
- OCR: 9 large extractions (HALAL certs, invoices/packing lists, ISO, COA, 10 MB BUYER DOCS) hit Edge Function compute limit; process individually smallest first, or chunk OCR (not implemented) or plan upgrade. All other OCR done.
- First real sync run must pass `dryRun: false`; no cron configured. Never invent/expose secrets; request by exact name. Final deliverable requires real DB evidence, not mocked tests.

## Open questions & assumptions

- Assumed: all Import Tracker migrations and three shipment records (Everest, Universal, Lactose) exist in production (verified through `20261226160000_fix_universal_label_scope.sql`).
- Unresolved: incremental sync schedule (cron vs. manual) after historical import.
- Unresolved: which Edge Function secrets are configured vs. missing; CRM Gmail OAuth credential reuse.
- Unresolved: OCR chunked-processing vs. Supabase plan upgrade for remaining 9 files.
- Pending: publish frontend from higher-memory environment; partner portal security verification (blocked on published frontend); verify_jwt=false settings acceptable?