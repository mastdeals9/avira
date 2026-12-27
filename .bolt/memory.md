# Project memory

## Product intent & audience

- Avira ERP — production ERP; workstream is the Import Container Tracker module (developed, merged to GitHub main, migrations applied).
- Goal: activate production Supabase backend (`dkrtsqienlhpouohmfki`), populate tracker with genuine historical Gmail shipment data for three shipments: Everest, Universal, Lactose (Turkey). No frontend/workflow changes allowed; deployment-first priority.
- Audience: internal ERP users needing email conversation history, shipment documents, missing documents, and pending responsibilities.

## Brand personality & voice

- Not applicable / not yet inferred.

## Visual design & UX direction

- Not applicable / not yet inferred (frontend is off-limits for this task).

## Decisions, constraints & rationale

- Strict production safety: never alter ERP workflows, Purchase Orders/Invoices, batches, inventory, accounting, landed costs, FIFO/COGS, Finance module, shipment statuses, or existing Document Bank records. No outbound emails (`IMPORT_OUTBOX_ALLOW_SEND` stays false), portal access stays disabled, no partner portal invitations/OTPs.
- Only `kunal@avira.co.id` and `sales@avira.co.id` may sync; `sales@sapharmajapharmajaya.co.id` excluded; existing CRM Gmail sync untouched.
- Historical import uses full conversation threads, dedupe by file hash, no cross-assignment of Everest/Universal manufacturer docs, extracted documents stay unverified pending human review.
- Worker (`import-gmail-sync-worker`) reviewed: mailbox allowlist, atomic locks, exponential backoff + dead-letter after 5 attempts, SHA-256 dedup, PDF extraction with OCR fallback, cursors never advance on failure.
- **Live worker bug fix (this workstream, not yet on GitHub):** OCR output could contain unpaired Unicode surrogates / NUL bytes, crashing DB writes with "unsupported Unicode escape sequence". Added a sanitizer + JSON-sanitized retry path; fix deployed and verified (SKI CORN STARCH then extracted OK). Workspace is not a git repo — fixes need pushing to GitHub from elsewhere.
- Deployment config: `[functions.import-gmail-sync-worker]` with `verify_jwt = true`; partner portal API marked JWT-verified.
- First real sync run must explicitly pass `dryRun: false`; no cron trigger configured yet.
- Never invent credentials or expose secrets; request missing secrets by exact name.
- Final deliverable requires real DB evidence (12-point verification), not mocked tests.
- **Genuine blockers found:** (1) 9 large OCR extractions (HALAL certs, invoices/packing lists, ISO certs, COA, 10 MB BUYER DOCS) fail on Edge Function compute resource limit — needs larger plan or page-by-page chunked OCR (a code change not yet made). (2) Production frontend build is killed by sandbox memory (~4 GB RAM; 3,125 modules) — cannot publish from this environment; app.sapharmajaya.co.id still runs the previous build. Typecheck and error-level lint pass; two pre-existing lint errors fixed.
- Completed: workspace synced to GitHub `mastdeals9/avira` main @ `6a3a20db` (410 migrations verified); `import-partner-portal-api` and worker redeployed; all migrations through `20261226160000_fix_universal_label_scope.sql` applied.
- OCR queue status: 21 total (grew from 17 via daily sync); 12 processed; **9 remain** (all blocked by resource limit). Process files individually, smallest first — multi-file batches hit limits.

## Open questions & assumptions

- Assumption: all Import Tracker migrations and three shipment records exist in production (verified through `20261226160000` during this run).
- Unresolved: incremental sync schedule (cron vs. manual/`discover_pilot`-only) after historical import.
- Unresolved: which Edge Function secrets are configured vs. missing; whether CRM Gmail OAuth credentials can be reused.
- Unresolved: exact thread matching per shipment and document availability — only from real Gmail data.
- Unresolved: OCR chunked-processing implementation vs. Supabase plan upgrade for the 9 remaining files.
- Pending: push worker Unicode fix to GitHub; frontend build/publish from higher-memory environment; partner portal security verification (depends on published frontend).