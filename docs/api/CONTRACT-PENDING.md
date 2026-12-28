# Integration Contract Status (Pending Stage 0 Freeze)

**Status:** Pending contract freeze — live integration is **disabled**.

## Four Service Operations

| Operation | Route (Prototype) | Idempotency / Ordering | Notes |
|---|---|---|---|
| `create` | `POST /api/integration/v1/deliveries` | Unique `dispatchRequestId` | Durable command inbox written before processing; checks operational zone & 7 km cap |
| `cancel` | `POST /api/integration/v1/deliveries/cancel` | State-aware by `dispatchRequestId` | Acknowledgement-first cancellation pending ADR-017 amendment |
| `setHandoverVerifier` | `POST /api/integration/v1/handover-verifiers` | Strictly increasing `(deliveryId, verifierGeneration)` | Never accepts plaintext code; never resets wrong-code counter or lock |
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
