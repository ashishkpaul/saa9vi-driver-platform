# Saa9vi Driver Platform — Integration Contract v1 (Candidate / Draft)

**Status:** **CANDIDATE / DRAFT — NOT FROZEN**  
**Last updated:** 1 January 2027  
**Repository:** `saa9vi-driver-platform`  
**Live Saa9vi Shipping integration:** **DISABLED** (`503 LIVE_INTEGRATION_DISABLED`, fail-closed)  
**Production cutover:** **NOT APPROVED**  
**Companion status:** `docs/api/CONTRACT-PENDING.md` remains active until this candidate is formally frozen as `docs/api/CONTRACT-v1.md`.

> **Freeze Gate:** Do **not** rename or promote this file to `docs/api/CONTRACT-v1.md` until:
> 1. Pilot Partner #1 confirms handover OTP ownership (our verifier vs. partner OTP),
> 2. Security confirms the HMAC-SHA256 signing details (§4) and the peppered handover-verifier construction (§5), and
> 3. The owner explicitly ratifies `docs/adr/ADR-001-boundary.md` and authorizes the freeze.

---

## 1. System Boundary & Workflow Scope (`DEC-107`, `DEC-113`)

- **Lane vs. partner (`DEC-107`):** Saa9vi Shipping selects the **lane/provider type** and sends **one create request per delivery**. Inside the local lane, the Driver Platform selects the **fleet partner and driver**. Drivers Saa9vi itself hires belong to a **Saa9vi-owned fleet partner** (no special hub-direct case; `providerLane` leaves the cross-repository wire contract).
- **Workflow scope (`DEC-113`, accepted via merged `edu-commerce` PR #125):** **Direct single-leg local delivery** (`seller → one rider → buyer`, within the `7 km` cap; Saa9vi historical provider code `local-hub`) is the **only workflow in v1**. Two-leg local hubs and national/courier shipping are separate, gated workflows.
- **No money movement (`DEC-108`):** No buyer charges, fees, commissions, rider payouts, or partner settlements exist in the Driver Platform (`ADR-018` remains `Proposed`). Live checkout quotes are **out of v1**; optional nullable `quoteRef` is reserved and carries no meaning.
- **Provisional OTP ownership:** Saa9vi Shipping owns handover-code generation by default (`ADR-017`). Revisit before freezing if Pilot Partner #1 requires generating its own OTP via API.

---

## 2. Service Operations (Wire Names per `DEC-109`)

All four operations remain gated behind `503 LIVE_INTEGRATION_DISABLED` until contract freeze and explicit owner cutover approval. *(All four route paths below match `server/app.ts` lines 652–713.)*

| Operation | Method & Route | Success Status | Idempotency Key & Conflict Rule (`DEC-111`) |
|---|---|---|---|
| `create` | `POST /api/integration/v1/deliveries` | `202 Accepted` (new), `200 OK` (idempotent replay) | `dispatchRequestId` (permanently `UNIQUE` on `deliveries.dispatch_request_id`!). Matching payload hash replays `200`; mismatched payload hash returns `409 IDEMPOTENCY_CONFLICT`. **After 30-day inbox retention**, a late `create` replay finds the permanent delivery row and returns a clear `409 IDEMPOTENCY_CONFLICT` (never a `500`) — Saa9vi C2b treats this as **"read the delivery, do not re-create"**. |
| `cancel` | `POST /api/integration/v1/deliveries/cancel` | `200 OK` | `cancel:${dispatchRequestId}` — **one-shot per `dispatchRequestId`**. Matching payload hash replays `200` with `idempotentReplay: true` (no duplicate events); mismatched payload hash returns `409 IDEMPOTENCY_CONFLICT`. A **`CANCEL_REFUSED` (`DELIVERY_CANCEL_REFUSED_V1`) outcome is final** (matching `ADR-017 §8 item 8`), so a later cancel with different content gets `409`, not a second attempt. |
| `setHandoverVerifier` | `POST /api/integration/v1/handover-verifiers` | `200 OK` | `${deliveryId}:gen:${verifierGeneration}`. **Approved replay rule:** identical payload hash returns `200` idempotent replay (`idempotentReplay: true`); mismatched payload hash returns `409 IDEMPOTENCY_CONFLICT`; strictly lower generation returns `409 STALE_VERIFIER_GENERATION`. Never resets wrong-code counter or lockout. |
| `read` | `GET /api/integration/v1/deliveries/:ref` | `200 OK` | Read-only summary (`deliveryId`, `dispatchRequestId`, `channelId`, `state`, `lifecycleCursor`, counters, evidence refs). Never exposes buyer address/phone dump, plaintext code, or verifier digest. |

### Payload Hash & Retry Rule

- Idempotency payload-hash comparison (`requestHashSha256`) uses the SHA-256 hex digest of the **exact raw HTTP request body**.
- **Retry requirement:** Saa9vi Shipping must persist and resend the **byte-identical stored body** on every retry (no regenerated timestamps, correlation IDs, or re-serialized key order). If Security/Saa9vi prefer canonical JSON field hashing instead of raw-body hashing, pin that choice before freezing `CONTRACT-v1.md`.

### Create Receipt Semantics (`DEC-106`, `DEC-111`)

- A verified `202` (new) or `200` (idempotent replay) response from `POST /api/integration/v1/deliveries` means the Driver Platform has **durably accepted** the dispatch request (`QUEUED`). On the Saa9vi side, this sets `dispatchStatus = ACCEPTED`.
- **`DELIVERY_ASSIGNED_V1` is assignment/tracking evidence only** and **never** changes `dispatchStatus` on the Saa9vi side.

---

## 3. Payload Contract, Limits & Strictness (`DEC-108`–`DEC-111`)

### Create Request Candidate Fields (`schemaVersion: 1`)

- **Strict validation (`DEC-111`):** Reject unknown fields at the top level **and** inside nested `pickup`, `drop`, and `location` objects (`z.strict()`). New fields are introduced only by bumping `schemaVersion`.
- **Deliberately excluded legacy fields (C2b must drop):** `orderId`, `itemCount`, and `requestedAt` (present in Saa9vi's earlier provisional builder) are **not** part of v1 and are rejected by `.strict()` validation.
- **`providerLane`:** **Removed** from the cross-repository wire contract (`DEC-107`) and rejected by `.strict()`. *(PR 4 removed `LOCAL_HUB` partner-null branching, requires every offered driver to belong to an `APPROVED` fleet partner covering the zone per `DEC-107`, and added nullable migration `0002_nullable_provider_lane.sql` to apply on shared DBs under `DP-11a`. Postgres writes still coalesce legacy `'LOCAL_FLEET_PARTNER'` until an authorized admin applies `0002`.)*
- **`saa9viZoneId`:** Holds the **same value** (the Saa9vi zone code) as `saa9viDispatchZoneRef` on Driver Platform's `OperationalZone` (§8).
- **`quoteRef`:** Optional nullable `string | null`, reserved and unused in v1 (`DEC-108`).
- **`maxDeliveryAttempts`:** Optional integer **`1`–`5`** on request (`DEC-110`; matches `CreateDeliveryCommandSchema` cap of `5`). Effective limit is `min(request.maxDeliveryAttempts, zone.maxDeliveryAttempts)`; when omitted, `zone.maxDeliveryAttempts` applies.
- **Prefixed opaque IDs (`DEC-110`):** Keep `min(2).max(120)` on `saa9viFulfillmentRef` and `channelId`; Saa9vi sends prefixed opaque strings (e.g., `ful_<id>`, `ch_<token>`), never raw internal database IDs.
- **`dispatchRequestId`:** `min(3).max(120)` (`edu-commerce` stores `varchar(64)`, generating `dr_<uuid>` at 39 chars).
- **`addressLine` (`DEC-110`):** Flat `string`, `min(3).max(240)`. Saa9vi joins non-empty address lines with `", "` and refuses payloads over 240 characters (`PAYLOAD_INVALID`) — **never truncated**.
- **`label`:** `min(1).max(120)`.
- **`phone` (`DEC-110`, `DEC-114` accepted via merged `edu-commerce` PR #126 and confirmed in PR #129):** Must be **E.164** (`^\+[1-9]\d{6,14}$`). **The Driver Platform validates E.164 only and never guesses a country code.** Per `DEC-114`, Saa9vi converts a bare ten-digit Indian mobile (`^[6-9]\d{9}$`) to `+91...` before sending and passes valid E.164 unchanged; leading-`0` and bare `91`-prefix forms stay **refused for pilot v1** with `PAYLOAD_INVALID` (revisit only if pilot traffic hits them).
- **`location` & `accuracyM` (`DEC-110`):** `{ lat, lng, accuracyM? }` or `null`, with `coordSource` in `BUYER_PIN | GEOCODED | MISSING`. `accuracyM` stays optional until the coordinate source (`coordAccuracyM`) is approved under Legal gates.

---

## 4. Request Signing — DRAFT (Pending Security Confirmation)

**Candidate baseline (NOT frozen until Security signs off):**
- Algorithm: `HMAC-SHA256` with constant-time comparison (`crypto.timingSafeEqual`).
- Separate key pairs for **outbound Saa9vi → Driver Platform** commands and **inbound Driver Platform → Saa9vi** events (never share one secret across both directions).
- Headers: `X-Key-Id`, `X-Timestamp` (integer unix seconds, max `±300 s` skew, atomic replay protection), `X-Signature` (lowercase `hex`).
- Dual-key rotation: `current` + `previous` active signing secrets (matching Saa9vi's `DEC-106` env naming).
- **Canonical signing string (draft — Security to confirm exact details before freeze):**
  `<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-exact-raw-body>`
  - Must explicitly pin down: **5 segments** (`<path-with-canonical-query>`) vs. **6 segments** (`<path>.<canonical query>`), query-string normalization/inclusion rule, **`v1=` prefix vs. plain lowercase hex** on `X-Signature`, using SHA-256 hex digest of the exact raw body (preferred over embedding raw body bytes), and credential scopes/revocation SLA.

---

## 5. Handover Verifier — DRAFT (Pending Security Confirmation & Partner #1 Call)

- **Plaintext code is never received from Saa9vi and never stored** by the Driver Platform (the Driver Platform receives it only ephemerally in memory when the rider enters it for verification). Riders never receive the expected code.
- **Approved invariants:** Strictly increasing `(deliveryId, verifierGeneration)` for new codes, single use, expiry, constant-time comparison, delivery-wide wrong-code counter and lockout (default 5 tries / 15 min), and **never resetting counters or lockouts on resend**.
- **Critical Security gaps to close before freeze (BLOCK PR 3):**
  1. **Offline brute-force protection:** A 6-digit numeric code has only `1,000,000` possibilities, so a slow hash alone (`scrypt`) **can still be brute-forced offline if the database leaks**. Require a **server-side secret/pepper held outside the database** (HMAC with secret manager/KMS secret, optionally paired with a memory-hard KDF), with versioned `algorithmLabel`.
  2. **Key custody & sharing (undefined — blocks PR 3):** `ADR-017 §8.1` has Saa9vi compute an HMAC using a per-delivery salt and a server-side secret, and the Driver Platform must recompute it when the rider enters the code — meaning **both sides must share the secret** (unless the architecture switches to an asymmetric/remote check). Security must define: who owns the secret, how it is provisioned/shared between Saa9vi and Driver Platform, how rotation works without breaking active deliveries, and the **exact byte layout** binding `salt`, `deliveryId`, and `verifierGeneration` (candidate proposal in `edu-commerce` PR `#131`: `"saa9vi-handover-v1" 0x1F deliveryId 0x1F verifierGeneration 0x1F saltHex 0x1F code`, `saltHex` = 32 lowercase hex chars).
- **Do not implement PR 3 or freeze the fixture as-is** until Security closes both items above. *(`docs/api/fixtures/set-handover-verifier.request.json` temporarily retains the schema's `DEMO_ONLY_PENDING_APPROVED_KDF` literal so tests stay green; **must be replaced in PR 3** before freezing `CONTRACT-v1.md`.)*
- **Partner #1 dependency:** Provisional default is Saa9vi-owned OTP (`ADR-017`). If Pilot Partner #1 requires generating its own OTP via API, amend this section before freezing.

---

## 6. Event Contract & Cancellation Semantics

- Canonical v1 event envelope: `{ event, version: 1, eventId, timestamp, dispatchRequestId, deliveryId, channelId, payload }`.
- Canonical events:
  - `DELIVERY_ASSIGNED_V1` — **evidence/tracking only**; never changes `dispatchStatus`.
  - `DELIVERY_PICKUP_CONFIRMED_V1`
  - `DELIVERY_OUT_FOR_DELIVERY_V1` (optional)
  - `DELIVERY_ATTEMPT_FAILED_V1`
  - `DELIVERY_DROPOFF_CONFIRMED_V1`
  - `DELIVERY_RETURNED_V1` — **evidence-only** until `ADR-011` defines commercial returns.
  - `DELIVERY_FAILED_V1`
  - `DELIVERY_CANCELLED_V1`
  - `DELIVERY_CANCEL_REFUSED_V1` — **canonical v1 event (`DEC-111`)**, emitted **strictly once** per refused cancel command.
- **Cancellation alignment:** `edu-commerce` records acknowledgement-first cancellation as accepted direction in `ADR-017 §8 item 8`. This repository continues to note formal cross-repo alignment status in `docs/adr/ADR-001-boundary.md` and `shared/stateMachine.ts` until owner ratification closes `DP-01`/`DP-02`.

---

## 7. Operational Timings, Retention & Pilot Mode

| Setting | Candidate Value | Guardrail / Note |
|---|---|---|
| Idempotency record retention | `30 days` | Safe **only** because `deliveries.dispatch_request_id` remains **permanently `UNIQUE`** in PostgreSQL so a late replay can never create a duplicate delivery. |
| Outbound Driver → Saa9vi webhook timeout | `10 s` | Configurable at cutover; external calls never run inside DB transactions. |
| Outbound Driver → Saa9vi max retries | `5` (exponential backoff → quarantine/DLQ) | **Separate** from Saa9vi's own outbound sender retry count (`8`). |
| Pilot dispatch mode | `SUPERVISED_SINGLE_PARTNER` (provisional) | Because automated dispatch (Section D / PR 5) is not yet built, supervised mode requires a **named Operations owner** starting each offer until PR 5 lands. |

---

## 8. Two-Allowlist Operations Checklist (`DEC-112`)

`edu-commerce` commercial zone configuration is **authoritative** for commercial eligibility. Driver Platform operational zones act as **defense in depth** (no live auto-sync API in v1). Whenever Operations adds, modifies, or disables a zone or pincode:

1. **Update order (prevents a window where Saa9vi sends a pincode the Driver Platform rejects):**
   - **Widening** (adding pincodes or increasing distance cap within `<= 7 km`): update Driver Platform `OperationalZone` **first**, then enable in `edu-commerce`.
   - **Narrowing** (removing pincodes, lowering cap, or disabling): update `edu-commerce` **first**, then mirror on Driver Platform.
2. Confirm `edu-commerce` commercial zone configuration (source of truth) and Driver Platform `OperationalZone` (`pincodes`, `localDistanceCapKm <= 7 km`, `maxDeliveryAttempts`, `enabled`) match.
3. Verify `OperationalZone.saa9viDispatchZoneRef` matches the **same Saa9vi zone code** sent as `saa9viZoneId` in `create` requests (§3), and record the change reason in audit logs on both sides under the same ticket.
4. Confirm at least one active, approved fleet partner and eligible drivers cover the zone before enabling commercial traffic.
5. Re-run the zone serviceability sanity check and record sign-off date and operator name.

---

## 9. Still Open (Blocking Final Freeze)

1. Pilot Partner #1 call answers (Rider PWA vs. API, OTP ownership, live GPS/webhooks, rate card/SLA/distance/cancel cutoff).
2. ~~Phone forms (`DEC-114`)~~ **Settled for pilot v1:** leading-`0` and bare `91`-prefix numbers stay refused with `PAYLOAD_INVALID` (revisit only if pilot traffic hits them).
3. Security confirmation on HMAC-SHA256 query-string/body-digest canonical string and separate outbound/inbound keys (§4).
4. Security confirmation on handover-verifier **key custody/sharing/rotation**, peppered HMAC/KDF construction, and exact byte layout binding salt, `deliveryId`, and `verifierGeneration` (§5 — **blocks PR 3**).
5. Owner ratification of `docs/adr/ADR-001-boundary.md` (`DP-01`).
6. Operations staffing confirmation for `SUPERVISED_SINGLE_PARTNER` mode vs. waiting for automated dispatch (PR 5).
7. Legal (`DP-10`, coordinate source, retention/masking), Finance (`ADR-018` cap), and `ADR-011` return workflow (`DP-09`).
