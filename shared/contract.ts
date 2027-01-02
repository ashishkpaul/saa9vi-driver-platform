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
    '<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-raw-body> (5 segments; v1= prefix pending Security sign-off)',
  timestampSkewLimitSeconds: 300,
  operations: ['create', 'cancel', 'setHandoverVerifier', 'read'] as const,
  pendingDetails: [
    'Confirm 5-segment canonical signing string (path+canonicalQuery as one segment) & v1= prefix on X-Signature (update ADR-017 §8.3 item 5 from legacy timestamp.rawBody)',
    'Split outbound vs inbound signing secret env names, keyId header casing & dual-key rotation SLA (DP-04)',
    'Confirm PostgreSQL replay store for eventId / Idempotency-Key (keeping Redis for ephemeral presence under DP-11d)',
    'Exact OAuth/mTLS/service credential scopes for non-human callers',
    'Frozen OpenAPI 3.1 contract & shared JSON Schema fixtures',
    'Handover verifier key custody (Option A shared pepper vs Option B remote check), domain separation (deliveryId, verifierGeneration, salt, code), replacing DEMO_ONLY_PENDING_APPROVED_KDF (PR 3)',
    'Webhook/event delivery endpoint URLs & acknowledgement timeout policy',
  ],
} as const;

export const OPEN_GOVERNANCE_GATES: readonly GovernanceGate[] = [
  {
    id: 'GATE-01',
    gate: 'Facts-only boundary ADR (saa9vi-driver-platform/ADR-001)',
    status: 'PENDING',
    owner: 'Architecture / Repo Owner',
    requiredClosure: 'Owner ratification required for facts-only boundary (distinct from accepted edu-commerce/ADR-001 Seller/Channel tenancy).',
  },
  {
    id: 'GATE-02',
    gate: 'API contract & request signing (DP-04)',
    status: 'PENDING',
    owner: 'Security + Platform + Saa9vi Shipping',
    requiredClosure: 'Confirm 5-segment string, v1= prefix, separate outbound/inbound keys, PG replay store, align ADR-017 §8.3, and freeze OpenAPI.',
  },
  {
    id: 'GATE-03',
    gate: 'Event contract & handover verifier (PR 3)',
    status: 'PENDING',
    owner: 'Security + Partner #1 + Saa9vi Shipping',
    requiredClosure: 'Decide secret custody (Option A shared pepper vs B remote check), domain-separated layout, Partner #1 OTP ownership, and replace DEMO_ONLY_PENDING_APPROVED_KDF.',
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
    requiredClosure: 'A, B, C1, C2a, #128, #129, #130, and #131 (2fe2a00, DEC-116: dr_<uuid>, full-qty v1 review rule, ManageSellerDispatch off base role until pilot) merged; C2b and PR D stay blocked until Stage 0 freeze. Rebuild worker RequestContext marker after JobQueue deserialize.',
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
