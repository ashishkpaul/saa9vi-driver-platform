# Saa9vi Driver Platform — Integration Contract v1 (Candidate / Draft)

**Status:** **CANDIDATE / DRAFT — NOT FROZEN**  
**Last updated:** 1 January 2027  
**Repository:** `saa9vi-driver-platform`  
**Live Saa9vi Shipping integration:** **DISABLED** (`503 LIVE_INTEGRATION_DISABLED`, fail-closed)  
**Production cutover:** **NOT APPROVED**  
**Companion status:** `docs/api/CONTRACT-PENDING.md` remains active until this candidate is formally frozen as `docs/api/CONTRACT-v1.md`.

> **Freeze Gate:** Do **not** rename or promote this file to `docs/api/CONTRACT-v1.md` until:
> 1. ~~Pilot Partner #1 confirms handover OTP ownership~~ — **Confirmed (2 Jan 2027): Saa9vi-owned OTP (`ADR-017 §8.1`) for Pilot #1 via the Saa9vi Rider PWA.** *(External partner-owned OTP requires a future v2/adapter ADR.)*
> 2. ~~Security confirms the HMAC-SHA256 signing details (§4) and the peppered handover-verifier construction (§5)~~ — **Owner-approved defaults recorded in `DEC-117` (`edu-commerce` PR `#133`, `93eb454`, acting as Security reviewer; no external audit); Option A pepper provisioning/handoff procedure approved (2 Jan 2027). Driver Platform signing (`v1=`, 5-segment), PR 3 (`hmac-sha256-pepper-v1`), synchronous response-signing decision (unsigned over TLS), locked `create` response shape (`202`/`200`), §7 retry sync (`6`), and draft OpenAPI 3.1 spec (`docs/api/openapi-v1-candidate.json`) are updated locally.** Still open before freeze: inbound event env var names, signed-push transport confirmation, and Legal sign-off on 30-day verifier purge.
> 3. ~~The owner explicitly ratifies `docs/adr/ADR-001-boundary.md`~~ — **Accepted by owner (`ashishkpaul`, 2 Jan 2027; commit SHA pending push to GitHub `main`).** Separate explicit owner authorization is still required to freeze `CONTRACT-v1.md`.

---

## 1. System Boundary & Workflow Scope (`DEC-107`, `DEC-113`)

- **Lane vs. partner (`DEC-107`):** Saa9vi Shipping selects the **lane/provider type** and sends **one create request per delivery**. Inside the local lane, the Driver Platform selects the **fleet partner and driver**. Drivers Saa9vi itself hires belong to a **Saa9vi-owned fleet partner** (no special hub-direct case; `providerLane` leaves the cross-repository wire contract).
- **Workflow scope (`DEC-113`, accepted via merged `edu-commerce` PR #125):** **Direct single-leg local delivery** (`seller → one rider → buyer`, within the `7 km` cap; Saa9vi historical provider code `local-hub`) is the **only workflow in v1**. Two-leg local hubs and national/courier shipping are separate, gated workflows.
- **No money movement (`DEC-108`):** No buyer charges, fees, commissions, rider payouts, or partner settlements exist in the Driver Platform (`ADR-018` remains `Proposed`). Live checkout quotes are **out of v1**; optional nullable `quoteRef` is reserved and carries no meaning.
- **Confirmed Pilot #1 OTP ownership (2 Jan 2027):** **Saa9vi Shipping owns handover-code generation (`ADR-017 §8.1`)** for Pilot #1 running on the Saa9vi Rider PWA. *(If a later external fleet insists on generating its own OTP via API, handle it as a separate v2/adapter ADR.)*

---

## 2. Service Operations (Wire Names per `DEC-109`)

All four operations remain gated behind `503 LIVE_INTEGRATION_DISABLED` until contract freeze and explicit owner cutover approval. *(All four route paths below match `server/app.ts` lines 652–713.)*

| Operation | Method & Route | Success Status | Idempotency Key & Conflict Rule (`DEC-111`) |
|---|---|---|---|
| `create` | `POST /api/integration/v1/deliveries` | `202 Accepted` (new), `200 OK` (idempotent replay) | `dispatchRequestId` (permanently `UNIQUE` on `deliveries.dispatch_request_id`!). Matching payload hash replays `200`; mismatched payload hash returns `409 IDEMPOTENCY_CONFLICT`. **After 30-day inbox retention**, a late `create` replay finds the permanent delivery row and returns a clear `409 IDEMPOTENCY_CONFLICT` (never a `500`) — Saa9vi C2b treats this as **"read the delivery, do not re-create"**. |
| `cancel` | `POST /api/integration/v1/deliveries/cancel` | `200 OK` | `cancel:${dispatchRequestId}` — **one-shot per `dispatchRequestId`**. Matching payload hash replays `200` with `idempotentReplay: true` (no duplicate events); mismatched payload hash returns `409 IDEMPOTENCY_CONFLICT`. A **`CANCEL_REFUSED` (`DELIVERY_CANCEL_REFUSED_V1`) outcome is final** (matching `ADR-017 §8 item 8`), so a later cancel with different content gets `409`, not a second attempt. On a **first-ever** cancel arriving when the delivery is already in a terminal state (`DELIVERED`, `RETURNED`, `FAILED`), the API returns synchronous `200` with `outcome: "CANCEL_REFUSED"` and emits **no** `DELIVERY_CANCEL_REFUSED_V1` event. |
| `setHandoverVerifier` | `POST /api/integration/v1/handover-verifiers` | `200 OK` | `${deliveryId}:gen:${verifierGeneration}`. **Approved replay rule:** identical payload hash returns `200` idempotent replay (`idempotentReplay: true`); mismatched payload hash returns `409 IDEMPOTENCY_CONFLICT`; strictly lower generation returns `409 STALE_VERIFIER_GENERATION`. Never resets wrong-code counter or lockout. |
| `read` | `GET /api/integration/v1/deliveries/:ref` | `200 OK` | Read-only summary (`deliveryId`, `dispatchRequestId`, `channelId`, `state`, `lifecycleCursor`, counters, evidence refs). Never exposes buyer address/phone dump, plaintext code, or verifier digest. |

### Payload Hash & Retry Rule

- Idempotency payload-hash comparison (`requestHashSha256`) uses the SHA-256 hex digest of the **exact raw HTTP request body**.
- **Retry requirement:** Saa9vi Shipping must persist and resend the **byte-identical stored body** on every retry (no regenerated timestamps, correlation IDs, or re-serialized key order). If Security/Saa9vi prefer canonical JSON field hashing instead of raw-body hashing, pin that choice before freezing `CONTRACT-v1.md`.

### Create Receipt Semantics & Locked Response Shape (`DEC-106`, `DEC-111`)

- A verified `202 Accepted` (new) or `200 OK` (idempotent replay) response from `POST /api/integration/v1/deliveries` means the Driver Platform has **durably accepted** the dispatch request (`QUEUED`). On the Saa9vi side, this sets `dispatchStatus = ACCEPTED`.
- **Exact JSON shape (identical for both `202` and `200`, enforced by strict `CreateDeliveryResponseSchema` and fixtures `create-delivery.response-202.json` / `create-delivery.response-200-replay.json`):**
  `{ "idempotentReplay": boolean, "deliveryId": string, "dispatchRequestId": string, "state": DeliveryState, "operationalZoneCode": string, "lifecycleCursor": number }`
  - `edu-commerce` C2b must align its provisional `DISPATCH_RECEIPT_V1` parser and fake-driver status code (`201` → `202` new / `200` replay) to this exact shape before live traffic.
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

## 4. Request Signing — `DEC-117` Owner Security Sign-Off (Contract Still Draft)

**Signed off on 2 Jan 2027 (`DEC-117`, `edu-commerce` PR `#133`, commit `93eb454`; owner acting as Security reviewer, no external audit).** Code implementation and `CONTRACT-v1.md` freeze remain gated on the remaining open items below:
- **Algorithm & comparison:** `HMAC-SHA256` with constant-time comparison (`crypto.timingSafeEqual`).
- **Separate key pairs per direction:** outbound Saa9vi → Driver Platform commands and inbound Driver Platform → Saa9vi events (never share one secret). Dual-key rotation (`current` + `previous`), ≥ 32 random bytes stored in a secret manager, startup-validated, never in DB or logs.
- **Rotation & revocation:** 90-day rotation interval; emergency revocation target ≤ 1 hour.
- **Scopes:** outbound key limited to the 4 `/api/integration/v1/*` routes; inbound key limited to the single Saa9vi events endpoint.
- **Headers:** `X-Key-Id` (1–64 chars `[A-Za-z0-9_-]`; unknown key IDs refused generically without listing valid keys), `X-Timestamp` (10-digit Unix seconds, max `±300 s` skew), and **`X-Signature: v1=<64 lowercase hex>`** on both repositories *(implemented locally in Driver Platform `server/modules/signing/hmac.ts` and verified against `edu-commerce` C2b / Python vectors)*. `Idempotency-Key` is **not** part of the signed string (covered via `dispatchRequestId` in the signed body).
- **Canonical signing string (5 dot-separated segments):**
  `<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-exact-raw-body>`
  - `method` uppercase; `path` exactly as sent (no normalization); if a query exists, append `?` + params sorted by key then value with uppercase RFC 3986 percent-encoding (no trailing `?` when absent); body digest is lowercase SHA-256 hex of the exact wire bytes.
- **Synchronous HTTP response signing decision (2 Jan 2027):** **Unsigned over TLS 1.2+** (responses rely on verified server TLS certificates, HMAC-authenticated outbound requests, and exact echoed `dispatchRequestId` correlation). Do **not** keep or introduce the legacy `<timestamp>.<rawBody>` response-signature scheme. Any future requirement for signed synchronous responses must use a dedicated `DEC-117` amendment (5-segment `v1=` format with a separate key).
- **Replay store:** **PostgreSQL** (`eventId` inbound; `Idempotency-Key` + raw-body hash outbound). Redis remains reserved for ephemeral presence (`DP-11d`).
- **Still open before freeze:** inbound event env var names, signed-push event transport confirmation, and frozen OpenAPI 3.1 contract.

---

## 5. Handover Verifier — `DEC-117` Design Signed Off (PR 3 Still Blocked on Partner #1 & Provisioning)

- **Plaintext code is never received from Saa9vi and never stored** by the Driver Platform (received only ephemerally in memory when the rider enters it for verification). Operations staff and riders never receive the plaintext code, salt, or verifier.
- **Approved invariants:** Strictly increasing `(deliveryId, verifierGeneration)` for new codes, single use, expiry, constant-time comparison, delivery-wide wrong-code counter and lockout (5 tries / 15 min), and **never resetting counters or lockouts on resend**.
- **`DEC-117` Security design (2 Jan 2027, `edu-commerce` PR `#133`, `93eb454`; owner acting as Security reviewer, no external audit):**
  1. **Custody — Option A:** dedicated 32-byte random pepper per environment, separate from signing keys, stored in each side's secret manager (never in DB or logs).
  2. **Provisioning & handoff procedure (owner-approved, 2 Jan 2027):** Owner/Ops generates one 32-byte random pepper per environment (`openssl rand -hex 32`) directly inside **Secret Manager** (separate secrets for dev/staging/prod; never in Git, DB, logs, email, or chat). Both `edu-commerce` and `saa9vi-driver-platform` read from their own IAM-scoped secret entry (if separate cloud projects, transfer once via KMS/encrypted secret-manager copy). Rotate every 90 days with a new `algorithmLabel` (max 2 live versions), and immediately on suspected leak.
  3. **Construction & byte layout (UTF-8):** `verifier = HMAC-SHA256(pepper, msg)` → 64 lowercase hex chars, where `msg = "saa9vi-handover-v1" 0x1F deliveryId 0x1F verifierGeneration 0x1F saltHex 0x1F code` (`0x1F` = ASCII unit separator; `verifierGeneration` = base-10 integer string with no leading zeros; `saltHex` = 32 lowercase hex chars / 16 random bytes; `code` = 6 ASCII digits).
  4. **`algorithmLabel` & rotation:** `hmac-sha256-pepper-v1` (implemented in PR 3; replaced `DEMO_ONLY_PENDING_APPROVED_KDF`). Max **2 live versions** during rotation; issued codes verify under their original label until expiry. 90-day scheduled rotation; immediate new label + secret on suspected leak.
  5. **Retention:** purge/null verifier rows 30 days after terminal state (aligned with proposed `DP-10`; **still subject to Legal sign-off**).
- **PR 3 implemented locally (2 Jan 2027):** `shared/schemas.ts`, `shared/types.ts`, `server/modules/handover/verifier.ts`, `docs/api/fixtures/set-handover-verifier.request.json`, seed/fake adapter, and conformance tests now enforce `hmac-sha256-pepper-v1`, 32-char lowercase hex `saltHex`, 64-char lowercase hex `verifierHex`, `0x1F` UTF-8 layout, and max 2 live rotation versions. *(Legal sign-off on 30-day verifier purge stays open.)*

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
  - `DELIVERY_CANCEL_REFUSED_V1` — **canonical v1 event (`DEC-111`)**, emitted **strictly once** per refused non-terminal cancel command with `{ reason, finalRefusal: true }` (both post-pickup cancel and manual `CANCEL_REQUESTED` refusal paths). Terminal deliveries (`DELIVERED`, `RETURNED`, `FAILED`) return synchronous `outcome: "CANCEL_REFUSED"` without emitting a refusal event.
- **Strict per-event validation (`DP-05`):** `CanonicalEventEnvelopeSchema` validates every event via a strict discriminated union on `event` (rejecting unknown or legacy payload keys).
- **Cancellation alignment:** `edu-commerce` records acknowledgement-first cancellation as accepted direction in `ADR-017 §8 item 8`. Formal cross-repo alignment still tracks `edu-commerce` `ADR-017 §8.3` payload/signing reference updates (`DP-02`).

---

## 7. Operational Timings, Retention & Pilot Mode

| Setting | Candidate Value | Guardrail / Note |
|---|---|---|
| Idempotency record retention | `30 days` | Safe **only** because `deliveries.dispatch_request_id` remains **permanently `UNIQUE`** in PostgreSQL so a late replay can never create a duplicate delivery. |
| Outbound Driver → Saa9vi webhook timeout | `10 s` | Configurable at cutover; external calls never run inside DB transactions. |
| Outbound Driver → Saa9vi max retries | `5` (exponential backoff → quarantine/DLQ) | **Separate** from Saa9vi's own outbound sender retry count (`6` attempts; backoff `[30, 120, 600, 1800, 7200]` s per approved C2b policy). |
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

1. ~~Pilot Partner #1 OTP ownership~~ **Confirmed (2 Jan 2027): Saa9vi-owned OTP (`ADR-017 §8.1`) for Pilot #1 Rider PWA.** *(Still open for pilot ops: live GPS/webhooks, rate card/SLA/distance/cancel cutoff for any external fleet partner.)*
2. ~~Phone forms (`DEC-114`)~~ **Settled for pilot v1:** leading-`0` and bare `91`-prefix numbers stay refused with `PAYLOAD_INVALID` (revisit only if pilot traffic hits them).
3. ~~Security confirmation on HMAC-SHA256 signing details (§4)~~ **Signed off in `DEC-117` (`edu-commerce` PR `#133`, `93eb454`; owner acting as Security reviewer), implemented locally in Driver Platform (`v1=`, 5-segment, dual-key rotation, C2b/Python vectors), synchronous HTTP responses decided as unsigned over TLS (echoing `dispatchRequestId`), and `create` `202`/`200` JSON response shape locked.** Still open: inbound event env var names and signed-push transport confirmation.
4. ~~Security confirmation on handover-verifier custody & byte layout (§5)~~ **Signed off in `DEC-117` (`Option A`, `0x1F` layout, `hmac-sha256-pepper-v1`), Secret Manager procedure & Saa9vi-owned OTP confirmed, and PR 3 implemented locally (2 Jan 2027).** Still open before freeze: Legal retention sign-off on 30-day purge.
5. ~~Owner ratification of `docs/adr/ADR-001-boundary.md` (`DP-01`)~~ **Accepted by owner (`ashishkpaul`, 2 Jan 2027; commit SHA pending push to GitHub `main`).**
6. Operations staffing confirmation for `SUPERVISED_SINGLE_PARTNER` mode vs. waiting for automated dispatch (PR 5).
7. Legal (`DP-10`, coordinate source, retention/masking), Finance (`ADR-018` cap), and `ADR-011` return workflow (`DP-09`).
