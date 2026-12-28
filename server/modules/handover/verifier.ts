import crypto from 'node:crypto';
import type { CoordSource, GeoPoint, ProximityOutcome } from '../../../shared/types.ts';
import { STATE_TRANSITION_RULES } from '../../../shared/stateMachine.ts';

/**
 * DEMO-ONLY handover verifier helper.
 *
 * IMPORTANT: The architecture requires the exact cryptographic KDF and byte encoding
 * to be frozen in the Stage 0 security contract before production implementation.
 * Do NOT treat this demo derivation as the approved production construction.
 */
const EPHEMERAL_DEMO_VERIFIER_PEPPER = crypto.randomBytes(32);

function getDemoVerifierKey(): Buffer {
  const envVal = process.env.DEMO_HANDOVER_VERIFIER_KEY?.trim();
  if (envVal && envVal.length >= 16) {
    return crypto.createHash('sha256').update(envVal, 'utf8').digest();
  }
  return EPHEMERAL_DEMO_VERIFIER_PEPPER;
}

export function computeDemoVerifierDigest(code: string, saltHex: string, deliveryId: string, generation: number): string {
  const saltBytes = Buffer.from(saltHex, 'hex');
  const derivedSubkey = crypto.hkdfSync(
    'sha256',
    getDemoVerifierKey(),
    saltBytes,
    Buffer.from(`saa9vi-demo-handover-v0:${deliveryId}:${generation}`, 'utf8'),
    32
  );
  return crypto.createHmac('sha256', Buffer.from(derivedSubkey)).update(code, 'utf8').digest('hex');
}

export function verifyCodeConstantTime(candidateHex: string, expectedHex: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(candidateHex) || !/^[0-9a-fA-F]{64}$/.test(expectedHex)) {
    return false;
  }
  const a = Buffer.from(candidateHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function haversineDistanceMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export interface ProximityEvaluation {
  outcome: ProximityOutcome;
  blocked: boolean;
  distanceM: number | null;
  message: string;
}

export function evaluateHandoverProximity(params: {
  dropLocation: GeoPoint | null;
  coordSource: CoordSource;
  riderLocation: GeoPoint | null;
  maxPinAccuracyM?: number;
}): ProximityEvaluation {
  const { dropLocation, coordSource, riderLocation } = params;
  const maxAcc = params.maxPinAccuracyM ?? STATE_TRANSITION_RULES.defaultMaxPinAccuracyM;

  if (!dropLocation || coordSource === 'MISSING' || !riderLocation) {
    return {
      outcome: 'MISSING_COORDS_UNVERIFIED',
      blocked: false,
      distanceM: null,
      message: 'Coordinates unavailable. Recorded as unverified proximity.',
    };
  }

  const riderAccuracyPoor = typeof riderLocation.accuracyM === 'number' && riderLocation.accuracyM > maxAcc;
  const dropAccuracyPoor = typeof dropLocation.accuracyM === 'number' && dropLocation.accuracyM > maxAcc;

  if (riderAccuracyPoor || dropAccuracyPoor) {
    return {
      outcome: 'LOW_ACCURACY_UNVERIFIED',
      blocked: false,
      distanceM: Math.round(haversineDistanceMeters(dropLocation, riderLocation)),
      message: `Location accuracy exceeds ${maxAcc}m threshold. Cannot confirm proximity automatically.`,
    };
  }

  const distanceM = Math.round(haversineDistanceMeters(dropLocation, riderLocation));
  const within = distanceM <= STATE_TRANSITION_RULES.proximityRadiusM;

  if (within) {
    return {
      outcome: 'WITHIN_RADIUS',
      blocked: false,
      distanceM,
      message: `Within ${STATE_TRANSITION_RULES.proximityRadiusM}m handover radius (${distanceM}m).`,
    };
  }

  if (coordSource === 'BUYER_PIN') {
    return {
      outcome: 'OUTSIDE_RADIUS_BLOCKED',
      blocked: true,
      distanceM,
      message: `Rider is ${distanceM}m from BUYER_PIN drop location (limit ${STATE_TRANSITION_RULES.proximityRadiusM}m). Override required.`,
    };
  }

  return {
    outcome: 'OUTSIDE_RADIUS_WARNED',
    blocked: false,
    distanceM,
    message: `Rider is ${distanceM}m from GEOCODED drop location. Warning recorded; handover permitted.`,
  };
}
