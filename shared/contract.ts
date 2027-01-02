import type { GovernanceGate } from './types.ts';

/**
 * Contract-pending integration metadata.
 * Exact key identifiers, signature encoding, canonicalisation, KDF construction,
 * scopes, and rotation protocol MUST be frozen in the Stage 0 OpenAPI/security specification
 * before any live integration is enabled.
 */
export const INTEGRATION_CONTRACT = {
  mode: 'MOCK_LOCAL_ONLY' as const,
  liveIntegrationEnabled: false,
  proposedSigningAlgorithm: 'HMAC-SHA256',
  proposedSigningHeaders: ['X-Key-Id', 'X-Timestamp', 'X-Signature'] as const,
  proposedCanonicalSigningString:
    '<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-raw-body> (5 segments; X-Signature: v1=<64 lowercase hex> per DEC-117, pending freeze)',
  timestampSkewLimitSeconds: 300,
  operations: ['create', 'cancel', 'setHandoverVerifier', 'read'] as const,
  pendingDetails: [
    'DEC-117 (edu-commerce PR #133, 93eb454; owner acting as Security reviewer, no external audit) 5-segment canonical string, X-Signature: v1=<64 lowercase hex>, dual-key rotation, and shared C2b/Python vectors implemented locally on Driver Platform',
    'Synchronous HTTP responses decided as unsigned over TLS 1.2+ with echoed dispatchRequestId (no legacy <timestamp>.<rawBody> response signing); create 202/200 JSON shape locked (CreateDeliveryResponseSchema); Saa9vi C2b retry count synced to 6 ([30, 120, 600, 1800, 7200] s)',
    'Frozen OpenAPI 3.1 contract, inbound event env var names, and signed-push event transport confirmation',
    'DEC-117 Option A (32-byte shared pepper per env), 0x1F-separated HMAC-SHA256 layout, algorithmLabel hmac-sha256-pepper-v1 (max 2 live versions, 90d rotation), and 5 tries / 15-min lock implemented locally (PR 3). 30d purge still pending Legal sign-off',
    'Partner #1 OTP ownership confirmed (2 Jan 2027): Saa9vi-owned OTP (ADR-017 §8.1) for Pilot #1 via Saa9vi Rider PWA',
    'Webhook/event delivery endpoint URLs & acknowledgement timeout policy',
  ],
} as const;

export const OPEN_GOVERNANCE_GATES: readonly GovernanceGate[] = [
  {
    id: 'GATE-01',
    gate: 'Facts-only boundary ADR (saa9vi-driver-platform/ADR-001)',
    status: 'ACCEPTED',
    owner: 'Architecture / Repo Owner',
    requiredClosure: 'Accepted by owner (ashishkpaul) on 2 Jan 2027 (commit SHA pending push to GitHub main). Live integration remains disabled (503 LIVE_INTEGRATION_DISABLED). Distinct from accepted edu-commerce/ADR-001.',
  },
  {
    id: 'GATE-02',
    gate: 'API contract & request signing (DP-04)',
    status: 'PENDING',
    owner: 'Security + Platform + Saa9vi Shipping',
    requiredClosure: 'DEC-117 5-segment signing, X-Key-Id, X-Signature: v1=<64 lowercase hex>, dual-key rotation, shared C2b/Python vectors, TLS-only unsigned synchronous response decision, and locked create 202/200 JSON shape complete locally. Still open: inbound event env var names, signed-push transport, and OpenAPI freeze.',
  },
  {
    id: 'GATE-03',
    gate: 'Event contract & handover verifier (PR 3)',
    status: 'PENDING',
    owner: 'Security + Partner #1 + Saa9vi Shipping',
    requiredClosure: 'PR 3 implemented locally (hmac-sha256-pepper-v1, Option A 32-byte pepper, 0x1F layout, max 2 live versions, fixture/schema updated, conformance tests added). Still open: Legal sign-off on 30d purge and final event contract freeze.',
  },
  {
    id: 'GATE-04',
    gate: 'Cancellation sequence (ADR-017 §8 item 8)',
    status: 'CONFLICT_AMENDMENT_REQUIRED',
    owner: 'Saa9vi Architecture',
    requiredClosure: 'Align ADR-017 §8.3 payload/signing refs and formally accept acknowledgement-first cancellation with DELIVERY_CANCEL_REFUSED_V1.',
  },
  {
    id: 'GATE-05',
    gate: 'edu-commerce dispatch plugin (C2b & PR D)',
    status: 'PLAN_ONLY',
    owner: 'Saa9vi Commerce Owner',
    requiredClosure: 'A, B, C1, C2a, #128-#133 merged (DEC-116, CI, DEC-117). C2b approved for fake driver only (DISPATCH_ENABLED off by default); PR D and live driver cutover remain blocked until Stage 0 freeze. Rebuild worker RequestContext marker after JobQueue deserialize.',
  },
  {
    id: 'GATE-06',
    gate: 'Return workflow (ADR-011 §8)',
    status: 'PENDING',
    owner: 'Saa9vi Commerce / Operations',
    requiredClosure: 'ADR-011 §8 direction accepted in DEC-116 (PR #131, 2fe2a00): receipt/condition check, explicit restock (no blind Shipped->Cancelled auto-restock), seller Razorpay refund. Nothing built; delivery-fee bearer (ADR-018), refund SLA, and disputes stay open. RETURNED remains evidence-only.',
  },
  {
    id: 'GATE-07',
    gate: 'Privacy & retention policy',
    status: 'PENDING',
    owner: 'Legal',
    requiredClosure: 'Approve 15-minute masking, 30-day purge, location consent, and statutory retention interaction.',
  },
  {
    id: 'GATE-08',
    gate: 'Pilot operations & branch protection',
    status: 'PENDING',
    owner: 'Operations / Repo Owner',
    requiredClosure: 'Approve pilot pincodes/partners, incident runbooks, and enable branch protection on main.',
  },
  {
    id: 'GATE-09',
    gate: 'Shared DB migration 0002 (DP-11a)',
    status: 'PENDING',
    owner: 'Authorized DB Admin',
    requiredClosure: 'Baseline 0000+0001 and apply 0002_nullable_provider_lane.sql on shared Cloud SQL.',
  },
  {
    id: 'GATE-10',
    gate: 'Managed Redis presence store (DP-11d)',
    status: 'PENDING',
    owner: 'Infrastructure / Repo Owner',
    requiredClosure: 'Approve Redis provisioning before replacing the injectable ephemeral PresenceStore.',
  },
  {
    id: 'GATE-11',
    gate: 'Fees, commissions & payouts (ADR-018)',
    status: 'NOT_DECIDED',
    owner: 'Finance / Legal',
    requiredClosure: 'Out of scope. No money movement in Driver Platform.',
  },
];
