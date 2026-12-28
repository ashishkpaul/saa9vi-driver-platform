import crypto from 'node:crypto';
import { STATE_TRANSITION_RULES } from '../../../shared/stateMachine.ts';

/**
 * Contract-pending HMAC-SHA256 request/event signing helper.
 *
 * Proposed canonical signing string: `<unix-timestamp>.<exact-raw-http-body>`
 * Proposed headers: `X-Timestamp`, `X-Signature`
 * Maximum timestamp skew: 300 seconds (5 minutes)
 *
 * NOTE: Exact key identifier header, signature encoding (hex vs base64url),
 * canonicalisation, credential scopes, and rotation protocol are PENDING
 * contract freeze. There is intentionally NO production switch to disable
 * signature enforcement.
 */

const EPHEMERAL_DEMO_KEY = crypto.randomBytes(32).toString('hex');

export function getServiceSigningKey(): string {
  const configured = process.env.INTEGRATION_HMAC_SECRET?.trim();
  return configured && configured.length >= 16 ? configured : EPHEMERAL_DEMO_KEY;
}

export function buildCanonicalSigningString(unixTimestamp: number | string, rawBody: string): string {
  return `${unixTimestamp}.${rawBody}`;
}

export function signPayloadHmacSha256(
  unixTimestamp: number,
  rawBody: string,
  secret: string = getServiceSigningKey()
): string {
  const canonical = buildCanonicalSigningString(unixTimestamp, rawBody);
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export interface SignatureVerificationResult {
  valid: boolean;
  reason?: 'MISSING_HEADERS' | 'INVALID_TIMESTAMP' | 'TIMESTAMP_SKEW_EXCEEDED' | 'INVALID_SIGNATURE' | 'REPLAY_DETECTED';
  signatureHex?: string;
}

export function verifySignedRequest(params: {
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: string;
  nowMs?: number;
  seenSignatures: Record<string, string>;
  secret?: string;
}): SignatureVerificationResult {
  const { timestampHeader, signatureHeader, rawBody, seenSignatures } = params;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);

  if (!timestampHeader || !signatureHeader) {
    return { valid: false, reason: 'MISSING_HEADERS' };
  }

  if (!/^\d+$/.test(timestampHeader.trim())) {
    return { valid: false, reason: 'INVALID_TIMESTAMP' };
  }

  const ts = Number(timestampHeader.trim());
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > STATE_TRANSITION_RULES.timestampSkewLimitSeconds) {
    return { valid: false, reason: 'TIMESTAMP_SKEW_EXCEEDED' };
  }

  const providedHex = signatureHeader.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const expectedHex = signPayloadHmacSha256(ts, rawBody, params.secret);
  const a = Buffer.from(providedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const replayKey = `${ts}:${providedHex}`;
  if (Object.prototype.hasOwnProperty.call(seenSignatures, replayKey)) {
    return { valid: false, reason: 'REPLAY_DETECTED', signatureHex: providedHex };
  }

  return { valid: true, signatureHex: providedHex };
}

export function pruneSeenSignatures(seenSignatures: Record<string, string>, nowMs: number = Date.now()): void {
  const cutoffMs = nowMs - (STATE_TRANSITION_RULES.timestampSkewLimitSeconds + 60) * 1000;
  for (const [key, recordedAtIso] of Object.entries(seenSignatures)) {
    const recordedMs = Date.parse(recordedAtIso);
    if (!Number.isFinite(recordedMs) || recordedMs < cutoffMs) {
      delete seenSignatures[key];
    }
  }
}
