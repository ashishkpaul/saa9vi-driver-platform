# Integration Contract Status (Superseded Pointer — Not Frozen)

**Status:** **Superseded by [`CONTRACT-v1-CANDIDATE.md`](CONTRACT-v1-CANDIDATE.md)** — do **not** treat this file as an active wire specification.  
**Live Saa9vi Shipping integration:** **DISABLED** (`503 LIVE_INTEGRATION_DISABLED`, fail-closed).  
**Production cutover:** **NOT APPROVED**.

## Current Summary (Read `CONTRACT-v1-CANDIDATE.md` for Authoritative Draft Details)

- **Four operations (all gated behind `503 LIVE_INTEGRATION_DISABLED`):**
  - `POST /api/integration/v1/deliveries` (`202 Accepted` new / `200 OK` replay; locked 6-field `CreateDeliveryResponseSchema`)
  - `POST /api/integration/v1/deliveries/cancel` (`200 OK`; one-shot `cancel:${dispatchRequestId}`; terminal states return synchronous `CANCEL_REFUSED` without emitting `DELIVERY_CANCEL_REFUSED_V1`)
  - `POST /api/integration/v1/handover-verifiers` (`200 OK`; `hmac-sha256-pepper-v1`, Option A 32-byte pepper, `0x1F` UTF-8 layout, max 2 live versions)
  - `GET /api/integration/v1/deliveries/:ref` (`200 OK`; read-only summary, no PII dump or verifier digest)
- **Request signing (`DEC-117`, implemented locally):** 5-segment canonical string `<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-exact-raw-body>`, headers `X-Key-Id`, 10-digit `X-Timestamp` (`±300 s`), and `X-Signature: v1=<64 lowercase hex>`. Synchronous HTTP responses are unsigned over TLS 1.2+ with echoed `dispatchRequestId`.
- **Canonical event envelope (`DP-05`):** Strict per-event discriminated union in `shared/schemas.ts` (`CanonicalEventEnvelopeSchema`). `DELIVERY_CANCEL_REFUSED_V1` carries `{ reason, finalRefusal: true }` across all refusal paths.
- **Still open before freezing `docs/api/CONTRACT-v1.md`:** inbound event signing env var names and signed-push endpoint URL (`PR D`), `edu-commerce` `ADR-017 §8.3` payload/signing reference alignment (`DP-02`), Legal retention/masking/consent approval (`DP-10`), Ops staffing confirmation (`SUPERVISED_SINGLE_PARTNER` vs. PR 5), and explicit owner freeze authorization.
