import crypto from 'node:crypto';
import { STATE_TRANSITION_RULES } from '../../../shared/stateMachine.ts';

/**
 * DEC-117 HMAC-SHA256 request signing helper (contract draft — not frozen).
 *
 * Canonical signing string (5 dot-separated segments):
 *   `<keyId>.<timestamp>.<METHOD>.<path-with-canonical-query>.<sha256-hex-of-raw-body>`
 *
 * Headers:
 *   - `X-Key-Id`: 1–64 chars `[A-Za-z0-9_-]`
 *   - `X-Timestamp`: 10-digit Unix seconds (`±300 s` skew)
 *   - `X-Signature`: `v1=<64 lowercase hex>`
 *
 * Unknown key IDs are refused generically (`INVALID_SIGNATURE`) without listing valid key IDs.
 * There is intentionally NO production switch to disable signature enforcement.
 * Synchronous HTTP response signing remains open and is not defined here.
 */

export const SIGNATURE_VERSION_PREFIX = 'v1=';
export const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const TIMESTAMP_PATTERN = /^\d{10}$/;
export const SIGNATURE_HEADER_PATTERN = /^v1=([0-9a-f]{64})$/;
export const MIN_SIGNING_SECRET_LENGTH = 16;

const EPHEMERAL_DEMO_KEY = crypto.randomBytes(32).toString('hex');
const DEFAULT_DEMO_KEY_ID = 'demo-outbound-1';

export interface SigningKeyEntry {
  keyId: string;
  secrets: string[];
}

export interface CanonicalSigningInput {
  keyId: string;
  unixTimestamp: number | string;
  method: string;
  target: string;
  rawBody: string;
}

export interface SignRequestParams {
  keyId?: string;
  unixTimestamp: number;
  method: string;
  target: string;
  rawBody: string;
  secret?: string;
}

function isProductionMode(): boolean {
  return process.env.APP_MODE === 'production';
}

export function getServiceSigningKeyId(): string {
  const configured = process.env.INTEGRATION_OUTBOUND_KEY_ID?.trim();
  if (configured && KEY_ID_PATTERN.test(configured)) {
    return configured;
  }
  if (isProductionMode() && process.env.INTEGRATION_HMAC_SECRET?.trim()) {
    throw new Error('INTEGRATION_OUTBOUND_KEY_ID must be configured (1-64 chars [A-Za-z0-9_-]) in production mode.');
  }
  return DEFAULT_DEMO_KEY_ID;
}

export function getServiceSigningKey(): string {
  const configured = process.env.INTEGRATION_HMAC_SECRET?.trim();
  if (configured && configured.length >= MIN_SIGNING_SECRET_LENGTH) {
    return configured;
  }
  if (isProductionMode()) {
    throw new Error(`INTEGRATION_HMAC_SECRET must be configured (>= ${MIN_SIGNING_SECRET_LENGTH} chars) in production mode.`);
  }
  return EPHEMERAL_DEMO_KEY;
}

/**
 * Returns active outbound signing keys (current + optional previous key/secret for 90-day rotation).
 * Never exposes or logs secret values.
 */
export function getOutboundSigningKeys(): SigningKeyEntry[] {
  const currentKeyId = getServiceSigningKeyId();
  const currentSecret = getServiceSigningKey();
  const prevKeyId = process.env.INTEGRATION_OUTBOUND_KEY_ID_PREVIOUS?.trim();
  const prevSecret = process.env.INTEGRATION_HMAC_SECRET_PREVIOUS?.trim();
  const hasValidPrevSecret = Boolean(prevSecret && prevSecret.length >= MIN_SIGNING_SECRET_LENGTH);

  const entries: SigningKeyEntry[] = [];
  if (hasValidPrevSecret && (!prevKeyId || prevKeyId === currentKeyId)) {
    entries.push({ keyId: currentKeyId, secrets: [currentSecret, prevSecret!] });
    return entries;
  }

  entries.push({ keyId: currentKeyId, secrets: [currentSecret] });
  if (hasValidPrevSecret && prevKeyId && KEY_ID_PATTERN.test(prevKeyId)) {
    entries.push({ keyId: prevKeyId, secrets: [prevSecret!] });
  }
  return entries;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Builds the canonical request target:
 * - Path is preserved exactly as sent (no dot-segment or trailing-slash normalization).
 * - Query string is split at the first `?` only; subsequent `?` chars remain in the query and are re-encoded.
 * - Query params are sorted by canonical key then value with uppercase RFC 3986 percent-encoding.
 * - No trailing `?` when query string is absent/empty.
 */
export function canonicalRequestTarget(target: string): string {
  const qIndex = target.indexOf('?');
  if (qIndex === -1) {
    return target;
  }

  const path = target.slice(0, qIndex);
  const rawQuery = target.slice(qIndex + 1);
  if (!rawQuery) {
    return path;
  }

  const pairs: Array<[string, string]> = [];
  for (const segment of rawQuery.split('&')) {
    if (!segment) continue;
    const eqIndex = segment.indexOf('=');
    const rawKey = eqIndex === -1 ? segment : segment.slice(0, eqIndex);
    const rawVal = eqIndex === -1 ? '' : segment.slice(eqIndex + 1);
    const decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    const decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    pairs.push([encodeRfc3986(decodedKey), encodeRfc3986(decodedVal)]);
  }

  if (pairs.length === 0) {
    return path;
  }

  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });

  return `${path}?${pairs.map(([k, v]) => `${k}=${v}`).join('&')}`;
}

export function buildCanonicalSigningString(input: CanonicalSigningInput): string {
  const method = input.method.trim().toUpperCase();
  const target = canonicalRequestTarget(input.target);
  const bodyHash = sha256Hex(input.rawBody);
  return `${input.keyId}.${input.unixTimestamp}.${method}.${target}.${bodyHash}`;
}

export function signPayloadHmacSha256(params: SignRequestParams): string {
  const keyId = params.keyId ?? getServiceSigningKeyId();
  const secret = params.secret ?? getServiceSigningKey();
  const canonical = buildCanonicalSigningString({
    keyId,
    unixTimestamp: params.unixTimestamp,
    method: params.method,
    target: params.target,
    rawBody: params.rawBody,
  });
  const digest = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
  return `${SIGNATURE_VERSION_PREFIX}${digest}`;
}

export interface SignatureVerificationResult {
  valid: boolean;
  reason?: 'MISSING_HEADERS' | 'INVALID_TIMESTAMP' | 'TIMESTAMP_SKEW_EXCEEDED' | 'INVALID_SIGNATURE' | 'REPLAY_DETECTED';
  keyId?: string;
  signatureHex?: string;
  replayKey?: string;
}

export function verifySignedRequest(params: {
  keyIdHeader: string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  method: string;
  target: string;
  rawBody: string;
  nowMs?: number;
  seenSignatures: Record<string, string>;
  keys?: SigningKeyEntry[];
}): SignatureVerificationResult {
  const { keyIdHeader, timestampHeader, signatureHeader, method, target, rawBody, seenSignatures } = params;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);

  if (!keyIdHeader || !timestampHeader || !signatureHeader) {
    return { valid: false, reason: 'MISSING_HEADERS' };
  }

  const keyId = keyIdHeader.trim();
  if (!KEY_ID_PATTERN.test(keyId)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const tsStr = timestampHeader.trim();
  if (!TIMESTAMP_PATTERN.test(tsStr)) {
    return { valid: false, reason: 'INVALID_TIMESTAMP' };
  }

  const ts = Number(tsStr);
  if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > STATE_TRANSITION_RULES.timestampSkewLimitSeconds) {
    return { valid: false, reason: 'TIMESTAMP_SKEW_EXCEEDED' };
  }

  const sigMatch = SIGNATURE_HEADER_PATTERN.exec(signatureHeader.trim());
  if (!sigMatch) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }
  const providedHex = sigMatch[1];

  let canonical: string;
  try {
    canonical = buildCanonicalSigningString({
      keyId,
      unixTimestamp: tsStr,
      method,
      target,
      rawBody,
    });
  } catch {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const configuredKeys = params.keys ?? getOutboundSigningKeys();
  const keyEntry = configuredKeys.find((entry) => entry.keyId === keyId);
  if (!keyEntry || keyEntry.secrets.length === 0) {
    // Generic refusal: never reveal whether the keyId exists or list valid key IDs.
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const providedBytes = Buffer.from(providedHex, 'hex');
  let matched = false;
  for (const secret of keyEntry.secrets) {
    const expectedHex = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
    const expectedBytes = Buffer.from(expectedHex, 'hex');
    if (providedBytes.length === expectedBytes.length && crypto.timingSafeEqual(providedBytes, expectedBytes)) {
      matched = true;
    }
  }

  if (!matched) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const replayKey = `${keyId}:${ts}:${providedHex}`;
  if (Object.prototype.hasOwnProperty.call(seenSignatures, replayKey)) {
    return { valid: false, reason: 'REPLAY_DETECTED', keyId, signatureHex: providedHex, replayKey };
  }

  return { valid: true, keyId, signatureHex: providedHex, replayKey };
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
