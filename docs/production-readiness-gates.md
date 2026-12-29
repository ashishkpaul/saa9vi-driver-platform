# Saa9vi Driver Platform — Production Readiness Gate Closure

**Production cutover status:** **NOT APPROVED**  
**Live Saa9vi Shipping integration:** **DISABLED**  
**Architecture boundary:** `ADR-001` remains **`Proposed`** (three-system separation unchanged)

---

## Gate Summary

| Priority | Gate | Code / DB Status | Exit Condition & Remaining Action |
| --- | --- | --- | --- |
| 1 | Migration baseline | **Schema parity verified; tracker pending admin** | Live Cloud SQL (`public` schema) matches `drizzle/0000_initial_postgres_cutover.sql` (24 tables, exact column counts, all 7 non-PK indexes) plus additive `drizzle/0001_tracking_samples_idx.sql` (`idx_tracking_delivery_recorded`). `drizzle` tracker schema does not exist yet on Cloud SQL because the runtime container lacks admin credentials. An admin with `SQL_ADMIN_USER`/`SQL_ADMIN_PASSWORD` must verify and baseline `0000` + `0001` on the existing Cloud SQL instance; empty/fresh databases must always run forward migrations (`npm run db:migrate`). |
| 2 | Firebase identity | **Structural check hardened** | Explicit Admin SDK `projectId` verification is enforced with no client-side fallback (`adminProjectId: "buylits-4d100"`, `clientAdminProjectMatch: true`). Owner must still confirm ownership of `buylits-4d100` and complete interactive browser Google Sign-In and IAM checks before cutover. |
| 3 | Integration ingress refactoring | **Closed in code & tested** | `requireSignedService` and all four `/api/integration/v1/*` endpoints (`POST /deliveries`, `POST /deliveries/cancel`, `POST /handover-verifiers`, `GET /deliveries/:ref`) now execute directly against PostgreSQL via `src/db/pgIntegrationRepository.ts` using atomic `INSERT ... ON CONFLICT DO NOTHING` replay protection on `seen_signatures`, integer-normalized replay keys (blocking leading-zero bypass), targeted row-level `FOR UPDATE` transactions, and `pgPruneExpiredSignatures`. Zero live operational or integration ingress paths use `withPgTransaction` / `runPgRead`. |
| 4 | PostgreSQL performance | **Index applied; staging target open** | Composite index `idx_tracking_delivery_recorded ON public.tracking_samples USING btree (delivery_id, recorded_at DESC NULLS LAST)` is defined in `src/db/schema.ts`, generated as `drizzle/0001_tracking_samples_idx.sql`, applied to Cloud SQL via `cloudsql.UpdateSchema`, and verified in `pg_indexes`. The prior cross-region 100-row benchmark (`38.86 ops/s`, `p95 512.42 ms` at concurrency 20, **45.7×** faster than the legacy global lock) is **not** production acceptance. Re-benchmark in staging Cloud Run/VPC with **10,000+ deliveries** targeting `p95 < 250 ms`. |
| 5 | Governance & infrastructure | **Open external gates** | `ADR-001` ratification (currently `Proposed`), frozen Saa9vi Shipping v1 contract (including HMAC key rotation / `keyId` header / KDF spec), managed Redis for distributed presence/rate limiting, S3/GCS evidence storage with signed URLs, and Legal-approved PII retention/masking policy remain independent release blockers. |

---

## Verified Cloud SQL Schema State (2026-12-29)

- **Instance / DB:** `ai-studio-79a30a66` (`buylits-4d100`, `asia-southeast1`, `cloud_sql_development_database`)
- **Baseline parity (`0000_initial_postgres_cutover.sql`):** 24/24 tables present with matching column counts; all 7 non-PK indexes present (`idx_audit_target`, `idx_auth_sessions_active`, `idx_auth_sessions_user`, `uniq_command_op_key`, `idx_deliveries_zone_state`, `uniq_verifier_delivery_gen`, `idx_outbox_pending`).
- **Additive migration (`0001_tracking_samples_idx.sql`):** `CREATE INDEX idx_tracking_delivery_recorded ON public.tracking_samples USING btree (delivery_id, recorded_at DESC NULLS LAST)` applied and verified via `pg_indexes`.
- **Tracker table:** `drizzle.__drizzle_migrations` intentionally **absent** until executed by an admin credential — `db:migrate:status` honestly reports `UNTRACKED_EXISTING_SCHEMA` and never fabricates readiness.

---

## Operational Notes

- **Remaining global-lock paths:** Only low-frequency admin/configuration CRUD (`/api/workspace`, `/api/control-centre/summary`, `/api/settings*`, `/api/backups*`, `/api/admin/users*`, `/api/regions*`, `/api/zones*`, `/api/partners*`, `/api/drivers*`, `/api/quarantine*`, `/api/demo/*`) uses `withPgTransaction` / `runPgRead`.
- **Replay key cleanup:** `pgPruneExpiredSignatures()` removes expired entries from `seen_signatures` outside `timestampSkewLimitSeconds + 60s` and should be scheduled periodically in the background worker before production traffic.
