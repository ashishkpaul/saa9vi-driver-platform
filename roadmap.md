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

- [ ] **Commit & verify fail-closed integration endpoint gate (implemented locally)**
  - `server/app.ts` now enforces `requireIntegrationEnabled` before `requireSignedService` on all four `/api/integration/v1/*` routes, returning `503 LIVE_INTEGRATION_DISABLED` with zero delivery, inbox, audit, outbox, or replay-table writes.
  - `allowIntegrationEndpointsForTests` is test-only, never controlled by env vars, and clamped to `false` in production.
  - Confirm GitHub Actions CI passes after committing.

- [ ] **Commit & verify cancellation idempotency fix (implemented locally)**
  - `pgExecuteCancelCommand` (`src/db/pgIntegrationRepository.ts`) and `executeCancelCommand` (`server/modules/delivery/service.ts`) now check `requestHashSha256` before mutation, return `409 IDEMPOTENCY_CONFLICT` without overwriting the original hash on mismatch, and replay matching retries (`idempotentReplay: true`) without emitting duplicate `DELIVERY_CANCELLED_V1` or `DELIVERY_CANCEL_REFUSED_V1` outbox events.
  - Confirm GitHub Actions CI passes after committing.

- [ ] **Repository hygiene**
  - `README.md` doc references updated to actual repository paths (`AGENT.md`, `public/assets/aistudio/...`, `roadmap.md`) — commit and verify.
  - Enable GitHub branch protection on `main` (require pull request review and passing CI before merging).

---

## P0 — Governance & Contract Freeze (Must Close First)

- [ ] **DP-01 — Ratify `docs/adr/ADR-001-boundary.md`**
  - Align wording with `DEC-107`: Saa9vi Shipping selects the **lane/provider type**; Driver Platform selects the **fleet partner and driver**, with Saa9vi-owned drivers modeled as a Saa9vi-owned fleet partner.
  - Record approving owner, acceptance date, accepted commit SHA, and any superseding ADR/decision references.
  - *Note:* ADR acceptance alone does not enable live integration.

- [ ] **DP-02 — Resolve dispatch & cancellation semantics**
  - Update `DELIVERY_ASSIGNED_V1` in `shared/stateMachine.ts` (lines 54–56) so it no longer maps to `dispatchStatus=ACCEPTED` (`DEC-106`, `DEC-111`); document durable-receipt create response semantics (`202` new, `200` replay).
  - Reconcile and confirm formal status of Saa9vi's `ADR-017 §8 item 8` cancellation amendment on this side before updating "pending ADR-017" notes in `shared/stateMachine.ts` and `docs/adr/ADR-001-boundary.md`.

- [ ] **DP-03 — Freeze the API contract (`docs/api/CONTRACT-v1.md`)** *(do not create prematurely)*
  - Jointly approve OpenAPI/JSON schemas for `create`, `cancel`, `setHandoverVerifier`, and `read`, including required/optional fields, HTTP statuses (`401`, `409`, `422`), error codes, idempotency retention, and retry semantics.
  - **Recorded cross-repo direction (`DEC-107`–`DEC-112`, docs only in `edu-commerce` PR #124 `cf3bd37`):**
    - **`DEC-107`:** Saa9vi picks the lane; Driver Platform picks partner and driver; Saa9vi-owned drivers are a Saa9vi-owned fleet partner; `providerLane` leaves the cross-repo contract.
    - **`DEC-108`:** Live checkout quote out of v1; optional nullable `quoteRef` reserved and unused.
    - **`DEC-109`:** Driver Platform wire names adopted (`schemaVersion`, `saa9viFulfillmentRef`, flat `addressLine`, `location {lat, lng}`).
    - **`DEC-110` (limits & formats):** `maxDeliveryAttempts` is `min(request, zone)`; IDs cross as prefixed opaque strings (`ful_`, `ch_`); `addressLines[]` joined with `", "` and rejected over `240` chars (never truncated); `phone` must be E.164; `accuracyM` stays optional.
    - **`DEC-111` (strictness & semantics):** v1 rejects unknown fields with `quoteRef` explicitly declared; `create` response means durably accepted (`202` new, `200` replay); `DELIVERY_ASSIGNED_V1` is evidence only; `DELIVERY_CANCEL_REFUSED_V1` fires once per refused cancel; reused idempotency key with a different payload returns `409 IDEMPOTENCY_CONFLICT` on every mutating command.
    - **`DEC-112` (allowlist):** Saa9vi's commercial zone config is authoritative; Driver Platform operational zone is defense in depth; Operations follows one checklist whenever a zone or pincode changes.
  - **Still undecided / to implement in `saa9vi-driver-platform`:**
    - Domestic 10-digit Indian phone normalization rule to E.164 (default `+91` candidate not yet formally recorded).
    - `providerLane` schema/column migration approach (`shared/schemas.ts:26`, `src/db/schema.ts:147`).
    - Enforce `z.strict()` on `CreateDeliveryCommandSchema` (currently strips unknown fields silently), add reserved nullable `quoteRef`, and enforce `min(request, zone)` for `maxDeliveryAttempts`.
    - Add shared cross-repo conformance fixtures.

- [ ] **DP-04 — Freeze request-signing & credential security**
  - Finalize `keyId` header, signature encoding (`hex` vs `base64url`), canonicalization rules, HMAC-SHA256 test vectors, credential scopes, timestamp/replay behavior, and key rotation/revocation protocol.

- [ ] **DP-05 — Freeze the event contract**
  - Approve canonical event envelope, JSON Schemas, canonical event catalogue (confirming `DELIVERY_CANCEL_REFUSED_V1` fires once per refused cancel per `DEC-111`), event-to-Saa9vi mapping, signing, ordering, delivery guarantees, deduplication, and quarantine rules.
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
  - Complete test evidence for duplicate commands, same-key/different-payload conflicts (including `setHandoverVerifier` consistency alongside `create` and `cancel`), worker restart recovery, bounded retries, event ordering, quarantine/DLQ, reconciliation, and no state regression.
  - Replace simulated outbox delivery (`deliverEventToFakeSaa9viShipping` in `src/db/pgWorker.ts`) **only after** contract freeze and owner approval; until then, `PUBLISHED` does not prove receipt by Saa9vi Shipping.
  - Keep current broadcast offer dispatch explicitly classified as prototype behavior until multi-partner selection, ranking, and partner `dailyCapacity` policy are approved and implemented.

- [ ] **DP-08 — Complete handover-verifier conformance** *(blocked by DP-03/04 approved KDF)*
  - Replace `DEMO_ONLY_PENDING_APPROVED_KDF` with the approved KDF and byte encoding.
  - Test stale/concurrent generations, expiry, single use, constant-time comparison, wrong-attempt lockout, resend without counter reset, and zero plaintext/verifier leakage.

- [ ] **DP-11c — Complete staging performance acceptance**
  - Run realistic **10,000+ delivery / 50,000+ tracking-sample** benchmarks from Cloud Run staging in `asia-southeast1` over private VPC/Unix socket.
  - Validate concurrent offer acceptance, pickup, tracking, and handover with **`p95 < 250 ms`**; tune pool and replica limits from measured evidence. (Existing 100-row cross-region results are not production acceptance.)

- [ ] **DP-11d — Provision production infrastructure & shared presence** *(requires owner approval)*
  - Provision managed Redis for shared ephemeral presence, heartbeat TTL, location cache, and short-lived offer coordination only (never durable delivery state).
  - Replace process-local in-memory presence checks (`src/db/pgOperationalRepository.ts`, `server/modules/delivery/service.ts`) so **unknown presence does not silently count as available** and `BUSY` availability is explicitly handled.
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
- `edu-commerce` PR #124 (`cf3bd37`, `docs/implementation/DISPATCH-DRIVER-CONTRACT-ALIGNMENT.md`, `DEC-107`–`DEC-112`) — cross-repo alignment decisions (docs only)
