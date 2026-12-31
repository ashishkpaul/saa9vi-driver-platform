# Saa9vi Driver Platform — Roadmap (Pending Tasks)

**Last updated:** 31 December 2026  
**Repository:** `saa9vi-driver-platform`  
**Governance status:**
- Production cutover: **NOT APPROVED**
- Live Saa9vi Shipping integration: **DISABLED**
- `docs/adr/ADR-001-boundary.md`: **Proposed**
- `docs/api/CONTRACT-PENDING.md`: **Pending Stage 0 freeze**

> **Notice:** This roadmap is a planning and tracking checklist only. It does **not** authorize code changes, contract freeze, database migrations, infrastructure provisioning, deployment, pilot activation, or live Saa9vi Shipping integration. Follow the approval and change-control rules in `AGENT.md` before executing any task.

---

## Immediate Pending Housekeeping (Local Workspace Changes)

- [ ] **Commit & verify local authentication hardening**
  - Push the local `getAppMode()` / `NODE_ENV=production` precedence, `resolveOptions()` clamp, dynamic `shouldCheckFirebaseRevoked()`, log-sanitization, and startup-guard changes (plus the Vite dev-client HMR fix) to the intended GitHub branch.
  - Confirm GitHub Actions CI passes (local test results do not replace CI evidence).
  - Re-verify the built application's production startup guard and Firebase revocation behavior.

---

## P0 — Governance & Contract Freeze (Must Close First)

- [ ] **DP-01 — Ratify `docs/adr/ADR-001-boundary.md`**
  - Align wording with `DEC-107`: Saa9vi Shipping selects the **lane/provider type**; Driver Platform selects the **fleet partner and driver**, with Saa9vi-owned drivers modeled as a Saa9vi-owned fleet partner.
  - Record approving owner, acceptance date, accepted commit SHA, and any superseding ADR/decision references.
  - *Note:* ADR acceptance alone does not enable live integration.

- [ ] **DP-02 — Resolve dispatch & cancellation semantics**
  - Update `DELIVERY_ASSIGNED_V1` in `shared/stateMachine.ts` (lines 54–56) so it no longer maps to `dispatchStatus=ACCEPTED` (`DEC-106`); give `create` explicit durable-receipt response semantics.
  - Reconcile and confirm formal status of Saa9vi's `ADR-017 §8 item 8` cancellation amendment on this side before updating "pending ADR-017" notes in `shared/stateMachine.ts` and `docs/adr/ADR-001-boundary.md`.

- [ ] **DP-03 — Freeze the API contract (`docs/api/CONTRACT-v1.md`)** *(do not create prematurely)*
  - Jointly approve OpenAPI/JSON schemas for `create`, `cancel`, `setHandoverVerifier`, and `read`, including required/optional fields, HTTP statuses (`401`, `409`, `422`), error codes, idempotency retention, and retry semantics.
  - Fold in cross-repo contract alignment (`DEC-107`, `DEC-108`, `DEC-109`):
    - Remove `providerLane` from `CreateDeliveryCommandSchema` (`shared/schemas.ts:26`) and plan the migration/deprecation of `deliveries.provider_lane NOT NULL` (`src/db/schema.ts:147`).
    - Settle `channelId` and `saa9viFulfillmentRef` `min(2)` constraints against single-digit Vendure numeric IDs (prefixed refs vs `min(1)`).
    - Confirm flat `addressLine` (`min(3).max(240)`), `label` (`1–120`), `phone` (`6–24` / E.164), and `accuracyM` (`coordAccuracyM`).
    - Reserve optional, nullable `quoteRef` (no meaning and unused in v1; `DEC-108`).
    - Decide `maxDeliveryAttempts` authority (Saa9vi vs Driver Platform zone setting).
    - Define strict vs versioned unknown-field policy (currently non-strict in `CreateDeliveryCommandSchema`) and add shared cross-repo conformance fixtures.

- [ ] **DP-04 — Freeze request-signing & credential security**
  - Finalize `keyId` header, signature encoding (`hex` vs `base64url`), canonicalization rules, HMAC-SHA256 test vectors, credential scopes, timestamp/replay behavior, and key rotation/revocation protocol.

- [ ] **DP-05 — Freeze the event contract**
  - Approve canonical event envelope, JSON Schemas, canonical event catalogue (including confirming `DELIVERY_CANCEL_REFUSED_V1`), event-to-Saa9vi mapping, signing, ordering, delivery guarantees, deduplication, and quarantine rules.
  - Ensure consumers never infer commercial transitions merely from event names.

---

## P1 — Implementation, Security, Verification & Infrastructure

- [ ] **DP-11a — Close Cloud SQL migration baseline** *(ready for authorized admin action)*
  - Retain passing read-only `npx tsx scripts/migrate.ts --verify-baseline` schema-parity evidence.
  - Have an authorized database admin with `SQL_ADMIN_USER`/`SQL_ADMIN_PASSWORD` baseline `0000_initial_postgres_cutover.sql` and `0001_tracking_samples_idx.sql` in `drizzle.__drizzle_migrations`.
  - Confirm fresh databases still follow the normal forward-migration path (`npm run db:migrate`).

- [ ] **DP-11b — Close Firebase ownership & IAM verification** *(owner action)*
  - Confirm ownership of the configured Firebase project (`buylits-4d100`).
  - Complete interactive browser Google Sign-In and IAM checks without exposing credentials.

- [ ] **DP-06 — Implement & verify approved cancellation semantics** *(blocked by DP-02)*
  - Replace prototype immediate cancel on `QUEUED`/`ASSIGNING` with the approved contract flow covering pre-acceptance cancel, post-acceptance acknowledgement/refusal, pickup boundary, retries, idempotency, races, and audit.

- [ ] **DP-07 — Prove durable command/event processing**
  - Inspect existing PostgreSQL integration ingress, replay cleanup, inbox/outbox, and worker code before editing.
  - Complete test evidence for duplicate commands, same-key/different-payload conflicts, worker restart recovery, bounded retries, event ordering, quarantine/DLQ, reconciliation, and no state regression.
  - Confirm whether offer dispatch remains manual/broadcast or requires automatic dispatch, ranking, and partner `dailyCapacity` checks before multi-partner rollout.

- [ ] **DP-08 — Complete handover-verifier conformance** *(blocked by DP-03/04 approved KDF)*
  - Replace `DEMO_ONLY_PENDING_APPROVED_KDF` with the approved KDF and byte encoding.
  - Test stale/concurrent generations, expiry, single use, constant-time comparison, wrong-attempt lockout, resend without counter reset, and zero plaintext/verifier leakage.

- [ ] **DP-11c — Complete staging performance acceptance**
  - Run realistic **10,000+ delivery / 50,000+ tracking-sample** benchmarks from Cloud Run staging in `asia-southeast1` over private VPC/Unix socket.
  - Validate concurrent offer acceptance, pickup, tracking, and handover with **`p95 < 250 ms`**; tune pool and replica limits from measured evidence. (Existing 100-row cross-region results are not production acceptance.)

- [ ] **DP-11d — Provision production infrastructure** *(requires owner approval)*
  - Provision managed Redis for ephemeral presence, location cache, and short-lived offer coordination only (never durable delivery state).
  - Provision S3/GCS evidence storage with encryption/KMS, access control, signed URLs, and approved lifecycle policy.

- [ ] **DP-11e — Prove application disaster recovery**
  - Run backup/restore drills, verify recovered data integrity, and publish `docs/disaster-recovery.md` with owner-approved RPO/RTO. (Cloud SQL PITR/backup capability alone is not an application restore test.)

- [ ] **DP-11f — Close operations readiness**
  - Publish `docs/operations-runbook.md` defining monitoring, alert destinations/escalation, worker/outbox/DLQ/reconciliation response, incident procedures, restore procedures, and operational ownership.

---

## P2 — Legal & Commercial Policy Gates

- [ ] **DP-09 — Define the return workflow (`ADR-011`)**
  - Obtain `ADR-011` decisions for return authority, stock restoration, and refund handling.
  - Until approved, keep `DELIVERY_RETURNED_V1` strictly evidence-only and verify it cannot cause a Vendure commercial transition.

- [ ] **DP-10 — Approve privacy & retention**
  - Obtain Legal approval for location consent/notice, 15-minute drop masking, proposed 30-day purge, evidence retention, statutory exceptions, deletion verification, and PII-minimized logs/events.
  - Add automated enforcement tests only against the approved policy.

---

## P3 — Controlled Pilot

- [ ] **DP-12 — Approve and prepare the pilot**
  - Close all applicable preceding gates.
  - Obtain Operations, Security, and commercial approval for pilot pincodes, sellers, fleet partner(s), partner selection policy (if more than one partner operates in a pincode), capacity, geocoding/fallback, support ownership, incident runbooks, and failure/return handling.
  - Keep `liveSaa9viIntegrationEnabled` disabled until explicit owner cutover approval.

---

## Recommended Execution Order

1. Local auth-hardening commit, push, CI verification, and built-app checks
2. **DP-01** & **DP-02** — boundary and state/cancellation governance
3. **DP-03**, **DP-04**, & **DP-05** — jointly freeze API, signing, and event contracts
4. **DP-11a** & **DP-11b** — migration baseline and Firebase owner checks (in parallel where authorized)
5. **DP-06**, **DP-07**, & **DP-08** — implement/verify against accepted contracts
6. **DP-11c**–**DP-11f** — staging performance, production infrastructure, DR, and operations readiness
7. **DP-09** & **DP-10** — return and privacy/legal policy gates
8. **DP-12** — controlled pilot approval and activation

---

## Explicitly Out of Scope

- **Fees, commissions, rider payouts, and partner settlements** (no money movement in this platform; requires `ADR-018` and separate Finance/Legal approval).
- **Live checkout delivery quotes in v1** (`quoteRef` is reserved and unused per `DEC-108`).
- **National, inter-city, and international courier integrations** (owned by Saa9vi Shipping).
- **Vendure database/API access, buyer JWTs, buyer-facing notifications, and commercial Fulfillment transitions** (prohibited by the three-system boundary).

---

## Authoritative Sources

- `AGENT.md` — open backlog (`DP-01`–`DP-12`) and change-control rules
- `docs/adr/ADR-001-boundary.md` — independent facts-only boundary ADR (`Proposed`)
- `docs/api/CONTRACT-PENDING.md` — pending Stage 0 integration contract
- `docs/production-readiness-gates.md` — cutover gate status and verified Cloud SQL schema state
- `edu-commerce` PR #124 (`docs/implementation/DISPATCH-DRIVER-CONTRACT-ALIGNMENT.md`, `DEC-107`–`DEC-109`) — cross-repo alignment decisions
