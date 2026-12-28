# PostgreSQL Global Transaction-Lock Performance Report

**Measured at:** `2026-12-28T15:28:22.032Z`  
**Benchmark script:** `npm run bench:pg-lock` (`scripts/bench-pg-lock.ts`)  
**Target database:** Live Cloud SQL PostgreSQL (`asia-southeast1`, `SQL_POOL_MAX=10` default)  
**Dataset:** 20 synthetic `deliveries` rows (all cleaned up in `finally`; zero failures across all runs)  
**Note on network topology:** Run from the AI Studio workspace container to Cloud SQL (`asia-southeast1`). Observed single-query RTT baseline is **~47 ms** (`minMs: 45.91 ms`).

> **Verdict:** The current `pg_advisory_xact_lock` + full-snapshot read/diff design (`src/db/pgRepository.ts`) is **correct for low-volume correctness validation**, but it is **NOT suitable for concurrent production write traffic**. Before production cutover, hot write paths must move to targeted per-aggregate SQL queries/updates.

---

## 1. Measured Results (Live Cloud SQL)

| Concurrency | Strategy | Ops | Failures | Throughput (ops/s) | min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `global_advisory_lock_snapshot_diff` | 5 | 0 | **0.82** | 1206.85 | 1213.70 | 1234.23 | 1234.23 | 1234.23 |
| 1 | `targeted_row_update` | 5 | 0 | **21.11** | 47.08 | 47.22 | 48.02 | 48.02 | 48.02 |
| 5 | `global_advisory_lock_snapshot_diff` | 10 | 0 | **0.84** | 1207.19 | 5907.74 | 6025.82 | 6025.82 | 6025.82 |
| 5 | `targeted_row_update` | 10 | 0 | **88.25** | 46.18 | 49.29 | 57.65 | 57.65 | 57.65 |
| 10 | `global_advisory_lock_snapshot_diff` | 20 | 0 | **0.84** | 1205.00 | 11781.15 | 11992.55 | 12087.53 | 12087.53 |
| 10 | `targeted_row_update` | 20 | 0 | **177.08** | 45.91 | 50.81 | 56.35 | 56.91 | 56.91 |
| 20 | `global_advisory_lock_snapshot_diff` | 40 | 0 | **0.85** | 1303.28 | 23318.22 | 23651.34 | 23869.29 | 23869.29 |
| 20 | `targeted_row_update` | 40 | 0 | **177.71** | 53.85 | 98.66 | 109.91 | 114.79 | 114.79 |

At concurrency 20, `targeted_row_update` delivered **~209× higher throughput** (177.71 vs 0.85 ops/s) and **~215× lower p95 latency** (109.91 ms vs 23,651.34 ms).

---

## 2. Bottleneck Analysis

1. **Global write serialization (`pg_advisory_xact_lock`)**  
   Every write transaction blocks behind a single advisory lock key, capping throughput flat at **~0.82–0.85 ops/s** regardless of concurrency (1, 5, 10, or 20). Queueing latency grows linearly with concurrent writers (`p95 ≈ concurrency × ~1.2 s`).
2. **Sequential full-snapshot loading inside the lock**  
   Inside `withPgTransaction`, `loadDatabaseFromPg` executes sequential `SELECT *` queries across all domain tables on a single transaction client (to avoid `pg@9` concurrent-query deprecation). At ~47 ms RTT per round-trip, ~25 sequential round-trips consume **~1.21 s per write even with only 20 rows**.
3. **Unbounded data growth risk**  
   Because every mutation reads and diffs full tables (including `deliveries`, `tracking_samples`, `audit_records`, `outbox_events`, `command_inbox`), hold time inside the global lock will degrade further as historical records accumulate — independent of network RTT.
4. **Connection pool saturation at concurrency 20 (targeted baseline)**  
   `targeted_row_update` scaled linearly up to concurrency 10 (**177.08 ops/s**, `p50: 50.81 ms`) and plateaued at concurrency 20 (**177.71 ops/s**, `p50: 98.66 ms`) because the default `SQL_POOL_MAX` is `10`. This is healthy, predictable queueing under row-level locks.
5. **Note on co-located Cloud Run latency**  
   When the API runs in the same region (`asia-southeast1`) as Cloud SQL over a private VPC/Unix socket, single-query RTT drops substantially (typically 1–3 ms). That would improve `global_advisory_lock_snapshot_diff` on empty/tiny tables, **but** would not fix linear write queueing, lock contention across pods, or O(N) full-table scan cost.

---

## 3. Recommended Migration Path & Cutover Triggers

Replace `withPgTransaction` incrementally — starting with the highest-frequency write paths — using Drizzle parameterized queries and row-level transactions (`SELECT ... FOR UPDATE` on the specific target aggregate only):

1. **Priority 1 (Rider & live ops hot paths):**
   - `POST /api/deliveries/:id/tracking` (append-only `INSERT` into `tracking_samples` + single-row delivery update)
   - `POST /api/deliveries/:id/pickup`, `/out-for-delivery`, `/attempt-failed`, `/verify-handover`, `/return-evidence` (lock single `deliveries` row + insert attempt/outbox/audit rows)
   - `POST /api/offers/:id/respond` (lock single `driver_offers` + `deliveries` row)
2. **Priority 2 (Integration ingress & dispatch):**
   - `POST /api/integration/v1/deliveries`, `/cancel`, `/handover-verifiers` (idempotency via unique constraint on `command_inbox` + targeted row insert)
   - `requireSignedService` replay protection (`INSERT ... ON CONFLICT DO NOTHING` into `seen_signatures`)
3. **Priority 3 (Admin & low-frequency configuration):**
   - Settings, users, zones, partners, regions (keep optimistic version checks / unique constraints)
   - Reserve `pg_advisory_xact_lock` solely for rare global operations such as backup restore or schema-level seed initialization.

**Operational trigger before production go-live:** Re-run `npm run bench:pg-lock` from the actual staging Cloud Run / VPC region once Priority 1 and 2 repositories are converted and verify `p95 < 250 ms` at target peak concurrency with realistic seeded row counts (e.g., 10,000+ deliveries and 50,000+ tracking samples).
