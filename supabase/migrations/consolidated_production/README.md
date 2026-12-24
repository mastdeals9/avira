# Consolidated production migrations

Production (Supabase project dkrtsqienlhpouohmfki) applied the newest costing,
landed-cost attribution, and estimate-engine releases as three consolidated
deployments whose SQL embeds the corresponding GitHub migration files:

- 20261224090000_dynamic_costing_final_consolidated
  (covers 20261224030000..20261224090000)
- 20261224150000_historical_landed_cost_final_consolidated
  (covers 20261224120000, 20261224140000, 20261224150000)
- 20261224210000_import_cost_estimate_engine_consolidated
  (covers 20261224170000, 20261224190000, 20261224200000, 20261224210000)

The SQL here was extracted verbatim from production
(supabase_migrations.schema_migrations.statements) so the repo matches exactly
what ran live, including the extra authorization and trigger safeguards added
during consolidation. Do NOT re-apply these against production.
