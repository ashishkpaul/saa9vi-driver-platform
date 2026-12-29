# Saa9vi Driver Platform — Production Readiness Gate Closure

**Production cutover status:** **NOT APPROVED**  
**Live Saa9vi Shipping integration:** **DISABLED**  
**Architecture boundary:** `ADR-001` remains **`Proposed`** (facts-only local-delivery system, independent of Vendure and Saa9vi Commerce)

---

## Gate Summary

| Priority | Gate | Code / DB Status | Exit Condition & Remaining Action |
| --- | --- | --- | --- |
| 1 | Migration baseline | **Hardened verifier added; admin action pending** | Live Cloud SQL (`public` schema) matches `drizzle/0000_initial_postgres_cutover.sql` (24 tables, all columns, all 7 non-PK indexes) plus additive `drizzle/0001_tracking_samples_idx.sql` (`idx_tracking_delivery_recorded`). `scripts/migrate.ts` now enforces `verifySchemaParityForBaseline()` (checking missing/empty SQL files, hash drift, tables, exact columns, and non-PK indexes) before `--baseline` writes to `drizzle.__drizzle_migrations`, and supports read-only `--verify-baseline`. `drizzle.__drizzle_migrations` is still absent on Cloud SQL (`UNTRACKED_EXISTING_SCHEMA`). An admin with `SQL_ADMIN_USER`/`SQL_ADMIN_PASSWORD` must run `--verify-baseline` and baseline `0000` + `0001` only after confirming parity; fresh databases must run forward migrations (`npm run db:migrate`). |
| 2 | Firebase identity | **Structural check hardened; owner check pending** | Explicit Admin SDK `projectId` verification is enforced with no client-side fallback (`adminProjectId: "buylits-4d100"`, `clientAdminProjectMatch: true`). Owner must still confirm ownership of `buylits-4d100` and complete interactive browser Google Sign-In and IAM checks before cutover. |
| 3 | Integration ingress & replay cleanup | **Code implemented & scheduled in worker** | `requireSignedService` and all four `/api/integration/v1/*` endpoints run directly on targeted PostgreSQL transactions (`src/db/pgIntegrationRepository.ts`) with atomic `seen_signatures` replay protection (`ON CONFLICT DO NOTHING`), integer-normalized timestamp replay keys, idempotency conflict detection, monotonic verifier generation checks, and PII-minimized read summaries. `worker.ts` invokes `runPgWorkerCycle()` on startup and every `WORKER_INTERVAL_MS` (default `15s`, min `2s`), calling `pgPruneExpiredSignatures(nowMs)` on every cycle with retention derived from `STATE_TRANSITION_RULES.timestampSkewLimitSeconds + 60s` (`360s`). Cleanup runs in an isolated `try/catch`: failures log structured JSON, record `signatureCleanupStatus: 'ERROR'` and `signatureCleanupError`, and degrade `worker_heartbeats.lastStatus` to `ATTENTION_REQUIRED` without blocking outbox delivery or offer expiry. |
| 4 | PostgreSQL performance | **Index applied; staging target open** | Composite index `idx_tracking_delivery_recorded ON public.tracking_samples USING btree (delivery_id, recorded_at DESC NULLS LAST)` is defined in `src/db/schema.ts`, generated as `drizzle/0001_tracking_samples_idx.sql`, applied to Cloud SQL via `cloudsql.UpdateSchema`, and verified in `pg_indexes`. The prior cross-region 100-row benchmark (`38.86 ops/s`, `p95 512.42 ms` at concurrency 20, **45.7×** faster than the legacy global lock) is **not** production acceptance. Re-benchmark in staging Cloud Run/VPC with **10,000+ deliveries** targeting `p95 < 250 ms`. |
| 5 | Integration contract (`CONTRACT-PENDING.md`) | **Pending freeze (external blocker)** | `docs/api/CONTRACT-PENDING.md` leaves unresolved: (a) HMAC key identifier header & signature encoding, (b) request canonicalization rules & credential scopes, (c) key rotation & revocation protocol, and (d) approved handover-verifier KDF. Exit condition: complete external contract decisions, publish and approve `docs/api/CONTRACT-v1.md`, and mark `CONTRACT-PENDING.md` superseded. Live integration remains **disabled** until all other gates are satisfied. |
| 6 | Governance & infrastructure | **Open external gates** | `ADR-001` ratification (currently `Proposed`), managed Redis for distributed presence/rate limiting, S3/GCS evidence storage with signed URLs, and Legal-approved PII retention/masking policy remain independent release blockers. |

---

## Verified Cloud SQL Schema State (2026-12-29)

- **Instance / DB:** `ai-studio-79a30a66` (`buylits-4d100`, `asia-southeast1`, `cloud_sql_development_database`)
- **Baseline parity (`0000_initial_postgres_cutover.sql`):** 24/24 tables present with matching columns; all 7 non-PK indexes present (`idx_audit_target`, `idx_auth_sessions_active`, `idx_auth_sessions_user`, `uniq_command_op_key`, `idx_deliveries_zone_state`, `uniq_verifier_delivery_gen`, `idx_outbox_pending`).
- **Additive migration (`0001_tracking_samples_idx.sql`):** `CREATE INDEX idx_tracking_delivery_recorded ON public.tracking_samples USING btree (delivery_id, recorded_at DESC NULLS LAST)` applied and verified via `pg_indexes`.
- **Tracker table:** `drizzle.__drizzle_migrations` intentionally **absent** until executed by an admin credential — `db:migrate:status` honestly reports `UNTRACKED_EXISTING_SCHEMA` and never fabricates readiness.
- **Latest `--verify-baseline` release evidence (`2026-12-29T14:31:14.370Z`):** `ok: true`, `journalCount: 2`, `expectedTableCount: 24`, `expectedIndexCount: 8`, `missingSqlTags: []`, `driftedTags: []`, `missingTables: []`, `missingColumns: []`, `missingIndexes: []`.
- **Current row classification (do not describe DB as empty):** 22 tables have `0` rows (including all operational, integration, and auth tables); `fake_shipping_inbox` has `2` test/worker-generated rows and `reconciliation_runs` has `8` test/worker-generated rows from `runPgWorkerCycle` verification runs.

---

## Next Milestone: External Production Cutover Gate Closure

1. **Admin migration baseline:** Execute `npm run db:migrate:baseline` with `SQL_ADMIN_USER`/`SQL_ADMIN_PASSWORD` only after retaining a passing `--verify-baseline` output; confirm fresh databases run forward migrations (`npm run db:migrate`).
2. **Firebase ownership & IAM:** Confirm ownership of `buylits-4d100` and complete interactive browser Google Sign-In and IAM checks.
3. **Mandatory staging performance acceptance test:** Run the **10,000+ delivery** Cloud Run/VPC benchmark in `asia-southeast1` and verify `p95 < 250 ms`.
4. **Shipping contract & boundary governance:** Complete external contract decisions, publish and approve `docs/api/CONTRACT-v1.md`, and mark `CONTRACT-PENDING.md` superseded; obtain `ADR-001` ratification. Live integration remains disabled until all other gates are satisfied.
5. **Infrastructure & privacy sign-off:** Complete managed Redis, S3/GCS evidence storage, and Legal PII retention/masking approvals before production traffic.

---

## Operational Notes

- **Remaining global-lock paths:** Only low-frequency admin/configuration CRUD (`/api/workspace`, `/api/control-centre/summary`, `/api/settings*`, `/api/backups*`, `/api/admin/users*`, `/api/regions*`, `/api/zones*`, `/api/partners*`, `/api/drivers*`, `/api/quarantine*`, `/api/demo/*`) uses `withPgTransaction` / `runPgRead`.
- **Scheduled replay cleanup evidence:** `worker.ts` schedules `runPgWorkerCycle()` on startup and every `WORKER_INTERVAL_MS` (default `15s`); `pgWorker.ts` delegates directly to `pgPruneExpiredSignatures(nowMs)` with isolated error handling and `worker_heartbeats` visibility.
- **Prototype cancellation note:** Immediate cancellation for `QUEUED`/`ASSIGNING` deliveries in the current prototype is **not** an approved Saa9vi commercial cancellation policy; acknowledgement-first cancellation remains pending ADR-017 amendment.
- **Planned future documents (do not create prematurely):** `docs/api/CONTRACT-v1.md` (after external contract freeze), `docs/operations-runbook.md` (alerts, incidents, replay/reconciliation), and `docs/disaster-recovery.md` (RPO/RTO, recovery drills).
