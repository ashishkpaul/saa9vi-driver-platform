# AGENT.md — Saa9vi Driver Platform

**Purpose:** Working instructions for Google AI Studio and other coding agents working in this repository.  
**Repository:** https://github.com/ashishkpaul/saa9vi-driver-platform  
**Status snapshot:** 1 January 2027; reflects local workspace after PR 1 (`4bdaecb`), PR 2, PR 4 (`c7be830` + partner-required follow-up), and PR 5 (`autoDispatch`). Live integration remains **disabled** (`503 LIVE_INTEGRATION_DISABLED`) and production cutover is **NOT APPROVED**.

This file supplements, and does not replace, the architecture and governance records. If this file conflicts with an accepted ADR, a signed-off decision, or a newer owner instruction, stop and identify the conflict. Do not silently choose a policy.

## 1. Read these sources first

Before proposing or changing code, read the current versions of:

1. `README.md`
2. `roadmap.md`
3. `docs/adr/ADR-001-boundary.md` (`saa9vi-driver-platform/ADR-001`, facts-only boundary — distinct from accepted `edu-commerce/ADR-001` Seller/Channel tenancy)
4. `docs/api/CONTRACT-PENDING.md` and `docs/api/CONTRACT-v1-CANDIDATE.md` (draft, **not frozen**)
5. `shared/contract.ts`
6. `docs/production-readiness-gates.md`
7. `docs/postgres-cutover-runbook.md`
8. `docs/settings-governance.md`
9. `docs/postgres-performance-report.md`
10. `public/assets/aistudio/SAA9VI-DRIVER-PLATFORM-ARCHITECTURE_05b1f70b.md` and `public/assets/aistudio/AGENTS-driver-platform_83dff3b0.md`
11. `package.json` and `.github/workflows/ci.yml`

Use the actual current repository files and supplied reference URLs. Do not rely on old summaries if the source can be checked. Treat `driver-micro-services` as legacy/reference only.

## 2. Product and system boundaries

This repository is an independently deployable local-delivery operations platform, structured as a modular monolith with separately runnable API (`server.ts`) and worker (`worker.ts`) processes.

The three-system ownership boundary is mandatory:

- **Vendure / Saa9vi Commerce** owns Orders, commercial Fulfillments, commercial eligibility and transitions, payments/refunds, and buyer/seller notifications. (`edu-commerce/ADR-001`, already Accepted, governs Seller/Channel tenancy.)
- **Saa9vi Shipping** owns commercial `DispatchZoneConfig`, **lane/provider-type selection** (`DEC-107`), dispatch requests, integration orchestration, handover-code generation (default per `ADR-017 §8.1`), and mapping validated delivery facts to Vendure.
- **Saa9vi Driver Platform** owns operational facts: `OperationalZone`, fleet partners (including any Saa9vi-owned fleet partner for direct riders — no hub-direct special case; `providerLane` leaves the wire contract per `DEC-107`), partner/driver selection within the local lane, drivers, availability, offers, assignment, tracking, pickup/delivery attempts, handover verification, and evidence. (`saa9vi-driver-platform/ADR-001`, **Accepted** 2 Jan 2027, governs this boundary.)

The Driver Platform is facts-only. **Direct single-leg local delivery** (`seller → one rider → buyer`, max `7 km`) is the only v1 workflow (`DEC-113`); live checkout quotes are out of v1 (`DEC-108`). Never connect this platform to Vendure's database, Admin API or Shop API. Never store Vendure credentials, buyer JWTs or seller credentials. Never transition a Vendure Fulfillment, send buyer-facing order notifications, decide commercial refunds/returns/stock restoration, or implement fees, commissions, rider payouts or settlements.

`channelId` is opaque routing context, not authorisation. Driver Platform `OperationalZone` is not Saa9vi Shipping's commercial `DispatchZoneConfig` (keep both allowlists aligned using the `DEC-112` checklist in `docs/api/CONTRACT-v1-CANDIDATE.md` §8).

## 3. Approval and change-control rules

- A proposed architecture, task list, test plan, or green CI run is not implementation approval.
- Before editing, state the task, its dependency, the governing accepted decision, and the bounded files/scope.
- If approval is absent or ambiguous, inspect and report; do not implement.
- Do not resolve cross-repository conflicts by inference.
- Do not deploy, enable live integration, provision paid services, create or rotate production secrets, run irreversible data operations, or activate a pilot without explicit owner approval.
- Keep changes small and reviewable. Do not broaden a task into unrelated refactoring.
- Do not create `CONTRACT-v1.md` until the external contract decisions are approved. Do not create operations or disaster-recovery documents prematurely; first obtain the required operational decisions and evidence.
- Report blockers and ask one focused question when a required decision is missing.

## 4. Architecture and engineering rules

- PostgreSQL is the durable source of truth.
- Redis is for ephemeral presence, location cache, short-lived offer coordination and realtime fan-out; never the sole delivery ledger or audit store.
- Object storage holds evidence blobs; PostgreSQL stores metadata, ownership, hashes, timestamps and retention state.
- Use a durable command inbox and transactional outbox. Commands and event consumers must be idempotent.
- Use bounded retries, backoff, quarantine/dead-letter handling and reconciliation.
- Do not make external network calls inside database transactions.
- Use strict TypeScript, runtime validation, explicit DTOs and versioned schemas at system boundaries.
- Keep domain logic out of UI components and HTTP controllers.
- Use PostgreSQL transactions and concurrency-safe state checks for state changes and related outbox writes.
- Use migrations for schema changes. Never rely on production schema auto-sync.
- Use UTC in persistence and APIs.
- Enforce role, zone, partner and delivery ownership in backend services, not only in the UI.
- Never log secrets, tokens, plaintext handover codes, full signed request bodies or unnecessary personal data.
- Never commit `.env` files, credentials, generated secrets, real buyer data, or evidence containing PII. Keep `.env.example` to variable names and safe placeholders.
- Do not add paid services, third-party dependencies, data sharing or vendor lock-in without explaining the need and obtaining approval.

## 5. Integration contract constraints

The intended service operations are `create`, `cancel`, `setHandoverVerifier` and `read` (all gated behind `503 LIVE_INTEGRATION_DISABLED`). The current contract is **pending freeze** (`docs/api/CONTRACT-v1-CANDIDATE.md`). Do not invent required fields, status codes, retry semantics, signing bytes, or event payloads. Strict `.strict()` validation applies to v1 commands (`DEC-111`), and the Driver Platform validates E.164 phone numbers only (Saa9vi converts bare 10-digit Indian mobiles per `DEC-114`; leading-`0` and bare `91`-prefix forms stay refused).

The **request-signing specification** (`DP-04`, **`DEC-117` owner Security sign-off** in `edu-commerce` PR `#133`, `93eb454`, acting as Security reviewer; no external audit) is `HMAC-SHA256` (constant-time `timingSafeEqual`) over the **5-segment** canonical string:

```text
<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-raw-body>
```

Headers: `X-Key-Id`, `X-Timestamp` (10-digit Unix seconds, max `±300 s` skew), and **`X-Signature: v1=<64 lowercase hex>`** on both repositories *(implemented locally in Driver Platform `server/modules/signing/hmac.ts` and verified against `edu-commerce` C2b / Python vectors)*. Synchronous HTTP responses are **unsigned over TLS 1.2+** with echoed `dispatchRequestId` (no legacy `<timestamp>.<rawBody>` response signing). `create` `202`/`200` responses share one strict 6-field schema (`CreateDeliveryResponseSchema`: `idempotentReplay`, `deliveryId`, `dispatchRequestId`, `state`, `operationalZoneCode`, `lifecycleCursor`). Separate outbound and inbound key pairs (`current` + `previous`, 90-day rotation, ≤ 1 h revocation), route scopes, and PostgreSQL replay protection (`eventId` / `Idempotency-Key` + raw-body hash; Redis stays ephemeral for `DP-11d`). Still open: inbound event env var names and signed-push transport confirmation.

Canonical events in the v1 baseline (`DEC-106`, `DEC-111`):

- `DELIVERY_ASSIGNED_V1` — **evidence/tracking only**; never changes `dispatchStatus` (a `202`/`200` `create` receipt means durably accepted)
- `DELIVERY_PICKUP_CONFIRMED_V1`
- `DELIVERY_OUT_FOR_DELIVERY_V1` (optional)
- `DELIVERY_ATTEMPT_FAILED_V1`
- `DELIVERY_DROPOFF_CONFIRMED_V1`
- `DELIVERY_RETURNED_V1` — **evidence-only** until `ADR-011 §8` closes
- `DELIVERY_FAILED_V1`
- `DELIVERY_CANCELLED_V1`
- `DELIVERY_CANCEL_REFUSED_V1` — **canonical v1 event**, emitted strictly once per refused cancel command

Do not rename, add, remove or reinterpret events without an approved contract change.

### Cancellation

`edu-commerce` `ADR-017 §8 item 8` now records **acknowledgement-first cancellation** (`CANCEL_REQUESTED` → `DELIVERY_CANCELLED_V1` or `DELIVERY_CANCEL_REFUSED_V1`) as accepted direction on the Saa9vi side, while formal cross-repo contract freeze (`DP-02`/`DP-06`) remains open. When integrating with Vendure's `JobQueue` on the `edu-commerce` side (`C2b`/`PR D`), attach any system-worker marker **after** rebuilding `RequestContext` inside the worker (do not expect markers to survive `RequestContext.serialize()`).

### Returns

`DELIVERY_RETURNED_V1` is **evidence-only** until `ADR-011 §8` defines the commercial return workflow (receipt/condition check, explicit restock avoiding blind `Shipped → Cancelled` auto-restock in Vendure, and seller-merchant refund authority). Driver Platform must not trigger Vendure return transitions, stock restoration or refunds.

### Handover

Saa9vi Shipping generates the buyer's six-digit code after pickup (`crypto.randomInt`) and sends only a verifier and generation metadata to this platform (`ADR-017 §8.1`). Ops staff and riders must never receive the plaintext code, salt or verifier. Enforce strictly increasing `(deliveryId, verifierGeneration)`, expiry, single use, constant-time comparison, and delivery-wide wrong-attempt/lockout state (5 tries / 15 min) that never resets on resend. **`DEC-117` (`edu-commerce` PR `#133`, `93eb454`; owner acting as Security reviewer, no external audit)** selected **Option A** (32-byte per-env pepper in both secret managers), `0x1F`-separated HMAC-SHA256 (`"saa9vi-handover-v1" 0x1F deliveryId 0x1F verifierGeneration 0x1F saltHex 0x1F code`), `algorithmLabel` `hmac-sha256-pepper-v1` (max 2 live versions, 90-day rotation), and 30-day purge after terminal state (Legal sign-off pending). **Pepper provisioning/handoff procedure approved (2 Jan 2027):** Owner/Ops generates one 32-byte random pepper per env (`openssl rand -hex 32`) directly in Secret Manager (dev/staging/prod separate, IAM-scoped per runtime, KMS/encrypted transfer if cross-project, never Git/DB/logs/email/chat). **Saa9vi-owned OTP confirmed (2 Jan 2027)** for Pilot #1 via the Saa9vi Rider PWA. **PR 3 implemented locally (2 Jan 2027):** `hmac-sha256-pepper-v1` replaces `DEMO_ONLY_PENDING_APPROVED_KDF` in `shared/schemas.ts`, `shared/types.ts`, server modules, seed, fake adapter, and fixtures.

## 6. Current open task backlog

Statuses below are derived from the repository's current governance and production-gate documents. Re-check them before each task because approvals and evidence can change.

### P0 — Governance and contract prerequisites

- [x] **DP-01 — Ratify `saa9vi-driver-platform/ADR-001`.** Accepted by repository owner (`ashishkpaul`, 2 Jan 2027; commit SHA pending push to GitHub `main`). Distinct from accepted `edu-commerce/ADR-001`. Does not enable live integration (`503 LIVE_INTEGRATION_DISABLED`).
- [ ] **DP-02 — Resolve dispatch and cancellation semantics.** Reconcile the event/state mapping with `DEC-106`/`DEC-111` (`DELIVERY_ASSIGNED_V1` evidence-only; `DELIVERY_CANCEL_REFUSED_V1` once per refused cancel) and confirm final alignment with `edu-commerce` `ADR-017 §8 item 8` acknowledgement-first cancellation (also align `ADR-017 §8.3` payload/signing refs).
- [ ] **DP-03 — Freeze the API contract (`docs/api/CONTRACT-v1.md`).** Promote from `CONTRACT-v1-CANDIDATE.md` only after inbound env var names + signed-push transport, Legal 30-day purge sign-off, and owner freeze authorization close. (`DP-01`, `DEC-114`, `DEC-117`, pepper procedure, Saa9vi-owned OTP, Driver Platform `v1=` signing upgrade, PR 3 code/fixtures, TLS-only unsigned sync responses, locked `create` `202`/`200` response shape, and C2b retry count `6` are done locally.)
- [ ] **DP-04 — Freeze request-signing and credential security.** `DEC-117` 5-segment string, `X-Key-Id`, `X-Signature: v1=<64 lowercase hex>`, dual-key rotation, shared C2b/Python vectors, and TLS-only unsigned synchronous response decision are complete locally on Driver Platform. Still open: inbound event env var names, signed-push transport, and OpenAPI freeze.
- [ ] **DP-05 — Freeze the event contract.** Approve the envelope, JSON Schemas, canonical event catalogue, event-to-Saa9vi mapping, signatures, ordering, delivery guarantees, deduplication and quarantine rules. Ensure consumers never infer commercial transitions merely from event names.

### P1 — Security, reliability and production infrastructure

- [ ] **DP-06 — Implement/verify approved cancellation semantics.** Do not begin until DP-02's formal cross-repo alignment and contract decision are accepted. Then cover pre-acceptance cancellation, post-acceptance acknowledgement/refusal, pickup boundary, retries, idempotency, races and audit.
- [ ] **DP-07 — Prove durable command/event processing.** The repository already contains PostgreSQL integration ingress, replay protection, cancel/`setHandoverVerifier` idempotency, worker cleanup and inbox/outbox-related code. Inspect before changing it. Complete evidence for duplicate commands, same-key/different-payload conflicts, worker restart recovery, bounded retries, event ordering, quarantine, reconciliation and no state regression.
- [x] **DP-08 — Complete handover-verifier conformance (PR 3).** Implemented locally (2 Jan 2027): `hmac-sha256-pepper-v1` (Option A 32-byte pepper, `0x1F` layout, max 2 live versions, strict lowercase 32-char `saltHex` / 64-char `verifierHex`, 5 tries / 15 min lock preserved across resend, `DEMO_ONLY_PENDING_APPROVED_KDF` replaced in code/schema/fixtures) with unit & conformance tests. *(Legal sign-off on 30-day purge remains open under `DP-10`.)*
- [ ] **DP-11a — Complete the Cloud SQL migration baseline and apply `0002`.** Retain passing read-only schema-parity evidence, then have an authorised database admin baseline `0000` + `0001` in `drizzle.__drizzle_migrations` and apply `0002_nullable_provider_lane.sql` on shared Cloud SQL. Confirm fresh databases use forward migrations.
- [ ] **DP-11b — Complete Firebase ownership and IAM verification.** The code has structural project-ID checks; the owner must confirm ownership of the configured Firebase project and complete interactive browser Google Sign-In and IAM checks. Do not expose credentials.
- [ ] **DP-11c — Complete staging performance acceptance.** Run realistic 10,000+ delivery / 50,000+ tracking-sample tests from the actual Cloud Run staging service in `asia-southeast1` over private VPC/Unix socket. Validate concurrent offer acceptance, pickup, tracking and handover with `p95 < 250 ms`; tune pool and replica limits from measured evidence. Existing 100-row cross-region results are not production acceptance.
- [ ] **DP-11d — Provision production infrastructure.** Obtain approval and provision managed Redis (backing the PR 5 `PresenceStore` interface for ephemeral presence/coordination only — never durable delivery state) and S3/GCS evidence storage with encryption/KMS, access control, signed URLs and approved lifecycle policy.
- [ ] **DP-11e — Prove application disaster recovery.** Execute backup/restore drills, verify recovery integrity and document owner-approved RPO/RTO. Cloud SQL provider backup/PITR capability alone is not an application restore test.
- [ ] **DP-11f — Close operations readiness.** Define monitoring, alert destinations/escalation, worker/outbox/DLQ/reconciliation response, incident procedures, restore procedures and operational ownership before production cutover.

### P2 — Legal and commercial policy gates

- [ ] **DP-09 — Define the return workflow (`ADR-011 §8`).** Direction accepted in `DEC-116` (`edu-commerce` PR `#131`, `2fe2a00`): seller receipt/condition confirmation, explicit restock (avoid blind `Shipped → Cancelled` auto-restock in Vendure), and seller Razorpay refund authority. Nothing is built yet; delivery-fee bearer (`ADR-018`), refund SLA, and disputes remain open. Keep `DELIVERY_RETURNED_V1` evidence-only and prove it cannot cause a Vendure commercial transition.
- [ ] **DP-10 — Approve privacy and retention.** Obtain Legal approval for location consent/notice, 15-minute masking, proposed 30-day purge, evidence retention, statutory exceptions, deletion verification and PII-minimised logs/events. Add automated tests only against the approved policy.

### P3 — Controlled pilot

- [ ] **DP-12 — Approve and prepare the pilot.** Obtain Operations, Security and commercial approval for pilot pincodes, sellers, riders/fleet partner, capacity, geocoding/fallback, support ownership, incident runbooks and failure/return handling. Pilot activation requires all preceding applicable gates to be closed.

### Explicitly out of scope

- **Fees, commissions, rider payouts and partner settlements:** no money movement in this platform. Do not implement without ADR-018 and separate Finance/Legal approval.
- National, inter-city and international courier integrations: these belong to Saa9vi Shipping.
- Vendure database/API access, buyer JWTs, buyer notifications and commercial Fulfillment transitions: prohibited by the ownership boundary.

## 7. Recommended execution order

1. DP-01 and DP-02: settle boundary and state/cancellation governance.
2. DP-03, DP-04 and DP-05: jointly freeze API, security and event contracts.
3. DP-11a and DP-11b: close the migration-baseline and Firebase-owner actions in parallel where authorised.
4. DP-06, DP-07 and DP-08: implement or verify platform behaviour against accepted contracts.
5. DP-11c through DP-11f: complete staging performance, infrastructure, DR and operations evidence.
6. DP-09 and DP-10: close return and privacy/legal policy gates.
7. DP-12: approve the controlled pilot only after applicable gates are signed off.

Dependencies are deliberate. Do not skip ahead because a code path or CI job is green.

## 8. Repository commands and verification

Use the scripts actually defined in `package.json`:

```bash
npm ci
npm run lint
npm test
npm run build
npm run db:migrate:status
npm run auth:verify-firebase
npm run bench:pg-lock
```

Database-changing commands require the appropriate explicit authorisation and environment. In particular, do not run migration baseline/apply against a live environment unless the owner/admin has authorised the exact operation.

The repository CI workflow currently runs Node.js 22, `npm ci`, type checking, PostgreSQL migrations and idempotency/status checks, Firebase config structure validation, unit/PostgreSQL integration tests, and the production bundle build.

For every task, report:
1. Files and behaviour changed.
2. The accepted ADR/decision and approval that authorise the change.
3. Tests/checks actually run, with pass/fail/skip counts and links where available.
4. What was not tested.
5. Remaining risks, external dependencies and gates.
6. Whether the work is a proposal, implementation, draft PR, reviewed PR, merged change, or production evidence.

Never claim a test passed without its actual output. A successful build, CI run, demo walkthrough or development database check is not production-readiness approval.

## 9. Current status snapshot and source of truth

As of 1 January 2027 (see `roadmap.md` for full PR tracking):

- **5-PR split:** PR 1 (`4bdaecb`, candidate contract draft), PR 2 (strict schemas, `setHandoverVerifier` replay), PR 4 (`c7be830`, `0002_nullable_provider_lane.sql` + partner-required eligibility), and PR 5 (`autoDispatch` policy + `PresenceStore` interface, defaulting `false`) are complete locally/on `main`. **PR 3** is now **unblocked for implementation** (`DEC-117`, Secret Manager pepper procedure, and Saa9vi-owned OTP for Pilot #1 Rider PWA all confirmed 2 Jan 2027).
- **Cross-repo decisions (`edu-commerce`):** `DEC-107`–`DEC-116` merged (PR #124, #125, #126, #128 hygiene, #129 plan + Security note, #130 operator/seller zone & enrolment API, and #131 at `2fe2a00` aligning `ADR-001`, `ADR-011`, `ADR-017`, Security note, and recording `DEC-116`). Basic CI (PR #132, `.github/workflows/ci.yml` + `.nvmrc` `22`: typecheck, default tests, `build:server`; PostgreSQL/e2e skip) is merged and required by branch protection on `edu-commerce` `main`. **`DEC-117` (`edu-commerce` PR `#133`, merged, `93eb454`)** records owner Security sign-off (no external audit; docs only). `C2b` plan approved for fake driver only (`DISPATCH_ENABLED` off by default); `PR D` and real driver cutover remain blocked until Stage 0 freeze.
- `saa9vi-driver-platform/ADR-001` is **Accepted** (2 Jan 2027, owner `ashishkpaul`; commit SHA pending push to GitHub `main`), distinct from accepted `edu-commerce/ADR-001`.
- `CONTRACT-PENDING.md` and `CONTRACT-v1-CANDIDATE.md` remain active/draft; live integration is **disabled** (`503 LIVE_INTEGRATION_DISABLED`).
- `docs/production-readiness-gates.md` says production cutover is **NOT APPROVED**.
- GitHub branch protection on `main` remains **pending**.
- Cloud SQL development schema parity has been verified, but baseline (`0000`+`0001`) and `0002_nullable_provider_lane.sql` apply remain pending under `DP-11a`.
- Firebase structural checks exist; owner confirmation, browser sign-in and IAM checks remain pending (`DP-11b`).
- Existing 100-row cross-region performance measurements are explicitly not production acceptance; the 10,000+ staging benchmark remains open (`DP-11c`).
- Managed Redis (`DP-11d`), production evidence object storage, Legal policy approval (`DP-10`), `ADR-011 §8` return implementation/fee bearer/refund SLA/disputes (`DP-09`, direction accepted in `DEC-116`), and application DR testing (`DP-11e`) remain open.

These are dated status observations, not permanent facts. Re-read the repository before acting and update this section only when new evidence is committed or formally approved.

## 10. Final instruction to the agent

Work as a careful repository engineer using a **two-lane autonomy rule**:

- **Move autonomously inside accepted boundaries:** UI/PWA ergonomics, accessibility, responsive layout, bug fixes, test coverage, internal refactoring behind existing interfaces, and reversible local-delivery operational mechanics behind **default-off flags** (for example, dispatch ranking refinements or offer-expiry UX inspired by mature hyperlocal apps like Zomato) — provided existing system boundaries, security guards, and tests stay green.
- **Stop and ask the owner before changing:** three-system ownership boundaries, cross-repo contracts (`CONTRACT-v1.md` freeze, event names, signing bytes, `v1=` prefix), handover-verifier KDF/secret custody, auth/RBAC/security guards, commercial/money/fee/refund/return/SLA policy (such as promising 30–45 min ETAs or checkout quotes), Legal privacy/retention rules, paid infrastructure provisioning, shared/production database migrations, deployments, or enabling live integration (`503 LIVE_INTEGRATION_DISABLED`).

Inspect first, follow the accepted references, treat consumer delivery apps as *product references* rather than approval for policy or contract guesses, and never make production or irreversible changes without explicit approval.
