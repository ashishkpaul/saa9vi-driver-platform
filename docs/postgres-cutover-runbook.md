# PostgreSQL Authentication & Persistence Cutover Runbook

**Status:** PostgreSQL runtime persistence is implemented and currently verified against the designated Cloud SQL development environment (`cloud_sql_development_database`, `asia-southeast1`). **Production cutover remains NOT APPROVED**, and live Saa9vi Shipping integration remains **disabled** pending Stage 0 gates.  
**Architecture Boundary:** Vendure / Saa9vi Commerce and Saa9vi Shipping remain strictly external. `docs/adr/ADR-001-boundary.md` remains `Proposed` until formally accepted by the repository owner.

## 1. Environment Variable Reference

### Runtime Credentials (API & Worker — least-privilege role)
| Variable | Purpose |
| --- | --- |
| `SQL_HOST` | Cloud SQL / PostgreSQL host or Unix socket path |
| `SQL_PORT` | PostgreSQL port (default `5432`) |
| `SQL_USER` | Least-privilege application database role |
| `SQL_PASSWORD` | Application role password (server-side secret only) |
| `SQL_DB_NAME` | Target database name |
| `SQL_POOL_MAX` | Max pool connections (bounded `2–30`, default `10`) |
| `SQL_SSL` | Set `require` for encrypted direct TCP connections; `false` only for private/Unix-socket/platform proxy |
| `SQL_SSL_REJECT_UNAUTHORIZED` | TLS cert verification (`true` by default when `SQL_SSL=require`) |

### Migration-Only Credentials (NOT exposed to API/Worker runtime)
| Variable | Purpose |
| --- | --- |
| `SQL_ADMIN_USER` | Schema owner / DDL role used exclusively by `drizzle-kit` |
| `SQL_ADMIN_PASSWORD` | Migration role password |

### Runtime Mode Separation
| Variable | Purpose |
| --- | --- |
| `APP_MODE` | `production` or `demo` |
| `ALLOW_DEMO_MODE` | `false` in production (hard-disables `/api/auth/demo-*` and `/api/demo/*`); `true` enables preview demo role selection |
| `WORKER_INTERVAL_MS` | Background worker poll interval in ms (minimum `2000`, default `15000`) |
| `WORKER_ID` | Optional stable identifier written to `worker_heartbeats` |

> Never prefix database credentials with `VITE_` and never commit `.env` or `.demo-data/`.

## 2. Controlled Versioned Schema Migrations

Generated Drizzle SQL migrations live under `drizzle/` (`0000_initial_postgres_cutover.sql`, `0001_tracking_samples_idx.sql`), tracked in `drizzle.__drizzle_migrations` and serialized with `pg_advisory_lock(79030661)`.

```bash
# Check migration status & SHA-256 drift (read-only; works with runtime credentials)
npm run db:migrate:status

# Read-only parity verification of an existing untracked schema (tables, columns, indexes, SQL files, hashes)
npx tsx scripts/migrate.ts --verify-baseline

# One-time baseline for an existing schema ONLY after --verify-baseline succeeds (requires SQL_ADMIN_USER/PASSWORD)
npm run db:migrate:baseline

# Verify tracked migration state after baselining or migrating
npm run db:migrate:status

# Apply pending versioned migrations forward-only (use this on fresh or incomplete databases; requires SQL_ADMIN_USER/PASSWORD)
npm run db:migrate

# Generate a new versioned migration after editing src/db/schema.ts
npm run db:generate
```

> **Important:** `--baseline` is **only** for an existing schema whose live tables, columns, indexes, and SQL hashes pass `--verify-baseline`. Never baseline a fresh or incomplete database — always run forward migrations (`npm run db:migrate`).

Verify migration state via `GET /api/ready`:
- `UP_TO_DATE` — all public tables exist and `drizzle.__drizzle_migrations` matches `drizzle/meta/_journal.json` SHA-256 hashes.
- `UNTRACKED_EXISTING_SCHEMA` — tables exist, but `drizzle.__drizzle_migrations` has not yet been baselined.
- `PENDING_MIGRATIONS` — journal contains unapplied SQL migrations.
- `DRIFT_DETECTED` — applied hash mismatch or missing migration SQL file (`503`).
- `UNKNOWN` — migration journal missing/corrupt or tracker query failed (`503` when tracker table exists).
- Missing required public tables also return `503`.

Additional pre-production checks:
```bash
npm run auth:verify-firebase   # Non-secret Firebase config, Google public X.509 cert & Admin SDK check
npm run bench:pg-lock          # Concurrency 1/5/10/20 benchmark vs targeted row updates
```

## 3. Controlled JSON-to-PostgreSQL Import

Demo data is **never** automatically imported on production startup, and source JSON files are **never** deleted automatically.

```bash
# 1. Dry-run validation against existing JSON file (writes zero rows)
npm run db:import-json -- --file=.demo-data/saa9vi-driver-platform-db.json

# 2. Apply validated import inside a single PostgreSQL transaction
npm run db:import-json -- --file=.demo-data/saa9vi-driver-platform-db.json --apply

# Preview/dev only: explicitly seed initial non-production dataset
npm run db:import-json -- --seed --apply
```

The importer validates Zod schemas, duplicate keys, foreign-key references, and existing PostgreSQL collisions. It refuses to overwrite existing records and writes an `audit_records` entry (`JSON_IMPORT_APPLIED`) on commit.

## 4. Authentication & Session Lifecycle

1. User authenticates via Google / Firebase Authentication (`firebase-applet-config.json`).
2. `POST /api/auth/firebase-signin` verifies the ID token server-side via Firebase Admin SDK (`verifyIdToken(token, true)` checking expiration and revocation).
3. PostgreSQL `platform_users` is checked by Firebase `uid`, then normalized lowercase `email`:
   - Existing unlinked invited user → `uid` bound atomically, role preserved.
   - Email already linked to a different `uid` → `409 ACCOUNT_UID_CONFLICT`.
   - Brand-new uninvited Google user → inserted as `active: false` (`PENDING_APPROVAL`) with zero regions/zones/overrides and denied with `403 ACCOUNT_PENDING_APPROVAL` until a Super Admin activates and scopes them.
4. On active sign-in, a random 256-bit token is issued; **only its SHA-256 hash** is stored in `auth_sessions` with `expires_at`.
5. `requireAuth` validates **every request** against PostgreSQL `auth_sessions` + `platform_users` (never process-local memory maps in PostgreSQL mode), enforcing revocation, max age, idle timeout, and live account status across all API instances.
6. `POST /api/auth/signout` and admin actions (`revoke-sessions`, suspend, role change, backup restore) revoke durable PostgreSQL session rows immediately.

## 5. Worker Concurrency, Replay Cleanup & Operational Observability

- `worker.ts` runs `runPgWorkerCycle()` on startup and every `WORKER_INTERVAL_MS` (default `15000 ms`, minimum `2000 ms`), using `SELECT ... FOR UPDATE SKIP LOCKED` to claim due `outbox_events` with `locked_at` / `locked_by` leases.
- Replay-signature cleanup calls `pgPruneExpiredSignatures(nowMs)` on every worker cycle (retention: `timestampSkewLimitSeconds + 60s` = `360s`). Cleanup runs in an isolated `try/catch`: failures log structured JSON, record `signatureCleanupStatus: 'ERROR'` and `signatureCleanupError`, and degrade `worker_heartbeats.lastStatus` to `ATTENTION_REQUIRED` without aborting outbox processing.
- Stale leases (`> 60s`) are automatically recovered after worker crash/restart.
- Bounded retries use exponential backoff and move exhausted events into `quarantined_events` (`OUTBOX_DLQ`).
- Each cycle persists liveness and summary into `worker_heartbeats`, surfaced on `GET /api/ready` and `GET /api/control-centre/infrastructure`.

### Required Operational Acceptance Before Production Approval
These thresholds and runbooks must be finalized (in a future `docs/operations-runbook.md`) before production traffic:
- Alert thresholds for `worker_heartbeats.lastStatus = ATTENTION_REQUIRED` and stale heartbeats.
- Replay-signature cleanup failure alerting and manual recovery/backfill procedure.
- Outbox backlog age/count and `quarantined_events` alert thresholds.
- Database connection pool exhaustion monitoring, backpressure, and `SQL_POOL_MAX` sizing.
- Operator procedures for safe event replay, retry, and reconciliation runs.
- Evidence retention and deletion verification once S3/GCS object storage is enabled.

## 6. Rollback & Recovery Procedure

1. **Application rollback**: Deploy the previous container revision **only** if the current schema is backward-compatible with it. Do **not** assume future migrations are additive — every migration PR must explicitly declare rollback compatibility or include a tested forward-fix / restore procedure.
2. **Database recovery capability vs. tested DR**: Cloud SQL provides automated backups and point-in-time recovery (PITR) to a **new** instance (verify table counts and `GET /api/ready` before switching `SQL_HOST`/`SQL_DB_NAME`). However, a formal **Driver Platform DR drill** (end-to-end RPO/RTO verification) has **not yet been completed** and remains pending before production cutover.
3. **JSON rollback safety**: Original `.demo-data/*.json` files remain untouched by `db:import-json`.
4. **Post-restore security**: All existing `auth_sessions` rows are revoked during snapshot restore so operators must re-authenticate cleanly.

## 7. Security Boundaries & Remaining Gates

- Plaintext 6-digit handover codes are **never** stored on Driver Platform; production KDF freeze remains pending Stage 0 security contract.
- Redis ephemeral presence, S3 evidence object storage, paid map/geocoding providers, and live Saa9vi Shipping webhooks remain **disabled** pending owner/Legal approval.
- `APP_MODE=production` with `ALLOW_DEMO_MODE=false` must be set in production deployments so demo role selection and simulator routes stay blocked (`403 DEMO_MODE_DISABLED`).
