# Saa9vi Driver Platform — Architecture

**Document:** `SAA9VI-DRIVER-PLATFORM-ARCHITECTURE.md`  
**Status:** Proposed design baseline — **does not authorise implementation**  
**Version:** 1.0  
**Date:** 28 December 2026  
**Target repository:** `saa9vi-driver-platform` (new repository)  
**Related Saa9vi repository:** `ashishkpaul/edu-commerce`

> This document defines the proposed architecture and integration boundary for the independent Saa9vi Driver Platform. It is not an accepted ADR, a production-readiness approval, or authority to start coding. DEC-101 remains subject to its listed gates. PR #108 remains a documentation-only draft and separately requires owner authorisation before its proposed Vendure plugin foundation is implemented.

---

## 1. Purpose and scope

The Saa9vi Driver Platform provides local delivery operations for deliveries created by Saa9vi. It supports Saa9vi's direct local delivery network and approved local fleet partners.

It is a separate application and repository, independently deployable from Vendure. The initial implementation is a **modular monolith with background workers**, not a collection of microservices.

### In scope

- Local delivery operations and service coverage.
- Fleet-partner onboarding and administration.
- Driver onboarding, approval, availability and assignment.
- Delivery creation, offers, acceptance, pickup, delivery attempts and delivery evidence.
- Rider location and operational tracking.
- Secure handover verification using a verifier supplied by Saa9vi.
- Signed service-to-service commands and signed, versioned delivery events.
- Operational dashboard, audit history, metrics, alerts and reconciliation.
- Local direct-delivery and local fleet-partner lanes.

### Out of scope

- Vendure Orders, payments, refunds, seller commercial state or Fulfillment transitions.
- Direct access to Vendure's database, Admin API, Shop API, credentials or buyer JWTs.
- Buyer-facing order notifications or buyer communications owned by Saa9vi Commerce.
- National, inter-city or international courier integrations.
- Shipping aggregator functionality.
- Delivery fees, rider payouts, partner settlements, commissions or other money movement.
- Automated return, stock-restoration or refund decisions before the relevant Saa9vi return workflow is accepted.

National and international courier adapters belong to **Saa9vi Shipping**, not this repository.

## 2. Architecture boundaries and ownership

| Boundary | Owns | Must never do |
|---|---|---|
| **Vendure / Saa9vi Commerce** | Seller Orders, commercial Fulfillments, shipping eligibility, all Fulfillment transitions, buyer/seller notifications | Dispatch riders or own driver/fleet operational records |
| **Saa9vi Shipping** (`FulfilmentDispatchPlugin` initially, with later provider adapters) | Provider selection, `DispatchRequest`, commercial dispatch-zone configuration, dispatch worker, signed inbox, reconciliation, handover-code generation and delivery-to-Fulfillment mapping | Operate riders or become the source of truth for physical rider operations |
| **Saa9vi Driver Platform** | Driver/partner identity, operational zone coverage, local dispatch/offers, assignment, tracking, delivery evidence, handover verification and operations console | Touch Vendure DB/Admin API; hold Vendure credentials or buyer JWTs; notify buyers; decide commercial state or transition a Vendure Fulfillment |

### 2.1 Facts-only boundary

The Driver Platform is the operational source of truth for what happened to a local delivery: assignment, acceptance, pickup, attempts, handover and return evidence.

Saa9vi is the commercial source of truth. It validates the Driver Platform's signed events and alone decides whether a reported fact permits a Vendure Fulfillment transition.

The Driver Platform must not send a command such as “set Vendure Fulfillment to Delivered”. It emits a delivery fact such as `DELIVERY_DROPOFF_CONFIRMED_V1`. Saa9vi verifies that fact, checks its own current Fulfillment state and executes the permitted transition.

### 2.2 New-repository governance

The new repository must author its **own boundary ADR** adopting the facts-only integration profile. Do not describe this as an amendment to ADR-012 in the legacy `driver-micro-services` repository: the new repository has no such ADR, and the legacy repository remains reference-only.

The boundary ADR should record the responsibility split, security contract, event ownership and explicit non-goals in this document.

## 3. High-level component architecture

```mermaid
flowchart TB
  subgraph ACTORS["People and interfaces"]
    SA["Saa9vi Super Admin"]
    RA["Regional / Zone Admin"]
    PA["Fleet Partner Admin"]
    RIDER["Rider PWA"]
  end

  subgraph DP["Independent Saa9vi Driver Platform"]
    EDGE["API Gateway / Application API"]
    AUTH["Identity, Authentication and RBAC"]
    OPS["Operations Console API"]

    subgraph DOMAIN["Domain modules"]
      ZONE["Operational Zone Coverage"]
      PARTNER["Fleet Partner Management"]
      DRIVER["Driver Management"]
      PRESENCE["Availability and Location"]
      DELIVERY["Delivery Management"]
      DISPATCH["Dispatch and Assignment"]
      OFFER["Driver Offers"]
      TRACK["Tracking"]
      EVIDENCE["Pickup and Delivery Evidence"]
      HANDOVER["Handover Verification"]
      EXCEPTION["Exceptions and Return Evidence"]
      AUDIT["Audit and Metrics"]
    end

    CMD["Durable Command Inbox"]
    OUTBOX["Transactional Outbox"]
    WORKERS["Background Workers"]
    DB[("PostgreSQL")]
    REDIS[("Redis: presence and ephemeral state")]
    OBJECTS[("Evidence Object Storage")]
    DLQ["Dead-letter / Quarantine"]
  end

  subgraph SAA["Saa9vi Commerce and Shipping"]
    FD["FulfilmentDispatchPlugin"]
    VENDURE["Vendure 3.9.0"]
    SAPI["Dedicated Dispatch API"]
    SINBOX["Signed Event Inbox"]
  end

  SA --> EDGE
  RA --> EDGE
  PA --> EDGE
  RIDER <--> EDGE
  EDGE --> AUTH
  EDGE --> OPS
  OPS --> DOMAIN
  SAPI --> CMD
  CMD --> DELIVERY
  DELIVERY --> DISPATCH
  DISPATCH --> ZONE
  DISPATCH --> DRIVER
  DISPATCH --> PRESENCE
  DISPATCH --> OFFER
  DOMAIN --> DB
  PRESENCE --> REDIS
  TRACK --> REDIS
  EVIDENCE --> OBJECTS
  DOMAIN --> OUTBOX
  OUTBOX --> WORKERS
  WORKERS --> SAPI
  WORKERS --> DLQ
  OUTBOX -->|signed versioned events| SINBOX
  SINBOX --> FD
  FD --> VENDURE
  FD -->|signed commands| SAPI
  AUDIT --> DB
```

### 3.1 Deployment shape

- One independently deployable Driver Platform application/API.
- One or more worker processes using the same domain modules and PostgreSQL database.
- Rider PWA and Operations Console are clients of the Driver Platform API.
- PostgreSQL is the durable source of truth.
- Redis is for ephemeral presence, short-lived offer coordination and realtime delivery; it is not the durable delivery ledger.
- Object storage holds delivery evidence objects. Database rows hold metadata, ownership, hashes, timestamps and retention state.
- Transactional outbox publication and durable command inbox processing are mandatory.

The first release should not split these domain modules into separately deployed services. Scale API and worker processes independently when measured demand justifies it.

## 4. Canonical integration contract

The four operations and event envelope below are the proposed Stage 0 contract baseline. They must be converted into machine-readable OpenAPI and JSON Schema documents and accepted by both repositories before integration implementation.

### 4.1 Authentication and request signing

All service-to-service requests must use:

- TLS.
- A non-human, scoped service credential.
- HMAC-SHA256 request signing over the exact timestamp and raw request body.
- `X-Timestamp` and `X-Signature` headers.
- A maximum five-minute timestamp skew.
- Replay protection and durable idempotency.
- Credential rotation/revocation and audit records.

Signature verification is mandatory. There must be no production environment-variable switch that disables signature enforcement. No human JWT, Vendure credential or buyer token is accepted by this interface.

**Canonical signing string (proposed):**

```text
<unix-timestamp>.<exact-raw-http-body>
```

The exact signature header encoding, key identifier, canonicalisation rules, credential scopes and rotation protocol must be fixed in the OpenAPI/security specification. Secrets must not appear in logs, traces, error messages or client bundles.

### 4.2 Four service operations

| Operation | Idempotency / ordering | Required response |
|---|---|---|
| `create` | Unique `dispatchRequestId`, proposed format `<fulfillmentId>:<attempt>`; retries return the same durable delivery reference | `deliveryId`, `dispatchRequestId`, current state, or stable refusal reason |
| `cancel` | Idempotent for the same dispatch and requested cancellation; state-aware | `deliveryId`, current state and `CANCELLED`, `CANCEL_REQUESTED` or `CANCEL_REFUSED` outcome |
| `setHandoverVerifier` | `(deliveryId, verifierGeneration)`; accept only a strictly higher generation | `deliveryId`, accepted generation and `VERIFIER_SET` / stale-generation refusal |
| `read` | Read-only; authenticated | `deliveryId`, `dispatchRequestId`, current state, attempt information, verification evidence and lifecycle cursor |

Every accepted command must be durably recorded before processing. The command inbox is a PostgreSQL-backed source of truth, not merely a Redis idempotency key.

A synchronous API response acknowledges durable acceptance or returns a stable result. It must not imply that asynchronous rider assignment or delivery has completed.

### 4.3 Create request data

The final schema must use a versioned DTO and include only the minimum operational data required. Expected fields include:

- `dispatchRequestId` and Saa9vi's durable `fulfillmentId` reference.
- `channelId` as an opaque routing/context reference; it does not grant authority.
- Saa9vi zone identifier and the relevant pincode(s).
- Provider lane (`LOCAL_HUB` or an explicitly configured local fleet-partner lane).
- Pickup and drop location/contact data required for the assignment.
- Drop-coordinate source and accuracy metadata where available.
- Delivery constraints and an expiry/acceptance window.
- Correlation and schema version.

The Driver Platform must validate that its operational coverage can serve the supplied zone/pincode and enforce the configured 7 km local cap as defence in depth. It must not infer Saa9vi's commercial eligibility from its own operational zone records.

### 4.4 Canonical event envelope

All outbound events use a versioned envelope:

```json
{
  "event": "DELIVERY_ASSIGNED_V1",
  "version": 1,
  "eventId": "uuid",
  "timestamp": "RFC3339 timestamp",
  "dispatchRequestId": "stable-dispatch-request-id",
  "deliveryId": "driver-platform-delivery-id",
  "channelId": "opaque-saa9vi-channel-reference",
  "payload": {}
}
```

Events are signed independently of command requests. `eventId` is the Saa9vi inbox deduplication key. `channelId` allows Saa9vi to rebuild the appropriate seller-channel request context; it is never an authorisation credential.

Event delivery is at-least-once. Consumers must be idempotent. The platform retains outbox state until delivery is acknowledged according to the agreed protocol. Duplicate, late, invalidly signed and out-of-order events must be quarantined or safely deduplicated; they must never regress delivery state.

### 4.5 Event-to-Saa9vi action mapping

| Driver Platform fact/state | Outbound event | Saa9vi action |
|---|---|---|
| Rider accepted / assignment accepted | `DELIVERY_ASSIGNED_V1` | Record `dispatchStatus=ACCEPTED` and tracking reference. No Fulfillment transition. |
| Pickup confirmed | `DELIVERY_PICKUP_CONFIRMED_V1` | Validate event and transition `Pending → Shipped`. Only after successful transition, generate handover code and call `setHandoverVerifier`; send buyer notification through Saa9vi. |
| Out for delivery | `DELIVERY_OUT_FOR_DELIVERY_V1` (optional for pilot) | Update operational visibility only. |
| Handover attempt failed | `DELIVERY_ATTEMPT_FAILED_V1` | Record attempt fact; apply the configured delivery-attempt policy. No Fulfillment transition. |
| Handover verified | `DELIVERY_DROPOFF_CONFIRMED_V1` | Validate evidence and transition `Shipped → Delivered` with `VERIFIED_HANDOVER` evidence and proximity result. Saa9vi triggers buyer/seller notifications. |
| Return confirmed | `DELIVERY_RETURNED_V1` | Record and quarantine/hold for the future return workflow. No Fulfillment transition until ADR-011 defines the return process. |
| Dispatch/assignment failure | `DELIVERY_FAILED_V1` | Record failure and alert. Saa9vi decides retry, seller self-delivery/manual fallback, or cancellation/refund workflow. |
| Cancellation acknowledged | `DELIVERY_CANCELLED_V1` | Subject to the formal cancellation amendment, Saa9vi may transition `Pending → Cancelled`. |
| Cancellation refused | `DELIVERY_CANCEL_REFUSED_V1` | Record refusal; no Fulfillment cancellation. Delivery continues under the agreed operational path. |

The Driver Platform never sends buyer notifications. Buyer and seller notifications are triggered by Saa9vi's successful commercial transitions, not directly by incoming driver events.

### 4.6 Delivery state machine

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> ASSIGNING
  QUEUED --> CANCELLED: cancel accepted before assignment

  ASSIGNING --> ACCEPTED: rider accepts
  ASSIGNING --> FAILED: no eligible rider / window expires
  ASSIGNING --> CANCELLED: cancel accepted

  ACCEPTED --> PICKED_UP: pickup confirmed
  ACCEPTED --> CANCEL_REQUESTED: cancel requested
  CANCEL_REQUESTED --> CANCELLED: provider acknowledges
  CANCEL_REQUESTED --> ACCEPTED: provider refuses

  PICKED_UP --> OUT_FOR_DELIVERY
  PICKED_UP --> ATTEMPT_FAILED: handover attempt fails
  OUT_FOR_DELIVERY --> ATTEMPT_FAILED: handover attempt fails
  ATTEMPT_FAILED --> OUT_FOR_DELIVERY: another permitted attempt

  OUT_FOR_DELIVERY --> DELIVERED: verified handover
  OUT_FOR_DELIVERY --> RETURNED: return physically confirmed
  ATTEMPT_FAILED --> RETURNED: final attempt / return confirmed

  FAILED --> [*]
  CANCELLED --> [*]
  DELIVERED --> [*]
  RETURNED --> [*]
```

`CANCEL_REQUESTED` is an intermediate state, not a completed cancellation. `FAILED`, `ATTEMPT_FAILED` and `RETURNED` are distinct facts. `RETURNED` is terminal for the Driver Platform's physical delivery record but does not itself authorise a Vendure return, stock movement or refund.

### 4.7 Cancellation semantics — formal amendment required

The proposed safer cancellation sequence is:

1. Seller or Saa9vi Operations requests cancellation. Saa9vi sends the signed `cancel` command.
2. If the delivery is `QUEUED` or `ASSIGNING` and no rider has accepted, the Driver Platform can acknowledge immediate `CANCELLED`.
3. If the delivery is `ACCEPTED`, the Driver Platform records `CANCEL_REQUESTED` and seeks provider/rider cancellation acknowledgement.
4. On acknowledgement, emit `DELIVERY_CANCELLED_V1`. On refusal because pickup has started, emit `DELIVERY_CANCEL_REFUSED_V1`; delivery proceeds.
5. Saa9vi changes the Vendure Fulfillment to `Cancelled` only after a valid cancellation acknowledgement and its own state checks.

This differs from ADR-017 §8 item 8's earlier cancel-Fulfillment-first sequence. **It is a proposed cross-ADR amendment, not an already accepted rule.** ADR-017 and the related Vendure implementation plan must be formally amended and accepted before this sequence is implemented. Until then, neither repository may silently choose between the conflicting sequences.

For a `FAILED` dispatch, the Driver Platform reports the fact. **Saa9vi alone is the cancellation authority** and decides whether to retry, permit seller self-delivery/manual fulfilment, or cancel through the approved commercial workflow.

## 5. Handover verification

### 5.1 Ownership and timing

- Saa9vi generates the buyer's six-digit code using a cryptographically secure random generator only after its successful `Pending → Shipped` transition.
- Saa9vi stores the code securely and sends the buyer notification.
- Saa9vi sends only a verifier, salt and generation metadata to the Driver Platform.
- The rider app never receives the buyer's code, verifier or verifier hash.
- The Driver Platform validates the code entered by the recipient and emits a signed success event without including the code.

### 5.2 Verifier mechanics

The intended construction is HMAC-SHA256 over the entered code, with key material derived from a shared secret and a unique per-delivery/per-generation salt. The exact KDF, byte encoding and comparison rules must be frozen in the security contract; do not implement an ambiguous string concatenation as key derivation.

Required properties:

- Unique salt per `(deliveryId, verifierGeneration)`.
- Store verifier, generation, expiry and salt (or the minimum derivation material needed); never store plaintext code.
- Compare in constant time.
- Accept only a strictly higher generation; a stale retry cannot replace a newer verifier.
- A successful code is single-use.
- Expiry is enforced.
- Five wrong code attempts trigger a 15-minute lock.
- Wrong-attempt count and lock are keyed to the delivery and do not reset on resend.
- Verifier-not-yet-arrived is a pending condition, not a wrong attempt.

The wrong-code counter is distinct from the delivery-attempt counter. The latter is a zone-configured limit for failed physical handover attempts, defaulting to a maximum of two unless an accepted zone policy says otherwise.

### 5.3 Proximity

- For `coordSource=BUYER_PIN`, if accuracy is within `maxPinAccuracyM`, the 250-metre proximity check blocks handover when the rider is outside the permitted radius.
- For `coordSource=GEOCODED`, record the proximity result and warn; it does not block handover.
- An operational override of a blocked handover requires an authorised, audited action and creates `ADMIN_OVERRIDE` evidence. Such evidence is not review-eligible.
- Poor-accuracy or missing coordinates must not silently become a successful proximity check.

## 6. Data and infrastructure architecture

### 6.1 Storage responsibilities

| Store | Durable responsibility | Must not be used for |
|---|---|---|
| PostgreSQL | Drivers, partners, operational zones, deliveries, assignments, offers, attempts, command inbox, event/outbox records, evidence metadata and audit | Ephemeral high-frequency presence alone |
| Redis | Current presence, short-lived location cache, offer timers/coordination and realtime fan-out | The only copy of delivery state, command idempotency or audit |
| Object storage | Evidence objects with content hash, type, owner, timestamps and retention metadata | Unindexed, unaudited personal-data archives |
| Dead-letter/quarantine | Invalid signatures, irreconcilable ordering, exhausted retries and manual-review records | Silent dropping of events |

### 6.2 Logical entity model

```mermaid
erDiagram
  OPERATIONAL_ZONE ||--o{ DRIVER : covers
  OPERATIONAL_ZONE ||--o{ FLEET_PARTNER : covers
  FLEET_PARTNER ||--o{ DRIVER : supplies
  OPERATIONAL_ZONE ||--o{ DELIVERY : scopes
  DELIVERY ||--o{ DRIVER_OFFER : creates
  DRIVER ||--o{ DRIVER_OFFER : receives
  DELIVERY ||--o{ ASSIGNMENT : records
  DRIVER ||--o{ ASSIGNMENT : accepts
  DELIVERY ||--o{ DELIVERY_ATTEMPT : has
  DELIVERY ||--o{ DELIVERY_EVENT : produces
  DELIVERY ||--o{ DELIVERY_EVIDENCE : records
  DELIVERY ||--o{ COMMAND_INBOX : receives
  DELIVERY ||--o{ AUDIT_RECORD : audits
  DELIVERY ||--o{ HANDOVER_VERIFIER : protects
```

### 6.3 Proposed core entities

| Entity | Important fields / constraints |
|---|---|
| `OperationalZone` | `id`, name, operational boundary, pincode coverage, enabled state, local distance policy; unique stable code |
| `FleetPartner` | `id`, legal/display name, verification state, coverage, capacity, contact reference, approval and suspension metadata |
| `Driver` | `id`, partner reference nullable for direct network, identity/verification state, operational status, assigned zones, document references |
| `DriverAvailability` | Driver, availability state, last heartbeat, freshness and source; current state may be cached in Redis |
| `Delivery` | `id`, unique `dispatchRequestId`, opaque Saa9vi references, zone, lane, state, pickup/drop references, timestamps, current assignment |
| `DriverOffer` | Delivery, driver, offered/expiry/response times, outcome; append-only history |
| `Assignment` | Delivery, driver, accepted/assigned/released times and reason; preserve reassignment history |
| `DeliveryAttempt` | Delivery, attempt number, outcome, reason, time and evidence reference |
| `DeliveryEvent` | Event ID, delivery, type/version, occurred/received times, payload hash and processing state |
| `CommandInbox` | Command ID, operation, idempotency key, request hash, received/processed times, outcome and response reference |
| `OutboxEvent` | Event ID, aggregate reference, schema version, payload, delivery attempts, next retry and published state |
| `HandoverVerifier` | Delivery, generation, salt/derived verifier, expiry, consumed/locked state; unique `(deliveryId, generation)` |
| `DeliveryEvidence` | Delivery, type, object key, content hash, capture time, actor, source and retention deadline |
| `AuditRecord` | Actor, action, target, reason, timestamp, correlation ID and before/after summary without secrets |
| `QuarantinedEvent` | Event ID, reason, raw payload reference/hash, signature result, received time and review status |

Do not put plaintext buyer codes, payment details, Vendure tokens or unrestricted buyer personal data in audit/event payloads.

### 6.4 Zone ownership split

There are two deliberately different zone concepts:

- **Saa9vi `DispatchZoneConfig`:** commercial/dispatch gate, pincode allowlist, enabled state and dispatch caps. Owned by Saa9vi Shipping / Vendure.
- **Driver Platform `OperationalZone`:** local driver supply, fleet-partner coverage, operational boundaries, capacity and local assignment rules.

Saa9vi's `create` command carries its zone identifier and pincodes. The Driver Platform validates its own operational coverage and the 7 km local cap. Saa9vi also pre-checks the cap in its dispatch job. Neither side copies the other's zone table as an independent authority.

The Driver Platform has no global delivery-enable flag. It acts only on valid signed commands; Saa9vi's persisted zone configuration decides whether a dispatch may be created.

## 7. Modules, permissions and acceptance criteria

The following is the proposed module-level implementation plan. Role names are logical; final permission identifiers and policy implementation belong in the Stage 0 security design.

### 7.1 Identity and Access

**Responsibilities**
- Authenticate platform users and riders independently of Vendure.
- Support role-based and resource-scoped access.
- Manage account activation, suspension, credential recovery and session revocation.
- Record security-sensitive actions.

**Entities:** `PlatformUser`, `Role`, `Permission`, `UserZoneScope`, `PartnerUserMembership`, `RiderCredential`, `Session` (or equivalent identity-provider references).

**Permissions**
- `platform.super_admin`: platform-wide administration.
- `platform.regional_admin`: assigned region and zones only.
- `platform.zone_admin`: assigned zones only.
- `partner.admin`: own fleet-partner organisation and its drivers/deliveries.
- `driver.self`: own profile, availability, offers and assigned deliveries.
- `operations.read`: explicitly scoped operational read access.
- `operations.override`: separately granted and audited override permission.

**Acceptance tests**
- A Zone Admin cannot read or mutate another zone's drivers or deliveries.
- A Fleet Partner Admin cannot access another partner's drivers or deliveries.
- A rider cannot access another rider's offers, assignments or personal details.
- Suspended users and revoked sessions cannot call protected endpoints.
- UI hiding is never the only authorisation control; server-side checks deny unauthorised requests.

### 7.2 Operational Zone Management

**Responsibilities**
- Maintain operational coverage, pincode mappings, local boundaries and capacity.
- Link approved drivers and fleet partners to zones.
- Enable/disable operational coverage and expose capacity to dispatch selection.

**Entities:** `OperationalZone`, `ZonePincode`, `ZonePartnerCoverage`, `ZoneDriverMembership`, `ZoneCapacityPolicy`.

**Permissions:** Super Admin manages all; Regional Admin manages assigned regions; Zone Admin manages assigned zones; partner admins can view only published coverage relevant to their partner.

**Acceptance tests**
- A delivery outside configured operational coverage is refused with stable `OUT_OF_RANGE`.
- The platform enforces the 7 km cap independently of Saa9vi's pre-check.
- Disabled or suspended coverage cannot receive new assignments.
- Zone changes are audited and do not rewrite historical delivery zones.

### 7.3 Fleet Partner Management

**Responsibilities**
- Onboard and verify local fleet operators.
- Record coverage, operating capacity, contacts, compliance evidence and status.
- Associate partner admins and partner drivers.
- Suspend a partner without deleting historical deliveries.

**Entities:** `FleetPartner`, `PartnerDocument`, `PartnerCoverage`, `PartnerCapacity`, `PartnerUserMembership`, `PartnerStatusHistory`.

**Permissions:** Super Admin / authorised Regional Admin approve or suspend; partner admins manage permitted partner information and their driver roster; Zone Admin sees partner status and coverage in assigned zones.

**Acceptance tests**
- Unverified, suspended or out-of-zone partners are excluded from assignment.
- Partner admins cannot approve their own partner or grant platform-wide roles.
- Historical assignments remain attributable after partner suspension.
- Approval and suspension require actor, reason and audit entry.

### 7.4 Driver Management

**Responsibilities**
- Driver registration, identity and document verification.
- Approval, suspension and partner/direct-network association.
- Zone eligibility and operational status.

**Entities:** `Driver`, `DriverDocument`, `DriverVerification`, `DriverZoneMembership`, `DriverStatusHistory`.

**Permissions:** Driver manages permitted self-profile fields; partner admin manages their own roster; authorised operations staff approve/suspend; riders cannot self-approve or alter verification status.

**Acceptance tests**
- Unapproved, suspended, expired-document or ineligible drivers cannot receive offers.
- A driver cannot change partner affiliation without an authorised workflow.
- Sensitive documents are access-controlled and not exposed through general driver APIs.
- Every approval, rejection and suspension is auditable.

### 7.5 Availability and Location

**Responsibilities**
- Rider online/offline and available/busy state.
- Heartbeat freshness and current location.
- Zone-aware availability and location access.

**Entities:** durable availability transitions where needed; current presence and location cache in Redis; location-retention metadata.

**Permissions:** Rider writes own presence/location; dispatch workers read eligible driver presence; authorised operations users see only scoped operational location.

**Acceptance tests**
- Stale heartbeats make a driver ineligible for new offers.
- A rider cannot publish location for another driver.
- Location is not treated as proof of pickup or delivery.
- Redis loss does not erase durable delivery or assignment history.
- Location access is scoped, logged where appropriate and retention-controlled.

### 7.6 Delivery Management

**Responsibilities**
- Durable delivery record and lifecycle.
- Create/cancel/read command processing.
- Correlation to Saa9vi's dispatch request without importing commercial order ownership.
- State transition validation.

**Entities:** `Delivery`, `DeliveryStateHistory`, `CommandInbox`, `DeliveryReference`.

**Permissions:** Service credential can invoke the four contract operations within its scope; operational users can view or perform explicitly authorised actions; riders can act only on assigned deliveries.

**Acceptance tests**
- Repeating `create` with the same `dispatchRequestId` returns the same `deliveryId` and does not create a second delivery.
- Reusing an idempotency key with a different request body returns a conflict and is audited.
- Every state transition is validated against the state machine.
- Invalid, stale or impossible transitions are rejected without mutating current state.
- `read` returns current state and a lifecycle cursor, not an unauthorised personal-data dump.

### 7.7 Dispatch and Assignment

**Responsibilities**
- Select eligible drivers by zone, availability, partner status, capacity and policy.
- Create offers, expire offers and reassign when permitted.
- Enforce the acceptance window and report no-rider failure.

**Entities:** `DispatchPolicy`, `DriverOffer`, `Assignment`, `AssignmentHistory`.

**Permissions:** Dispatch worker executes automated selection; authorised operations users may reassign with reason; riders accept or decline their own offers.

**Acceptance tests**
- Only eligible, available drivers in valid coverage receive offers.
- Offer expiry and concurrent acceptance cannot create multiple active assignments.
- Reassignment preserves the full offer/assignment history.
- No eligible rider before the acceptance deadline produces `FAILED` and `DELIVERY_FAILED_V1`.
- The platform reports failure; Saa9vi decides self-delivery, retry or cancellation.

### 7.8 Tracking

**Responsibilities**
- Record operational location/progress and provide a scoped delivery tracking view.
- Expose freshness and source of location.
- Avoid treating GPS as delivery proof.

**Entities:** `TrackingSample` or equivalent retained/aggregated record; current state cache in Redis.

**Permissions:** Rider writes own active-delivery updates; buyer data is not exposed to unrelated riders; Operations access is zone-scoped.

**Acceptance tests**
- Tracking updates cannot change delivery lifecycle state.
- Old or out-of-order location updates do not replace newer current position.
- Access ends when assignment/authorisation ends.
- Retention and deletion rules are testable.

### 7.9 Pickup and Delivery Evidence

**Responsibilities**
- Capture pickup and delivery evidence, reason codes and timestamps.
- Store evidence metadata and object references.
- Bind evidence to actor, delivery and lifecycle event.

**Entities:** `DeliveryEvidence`, `EvidenceObject`, `EvidenceRetentionRecord`.

**Permissions:** Assigned rider submits evidence for their delivery; authorised Operations staff review; evidence override is separately permissioned and audited.

**Acceptance tests**
- Evidence cannot be attached to another delivery without authorisation.
- Evidence metadata records actor, timestamp, type and content hash.
- Evidence upload failure does not falsely advance delivery state.
- Sensitive evidence URLs are short-lived and access-controlled.
- `ADMIN_OVERRIDE` evidence is visibly distinct and never review-eligible.

### 7.10 Handover Verification

**Responsibilities**
- Store the verifier supplied by Saa9vi.
- Enforce generation monotonicity, expiry, single use, attempts and lock.
- Check the agreed proximity rule and emit verified handover fact.

**Entities:** `HandoverVerifier`, `HandoverAttempt`, `HandoverLock`, `HandoverVerification`.

**Permissions:** Service credential sets verifier; assigned rider submits the buyer-entered code; authorised Operations staff may perform a separately audited override but cannot read the code.

**Acceptance tests**
- A stale generation cannot overwrite a newer generation.
- A resend does not reset wrong-attempt count or lock.
- Five wrong entries cause a 15-minute lock; further entries are refused during lock.
- Expired or consumed verifier cannot be reused.
- Missing verifier is reported as pending, not as a wrong attempt.
- Success emits a signed event without code or verifier.
- Proximity blocking and audited override follow §5.3.

### 7.11 Exceptions and Return Evidence

**Responsibilities**
- Record provider/assignment failure, failed handover attempts, cancellation refusal, late events and physical return evidence.
- Provide operational queues and reason codes.
- Avoid making commercial refund, stock or Fulfillment decisions.

**Entities:** `DeliveryException`, `DeliveryAttempt`, `ReturnEvidence`, `QuarantinedEvent`.

**Permissions:** Assigned rider records permitted reasons; Operations reviews and resolves operational exceptions; Saa9vi remains the commercial cancellation authority.

**Acceptance tests**
- `FAILED`, `ATTEMPT_FAILED` and `RETURNED` are distinct.
- A provider failure does not automatically cancel a Vendure Fulfillment.
- `RETURNED` is emitted as evidence but does not trigger a Vendure return transition.
- Late pickup after cancellation is quarantined and cannot regress state.
- Cancellation refusal after pickup is explicit and auditable.

### 7.12 Audit, Metrics and Alerts

**Responsibilities**
- Append-only operational audit history.
- Per-zone/per-day pilot metrics.
- Alerts for outbox/DLQ growth, failed dispatches, stale queues and integration health.
- Reconciliation between command inbox and delivery state.

**Entities:** `AuditRecord`, `OperationalMetric` or metric aggregates, `QuarantinedEvent`, `ReconciliationRun`.

**Permissions:** Read access is scoped; only designated roles can review sensitive audit data; no ordinary user can alter or delete audit history.

**Acceptance tests**
- Administrative overrides always record actor, reason, target and result.
- Metrics can report dispatch volume, acceptance rate, time-to-accept, handover failures, attempts, returns and quarantined events by zone/day.
- DLQ growth and repeated event-delivery failure produce an alert.
- Reconciliation identifies accepted commands without completed processing and events not acknowledged by Saa9vi.
- Audit payloads contain no plaintext code, secret, token or unnecessary personal data.

## 8. Privacy, retention and security controls

The following operational limits are carried forward from the Saa9vi delivery design. They remain subject to the Legal confirmation gate.

- Buyer phone/address is visible to the assigned rider only from `ACCEPTED` until the delivery reaches a terminal state.
- Buyer phone/address is masked no later than 15 minutes after handover.
- Drop coordinates, address and phone are purged after 30 days, subject to Legal approval and any applicable statutory retention requirement.
- Pickup contact is visible only to the assigned rider for the authorised delivery window.
- No buyer payment data, Vendure credentials or buyer JWTs are stored.
- Evidence access is scoped and audited; evidence retention must be explicitly classified.
- Logs, traces and analytics must not contain raw phone/address, verifier, buyer code, signing secret or full signed request body.
- Operational location is collected only for a defined delivery purpose and under approved consent/notice wording.

The 30-day purge and masking timings are proposed carried-forward requirements, not a substitute for Legal approval. The interaction between operational purge, processing logs and statutory records must be resolved before pilot go-live.

## 9. Reliability, reconciliation and observability

### 9.1 Delivery guarantees

- Commands are durably recorded before processing.
- Create/cancel operations are idempotent.
- Events are published through a transactional outbox.
- Event consumers deduplicate by `eventId`.
- Retries use bounded backoff and a dead-letter/quarantine path.
- A worker restart must not lose accepted commands or delivery state.
- State changes and outbox writes are committed atomically where they share the database.
- No external network call is made inside a database transaction.

### 9.2 Reconciliation ownership

**Driver Platform**
- Reconciles command inbox entries against durable delivery state.
- Finds commands accepted but not completed.
- Replays outbox events not acknowledged by Saa9vi.
- Detects stale assignments/offers and expired work.

**Saa9vi Shipping**
- Uses the `read` operation to reconcile `DispatchRequest` with Driver Platform delivery truth.
- Detects missing or inconsistent provider references and events.
- Owns the final mapping from validated delivery facts to Vendure Fulfillment transitions.

Neither side should silently overwrite the other's source-of-truth records.

### 9.3 Pilot metrics

At minimum, report per zone and day:

- Dispatch count.
- Driver offer count and acceptance rate.
- Time-to-accept.
- Time from acceptance to pickup.
- Handover attempts and failures.
- Completed deliveries and returns.
- Dispatch failures and cancellation refusals.
- Quarantined events and outbox/DLQ depth.
- Reconciliation mismatches and age.

Alert on DLQ growth, repeated signature failures, worker backlog, stale accepted deliveries, outbox delivery failure and reconciliation drift. Alert destinations and escalation policy are Operations decisions.

## 10. Operations Console

The Operations Console is a role-scoped client of the Driver Platform API.

### Super Admin
- Manage regions, operational zones and global role assignments.
- Approve/suspend fleet partners and drivers.
- View cross-zone operations and system health.
- Review quarantined events and reconciliation exceptions.
- Perform permitted overrides with mandatory reason and audit evidence.

### Regional / Zone Admin
- View assigned-zone dispatch queue and delivery map.
- Monitor available riders, offers, acceptance and active deliveries.
- Manage permitted zone coverage and operational capacity.
- Review failed dispatches and handover exceptions.
- Escalate cases outside their permission scope.

### Fleet Partner Admin
- Manage their own approved driver roster and availability where authorised.
- View their own partner deliveries and operational performance.
- Respond to partner-specific operational issues.
- Cannot approve their own partner, access another partner's data or change Saa9vi commercial state.

### Rider PWA
- Manage own availability.
- Receive, accept or decline offers.
- View only assigned delivery information.
- Confirm pickup and record delivery attempts.
- Submit recipient code for verification.
- Upload permitted evidence and report operational exceptions.

The platform never gives Operations users the buyer's plaintext handover code. An override records `ADMIN_OVERRIDE` evidence and is never review-eligible.

## 11. Implementation stages

Stage 0 is contract-first. The platform and Saa9vi integration can then develop against schema-validated fakes in parallel.

| Stage | Deliverable | Exit criteria |
|---|---|---|
| **0 — Contract freeze** | New-repository boundary ADR; OpenAPI for four operations; JSON Schema for event envelope and events; security/signing specification; state/event/action mapping; schema-validated fakes on both sides | Both repositories validate the same fixtures; contract and ownership accepted; cancellation conflict formally resolved or explicitly excluded |
| **1 — Platform foundation** | Identity, RBAC, zones, fleet partners and drivers | Scope/ownership denial tests, approval workflows, audit and migration tests pass |
| **2 — Delivery domain** | Command inbox, delivery lifecycle, assignment, offers, cancellation semantics | Idempotency, state-machine, concurrency and retry tests pass against frozen contract |
| **3 — Rider PWA** | Availability, offers, pickup, navigation/progress and delivery actions | Rider isolation, expired offer and assignment race tests pass |
| **4 — Evidence and handover** | Tracking, evidence, verifier, attempts, proximity and event publishing | Security, expiry, lock, generation, privacy and evidence tests pass |
| **5 — Saa9vi integration** | Signed API, inbox/outbox, fake provider, reconciliation and transition-control integration | Duplicate/out-of-order events cannot regress state; only Saa9vi worker transitions Fulfillment |
| **6 — Operations Console** | Zone, partner, Super Admin and exception views | Role/zone/partner isolation and audited override tests pass |
| **7 — Controlled pilot** | Approved pilot sellers, pincode allowlist, riders/partner, support and monitoring | Legal, Operations, security, reliability and commercial gates signed off |

Stages 1–5 may proceed in parallel after Stage 0 contract freeze, subject to separate implementation authorisation and their dependencies. National/inter-city/international courier work remains outside this repository.

## 12. Open gates and decision register

| Gate | Current status | Required closure |
|---|---|---|
| New-repository boundary ADR | Pending | Author and accept the Driver Platform's own facts-only boundary ADR |
| API contract | Pending | Freeze OpenAPI, credentials, scopes, idempotency and request signing |
| Event contract | Pending | Freeze envelope, event names, schemas, signatures and mapping |
| Cancellation sequence | **Conflict / amendment required** | Formally amend and accept ADR-017 §8 item 8 before implementing acknowledgement-first cancellation |
| Vendure plugin foundation | Plan only — PR #108 | Owner decision on Q1 and separate code authorisation; Q7/Q8 were accepted but do not authorise code |
| Fulfillment veto | Scratch proof recorded complete 26 Dec 2026 | PR #108 PR B still needs its own authorisation and implementation/verification |
| Return workflow | Pending | ADR-011 must define return authority, stock restoration and refund handling |
| Privacy and retention | Pending | Legal confirmation of masking, 30-day purge, consent and statutory retention |
| Pilot operations | Pending | Final pincode allowlist, pilot sellers, riders/fleet partner, geocoding and operating procedures |
| Provider availability and commercial terms | Pending per provider | Due diligence and separate commercial/operational approval |
| Fees and payouts | Not decided | ADR-018 and Finance/Legal sign-off; no money movement in this platform design |

### 12.1 PR #108 boundary

PR #108 is a proposed Vendure-side foundation plan. It is not an implementation PR and this document does not authorise it. The Q7/Q8 decisions recorded in PR #108 do not close Q1 or authorise code. The Driver Platform's own Stage 0 contract work is also not blanket authorisation for production implementation.

## 13. Architecture decisions proposed by this document

1. Create a new independent repository, `saa9vi-driver-platform`; treat `driver-micro-services` as legacy/reference only.
2. Use a modular monolith with independently scalable API and worker processes.
3. Use PostgreSQL as durable source of truth, Redis for ephemeral presence/coordination and object storage for evidence.
4. Use a durable command inbox and transactional outbox.
5. Keep the Driver Platform facts-only; Saa9vi owns every Vendure Fulfillment transition and all buyer/seller notifications.
6. Use four signed service operations: `create`, `cancel`, `setHandoverVerifier`, `read`.
7. Freeze versioned event names, envelope and state-to-Saa9vi action mapping before integration implementation.
8. Separate Saa9vi commercial dispatch zones from Driver Platform operational coverage.
9. Keep national/inter-city/international courier integrations in Saa9vi Shipping.
10. Treat acknowledgement-first cancellation as a proposed ADR-017 amendment, not an already accepted decision.
11. Keep `RETURNED` evidence-only until ADR-011 defines the commercial return workflow.
12. Require Legal, Operations and relevant commercial approvals before pilot go-live.

## 14. References

### Saa9vi governance and architecture
- `docs/adr/ADR-017-automated-fulfilment-integration.md`
- `docs/adr/ADR-020-fulfilment-dispatch-plugin.md`
- `docs/adr/ADR-024-saa9vi-shipping-strategy.md`
- `docs/adr/ADR-011-*` — return workflow and stock/refund policy
- `docs/adr/ADR-018-platform-delivery-fees-and-settlement.md`
- `docs/governance/DECISION-REGISTER.md` — DEC-101 and DEC-102
- `docs/implementation/DRIVER-SERVICE-CONTRACT-AMENDMENT.md` — prior legacy-repository study; reference only
- `docs/implementation/AI-GUIDE.md` — Phase 10 and plugin prerequisites

### Related pull requests
- [PR #93 — marketplace baseline and Fulfillment regression evidence](https://github.com/ashishkpaul/edu-commerce/pull/93)
- [PR #100 — stock-integrity Option A proof and aggregate-cancel baseline](https://github.com/ashishkpaul/edu-commerce/pull/100)
- [PR #104 — login-before-checkout server policy](https://github.com/ashishkpaul/edu-commerce/pull/104)
- [PR #105 — login-before-checkout storefront](https://github.com/ashishkpaul/edu-commerce/pull/105)
- [PR #107 — ADR-021 Amendment 1 and DEC-103 acceptance record](https://github.com/ashishkpaul/edu-commerce/pull/107)
- [PR #108 — proposed FulfilmentDispatchPlugin foundation plan; draft, no code authorised](https://github.com/ashishkpaul/edu-commerce/pull/108)

---

**Review note:** This document is a proposed architecture baseline for owner and engineering review. It should be committed to the new repository only after the repository is created and the owner approves the document's design direction. It does not itself close any governance gate or authorise code, merge, deployment or pilot operations.
