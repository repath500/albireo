# D1 migrations ledger

Migrations apply in filename order and are never edited once applied anywhere.
Before adding one, claim the next number **here first** (in the same PR), so
parallel branches can't both create the same `000N_`.

| # | File | Owner | Remote D1 (albireo-db) |
|---|---|---|---|
| 0001 | `0001_init.sql` | main | applied 2026-12-07 |
| 0002 | `0002_gateway.sql` | main | applied 2026-12-07 |
| 0003 | `0003_sky.sql` | main | applied 2026-12-07 |
| 0004 | `0004_usage_detail.sql` | main | applied 2026-12-08 |
| 0005 | `0005_cache_metrics.sql` | main | applied 2026-12-08 |
| 0006 | `0006_user_plans.sql` | plans / paid-plan gateway gate | applied 2026-12-09 20:31 UTC |
| 0007 | `0007_workspace.sql` | live coding workspace | applied 2026-12-09 21:22 UTC |
| 0008 | `0008_orbit.sql` | Orbit control plane | applied 2026-12-09 21:39 UTC |
| 0009 | `0009_telemetry.sql` | gateway telemetry | applied 2026-12-09 21:39 UTC |
| 0010 | `0010_workspace_v2.sql` | workspace v2 (VM, subagents, dual-context) | applied 2026-12-10 06:46 UTC |
| 0011 | `0011_workspace_chat_mode.sql` | workspace Chat Mode (mode, webSearch) | applied 2026-12-10 08:04 UTC |
| 0012 | next free number | claim it here first | — |

History: Orbit and telemetry were drafted as 0007/0008, but another session's
`0007_workspace.sql` reached remote D1 first, so they were renumbered to 0008/0009
before either was applied anywhere. **Never rename a migration that appears in
`d1_migrations` on any database** (wrangler tracks them by filename).

Check what's applied before claiming a number:
`npx wrangler d1 execute albireo-db --remote --command "SELECT name FROM d1_migrations ORDER BY id"`

Rules
- **Additive only**: `CREATE TABLE IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN` with a default,
  `CREATE INDEX IF NOT EXISTS`. No drops or renames without a separate, reviewed plan.
- A migration must not depend on a number that hasn't merged yet. Code that reads optional tables
  should `LEFT JOIN` them so a missing row degrades safely (the gateway treats no `user_plan` row as free).
- Apply locally with `npx wrangler d1 migrations apply <db> --local`. Remote applies happen only at
  deploy time, from a clean copy of main, in ledger order.
