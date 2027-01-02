import crypto from 'node:crypto';
import type { CanonicalEventEnvelope, DemoDatabase } from '../../shared/types.ts';
import { CanonicalEventEnvelopeSchema } from '../../shared/schemas.ts';
import { computeHandoverVerifierDigest, HANDOVER_VERIFIER_ALGORITHM_V1 } from '../modules/handover/verifier.ts';
import { signPayloadHmacSha256 } from '../modules/signing/hmac.ts';
import { executeCreateCommand, executeSetHandoverVerifierCommand } from '../modules/delivery/service.ts';
import type { LocalDurableStore } from '../store/db.ts';

/**
 * Schema-validated FAKE Saa9vi Shipping adapter for Demo Mode.
 *
 * Strictly isolated from the Driver Platform domain layer. Simulates:
 * - Receiving signed outbound events and deduplicating by `eventId`.
 * - Generating a 6-digit demo handover code AFTER simulated `Pending -> Shipped` transition,
 *   then pushing ONLY the verifier digest via `setHandoverVerifier`.
 * - Sending signed `create` commands for demo testing.
 *
 * Does NOT connect to Vendure, send real buyer notifications, or claim live integration.
 */
export function deliverEventToFakeSaa9viShipping(
  db: DemoDatabase,
  envelope: CanonicalEventEnvelope
): { accepted: boolean; duplicate: boolean; note: string } {
  const validated = CanonicalEventEnvelopeSchema.safeParse(envelope);
  if (!validated.success) {
    return {
      accepted: false,
      duplicate: false,
      note: `Event schema validation failed: ${validated.error.issues.map((i) => i.message).join('; ')}`,
    };
  }

  const nowIso = new Date().toISOString();
  let rec = db.fakeShippingInbox.find((r) => r.dispatchRequestId === envelope.dispatchRequestId);
  if (!rec) {
    rec = {
      dispatchRequestId: envelope.dispatchRequestId,
      fulfillmentRef: envelope.dispatchRequestId.split(':')[0] ?? envelope.dispatchRequestId,
      channelId: envelope.channelId,
      deliveryId: envelope.deliveryId,
      lastKnownDriverState: null,
      receivedEventIds: [],
      simulatedVerifierGeneration: 0,
      note: 'Created by fake Saa9vi Shipping inbox.',
      updatedAt: nowIso,
    };
    db.fakeShippingInbox.unshift(rec);
  }

  // Deduplicate by eventId (at-least-once consumer guarantee)
  if (rec.receivedEventIds.includes(envelope.eventId)) {
    return { accepted: true, duplicate: true, note: 'Deduplicated by eventId.' };
  }

  rec.receivedEventIds.push(envelope.eventId);
  rec.deliveryId = envelope.deliveryId;
  rec.lastEvent = envelope.event;
  rec.updatedAt = nowIso;

  switch (envelope.event) {
    case 'DELIVERY_ASSIGNED_V1':
      rec.lastKnownDriverState = 'ACCEPTED';
      rec.note = 'Recorded rider assignment evidence only (no dispatchStatus change; no Fulfillment transition).';
      break;
    case 'DELIVERY_PICKUP_CONFIRMED_V1':
      rec.lastKnownDriverState = 'PICKED_UP';
      rec.note = 'Simulated Pending -> Shipped transition in fake adapter. Ready to send handover verifier.';
      break;
    case 'DELIVERY_OUT_FOR_DELIVERY_V1':
      rec.lastKnownDriverState = 'OUT_FOR_DELIVERY';
      rec.note = 'Operational visibility updated.';
      break;
    case 'DELIVERY_ATTEMPT_FAILED_V1':
      rec.lastKnownDriverState = 'ATTEMPT_FAILED';
      rec.note = 'Recorded physical attempt failure fact (no Fulfillment transition).';
      break;
    case 'DELIVERY_DROPOFF_CONFIRMED_V1':
      rec.lastKnownDriverState = 'DELIVERED';
      rec.note = 'Simulated Shipped -> Delivered with verified handover evidence (buyer notification simulated).';
      break;
    case 'DELIVERY_RETURNED_V1':
      rec.lastKnownDriverState = 'RETURNED';
      rec.note = 'Held as evidence only; no commercial return transition until ADR-011.';
      break;
    case 'DELIVERY_FAILED_V1':
      rec.lastKnownDriverState = 'FAILED';
      rec.note = 'Alerted Saa9vi ops. Saa9vi alone decides retry, fallback, or cancellation.';
      break;
    case 'DELIVERY_CANCELLED_V1':
      rec.lastKnownDriverState = 'CANCELLED';
      rec.note = 'Cancellation acknowledged (subject to formal ADR-017 amendment).';
      break;
    case 'DELIVERY_CANCEL_REFUSED_V1':
      rec.note = 'Cancellation refused (proposed event). Delivery continues.';
      break;
  }

  return { accepted: true, duplicate: false, note: rec.note };
}

export function simulatePostShippedVerifierFromFakeShipping(store: LocalDurableStore, deliveryId: string) {
  const db = store.read();
  const delivery = db.deliveries.find((d) => d.id === deliveryId);
  if (!delivery) {
    throw new Error('Delivery not found in demo store.');
  }

  // Generate 6-digit CSPRNG code strictly inside the fake Saa9vi Shipping adapter
  const code = String(crypto.randomInt(100000, 1000000));
  const nextGen = delivery.currentVerifierGeneration + 1;
  const saltHex = crypto.randomBytes(16).toString('hex');
  const verifierHex = computeHandoverVerifierDigest({
    code,
    saltHex,
    deliveryId: delivery.id,
    generation: nextGen,
    algorithmLabel: HANDOVER_VERIFIER_ALGORITHM_V1,
  });
  const expiresAt = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();

  const payload = {
    schemaVersion: 1 as const,
    deliveryId: delivery.id,
    verifierGeneration: nextGen,
    saltHex,
    verifierHex,
    expiresAt,
    algorithmLabel: HANDOVER_VERIFIER_ALGORITHM_V1,
    correlationId: `sim-ver-${delivery.id}-${nextGen}`,
  };

  const rawBody = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const _sig = signPayloadHmacSha256({
    unixTimestamp: ts,
    method: 'POST',
    target: '/api/integration/v1/handover-verifiers',
    rawBody,
  });

  const result = executeSetHandoverVerifierCommand(store, payload, 'VALID', rawBody);

  // Store plaintext demo code ONLY in the fake Saa9vi Shipping simulator record
  store.runTransaction((tx) => {
    let rec = tx.fakeShippingInbox.find((r) => r.dispatchRequestId === delivery.dispatchRequestId);
    if (!rec) {
      rec = {
        dispatchRequestId: delivery.dispatchRequestId,
        fulfillmentRef: delivery.saa9viFulfillmentRef,
        channelId: delivery.channelId,
        deliveryId: delivery.id,
        lastKnownDriverState: delivery.state,
        receivedEventIds: [],
        simulatedVerifierGeneration: 0,
        note: '',
        updatedAt: new Date().toISOString(),
      };
      tx.fakeShippingInbox.unshift(rec);
    }
    rec.simulatedPlaintextCode = code;
    rec.simulatedVerifierGeneration = nextGen;
    rec.note = `Demo code generated in fake Saa9vi Shipping; sent verifier generation ${nextGen} (digest only) to Driver Platform.`;
    rec.updatedAt = new Date().toISOString();
  });

  return {
    ...result,
    simulatedSignaturePreview: `${_sig.slice(0, 12)}…`,
    note: 'Plaintext code is held strictly in the fake Saa9vi Shipping simulator, never stored on Driver Platform.',
  };
}

export function simulateCreateDispatchFromFakeShipping(store: LocalDurableStore, params?: { pincode?: string; distanceKm?: number }) {
  const randomFul = `FUL-${Math.floor(8500 + Math.random() * 1400)}`;
  const pincode = params?.pincode ?? '560038';
  const distanceKm = params?.distanceKm ?? 3.6;

  const payload = {
    schemaVersion: 1 as const,
    dispatchRequestId: `${randomFul}:1`,
    saa9viFulfillmentRef: randomFul,
    channelId: 'ch_demo_local_seller',
    saa9viZoneId: pincode.startsWith('411') ? 'sa9-dz-pnq-west' : 'sa9-dz-blr-central',
    pincode,
    distanceKm,
    pickup: {
      label: 'Demo Academic Hub',
      phone: '+919800003311',
      addressLine: '18 MG Road, Bengaluru',
      pincode: pincode.startsWith('411') ? '411007' : '560001',
      location: { lat: 12.9756, lng: 77.6066, accuracyM: 16 },
      coordSource: 'GEOCODED' as const,
    },
    drop: {
      label: 'Demo Student Recipient',
      phone: '+919800004422',
      addressLine: '100 Feet Road, Indiranagar',
      pincode,
      location: { lat: 12.9718, lng: 77.6411, accuracyM: 12 },
      coordSource: 'BUYER_PIN' as const,
    },
    acceptanceWindowMinutes: 20,
    constraintsNote: 'Simulated signed dispatch request from fake Saa9vi Shipping adapter.',
    correlationId: `sim-create-${Date.now()}`,
  };

  const rawBody = JSON.stringify(payload);
  const res = executeCreateCommand(store, payload, 'VALID', rawBody);

  store.runTransaction((db) => {
    db.fakeShippingInbox.unshift({
      dispatchRequestId: payload.dispatchRequestId,
      fulfillmentRef: payload.saa9viFulfillmentRef,
      channelId: payload.channelId,
      deliveryId: res.deliveryId,
      lastKnownDriverState: res.state,
      receivedEventIds: [],
      simulatedVerifierGeneration: 0,
      note: 'Simulated signed create command accepted by Driver Platform.',
      updatedAt: new Date().toISOString(),
    });
  });

  return res;
}
