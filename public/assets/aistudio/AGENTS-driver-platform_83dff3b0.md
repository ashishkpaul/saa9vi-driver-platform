# Saa9vi Driver Platform — Agent Instructions

These instructions govern the independent `saa9vi-driver-platform` repository.

## 1. Product and repository boundary

Saa9vi Driver Platform is an independently deployable, local-delivery operations application. It serves Saa9vi's direct local delivery network and approved local fleet partners.

- Repository: `saa9vi-driver-platform`.
- Treat `driver-micro-services` as legacy/reference material only. Do not copy its code or treat its ADRs as governing this repository.
- This repository must author its own boundary ADR and decision records.
- The governing design reference is `SAA9VI-DRIVER-PLATFORM-ARCHITECTURE.md`. Keep this file in the repository and read it before designing or changing behaviour.
- This is initially a modular monolith with separately scalable API and worker processes, not a microservice-per-domain system.

## 2. Ownership boundaries — mandatory

There are three distinct systems:

1. **Vendure / Saa9vi Commerce** owns seller Orders, commercial Fulfillments, payments/refunds, commercial eligibility and all Fulfillment transitions.
2. **Saa9vi Shipping** (initially integrated through Vendure's `FulfilmentDispatchPlugin`) owns provider selection, commercial dispatch configuration, dispatch requests, integration workers, handover-code generation and mapping verified delivery facts to Vendure.
3. **Saa9vi Driver Platform** owns local operational facts: partners, drivers, operational coverage, offers, assignment, tracking, pickup, delivery attempts, handover verification and evidence.

The Driver Platform is facts-only. It must never:
- Connect to or query Vendure's database, Admin API or Shop API.
- Store Vendure credentials, buyer JWTs or seller credentials.
- Create or update Vendure Orders or Fulfillments, or decide their commercial state.
- Send buyer-facing order notifications or make commercial promises.
- Own payment, refund, delivery-fee, commission, rider-payout or partner-settlement flows.
- Implement national, inter-city or international courier integrations. Those belong to Saa9vi Shipping.
- Automatically decide stock restoration, refund or commercial returns.

A `channelId` received in an integration message is opaque routing context, never proof of authorisation.

## 3. Governance and approval gates

Before implementation:
1. Read the architecture reference and this file.
2. Create/read this repository's own boundary ADR.
3. Identify which decisions are accepted, proposed or unresolved. A proposed design is not implementation approval.
4. Check the open gates in the architecture reference and the current decision register supplied by the owner.
5. Do not silently resolve cross-system conflicts.

Specific gates:
- Freeze the OpenAPI contract, event JSON Schemas, authentication/signing details and state mapping before production integration.
- Acknowledgement-first cancellation is only a proposed amendment to Saa9vi ADR-017; do not implement it as accepted until the owner confirms the amendment is accepted.
- `DELIVERY_RETURNED_V1` is evidence only until Saa9vi ADR-011 defines the commercial return workflow.
- Privacy, retention and purge rules require Legal approval.
- Pilot operations require explicit Operations/security/commercial approval.
- Fees and payouts are out of scope and require separate ADR-018 and Finance/Legal decisions.
- No production deployment, pilot activation, external service provisioning, secret creation or irreversible data operation without explicit owner approval.

When a required reference or decision is missing, report the gap and ask one focused question rather than inventing a policy.

## 4. Architecture baseline

### Deployment and persistence
- Build one modular monolith with a clear domain-module boundary and separate API/worker processes.
- PostgreSQL is the durable source of truth.
- Redis is only for ephemeral presence, realtime coordination and short-lived offers; never use it as the durable delivery ledger.
- Use object storage for evidence blobs. Store metadata, ownership, content hashes, timestamps and retention state in PostgreSQL.
- Use a PostgreSQL-backed durable command inbox and transactional outbox.
- Make commands and event consumers idempotent. Use retries, bounded backoff, dead-letter/quarantine and reconciliation.
- Do not make external network calls inside database transactions.

### Domain modules
Keep explicit modules for:
- Identity, authentication and RBAC
- Operational zones and coverage
- Fleet partners
- Drivers
- Availability and location
- Delivery management
- Dispatch and assignment
- Driver offers
- Tracking
- Pickup and delivery evidence
- Handover verification
- Exceptions and return evidence
- Audit, metrics and alerts

Do not split modules into separate deployable services without measured need and an approved architecture change.

### Interfaces
The integration has four operations:
- `create`
- `cancel`
- `setHandoverVerifier`
- `read`

Canonical event names in the architecture baseline:
- `DELIVERY_ASSIGNED_V1`
- `DELIVERY_PICKUP_CONFIRMED_V1`
- `DELIVERY_OUT_FOR_DELIVERY_V1` (optional)
- `DELIVERY_ATTEMPT_FAILED_V1`
- `DELIVERY_DROPOFF_CONFIRMED_V1`
- `DELIVERY_RETURNED_V1`
- `DELIVERY_FAILED_V1`
- `DELIVERY_CANCELLED_V1`
- `DELIVERY_CANCEL_REFUSED_V1` (proposed; confirm in the frozen contract)

Event envelope baseline:
`event`, `version`, `eventId`, `timestamp`, `dispatchRequestId`, `deliveryId`, `channelId`, `payload`.

Do not rename, add, remove or reinterpret canonical events without an explicit contract change.

### Security
- TLS for all network traffic.
- Service-to-service access uses scoped non-human credentials and mandatory HMAC-SHA256 request signing.
- Proposed signing string: `<unix-timestamp>.<exact-raw-http-body>`.
- Headers: `X-Timestamp`, `X-Signature`.
- Maximum timestamp skew: five minutes.
- Enforce replay protection, durable idempotency, credential rotation/revocation and audit.
- The exact signature encoding, key identifier, canonicalisation, scopes and rotation protocol must be frozen in the security/OpenAPI contract before implementation.
- Never add a production switch that disables signature enforcement.
- Never log secrets, tokens, plaintext handover codes or unnecessary personal data.

### Handover
- Saa9vi Shipping generates the six-digit code after its successful `Pending -> Shipped` Fulfillment transition; the Driver Platform receives only a verifier, never the plaintext code.
- Accept only strictly increasing verifier generations.
- Use unique per-delivery/generation salt, constant-time comparison, expiry and one-time verification.
- Wrong-attempt limits/lockout are delivery-wide and must not reset on resend.
- Do not invent a key-derivation construction: use only the exact approved security contract.
- Physical delivery attempts and wrong-code attempts are separate counters.
- Proximity rules and override evidence must follow the architecture reference.
- An operations override must be audited as `ADMIN_OVERRIDE` and must never be review-eligible.

### Zone ownership
- Saa9vi `DispatchZoneConfig` is the commercial gate for whether a dispatch may be created.
- Driver Platform `OperationalZone` describes operational coverage and supply.
- They are not equivalent tables and must not be treated as interchangeable.
- Validate the platform's operational coverage as defence in depth, but do not claim it replaces Saa9vi's commercial gate.
- Do not add a global enable flag that bypasses Saa9vi's signed create command and zone gate.

## 5. Data, privacy and operational controls

- Minimise buyer data sent to the Driver Platform to what an assigned rider needs.
- Buyer phone/address visibility is restricted to the assigned rider and the approved active-delivery window.
- Apply masking and retention only according to the owner-approved Legal policy; the architecture's 15-minute masking and 30-day purge are proposed controls pending Legal confirmation.
- Never put buyer PII in job payloads, metrics labels, logs or traces.
- Enforce role, zone, partner and delivery ownership in backend services, not only in UI.
- Super Admin overrides require a reason and immutable audit evidence.
- Keep an audit trail for security-sensitive and operational state changes.
- Build reconciliation for command inbox, delivery state, outbox and Saa9vi's read API.

## 6. Engineering standards

- Use strict TypeScript and validate all external input at runtime.
- Keep domain logic out of UI components and HTTP controllers.
- Use explicit DTOs and versioned schemas at system boundaries.
- Use database transactions for state changes and associated outbox writes.
- Add unique constraints for idempotency keys and event IDs.
- Protect state transitions with concurrency-safe checks.
- Use UTC timestamps in persistence and APIs; render local time in the UI.
- Use migrations for schema changes. Never rely on production schema auto-sync.
- Do not commit generated secrets, `.env` files, credentials, real buyer data or evidence samples containing PII.
- Provide `.env.example` with names and safe placeholders only.
- Do not add a third-party service or paid dependency without explaining the need and obtaining approval where it creates cost, data-sharing or lock-in.

## 7. Required testing

For every feature, add relevant unit, integration and API tests.

At minimum cover:
- Authentication, signature validation, timestamp skew and replay rejection.
- RBAC and cross-zone, cross-partner, cross-driver and cross-delivery denial cases.
- Durable command acceptance and retry after worker restart.
- Idempotent create/cancel and duplicate event handling.
- Concurrent assignment/offer acceptance races.
- Invalid, stale and out-of-order state transitions.
- Handover expiry, generation replacement, one-time use, wrong-code lockout and constant-time verification behaviour.
- Evidence ownership and upload validation.
- Outbox retry, quarantine/DLQ and reconciliation.
- Privacy masking and retention behaviour, once policy is approved.
- API contract fixtures shared with Saa9vi Shipping.

A TypeScript build or successful UI walkthrough is not proof of backend correctness. Report which tests were run, skipped and not run. Do not claim tests pass without actual output.

## 8. Documentation and delivery

Maintain:
- `README.md` with local setup, architecture summary and operational commands.
- `docs/adr/` with this repository's ADRs and status.
- `docs/api/` with OpenAPI and JSON Schemas.
- `docs/security/` with the approved signing and credential protocol.
- `docs/operations/` with deployment, backups, restore, monitoring and incident runbooks.
- `docs/privacy/` with approved data handling and retention policy.
- `.env.example` with safe placeholders.

For each change, state:
1. What changed.
2. Which architecture/ADR decision authorises it.
3. Which gates were closed.
4. Tests and checks actually run.
5. Known limitations and unresolved decisions.

Do not claim production readiness unless security, privacy, reliability, operations and pilot gates have all been signed off.

## 9. Initial build behaviour

When asked to build the application from scratch:
1. First inspect the provided architecture document and all supplied reference URLs.
2. Produce a short implementation plan and list any stack choices not fixed by the architecture.
3. Do not fabricate API details or claim a Saa9vi integration exists before the contract is frozen.
4. Build the local application against typed interfaces and schema-validated fake Saa9vi Shipping adapters until real contracts are supplied and approved.
5. Keep mock/demo mode clearly separated from production mode.
6. Implement the smallest complete vertical slice before broadening scope.
7. Do not deploy, publish, create paid resources or enable a live pilot without explicit approval.
