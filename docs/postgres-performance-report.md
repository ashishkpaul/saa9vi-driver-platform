# PostgreSQL Operational Repository & Lock Performance Report

**Latest measurement:** `2026-12-29T13:32:46.275Z`  
**Benchmark script:** `npm run bench:pg-lock -- --rows=100` (`scripts/bench-pg-lock.ts`)  
**Target database:** Live Cloud SQL PostgreSQL (`asia-southeast1`, `SQL_POOL_MAX=10` default)  
**Dataset:** 100 synthetic `deliveries` rows (all `tracking_samples` and synthetic rows cleaned up in `finally`; zero failures across all runs)  
**Network topology caveat:** Measured from the AI Studio workspace container to Cloud SQL (`asia-southeast1`). Observed single-query RTT is **~48 ms** (`minMs: 46.61 ms`). In-region Cloud Run ↔ Cloud SQL private VPC/Unix-socket RTT is typically ~1–3 ms.

> **Status:** Live delivery, offer, pickup, out-for-delivery, failed-attempt, handover verification, return-evidence, cancel-decision, admin override, evidence, tracking, presence, and `requireAuth` security-settings paths now use targeted row-level PostgreSQL transactions (`src/db/pgOperationalRepository.ts`) with **zero** global `pg_advisory_xact_lock` and **zero** full-table snapshot loading. **Production cutover is still NOT approved** pending admin migration baselining, manual Firebase verification, staging VPC benchmarks at 10k+ rows, and remaining governance gates.

---

## 1. Latest Measured Results — 100 Deliveries (Live Cloud SQL)

| Concurrency | Strategy | Ops | Failures | Throughput (ops/s) | min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `global_advisory_lock_snapshot_diff` | 5 | 0 | **0.79** | 1250.72 | 1259.97 | 1308.89 | 1308.89 | 1308.89 |
| 1 | `targeted_pg_operational_tracking` | 5 | 0 | **4.19** | 234.79 | 237.14 | 247.52 | 247.52 | 247.52 |
| 1 | `targeted_row_update` | 5 | 0 | **20.46** | 48.11 | 48.63 | 50.56 | 50.56 | 50.56 |
| 5 | `global_advisory_lock_snapshot_diff` | 10 | 0 | **0.82** | 1261.23 | 6045.55 | 6136.89 | 6136.89 | 6136.89 |
| 5 | `targeted_pg_operational_tracking` | 10 | 0 | **19.72** | 234.82 | 237.78 | 254.42 | 254.42 | 254.42 |
| 5 | `targeted_row_update` | 10 | 0 | **96.08** | 48.01 | 50.02 | 52.72 | 52.72 | 52.72 |
| 10 | `global_advisory_lock_snapshot_diff` | 20 | 0 | **0.83** | 1244.09 | 11842.74 | 12042.34 | 12125.09 | 12125.09 |
| 10 | `targeted_pg_operational_tracking` | 20 | 0 | **39.19** | 230.92 | 234.43 | 258.19 | 258.97 | 258.97 |
| 10 | `targeted_row_update` | 20 | 0 | **186.50** | 46.61 | 50.72 | 55.47 | 56.05 | 56.05 |
| 20 | `global_advisory_lock_snapshot_diff` | 40 | 0 | **0.85** | 1259.90 | 23341.93 | 23441.84 | 23569.09 | 23569.09 |
| 20 | `targeted_pg_operational_tracking` | 40 | 0 | **38.86** | 232.36 | 469.59 | 512.42 | 515.93 | 515.93 |
| 20 | `targeted_row_update` | 40 | 0 | **173.49** | 50.91 | 94.85 | 120.57 | 121.30 | 121.30 |

### Key Comparison (Concurrency 20)
- `targeted_pg_operational_tracking` (real `pgUpdateTrackingLocation` transaction: `BEGIN`, `SELECT ... FOR SHARE`, latest-sample check, `INSERT`, `COMMIT`) achieved **45.7× higher throughput** (`38.86` vs `0.85` ops/s) and **45.7× lower p95 latency** (`512.42 ms` vs `23,441.84 ms`) than the legacy global advisory-lock snapshot design.
- Linear scaling up to `SQL_POOL_MAX=10` (`4.19 → 19.72 → 39.19 ops/s`), followed by bounded queueing at concurrency 20 (`p50: 469.59 ms`) — proving zero cross-delivery lock contention.
- Single-RTT `targeted_row_update` baseline (`173.49 ops/s`, `p95: 120.57 ms`) shows remaining latency in `targeted_pg_operational_tracking` is purely the 5 sequential round-trips across the ~48 ms cross-region link (`5 × 47 ms ≈ 235 ms`), not lock waiting.

---

## 2. Historical Baseline — 20 Deliveries (`2026-12-28`)

| Concurrency | Strategy | Throughput (ops/s) | p95 (ms) |
| ---: | --- | ---: | ---: |
| 1 | `global_advisory_lock_snapshot_diff` | 0.82 | 1234.23 |
| 1 | `targeted_row_update` | 21.11 | 48.02 |
| 10 | `global_advisory_lock_snapshot_diff` | 0.84 | 11992.55 |
| 10 | `targeted_row_update` | 177.08 | 56.35 |
| 20 | `global_advisory_lock_snapshot_diff` | 0.85 | 23651.34 |
| 20 | `targeted_row_update` | 177.71 | 109.91 |

---

## 3. What Was Refactored & Remaining Paths

### Refactored to targeted row-level SQL (`src/db/pgOperationalRepository.ts`)
- `requireAuth` & `POST /api/auth/firebase-signin` → `pgGetGlobalSettings()` (single-row read of `platform_settings` instead of 22-table snapshot on every request)
- `GET /api/deliveries/:deliveryId` → `pgGetDeliveryById()`
- `POST /api/presence` → `pgUpdateDriverPresence()`
- `POST /api/deliveries/:deliveryId/dispatch-offers` → `pgDispatchOffersForDelivery()` (`FOR UPDATE` on target delivery)
- `POST /api/offers/:offerId/respond` → `pgRespondToOffer()` (deadlock-free lock order: delivery `FOR UPDATE` → offer `FOR UPDATE`)
- `POST /api/deliveries/:deliveryId/pickup` → `pgConfirmPickup()`
- `POST /api/deliveries/:deliveryId/out-for-delivery` → `pgMarkOutForDelivery()`
- `POST /api/deliveries/:deliveryId/attempt-failed` → `pgRecordFailedAttempt()`
- `POST /api/deliveries/:deliveryId/verify-handover` → `pgVerifyHandover()` (commits wrong-code attempt count & 15-min lockout before throwing)
- `POST /api/deliveries/:deliveryId/return-evidence` → `pgRecordReturnEvidence()`
- `POST /api/deliveries/:deliveryId/cancel-decision` → `pgResolveCancelRequest()`
- `POST /api/deliveries/:deliveryId/override` → `pgApplyAdminOverride()`
- `POST /api/deliveries/:deliveryId/evidence` → `pgSubmitEvidenceMetadata()`
- `POST /api/deliveries/:deliveryId/tracking` → `pgUpdateTrackingLocation()` (`FOR SHARE` + indexed latest sample check)

### Still using `withPgTransaction` (lower-frequency paths)
- Signed integration ingress endpoints (`/api/integration/v1/*`, replay check `seen_signatures`) — convert next before live Saa9vi Shipping traffic is enabled.
- Admin CRUD (users, regions, zones, partners, settings, backups) — low-frequency; backup restore may intentionally retain global lock semantics.
- Note: consider adding an index `(delivery_id, recorded_at DESC)` on `tracking_samples` via a future versioned Drizzle migration before testing at 50k+ tracking samples.

## 4. Required Staging Validation Before Production Go-Live
1. Re-run `npm run bench:pg-lock -- --rows=500` (and extend with realistic 10,000+ deliveries / 50,000+ tracking samples) from the **actual Cloud Run staging service** in `asia-southeast1` over private VPC / Unix socket.
2. Verify `p95 < 250 ms` across concurrent offer acceptance, pickup, tracking, and handover verification under target peak RPS.
3. Tune `SQL_POOL_MAX` and Cloud SQL connection limits per pod replica count.
