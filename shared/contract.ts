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
  proposedSigningHeaders: ['X-Timestamp', 'X-Signature'] as const,
  proposedCanonicalSigningString:
    'Pending Security alignment: 5-segment vs 6-segment canonical string & v1= signature prefix',
  timestampSkewLimitSeconds: 300,
  operations: ['create', 'cancel', 'setHandoverVerifier', 'read'] as const,
  pendingDetails: [
    'Canonical signing string (5-segment vs 6-segment) & X-Signature v1= prefix vs plain hex',
    'Exact key identifier header & rotation/revocation protocol (DP-04)',
    'Exact OAuth/mTLS/service credential scopes for non-human callers',
    'Frozen OpenAPI 3.1 contract & shared JSON Schema fixtures',
    'Approved handover-verifier KDF replacing DEMO_ONLY_PENDING_APPROVED_KDF (PR 3)',
    'Webhook/event delivery endpoint URLs & acknowledgement timeout policy',
  ],
} as const;

export const OPEN_GOVERNANCE_GATES: readonly GovernanceGate[] = [
  {
    id: 'GATE-01',
    gate: 'New-repository boundary ADR (ADR-001)',
    status: 'PENDING',
    owner: 'Architecture / Repo Owner',
    requiredClosure: 'ADR-001 is Proposed; owner ratification required for the facts-only boundary.',
  },
  {
    id: 'GATE-02',
    gate: 'API contract & request signing (DP-04)',
    status: 'PENDING',
    owner: 'Security + Platform + Saa9vi Shipping',
    requiredClosure: 'Resolve 5- vs 6-segment canonical string, v1= prefix, key rotation, and freeze OpenAPI.',
  },
  {
    id: 'GATE-03',
    gate: 'Event contract & handover verifier (PR 3)',
    status: 'PENDING',
    owner: 'Security + Partner #1 + Saa9vi Shipping',
    requiredClosure: 'Choose verifier KDF/custody, Partner #1 OTP ownership, and replace DEMO_ONLY_PENDING_APPROVED_KDF.',
  },
  {
    id: 'GATE-04',
    gate: 'Cancellation sequence (ADR-017 §8 item 8)',
    status: 'CONFLICT_AMENDMENT_REQUIRED',
    owner: 'Saa9vi Architecture',
    requiredClosure: 'Formally amend and accept ADR-017 before acknowledgement-first cancellation is final.',
  },
  {
    id: 'GATE-05',
    gate: 'edu-commerce dispatch plugin (C2b & PR D)',
    status: 'PLAN_ONLY',
    owner: 'Saa9vi Commerce Owner',
    requiredClosure: 'A, B, C1, C2a, #128, and #129 complete; C2b and PR D stay blocked until Stage 0 freeze.',
  },
  {
    id: 'GATE-06',
    gate: 'Return workflow (ADR-011)',
    status: 'PENDING',
    owner: 'Saa9vi Commerce / Operations',
    requiredClosure: 'Define return authority, stock restoration, and refund policy. RETURNED remains evidence-only.',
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
