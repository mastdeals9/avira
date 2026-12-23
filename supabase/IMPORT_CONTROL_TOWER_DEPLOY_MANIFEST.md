# Import & Regulatory Control Tower — Deployment Readiness Manifest

**Branch**: `feat/import-control-tower-p3-p8` (DO NOT merge to `main` or apply to production without final approval)
**Separate Safari Fix Branch**: `fix/safari-blob-document-open` (`9e6a23dc`)

## Migration Dependency Order (All Dry-Run Tested in `ROLLBACK`)
1. `20261223120000_import_regulatory_phase1.sql` — Universal Document Bank CHECK extensions, `import_regulatory_profiles`, `import_regulatory_rules`, `import_regulatory_knowledge`.
2. `20261223121500_import_regulatory_phase1_permissions_and_hardening.sql` — Granular `user_has_permission()` RLS, versioning, immutability trigger, `import_regulatory_rule_audit`, statutory waiver constraint.
3. `20261223130000_import_shipments_phase2.sql` — 10 multiplicity-safe shipment tables (`import_shipments`, `import_shipment_items`, `import_shipment_physical_containers`, `import_shipment_containers`, `import_shipment_invoices`, `import_shipment_planned_batches`, `import_shipment_requirements`, `import_requirement_document_links`, `import_shipment_parties`, `import_shipment_activity_log`).
4. `20261223140000_import_phase3_gmail_intelligence.sql` — Mailbox-aware sync state (`enabled = false`), `import_gmail_messages`, `import_discovery_candidates`, `import_shipment_events`, `import_shipment_communications`, `import_attachment_extractions`.
5. `20261223150000_import_phase4_verification_and_ski.sql` — `import_approval_gates` (server-derived `decided_by`), `import_document_verifications`, `import_version_dependencies`, `import_original_document_status`, `import_ski_applications`, `import_ski_application_items`, `import_ski_queries`.
6. `20261223160000_import_phase5_external_portal.sql` — Hashed invitations, OTP challenges, sessions, explicit document share allowlist, upload quarantine staging, isolated `import_email_outbox`, audit log.
7. `20261223170000_import_phase6_actions_and_briefings.sql` — `import_pending_actions` (dedup index + optional `tasks` FK), `import_followup_drafts`, `import_daily_briefings` (`auto_send_enabled = false`), `import_action_history`.
8. `20261223180000_import_phase7_logistics_customs_receiving.sql` — `import_courier_packages`, `import_courier_package_documents`, `import_customs_milestones`, `import_logistics_date_history`, `import_free_time_terms`, `import_shipment_exceptions`.

## Post-Approval Activation Sequence
1. Take verified database backup.
2. Apply migrations 1–8 in exact order above.
3. Grant granular `import_control.*` overrides in Permission Toolbox (e.g., pharmacist: `manage_regulatory_profiles`, `prepare_rules`, `approve_rules`, `manage_ski`, `verify_documents`; no admin role required).
4. Merge/deploy frontend (`feat/import-control-tower-p3-p8` and `fix/safari-blob-document-open`).
5. Keep Gmail sync workers (`import_gmail_sync_state.enabled`), daily briefings (`auto_send_enabled`), and external portal Edge Functions **disabled** until individually smoke-tested and approved.
6. Run non-destructive idempotent linking of the 37 legacy `purchase_invoices.document_urls` into `universal_documents` / `universal_document_links` only after separate backfill approval.

## Recovery Strategy
- All tables are additive and isolated from `finance_expenses`, `journal_entries`, `batches`, `import_containers`, and `approve_purchase_invoice_for_receiving()`.
- Forward-recovery preferred; never delete legitimate production records.
