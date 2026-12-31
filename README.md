# Saa9vi Driver Platform

Independent local-delivery operations platform built as a **modular monolith** with separately runnable API (`server.ts`) and background worker (`worker.ts`) processes, aligned to `AGENT.md`, `public/assets/aistudio/SAA9VI-DRIVER-PLATFORM-ARCHITECTURE_05b1f70b.md`, and `public/assets/aistudio/AGENTS-driver-platform_83dff3b0.md`.

> **Ownership Boundary:** No Vendure database or Admin API connection, no buyer JWTs, no buyer notifications, no payments/fees/payouts, and live Saa9vi Shipping integration remains **disabled** pending Stage 0 contract freeze and `ADR-001` / `ADR-017` / `ADR-011` sign-off.

## Current Architecture

- **UI:** React 19, TypeScript, Vite, Tailwind CSS v4, `lucide-react`.
- **API & Worker:** Express 4 + TypeScript (`tsx`) running modular domain services under `server/modules/*`.
- **Durable Persistence:** **Cloud SQL PostgreSQL** (`pg` + **Drizzle ORM**) with 24 normalized tables and two versioned migrations (`drizzle/0000_initial_postgres_cutover.sql`, `drizzle/0001_tracking_samples_idx.sql`). High-frequency operational paths (`src/db/pgOperationalRepository.ts`) and signed integration ingress (`src/db/pgIntegrationRepository.ts`) use targeted row-level transactions (`FOR UPDATE` / `FOR SHARE`) with atomic `seen_signatures` replay protection (`ON CONFLICT DO NOTHING`) and zero global advisory locks. The background worker (`worker.ts` / `src/db/pgWorker.ts`) uses `FOR UPDATE SKIP LOCKED` for outbox claiming and executes scheduled replay-signature pruning (`pgPruneExpiredSignatures()`) on every cycle (default 15 s) with isolated failure reporting. Legacy global advisory locking (`withPgTransaction` / `runPgRead`) remains only on low-frequency admin/configuration CRUD and backup/restore paths.
- **Authentication & Sessions:** Firebase Authentication (Google sign-in verified via Firebase Admin SDK with revocation checks and explicit `projectId` match) separated from PostgreSQL authorization (`platform_users`) and durable SHA-256 hashed sessions (`auth_sessions`). Uninvited Google users are registered as `PENDING_APPROVAL` (`active: false`) with zero privileges.
- **Ephemeral Presence & Evidence Blobs:** Presence uses an in-memory map (future Redis boundary; never a durable ledger). Evidence stores metadata + SHA-256 hashes (future S3 boundary).
- **Isolated Unit-Test Mode:** Passing an explicit `LocalDurableStore` instance in tests keeps fast isolated unit tests working without live credentials.

## Commands

```bash
npm ci                                                     # Reproducible install from package-lock.json
npm run dev                                                # Starts Express API + Vite frontend on http://localhost:3000
npm run worker                                             # Starts standalone background worker (PostgreSQL or local demo)
npm run db:generate                                        # Generates versioned Drizzle SQL migrations in drizzle/
npm run db:migrate:status                                  # Checks drizzle.__drizzle_migrations & SHA-256 drift
npx tsx scripts/migrate.ts --verify-baseline               # Read-only parity check (tables, columns, indexes, hashes)
npm run db:migrate:baseline                                # Verifies schema parity, then baselines untracked schema (admin role)
npm run db:migrate                                         # Applies pending migrations forward-only (admin role)
npm run auth:verify-firebase                               # Verifies Firebase config, Google certs & Admin SDK
npm run bench:pg-lock                                      # Benchmarks legacy global lock vs targeted tracking vs row-level UPDATE
npm run db:import-json -- --file=<path>                    # Dry-run JSON validation & collision check (no writes)
npm run db:import-json -- --file=<path> --apply            # Transactional non-overwriting import with audit log
npm test                                                   # Runs unit + PostgreSQL integration tests
npm run lint                                               # TypeScript check (tsc --noEmit)
npm run build                                              # Builds production frontend bundle
```

## Health & Readiness

- `GET /api/health` — liveness, runtime mode (`POSTGRES` / `LOCAL_STORE`), demo flag, correlation ID.
- `GET /api/ready` — live PostgreSQL ping, latency, fail-closed versioned migration state (`UP_TO_DATE`, `UNTRACKED_EXISTING_SCHEMA`, `PENDING_MIGRATIONS`, `DRIFT_DETECTED`, `UNKNOWN`), pool counters, non-secret `firebaseConfig` check, and durable `worker_heartbeats` status (returns `503` if PostgreSQL is unreachable, missing tables, `DRIFT_DETECTED`, or tracked `UNKNOWN`).

## Documentation

- `roadmap.md` — pending task list (`DP-01`–`DP-12`) and recommended closure order.
- `AGENT.md` — working instructions, ownership boundaries, and change-control rules.
- `docs/production-readiness-gates.md` — current production cutover gate closure status (**NOT APPROVED**; live integration **DISABLED**).
- `docs/postgres-cutover-runbook.md` — environment variable reference, controlled migrations, JSON import, auth/session lifecycle, worker recovery, rollback, and remaining blockers.
- `docs/postgres-performance-report.md` — live Cloud SQL benchmark comparing legacy global advisory locking against targeted row-level operational transactions.
- `docs/settings-governance.md` — per-setting enforcement status.
- `docs/adr/ADR-001-boundary.md` — facts-only boundary ADR (`Proposed`).
- `docs/api/CONTRACT-PENDING.md` — pending Saa9vi Shipping contract details (HMAC key identifier, signature encoding, canonicalization, rotation, approved KDF).
