import crypto from 'node:crypto';
import type { CoordSource, GeoPoint, HandoverVerifierAlgorithmLabel, ProximityOutcome } from '../../../shared/types.ts';
import { STATE_TRANSITION_RULES } from '../../../shared/stateMachine.ts';

/**
 * DEC-117 Option A handover verifier helper (PR 3).
 *
 * Construction (UTF-8, ASCII Unit Separator 0x1F = '\x1f'):
 *   msg = "saa9vi-handover-v1" 0x1F deliveryId 0x1F verifierGeneration 0x1F saltHex 0x1F code
 *   verifier = HMAC-SHA256(pepper, msg) -> 64 lowercase hex chars
 *
 * Custody:
 *   - Dedicated 32-byte random pepper per environment from Secret Manager (never Git, DB, or logs).
 *   - Separate from request-signing HMAC keys.
 *   - Max 2 live `algorithmLabel` versions during 90-day rotation; issued codes verify under
 *     their original label until expiry.
 */

export const HANDOVER_VERIFIER_ALGORITHM_V1 = 'hmac-sha256-pepper-v1' as const;
export const HANDOVER_VERIFIER_DOMAIN = 'saa9vi-handover-v1';
export const HANDOVER_VERIFIER_SEPARATOR = '\x1f';
export const MAX_LIVE_VERIFIER_VERSIONS = 2;

const PEPPER_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const SALT_HEX_PATTERN = /^[0-9a-f]{32}$/;
const CODE_PATTERN = /^\d{6}$/;

const EPHEMERAL_DEMO_VERIFIER_PEPPER = crypto.randomBytes(32);

function isProductionMode(): boolean {
  return process.env.APP_MODE === 'production';
}

function parsePepperHex(raw: string, varName: string): Buffer {
  const trimmed = raw.trim();
  if (!PEPPER_HEX_PATTERN.test(trimmed)) {
    throw new Error(`${varName} must be a 32-byte hex string (64 hex characters).`);
  }
  return Buffer.from(trimmed, 'hex');
}

/**
 * Loads the active handover verifier pepper registry (max 2 live versions).
 * Falls back to an in-memory random 32-byte pepper only outside production mode.
 */
export function getConfiguredHandoverPeppers(
  env: NodeJS.ProcessEnv = process.env
): Map<string, Buffer> {
  const registry = new Map<string, Buffer>();

  const primaryLabel = env.HANDOVER_VERIFIER_ACTIVE_LABEL?.trim() || HANDOVER_VERIFIER_ALGORITHM_V1;
  const primaryRaw = env.HANDOVER_VERIFIER_PEPPER_V1?.trim();
  if (primaryRaw) {
    registry.set(primaryLabel, parsePepperHex(primaryRaw, 'HANDOVER_VERIFIER_PEPPER_V1'));
  } else if (isProductionMode()) {
    throw new Error('HANDOVER_VERIFIER_PEPPER_V1 must be configured (32-byte hex) in production mode.');
  } else {
    registry.set(primaryLabel, EPHEMERAL_DEMO_VERIFIER_PEPPER);
  }

  const prevLabel = env.HANDOVER_VERIFIER_PREVIOUS_LABEL?.trim();
  const prevRaw = env.HANDOVER_VERIFIER_PREVIOUS_PEPPER?.trim();
  if (prevLabel || prevRaw) {
    if (!prevLabel || !prevRaw) {
      throw new Error(
        'HANDOVER_VERIFIER_PREVIOUS_LABEL and HANDOVER_VERIFIER_PREVIOUS_PEPPER must both be set when rotating.'
      );
    }
    if (!registry.has(prevLabel)) {
      if (registry.size >= MAX_LIVE_VERIFIER_VERSIONS) {
        throw new Error(`At most ${MAX_LIVE_VERIFIER_VERSIONS} live handover verifier versions are allowed.`);
      }
      registry.set(prevLabel, parsePepperHex(prevRaw, 'HANDOVER_VERIFIER_PREVIOUS_PEPPER'));
    }
  }

  return registry;
}

export function buildHandoverVerifierMessage(params: {
  deliveryId: string;
  generation: number;
  saltHex: string;
  code: string;
}): Buffer {
  const { deliveryId, generation, saltHex, code } = params;
  if (!deliveryId || deliveryId.includes(HANDOVER_VERIFIER_SEPARATOR)) {
    throw new Error('deliveryId must be non-empty and must not contain separator byte 0x1F.');
  }
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new Error('verifierGeneration must be a positive integer.');
  }
  const normalizedSalt = saltHex.toLowerCase();
  if (!SALT_HEX_PATTERN.test(normalizedSalt)) {
    throw new Error('saltHex must be 32 lowercase hex characters (16 random bytes).');
  }
  if (!CODE_PATTERN.test(code)) {
    throw new Error('Handover code must be exactly 6 ASCII digits.');
  }

  const payload = [
    HANDOVER_VERIFIER_DOMAIN,
    deliveryId,
    String(generation),
    normalizedSalt,
    code,
  ].join(HANDOVER_VERIFIER_SEPARATOR);
  return Buffer.from(payload, 'utf8');
}

export function computeHandoverVerifierDigest(params: {
  code: string;
  saltHex: string;
  deliveryId: string;
  generation: number;
  algorithmLabel?: HandoverVerifierAlgorithmLabel | string;
  pepper?: Buffer;
  pepperRegistry?: Map<string, Buffer>;
}): string {
  const label = params.algorithmLabel ?? HANDOVER_VERIFIER_ALGORITHM_V1;
  let pepper = params.pepper;

  if (!pepper) {
    const registry = params.pepperRegistry ?? getConfiguredHandoverPeppers();
    if (registry.size > MAX_LIVE_VERIFIER_VERSIONS) {
      throw new Error(`At most ${MAX_LIVE_VERIFIER_VERSIONS} live handover verifier versions are allowed.`);
    }
    pepper = registry.get(label);
    if (!pepper) {
      throw new Error(`Unsupported or retired handover verifier algorithmLabel: ${label}`);
    }
  } else if (pepper.length !== 32) {
    throw new Error('Handover verifier pepper must be exactly 32 bytes.');
  }

  const message = buildHandoverVerifierMessage({
    deliveryId: params.deliveryId,
    generation: params.generation,
    saltHex: params.saltHex,
    code: params.code,
  });

  return crypto.createHmac('sha256', pepper).update(message).digest('hex');
}

export function verifyCodeConstantTime(candidateHex: string, expectedHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(candidateHex) || !/^[0-9a-f]{64}$/.test(expectedHex)) {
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
