# D1 migrations ledger

Migrations apply in filename order and are never edited once applied anywhere.
Before adding one, claim the next number **here first** (in the same PR), so
parallel branches can't both create the same `000N_`.

| # | File | Owner / branch | Status |
|---|---|---|---|
| 0001 | `0001_init.sql` | main | applied |
| 0002 | `0002_gateway.sql` | main | applied |
| 0003 | `0003_sky.sql` | main | applied |
| 0004 | `0004_usage_detail.sql` | main | applied |
| 0005 | `0005_cache_metrics.sql` | main | applied |
| 0006 | `0006_user_plans.sql` | plans/BYOK-gate work (separate session, not yet committed) | **reserved** |
| 0007 | `0007_orbit.sql` | Orbit control plane (`orbit/control-plane`) | committed, not applied |
| 0008 | `0008_telemetry.sql` | gateway telemetry (`orbit/telemetry`) | committed, not applied |

Rules
- **Additive only**: `CREATE TABLE IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN` with a default,
  `CREATE INDEX IF NOT EXISTS`. No drops or renames without a separate, reviewed plan.
- A migration must not depend on a reserved number that hasn't merged yet (0007 and 0008 must not
  reference `user_plan`; join to it at query time with `LEFT JOIN` so they work with or without 0006).
- Apply locally with `npx wrangler d1 migrations apply <db> --local`. Remote applies happen only at
  deploy time, from a clean copy of main, in ledger order.
