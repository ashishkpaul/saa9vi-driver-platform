import type { Delivery, Driver, DriverPresence, FleetPartner } from '../../../shared/types.ts';

/**
 * Ephemeral presence boundary (Section D / PR 5).
 * Mirrors the future managed-Redis adapter (`DP-11d`) without introducing Redis
 * until infrastructure approval is granted.
 */
export interface PresenceStore {
  get(driverId: string): DriverPresence | null;
  set(presence: DriverPresence): void;
  list(): DriverPresence[];
}

export type DispatchMode = 'SUPERVISED' | 'AUTOMATED';

export const DEFAULT_HEARTBEAT_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_SUPERVISED_OFFER_TIMEOUT_MS = 10 * 60 * 1000;

export type PresenceRejectionReason = 'UNKNOWN_PRESENCE' | 'STALE_HEARTBEAT' | 'OFFLINE' | 'BUSY';

export interface PresenceCheckOptions {
  heartbeatTtlMs?: number;
  /** Default true: unknown/missing presence fails closed and is never treated as available. */
  requireKnownPresence?: boolean;
  /** Default true: BUSY riders are excluded from new offers. */
  excludeBusy?: boolean;
}

export function isDriverPresenceAvailable(
  presence: DriverPresence | null,
  nowMs: number,
  options?: PresenceCheckOptions
): { available: boolean; reason?: PresenceRejectionReason } {
  const heartbeatTtlMs = options?.heartbeatTtlMs ?? DEFAULT_HEARTBEAT_TTL_MS;
  const requireKnownPresence = options?.requireKnownPresence ?? true;
  const excludeBusy = options?.excludeBusy ?? true;

  if (!presence) {
    return requireKnownPresence ? { available: false, reason: 'UNKNOWN_PRESENCE' } : { available: true };
  }

  const heartbeatMs = Date.parse(presence.lastHeartbeatAt);
  if (!Number.isFinite(heartbeatMs) || nowMs - heartbeatMs > heartbeatTtlMs) {
    return { available: false, reason: 'STALE_HEARTBEAT' };
  }

  if (presence.availability === 'OFFLINE') {
    return { available: false, reason: 'OFFLINE' };
  }

  if (excludeBusy && presence.availability === 'BUSY') {
    return { available: false, reason: 'BUSY' };
  }

  return { available: true };
}

export interface DispatchEligibilityOptions extends PresenceCheckOptions {
  nowMs: number;
  /** Drivers already offered, declined, or expired for this delivery. */
  excludedDriverIds?: ReadonlySet<string>;
  /** Maximum offers to emit in this wave; omit to emit to all ranked eligible drivers. */
  maxOffersPerWave?: number;
}

export interface RankedDispatchCandidate {
  driver: Driver;
  partnerId: string;
  remainingCapacity: number;
  capacityRatio: number;
  lastHeartbeatMs: number;
}

export interface DispatchSelectionResult {
  selected: RankedDispatchCandidate[];
  totalEligible: number;
  rejectedCounts: Record<string, number>;
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/**
 * Pure, deterministic partner/driver eligibility and ranking policy (PR 5 / Section D):
 * - Enforces DEC-107 (approved partner covering delivery zone required; no partner-less drivers).
 * - Enforces partner `dailyCapacity` against today's active/completed assignment counts.
 * - Enforces strict presence (unknown/stale/OFFLINE/BUSY rejected by default).
 * - Excludes drivers who already received an offer (pending, declined, or expired) for this delivery.
 * - Ranks deterministically by highest remaining partner capacity ratio, freshest heartbeat, then driver id.
 */
export function rankAndSelectEligibleDrivers(
  input: {
    delivery: Pick<Delivery, 'id' | 'operationalZoneId'>;
    drivers: Driver[];
    partners: Array<Pick<FleetPartner, 'id' | 'verificationState' | 'zoneIds' | 'dailyCapacity'>>;
    partnerDailyAssignedCount: ReadonlyMap<string, number>;
    getPresence: (driverId: string) => DriverPresence | null;
  },
  options: DispatchEligibilityOptions
): DispatchSelectionResult {
  const rejectedCounts: Record<string, number> = {};
  const partnerById = new Map<string, Pick<FleetPartner, 'id' | 'verificationState' | 'zoneIds' | 'dailyCapacity'>>();
  for (const p of input.partners) {
    partnerById.set(p.id, p);
  }

  const eligible: RankedDispatchCandidate[] = [];
  for (const driver of input.drivers) {
    if (driver.verificationState !== 'APPROVED') {
      bump(rejectedCounts, 'DRIVER_NOT_APPROVED');
      continue;
    }
    if (!driver.zoneIds.includes(input.delivery.operationalZoneId)) {
      bump(rejectedCounts, 'WRONG_ZONE');
      continue;
    }
    if (driver.documents.some((d) => Date.parse(d.expiresAt) < options.nowMs)) {
      bump(rejectedCounts, 'DOCUMENT_EXPIRED');
      continue;
    }
    if (!driver.partnerId) {
      bump(rejectedCounts, 'NO_PARTNER');
      continue;
    }
    const partner = partnerById.get(driver.partnerId);
    if (!partner || partner.verificationState !== 'APPROVED' || !partner.zoneIds.includes(input.delivery.operationalZoneId)) {
      bump(rejectedCounts, 'PARTNER_NOT_APPROVED_FOR_ZONE');
      continue;
    }
    const usedToday = input.partnerDailyAssignedCount.get(partner.id) ?? 0;
    const remainingCapacity = partner.dailyCapacity - usedToday;
    if (partner.dailyCapacity <= 0 || remainingCapacity <= 0) {
      bump(rejectedCounts, 'PARTNER_AT_CAPACITY');
      continue;
    }
    if (options.excludedDriverIds?.has(driver.id)) {
      bump(rejectedCounts, 'ALREADY_OFFERED');
      continue;
    }

    const presence = input.getPresence(driver.id);
    const presenceCheck = isDriverPresenceAvailable(presence, options.nowMs, options);
    if (!presenceCheck.available) {
      bump(rejectedCounts, presenceCheck.reason ?? 'UNKNOWN_PRESENCE');
      continue;
    }

    const lastHeartbeatMs = presence ? Date.parse(presence.lastHeartbeatAt) : 0;
    eligible.push({
      driver,
      partnerId: partner.id,
      remainingCapacity,
      capacityRatio: remainingCapacity / partner.dailyCapacity,
      lastHeartbeatMs: Number.isFinite(lastHeartbeatMs) ? lastHeartbeatMs : 0,
    });
  }

  eligible.sort((a, b) => {
    if (b.capacityRatio !== a.capacityRatio) return b.capacityRatio - a.capacityRatio;
    if (b.remainingCapacity !== a.remainingCapacity) return b.remainingCapacity - a.remainingCapacity;
    if (b.lastHeartbeatMs !== a.lastHeartbeatMs) return b.lastHeartbeatMs - a.lastHeartbeatMs;
    return a.driver.id.localeCompare(b.driver.id);
  });

  const limit =
    options.maxOffersPerWave !== undefined && options.maxOffersPerWave > 0
      ? Math.floor(options.maxOffersPerWave)
      : eligible.length;

  return {
    selected: eligible.slice(0, limit),
    totalEligible: eligible.length,
    rejectedCounts,
  };
}

/**
 * Clamps offer expiry so an individual driver offer never outlives the delivery's acceptance window.
 */
export function computeOfferExpiryMs(
  nowMs: number,
  acceptanceWindowExpiresAtIso: string,
  maxOfferDurationMs: number = DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS
): number {
  const windowMs = Date.parse(acceptanceWindowExpiresAtIso);
  const candidateMs = nowMs + maxOfferDurationMs;
  if (!Number.isFinite(windowMs)) return candidateMs;
  return Math.min(candidateMs, windowMs);
}

/** Start of the current UTC calendar day (for partner dailyCapacity accounting). */
export function startOfUtcDay(nowMs: number): Date {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
}
