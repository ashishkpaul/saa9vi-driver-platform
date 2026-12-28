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
  proposedCanonicalSigningString: '<unix-timestamp>.<exact-raw-http-body>',
  timestampSkewLimitSeconds: 300,
  operations: ['create', 'cancel', 'setHandoverVerifier', 'read'] as const,
  pendingDetails: [
    'Exact key identifier header & rotation/revocation protocol',
    'Exact signature encoding (hex vs base64url) & canonicalisation rules',
    'Exact OAuth/mTLS/service credential scopes for non-human callers',
    'Frozen OpenAPI 3.1 contract & shared JSON Schema fixtures',
    'Approved cryptographic KDF for handover verifier derivation',
    'Webhook/event delivery endpoint URLs & acknowledgement timeout policy',
  ],
} as const;

export const OPEN_GOVERNANCE_GATES: readonly GovernanceGate[] = [
  {
    id: 'GATE-01',
    gate: 'New-repository boundary ADR',
    status: 'PENDING',
    owner: 'Architecture / Repo Owner',
    requiredClosure: 'Author and accept the independent Driver Platform facts-only boundary ADR.',
  },
  {
    id: 'GATE-02',
    gate: 'API contract (OpenAPI)',
    status: 'PENDING',
    owner: 'Platform + Saa9vi Shipping',
    requiredClosure: 'Freeze OpenAPI for create, cancel, setHandoverVerifier, read, scopes, and request signing.',
  },
  {
    id: 'GATE-03',
    gate: 'Event contract (JSON Schema)',
    status: 'PENDING',
    owner: 'Platform + Saa9vi Shipping',
    requiredClosure: 'Freeze envelope, event names, DELIVERY_CANCEL_REFUSED_V1 status, signatures, and mapping.',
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
    gate: 'Vendure plugin foundation (PR #108)',
    status: 'PLAN_ONLY',
    owner: 'Saa9vi Commerce Owner',
    requiredClosure: 'Resolve Q1 and grant separate implementation authorisation.',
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
    gate: 'Pilot operations',
    status: 'PENDING',
    owner: 'Operations / Security',
    requiredClosure: 'Approve pilot pincodes, sellers, fleet partners, geocoding, and incident runbooks.',
  },
  {
    id: 'GATE-09',
    gate: 'Fees, commissions & payouts (ADR-018)',
    status: 'NOT_DECIDED',
    owner: 'Finance / Legal',
    requiredClosure: 'Out of scope. No money movement in Driver Platform.',
  },
];
