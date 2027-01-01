# Integration Contract Status (Pending Stage 0 Freeze)

**Status:** Pending contract freeze — live integration is **disabled**.  
**Candidate draft:** See [`CONTRACT-v1-CANDIDATE.md`](CONTRACT-v1-CANDIDATE.md) (draft only, **not frozen**; this file remains active until Security sign-off, Pilot Partner #1 OTP confirmation, and owner freeze approval).

## Four Service Operations

| Operation | Route (Prototype) | Idempotency / Ordering | Notes |
|---|---|---|---|
| `create` | `POST /api/integration/v1/deliveries` | Unique `dispatchRequestId` | Durable command inbox written before processing; checks operational zone & 7 km cap |
| `cancel` | `POST /api/integration/v1/deliveries/cancel` | State-aware by `dispatchRequestId` | Current immediate cancel on `QUEUED`/`ASSIGNING` is **prototype behavior only**, not an approved commercial cancellation policy; acknowledgement-first cancellation remains pending ADR-017 amendment |
| `setHandoverVerifier` | `POST /api/integration/v1/handover-verifiers` | Strictly increasing `(deliveryId, verifierGeneration)` | **Invariant:** Never accepts plaintext code and **never resets wrong-code counters or handover lockouts** (must be enforced in conformance tests) |
| `read` | `GET /api/integration/v1/deliveries/:ref` | Read-only | Returns state, counters, evidence refs, and cursor without PII dump |

## Security & Signing (Pending Details)

- Mandatory `HMAC-SHA256` with `X-Timestamp` and `X-Signature`.
- Proposed signing string: `<unix-timestamp>.<exact-raw-http-body>`.
- Timestamp skew limit: 300 seconds (5 minutes) with replay cache.
- **Pending freeze:** exact key identifier header, signature encoding (`hex` vs `base64url`), canonicalisation rules, credential scopes, rotation/revocation protocol, and approved cryptographic KDF for handover verifier derivation.

## Canonical Event Envelope

```json
{
  "event": "DELIVERY_ASSIGNED_V1",
  "version": 1,
  "eventId": "uuid",
  "timestamp": "RFC3339 UTC timestamp",
  "dispatchRequestId": "FUL-8421:1",
  "deliveryId": "del_1001",
  "channelId": "opaque-routing-context",
  "payload": {}
}
```

## Required Elements Before Freezing `docs/api/CONTRACT-v1.md`

Live integration remains **disabled** until the frozen versioned specification covers:
- Request and response JSON schemas (required vs. optional fields) for all four operations.
- HTTP status and error-code mapping (including `401`, `409`, `422`).
- Authentication headers, canonical signature bytes, and key identifier (`keyId`).
- Credential scopes and key rotation/revocation protocol.
- Idempotency retention window and retry semantics.
- Event envelope schema, ordering expectations, delivery guarantees, and consumer deduplication rules.
- Timeouts, retry policy, and reconciliation behavior.
- Handover-verifier derivation (approved KDF), storage, expiration rules, and wrong-code counter/lockout preservation invariant.
