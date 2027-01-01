import type { CanonicalEventName, DeliveryState } from './types.ts';

export const ALLOWED_TRANSITIONS: Record<DeliveryState, readonly DeliveryState[]> = {
  QUEUED: ['ASSIGNING', 'CANCELLED'],
  ASSIGNING: ['ACCEPTED', 'FAILED', 'CANCELLED'],
  ACCEPTED: ['PICKED_UP', 'CANCEL_REQUESTED'],
  CANCEL_REQUESTED: ['CANCELLED', 'ACCEPTED'],
  PICKED_UP: ['OUT_FOR_DELIVERY', 'ATTEMPT_FAILED'],
  OUT_FOR_DELIVERY: ['ATTEMPT_FAILED', 'DELIVERED', 'RETURNED'],
  ATTEMPT_FAILED: ['OUT_FOR_DELIVERY', 'RETURNED'],
  DELIVERED: [],
  RETURNED: [],
  FAILED: [],
  CANCELLED: [],
};

export const TERMINAL_STATES: ReadonlySet<DeliveryState> = new Set([
  'DELIVERED',
  'RETURNED',
  'FAILED',
  'CANCELLED',
]);

export function canTransition(from: DeliveryState, to: DeliveryState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isTerminalState(state: DeliveryState): boolean {
  return TERMINAL_STATES.has(state);
}

export const STATE_LABELS: Record<DeliveryState, string> = {
  QUEUED: 'Queued',
  ASSIGNING: 'Assigning rider',
  ACCEPTED: 'Accepted',
  CANCEL_REQUESTED: 'Cancel requested (pending ADR-017)',
  PICKED_UP: 'Picked up',
  OUT_FOR_DELIVERY: 'Out for delivery',
  ATTEMPT_FAILED: 'Attempt failed',
  DELIVERED: 'Delivered',
  RETURNED: 'Returned (evidence only)',
  FAILED: 'Dispatch failed',
  CANCELLED: 'Cancelled',
};

export interface EventMappingInfo {
  event: CanonicalEventName;
  status: 'BASELINE' | 'OPTIONAL' | 'PROPOSED';
  saa9viAction: string;
}

export const EVENT_TO_SAA9VI_MAPPING: readonly EventMappingInfo[] = [
  {
    event: 'DELIVERY_ASSIGNED_V1',
    status: 'BASELINE',
    saa9viAction:
      'Evidence/tracking only. Does NOT set dispatchStatus=ACCEPTED (durable receipt comes from create 202/200). No Fulfillment transition.',
  },
  {
    event: 'DELIVERY_PICKUP_CONFIRMED_V1',
    status: 'BASELINE',
    saa9viAction:
      'Validate event and transition Pending to Shipped. Only after success, generate code, call setHandoverVerifier, and notify buyer via Saa9vi.',
  },
  {
    event: 'DELIVERY_OUT_FOR_DELIVERY_V1',
    status: 'OPTIONAL',
    saa9viAction: 'Operational visibility update only.',
  },
  {
    event: 'DELIVERY_ATTEMPT_FAILED_V1',
    status: 'BASELINE',
    saa9viAction: 'Record physical attempt failure fact. No Fulfillment transition.',
  },
  {
    event: 'DELIVERY_DROPOFF_CONFIRMED_V1',
    status: 'BASELINE',
    saa9viAction:
      'Validate evidence and transition Shipped to Delivered with VERIFIED_HANDOVER evidence and proximity result.',
  },
  {
    event: 'DELIVERY_RETURNED_V1',
    status: 'BASELINE',
    saa9viAction: 'Record and hold as evidence only. No Fulfillment transition until ADR-011 defines return workflow.',
  },
  {
    event: 'DELIVERY_FAILED_V1',
    status: 'BASELINE',
    saa9viAction: 'Record failure and alert. Saa9vi alone decides retry, fallback, or commercial cancellation.',
  },
  {
    event: 'DELIVERY_CANCELLED_V1',
    status: 'BASELINE',
    saa9viAction:
      'Matches accepted ADR-017 §8 item 8 direction (pending formal DP-01/DP-02 sign-off on this side); Saa9vi may transition Pending to Cancelled.',
  },
  {
    event: 'DELIVERY_CANCEL_REFUSED_V1',
    status: 'BASELINE',
    saa9viAction:
      'Canonical v1 event (DEC-111). Emitted once per refused cancel command; refusal is final. No Fulfillment cancellation.',
  },
];

export const STATE_TRANSITION_RULES = {
  maxLocalDistanceKm: 7,
  defaultMaxDeliveryAttempts: 2,
  defaultMaxPinAccuracyM: 100,
  proximityRadiusM: 250,
  wrongCodeLockThreshold: 5,
  wrongCodeLockDurationMs: 15 * 60 * 1000,
  proposedMaskingAfterMinutes: 15,
  proposedPurgeAfterDays: 30,
  timestampSkewLimitSeconds: 300,
} as const;
