# Saa9vi Driver Platform — Roadmap (Pending Tasks)

**Last updated:** 1 January 2027  
**Repository:** `saa9vi-driver-platform`  
**Governance status:**
- Production cutover: **NOT APPROVED**
- Live Saa9vi Shipping integration: **DISABLED**
- `docs/adr/ADR-001-boundary.md`: **Accepted (2 January 2027, owner `ashishkpaul`)**
- `docs/api/CONTRACT-PENDING.md`: **Active (pending freeze)** · Candidate draft: `docs/api/CONTRACT-v1-CANDIDATE.md`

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

## Finalized 5-PR Split Sequence (Approved Direction)

1. **[x] PR 1 — Docs (done, commit `4bdaecb` on `main`; branch protection still pending):** `docs/api/CONTRACT-v1-CANDIDATE.md` (draft, **not frozen**), `docs/api/CONTRACT-PENDING.md` cross-link, `docs/adr/ADR-001-boundary.md` wording aligned to `DEC-107` / `DEC-113` / `ADR-017 §8 item 8` (remains **`Proposed`** for owner ratification), and `roadmap.md`. Follow-up PR 1 review refinements (key custody & plaintext wording, exact-body retry & one-shot cancel, excluded legacy fields, `saa9viZoneId` = `saa9viDispatchZoneRef`, route path verification note) folded in alongside PR 2.
2. **[x] PR 2 — Schema, state-machine text, and `setHandoverVerifier` replay (implemented locally; awaiting PR/branch review):** `shared/stateMachine.ts` (`DELIVERY_ASSIGNED_V1` evidence-only, `DELIVERY_CANCEL_REFUSED_V1` canonical baseline); `shared/schemas.ts` (remove `providerLane` from `CreateDeliveryCommandSchema`, `.strict()` on `CreateDeliveryCommandSchema` + `CancelDeliveryCommandSchema` + `SetHandoverVerifierCommandSchema` + `ContactRefSchema` + `GeoPointSchema`, optional `maxDeliveryAttempts`, optional nullable `quoteRef`, E.164 regex only on `ContactRefSchema.phone`); `min(request, zone)` enforcement; post-30-day permanent-unique `409 IDEMPOTENCY_CONFLICT` guard on `create`; `setHandoverVerifier` `200` replay / `409 IDEMPOTENCY_CONFLICT` / `409 STALE_VERIFIER_GENERATION`; temporary internal `'LOCAL_FLEET_PARTNER'` default for `NOT NULL` DB column until PR 4; `docs/api/fixtures/`; updated tests (keeping `503 LIVE_INTEGRATION_DISABLED` enforced).
3. **[x] PR 3 — Handover verifier (implemented locally, 2 Jan 2027):** Implemented `Option A` 32-byte pepper, `0x1F` domain-separated HMAC-SHA256 layout, `algorithmLabel` `hmac-sha256-pepper-v1` (max 2 live versions, 90-day rotation), strict lowercase 32-char `saltHex` / 64-char `verifierHex`, conformance/lockout/expiry tests, and replaced `DEMO_ONLY_PENDING_APPROVED_KDF` across `shared/schemas.ts`, `shared/types.ts`, server modules, seed, fake adapter, and `docs/api/fixtures/set-handover-verifier.request.json`. *(Legal sign-off still pending on 30-day verifier purge under `DP-10`.)*
4. **[x] PR 4 — `providerLane` data migration (`c7be830` + partner-required follow-up; admin apply of `0002` pending on shared DBs under `DP-11a`):** Forward Drizzle migration `drizzle/0002_nullable_provider_lane.sql` + journal entry making `deliveries.provider_lane` nullable/deprecated; nullable/optional `Delivery.providerLane` and `SnapshotDeliverySchema.providerLane`; `LOCAL_HUB` special case removed and offer eligibility now requires every driver to belong to an `APPROVED` fleet partner covering the delivery zone per `DEC-107` (partner-less drivers excluded). Pre-`0002` Postgres write fallback (`'LOCAL_FLEET_PARTNER'`) stays in `pgIntegrationRepository.ts`, `pgRepository.ts`, and `import-json-to-pg.ts` until an authorized DB admin applies `0002` after `DP-11a`.
5. **[x] PR 5 — Section D automated dispatch (implemented locally; awaiting PR/branch review; managed Redis gated on `DP-11d`):** Shared `server/modules/dispatch/policy.ts` (`PresenceStore` interface, fail-closed unknown-presence & `BUSY` exclusion, partner `dailyCapacity` accounting, deterministic capacity-ratio/heartbeat ranking, clamped offer expiry); opt-in `autoDispatch` wave dispatch + offer-expiry reassignment + `ESCALATED_TO_OPS` audit wired across both `server/modules/worker/processor.ts` and `src/db/pgWorker.ts` (`autoDispatch` defaults `false` so supervised pilot mode remains safe); unit + PostgreSQL integration tests.

---

## P0 — Governance & Contract Freeze (Must Close First)

- [x] **DP-01 — Ratify `docs/adr/ADR-001-boundary.md`** *(accepted by owner `ashishkpaul`, 2 Jan 2027)*
  - Wording aligned in PR 1 with `DEC-107` (lane vs. partner; Saa9vi-owned fleet partner) and `DEC-113` (direct single-leg workflow in v1).
  - Approving owner and date recorded; record accepted commit SHA once pushed to GitHub `main`.
  - *Note:* ADR acceptance alone does not enable live integration (`503 LIVE_INTEGRATION_DISABLED` stays enforced).

- [ ] **DP-02 — Resolve dispatch & cancellation semantics**
  - Update `DELIVERY_ASSIGNED_V1` in `shared/stateMachine.ts` (lines 54–56) in PR 2 so it no longer maps to `dispatchStatus=ACCEPTED` (`DEC-106`, `DEC-111`); document durable-receipt create response semantics (`202` new, `200` replay).
  - Confirm formal alignment with `edu-commerce`'s accepted `ADR-017 §8 item 8` cancellation direction on this side.

- [ ] **DP-03 — Freeze the API contract (`docs/api/CONTRACT-v1.md`)** *(promote from `CONTRACT-v1-CANDIDATE.md` only after freeze gates close)*
  - **Accepted cross-repo decisions (`DEC-107`–`DEC-114`, `edu-commerce` PR #124, PR #125, and PR #126 merged):**
    - **`DEC-107`:** Saa9vi picks the lane; Driver Platform picks partner and driver; Saa9vi-owned drivers are a Saa9vi-owned fleet partner; `providerLane` leaves the cross-repo contract.
    - **`DEC-108`:** Live checkout quote out of v1; optional nullable `quoteRef` reserved and unused.
    - **`DEC-109`:** Driver Platform wire names adopted (`schemaVersion`, `saa9viFulfillmentRef`, flat `addressLine`, `location {lat, lng}`).
    - **`DEC-110` (limits & formats):** `maxDeliveryAttempts` is `min(request, zone)` (schema cap `1`–`5`, aligned with `CONTRACT-v1-CANDIDATE.md`); IDs cross as prefixed opaque strings (`ful_`, `ch_`); `addressLines[]` joined with `", "` and rejected over `240` chars (never truncated); `phone` must be E.164 (Driver Platform validates E.164 only); `accuracyM` stays optional.
    - **`DEC-111` (strictness & semantics):** v1 rejects unknown fields (top-level & nested) with `quoteRef` explicitly declared; `create` response means durably accepted (`202` new, `200` replay); `DELIVERY_ASSIGNED_V1` is evidence only; `DELIVERY_CANCEL_REFUSED_V1` fires once per refused cancel; reused idempotency key with a different payload returns `409 IDEMPOTENCY_CONFLICT` on `create`, `cancel`, and `setHandoverVerifier` (with `200` replay on identical `(deliveryId, verifierGeneration)`).
    - **`DEC-112` (allowlist):** Saa9vi's commercial zone config is authoritative; Driver Platform operational zone is defense in depth; Operations checklist recorded in `docs/api/CONTRACT-v1-CANDIDATE.md` §8.
    - **`DEC-113` (accepted via merged PR #125):** Direct single-leg local delivery is the only v1 workflow; two-leg hub and courier shipping are separate gated designs; automated dispatch is a milestone before scaling past one supervised partner.
    - **`DEC-114` (accepted via merged PR #126; confirmed for pilot v1 in PR #129):** Saa9vi converts bare 10-digit Indian mobiles (`^[6-9]\d{9}$`) to `+91...` before sending and passes valid E.164 unchanged; leading-`0` and bare `91`-prefix forms stay **refused for pilot v1** with `PAYLOAD_INVALID` (revisit only if pilot traffic hits them). Driver Platform validates E.164 only.
  - **Still open before freezing `CONTRACT-v1.md`:**
    - Pilot #1 OTP ownership confirmed (2 Jan 2027): Saa9vi-owned OTP (`ADR-017 §8.1`) via Saa9vi Rider PWA. *(Rate card/SLA/distance/cancel cutoff still open for any external fleet partner.)*
    - Security defaults signed off (`DEC-117`, `edu-commerce` PR `#133`, `93eb454`; owner acting as Security reviewer, no external audit) and **implemented locally on Driver Platform (2 Jan 2027):** 5-segment string, `X-Key-Id`, `X-Signature: v1=<64 lowercase hex>`, dual-key rotation, C2b/Python vectors, Option A pepper, `0x1F` layout, `hmac-sha256-pepper-v1` (PR 3), TLS-only unsigned synchronous responses, locked `create` `202`/`200` JSON shape (`CreateDeliveryResponseSchema`), and Saa9vi retry count synced to `6` (`[30, 120, 600, 1800, 7200]` s). **Still open:** inbound event env var names, signed-push transport, and Legal 30-day purge sign-off.
    - Operations staffing sign-off for `SUPERVISED_SINGLE_PARTNER` mode vs. waiting for PR 5 automated dispatch.

- [ ] **DP-04 — Freeze request-signing & credential security** *(`DEC-117` and TLS-only unsigned synchronous response decision complete locally; OpenAPI freeze still open)*
  - `DEC-117` 5-segment string, `X-Key-Id`, `X-Signature: v1=<64 lowercase hex>`, `X-Timestamp` (10-digit, `±300 s`), dual-key rotation, shared C2b/Python test vectors, and unsigned-over-TLS synchronous response decision complete locally. **Still open:** inbound event env var names, signed-push transport, and OpenAPI freeze.

- [ ] **DP-05 — Freeze the event contract**
  - Approve canonical event envelope, JSON Schemas, canonical event catalogue (confirming `DELIVERY_CANCEL_REFUSED_V1` fires once per refused cancel per `DEC-111`), event-to-Saa9vi mapping, signing, ordering, delivery guarantees, deduplication, and quarantine rules.
  - Ensure consumers never infer commercial transitions merely from event names.

---

## P1 — Implementation, Security, Verification & Infrastructure

- [ ] **DP-11a — Close Cloud SQL migration baseline** *(ready for authorized admin action)*
  - Retain passing read-only `npx tsx scripts/migrate.ts --verify-baseline` schema-parity evidence.
  - Have an authorized database admin with `SQL_ADMIN_USER`/`SQL_ADMIN_PASSWORD` baseline `0000_initial_postgres_cutover.sql` and `0001_tracking_samples_idx.sql` in `drizzle.__drizzle_migrations`, then apply `0002_nullable_provider_lane.sql` to shared/live Cloud SQL.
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

- [x] **DP-08 — Complete handover-verifier conformance** *(PR 3 implemented locally, 2 Jan 2027)*
  - Replaced `DEMO_ONLY_PENDING_APPROVED_KDF` with `hmac-sha256-pepper-v1` (Option A 32-byte pepper, `0x1F` domain-separated HMAC-SHA256 layout, max 2 live versions, strict lowercase 32-char `saltHex` / 64-char `verifierHex`).
  - Unit & conformance tests verify exact byte layout, rotation version cap, legacy label rejection, stale/concurrent generations, expiry, single use, constant-time comparison, wrong-attempt lockout, resend without counter reset, and zero plaintext/verifier leakage. *(Legal sign-off on 30-day purge remains open under `DP-10`.)*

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
  - **`DEC-116` (`edu-commerce` PR `#131`, merged `2fe2a00`):** `ADR-011 §8` return workflow accepted as written (no auto-cancel/refund on `DELIVERY_RETURNED_V1`, seller receipt/condition check, explicit restock instead of blind `Shipped → Cancelled` auto-restock, seller Razorpay `createRefund`). Nothing is built yet; delivery-fee bearer (`ADR-018`), refund SLA, and disputes remain open.
  - Until implemented and closed, keep `DELIVERY_RETURNED_V1` strictly evidence-only and verify it cannot cause a Vendure commercial transition.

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
- `docs/adr/ADR-001-boundary.md` — independent facts-only boundary ADR (`Accepted`, 2 Jan 2027)
- `docs/api/CONTRACT-v1-CANDIDATE.md` — Stage 0 candidate draft (NOT frozen)
- `docs/api/CONTRACT-PENDING.md` — active pending integration contract status
- `docs/production-readiness-gates.md` — cutover gate status and verified Cloud SQL schema state
- `edu-commerce` PR #124 (merged, `DEC-107`–`DEC-112`), PR #125 (merged, `DEC-113`), PR #126 (merged, `DEC-114`), PR #128 (merged, hygiene), PR #129 (merged, zone/enrolment API plan + Security review note + `DEC-114` pilot v1 confirmation), PR #130 (merged, operator/seller zone & enrolment API, `DEC-115`), PR #131 (merged `2fe2a00`, post-merge docs alignment + `DEC-116`: `ADR-011 §8` return workflow accepted, full-quantity v1 review rule, `ManageSellerDispatch` kept off base role until pilot, `dispatchRequestId` = `dr_<uuid>`), PR #132 (merged, basic GitHub Actions CI `.github/workflows/ci.yml` + `.nvmrc` `22` running typecheck, default tests, and `build:server`; PostgreSQL/e2e skip in CI; branch protection on `edu-commerce` `main` requires `Typecheck, default tests, build:server`), and PR #133 (merged, `93eb454`, `DEC-117` owner Security sign-off: 5-segment signing, `v1=` prefix, separate keys, PG replay store, Option A pepper, `0x1F` layout, `hmac-sha256-pepper-v1`; no external audit, no code authorized) — cross-repo alignment decisions.
