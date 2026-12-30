# AGENT.md — Saa9vi Driver Platform

**Purpose:** Working instructions for Google AI Studio and other coding agents working in this repository.  
**Repository:** https://github.com/ashishkpaul/saa9vi-driver-platform  
**Status snapshot:** 30 December 2026; checked against `main` at `390cc11d1a34d16c693eca65941a75b3cf18aa5b`.

This file supplements, and does not replace, the architecture and governance records. If this file conflicts with an accepted ADR, a signed-off decision, or a newer owner instruction, stop and identify the conflict. Do not silently choose a policy.

## 1. Read these sources first

Before proposing or changing code, read the current versions of:

1. `README.md`
2. `public/assets/aistudio/SAA9VI-DRIVER-PLATFORM-ARCHITECTURE_05b1f70b.md`
3. `public/assets/aistudio/AGENTS-driver-platform_83dff3b0.md`
4. `docs/adr/ADR-001-boundary.md`
5. `docs/api/CONTRACT-PENDING.md`
6. `docs/production-readiness-gates.md`
7. `docs/postgres-cutover-runbook.md`
8. `docs/settings-governance.md`
9. `docs/postgres-performance-report.md`
10. `package.json` and `.github/workflows/ci.yml`

Use the actual current repository files and supplied reference URLs. Do not rely on old summaries if the source can be checked. Treat `driver-micro-services` as legacy/reference only.

## 2. Product and system boundaries

This repository is an independently deployable local-delivery operations platform, structured as a modular monolith with separately runnable API (`server.ts`) and worker (`worker.ts`) processes.

The three-system ownership boundary is mandatory:

- **Vendure / Saa9vi Commerce** owns Orders, commercial Fulfillments, commercial eligibility and transitions, payments/refunds, and buyer/seller notifications.
- **Saa9vi Shipping** owns commercial dispatch configuration, provider selection, dispatch requests, integration orchestration, handover-code generation, and mapping validated delivery facts to Vendure.
- **Saa9vi Driver Platform** owns operational facts: operational zones, fleet partners, drivers, availability, offers, assignment, tracking, pickup/delivery attempts, handover verification, and evidence.

The Driver Platform is facts-only. Never connect it to Vendure's database, Admin API or Shop API. Never store Vendure credentials, buyer JWTs or seller credentials. Never transition a Vendure Fulfillment, send buyer-facing order notifications, decide commercial refunds/returns/stock restoration, or implement fees, commissions, rider payouts or settlements.

`channelId` is opaque routing context, not authorisation. Driver Platform `OperationalZone` is not Saa9vi Shipping's commercial `DispatchZoneConfig`.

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

The intended service operations are `create`, `cancel`, `setHandoverVerifier` and `read`. The current contract is **pending freeze**. Do not invent required fields, status codes, retry semantics, signing bytes, or event payloads.

The proposed signing baseline is HMAC-SHA256 with `X-Timestamp` and `X-Signature`, using `<unix-timestamp>.<exact-raw-http-body>` and a five-minute maximum timestamp skew. The following still require formal freeze: key identifier, signature encoding, canonicalisation, scopes, key rotation/revocation, idempotency retention, event delivery/ordering and the approved handover-verifier KDF.

Canonical event names in the architecture baseline include:

- `DELIVERY_ASSIGNED_V1`
- `DELIVERY_PICKUP_CONFIRMED_V1`
- `DELIVERY_OUT_FOR_DELIVERY_V1` (optional)
- `DELIVERY_ATTEMPT_FAILED_V1`
- `DELIVERY_DROPOFF_CONFIRMED_V1`
- `DELIVERY_RETURNED_V1`
- `DELIVERY_FAILED_V1`
- `DELIVERY_CANCELLED_V1`
- `DELIVERY_CANCEL_REFUSED_V1` (proposed; confirm in the frozen contract)

Do not rename, add, remove or reinterpret events without an approved contract change. In particular, resolve the meaning of `DELIVERY_ASSIGNED_V1` and distinguish durable dispatch acceptance from rider assignment before freezing the mapping.

### Cancellation

Acknowledgement-first cancellation conflicts with the earlier Saa9vi ADR-017 §8 item 8 sequence. It is not accepted until ADR-017 is formally amended and approved. Do not implement it as settled policy before that approval. Current immediate cancellation for `QUEUED`/`ASSIGNING` is documented as prototype behaviour, not an approved commercial policy.

### Returns

`DELIVERY_RETURNED_V1` is evidence-only until ADR-011 defines the commercial return workflow. Driver Platform must not trigger Vendure return transitions, stock restoration or refunds.

### Handover

Saa9vi Shipping generates the buyer's six-digit code after its successful commercial transition and sends only a verifier and generation metadata to this platform. The rider must never receive the plaintext code or verifier. Enforce strictly increasing generations, expiry, single use, constant-time comparison, and delivery-wide wrong-attempt/lockout state that does not reset on resend. Do not invent a KDF; wait for the approved contract.

## 6. Current open task backlog

Statuses below are derived from the repository's current governance and production-gate documents. Re-check them before each task because approvals and evidence can change.

### P0 — Governance and contract prerequisites

- [ ] **DP-01 — Ratify the independent boundary ADR.** Obtain repository-owner acceptance of `docs/adr/ADR-001-boundary.md`; record approving owner, date, accepted commit SHA and superseding ADR/decision references. ADR acceptance alone does not enable live integration.
- [ ] **DP-02 — Resolve dispatch and cancellation semantics.** Reconcile the event/state mapping with the accepted Saa9vi decisions. Explicitly distinguish durable dispatch-request acceptance from rider assignment. Resolve the cancellation authority and sequence, including the formal ADR-017 §8 item 8 amendment.
- [ ] **DP-03 — Freeze the API contract.** Jointly approve OpenAPI request/response schemas for `create`, `cancel`, `setHandoverVerifier` and `read`, including required/optional fields, scopes, stable errors, idempotency and retry semantics.
- [ ] **DP-04 — Freeze request-signing and credential security.** Approve key ID, signature encoding, canonicalisation, HMAC test vectors, scopes, timestamp/replay behaviour, rotation and revocation.
- [ ] **DP-05 — Freeze the event contract.** Approve the envelope, JSON Schemas, canonical event catalogue, event-to-Saa9vi mapping, signatures, ordering, delivery guarantees, deduplication and quarantine rules. Ensure consumers never infer commercial transitions merely from event names.

### P1 — Security, reliability and production infrastructure

- [ ] **DP-06 — Implement/verify approved cancellation semantics.** Do not begin until DP-02's formal ADR-017 amendment and contract decision are accepted. Then cover pre-acceptance cancellation, post-acceptance acknowledgement/refusal, pickup boundary, retries, idempotency, races and audit.
- [ ] **DP-07 — Prove durable command/event processing.** The repository already contains PostgreSQL integration ingress, replay protection, worker cleanup and inbox/outbox-related code. Inspect before changing it. Add or complete evidence for duplicate commands, same-key/different-payload conflicts, worker restart recovery, bounded retries, event ordering, quarantine, reconciliation and no state regression.
- [ ] **DP-08 — Complete handover-verifier conformance.** Obtain the approved KDF and byte encoding first. Test stale/concurrent generations, expiry, single use, constant-time comparison, wrong-attempt lockout, resend without counter reset, and no plaintext/verifier leakage.
- [ ] **DP-11a — Complete the Cloud SQL migration baseline.** Retain passing read-only schema-parity evidence, then have an authorised database admin baseline the existing verified schema in `drizzle.__drizzle_migrations`. Do not baseline without parity confirmation. Confirm fresh databases use forward migrations.
- [ ] **DP-11b — Complete Firebase ownership and IAM verification.** The code has structural project-ID checks; the owner must confirm ownership of the configured Firebase project and complete interactive browser Google Sign-In and IAM checks. Do not expose credentials.
- [ ] **DP-11c — Complete staging performance acceptance.** Run realistic 10,000+ delivery / 50,000+ tracking-sample tests from the actual Cloud Run staging service in `asia-southeast1` over private VPC/Unix socket. Validate concurrent offer acceptance, pickup, tracking and handover with `p95 < 250 ms`; tune pool and replica limits from measured evidence. Existing 100-row cross-region results are not production acceptance.
- [ ] **DP-11d — Provision production infrastructure.** Obtain approval and provision managed Redis for ephemeral presence/coordination and S3/GCS evidence storage with encryption/KMS, access control, signed URLs and approved lifecycle policy. Do not use Redis as durable delivery state.
- [ ] **DP-11e — Prove application disaster recovery.** Execute backup/restore drills, verify recovery integrity and document owner-approved RPO/RTO. Cloud SQL provider backup/PITR capability alone is not an application restore test.
- [ ] **DP-11f — Close operations readiness.** Define monitoring, alert destinations/escalation, worker/outbox/DLQ/reconciliation response, incident procedures, restore procedures and operational ownership before production cutover.

### P2 — Legal and commercial policy gates

- [ ] **DP-09 — Define the return workflow.** Obtain ADR-011 decisions for return authority, stock restoration and refund handling. Until then, keep `RETURNED` evidence-only and prove it cannot cause a Vendure commercial transition.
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

At the checked snapshot (`main`, `390cc11d1a34d16c693eca65941a75b3cf18aa5b`):

- Latest CI run for that commit: completed successfully.
- No open GitHub issues or pull requests were returned by the repository queries.
- `ADR-001` is still Proposed.
- `CONTRACT-PENDING.md` still says contract freeze is pending and live integration is disabled.
- `docs/production-readiness-gates.md` says production cutover is NOT APPROVED.
- Cloud SQL development schema parity has been verified, but the migration tracker is absent and the admin baseline action remains pending.
- Firebase structural checks exist; owner confirmation, browser sign-in and IAM checks remain pending.
- Existing 100-row cross-region performance measurements are explicitly not production acceptance; the 10,000+ staging benchmark remains open.
- Managed Redis, production evidence object storage, Legal policy approval and application DR testing remain open.

These are dated status observations, not permanent facts. Re-read the repository before acting and update this section only when new evidence is committed or formally approved.

## 10. Final instruction to the agent

Work as a careful repository engineer, not an autonomous product decision-maker. Inspect first, preserve the system boundaries, follow the accepted references, ask when authority or contract details are missing, and make no production or irreversible changes without explicit approval.
