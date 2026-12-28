import crypto from 'node:crypto';
import type {
  AuthSession,
  Delivery,
  DeliveryContactRef,
  DemoDatabase,
  Driver,
  FleetPartner,
  HandoverVerifierRecord,
  OperationalZone,
  PlatformUser,
  ScopedDeliveryDTO,
} from '../../../shared/types.ts';
import { isTerminalState } from '../../../shared/stateMachine.ts';

export class DomainError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'DomainError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * DEMO_IN_MEMORY_SESSION_MAP — process-local in-memory session store for Demo Mode only.
 * Limitations: lost on server restart, not shared across instances, not backed by Redis/PostgreSQL.
 * Tokens are never persisted in browser localStorage.
 * Must be replaced with a durable session/IdP architecture before production use.
 */
interface ActiveSessionEntry {
  sessionId: string;
  userId: string;
  issuedAt: string;
  lastSeenAt: string;
}

const activeSessions = new Map<string, ActiveSessionEntry>();

export interface SessionPolicyOptions {
  sessionMaxAgeMinutes?: number;
  sessionIdleTimeoutMinutes?: number;
  allowMultipleSessionsPerUser?: boolean;
  nowMs?: number;
}

export function issueDemoSession(user: PlatformUser, policy?: SessionPolicyOptions): AuthSession {
  if (!user.active) {
    throw new DomainError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended and cannot sign in.');
  }
  if (policy?.allowMultipleSessionsPerUser === false) {
    revokeAllSessionsForUser(user.id);
  }
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date(policy?.nowMs ?? Date.now()).toISOString();
  activeSessions.set(token, {
    sessionId: `ses_${crypto.randomBytes(6).toString('hex')}`,
    userId: user.id,
    issuedAt: now,
    lastSeenAt: now,
  });
  return { token, user, issuedAt: now };
}

export function revokeSession(token: string): void {
  activeSessions.delete(token);
}

export function revokeAllSessionsForUser(userId: string): number {
  let removed = 0;
  for (const [token, entry] of activeSessions.entries()) {
    if (entry.userId === userId) {
      activeSessions.delete(token);
      removed += 1;
    }
  }
  return removed;
}

export function countActiveSessionsForUser(userId: string): number {
  let count = 0;
  for (const entry of activeSessions.values()) {
    if (entry.userId === userId) count += 1;
  }
  return count;
}

export function touchSession(token: string | undefined): void {
  if (!token) return;
  const entry = activeSessions.get(token);
  if (entry) {
    entry.lastSeenAt = new Date().toISOString();
  }
}

export function resolveSessionUser(
  token: string | undefined,
  db: DemoDatabase,
  policy?: SessionPolicyOptions
): PlatformUser | null {
  if (!token) return null;
  const session = activeSessions.get(token);
  if (!session) return null;
  const nowMs = policy?.nowMs ?? Date.now();
  const maxAgeMin = policy?.sessionMaxAgeMinutes ?? 480;
  const idleTimeoutMin = policy?.sessionIdleTimeoutMinutes ?? 120;

  if (nowMs - Date.parse(session.issuedAt) > maxAgeMin * 60_000) {
    activeSessions.delete(token);
    return null;
  }
  if (nowMs - Date.parse(session.lastSeenAt) > idleTimeoutMin * 60_000) {
    activeSessions.delete(token);
    return null;
  }

  const user = db.users.find((u) => u.id === session.userId);
  if (!user || !user.active) return null;
  session.lastSeenAt = new Date(nowMs).toISOString();
  return user;
}

export function assertIsSuperAdmin(user: PlatformUser): void {
  if (user.role !== 'SUPER_ADMIN') {
    throw new DomainError(403, 'SUPER_ADMIN_REQUIRED', 'This control-centre action requires Super Admin access.');
  }
}

export function getAllowedZoneIds(user: PlatformUser, db: DemoDatabase): Set<string> {
  if (user.role === 'SUPER_ADMIN') {
    return new Set(db.zones.map((z) => z.id));
  }
  if (user.role === 'REGIONAL_ADMIN') {
    const regionSet = new Set(user.assignedRegionIds);
    return new Set(
      db.zones.filter((z) => regionSet.has(z.regionId) || user.assignedZoneIds.includes(z.id)).map((z) => z.id)
    );
  }
  if (user.role === 'ZONE_ADMIN') {
    return new Set(user.assignedZoneIds);
  }
  if (user.role === 'PARTNER_ADMIN' && user.partnerId) {
    const partner = db.partners.find((p) => p.id === user.partnerId);
    return new Set(partner ? partner.zoneIds : []);
  }
  if (user.role === 'RIDER' && user.driverId) {
    const driver = db.drivers.find((d) => d.id === user.driverId);
    return new Set(driver ? driver.zoneIds : []);
  }
  return new Set();
}

export function assertCanViewZone(user: PlatformUser, zoneId: string, db: DemoDatabase): void {
  const allowed = getAllowedZoneIds(user, db);
  if (!allowed.has(zoneId)) {
    throw new DomainError(403, 'ZONE_ACCESS_DENIED', 'You do not have permission to access this operational zone.');
  }
}

export function assertCanManageZone(user: PlatformUser, zoneId: string, db: DemoDatabase): void {
  if (user.role === 'SUPER_ADMIN') return;
  if (user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN') {
    assertCanViewZone(user, zoneId, db);
    return;
  }
  throw new DomainError(403, 'ZONE_MUTATION_DENIED', 'Only authorised platform administrators can update zones.');
}

export function canViewPartner(user: PlatformUser, partner: FleetPartner, db: DemoDatabase): boolean {
  if (user.role === 'SUPER_ADMIN') return true;
  if (user.role === 'PARTNER_ADMIN') return user.partnerId === partner.id;
  if (user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN') {
    const allowedZones = getAllowedZoneIds(user, db);
    return partner.zoneIds.some((zId) => allowedZones.has(zId));
  }
  return false;
}

export function assertCanViewPartner(user: PlatformUser, partner: FleetPartner, db: DemoDatabase): void {
  if (!canViewPartner(user, partner, db)) {
    throw new DomainError(403, 'PARTNER_ACCESS_DENIED', 'You do not have permission to access this fleet partner.');
  }
}

export function assertCanApproveOrSuspendPartner(user: PlatformUser, partner: FleetPartner, db: DemoDatabase): void {
  if (user.role === 'SUPER_ADMIN') return;
  if (user.role === 'REGIONAL_ADMIN') {
    assertCanViewPartner(user, partner, db);
    return;
  }
  throw new DomainError(
    403,
    'PARTNER_APPROVAL_DENIED',
    'Partner admins and zone admins cannot approve or suspend fleet partners.'
  );
}

export function canViewDriver(user: PlatformUser, driver: Driver, db: DemoDatabase): boolean {
  if (user.role === 'SUPER_ADMIN') return true;
  if (user.role === 'RIDER') return user.driverId === driver.id;
  if (user.role === 'PARTNER_ADMIN') return driver.partnerId !== null && driver.partnerId === user.partnerId;
  if (user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN') {
    const allowedZones = getAllowedZoneIds(user, db);
    return driver.zoneIds.some((zId) => allowedZones.has(zId));
  }
  return false;
}

export function assertCanViewDriver(user: PlatformUser, driver: Driver, db: DemoDatabase): void {
  if (!canViewDriver(user, driver, db)) {
    throw new DomainError(403, 'DRIVER_ACCESS_DENIED', 'You do not have permission to access this driver record.');
  }
}

export function assertCanApproveOrSuspendDriver(user: PlatformUser, driver: Driver, db: DemoDatabase): void {
  if (user.role === 'SUPER_ADMIN') return;
  if (user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN') {
    if (!canViewDriver(user, driver, db)) {
      throw new DomainError(403, 'DRIVER_ZONE_DENIED', 'Driver is outside your assigned zones.');
    }
    return;
  }
  throw new DomainError(
    403,
    'DRIVER_APPROVAL_DENIED',
    'Only platform operations administrators can approve or suspend drivers.'
  );
}

export function canViewDelivery(user: PlatformUser, delivery: Delivery, db: DemoDatabase): boolean {
  if (user.role === 'SUPER_ADMIN') return true;
  if (user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN') {
    return getAllowedZoneIds(user, db).has(delivery.operationalZoneId);
  }
  if (user.role === 'PARTNER_ADMIN') {
    return user.partnerId !== null && delivery.assignedPartnerId === user.partnerId;
  }
  if (user.role === 'RIDER') {
    if (!user.driverId) return false;
    return delivery.assignedDriverId === user.driverId;
  }
  return false;
}

export function assertCanViewDelivery(user: PlatformUser, delivery: Delivery, db: DemoDatabase): void {
  if (!canViewDelivery(user, delivery, db)) {
    throw new DomainError(403, 'DELIVERY_ACCESS_DENIED', 'You do not have permission to view this delivery.');
  }
}

export function assertCanActAsAssignedDriver(user: PlatformUser, delivery: Delivery): void {
  if (user.role !== 'RIDER' || !user.driverId || delivery.assignedDriverId !== user.driverId) {
    throw new DomainError(403, 'RIDER_OWNERSHIP_DENIED', 'Only the assigned rider can perform this delivery action.');
  }
}

export function assertCanOverride(user: PlatformUser): void {
  if (user.role !== 'SUPER_ADMIN' || !user.canOverride) {
    throw new DomainError(
      403,
      'OVERRIDE_PERMISSION_DENIED',
      'Operational overrides require explicit Super Admin override permission.'
    );
  }
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return '******';
  return `••••••${digits.slice(-4)}`;
}

export function maskAddress(address: string, pincode: string): string {
  return `Masked address · Pincode ${pincode}`;
}

function maskContact(contact: DeliveryContactRef): DeliveryContactRef {
  return {
    ...contact,
    label: 'Recipient (masked)',
    phone: maskPhone(contact.phone),
    addressLine: maskAddress(contact.addressLine, contact.pincode),
    location: null,
  };
}

export function toScopedDeliveryDTO(
  delivery: Delivery,
  viewer: PlatformUser,
  verifiers: HandoverVerifierRecord[],
  nowMs: number = Date.now()
): ScopedDeliveryDTO {
  const latestVerifier = verifiers
    .filter((v) => v.deliveryId === delivery.id)
    .sort((a, b) => b.generation - a.generation)[0];

  let verifierStatus: ScopedDeliveryDTO['verifierStatus'] = 'NOT_RECEIVED';
  if (delivery.handoverLockedUntil && Date.parse(delivery.handoverLockedUntil) > nowMs) {
    verifierStatus = 'LOCKED';
  } else if (delivery.handoverVerifiedAt || latestVerifier?.consumedAt) {
    verifierStatus = 'VERIFIED';
  } else if (latestVerifier) {
    verifierStatus = Date.parse(latestVerifier.expiresAt) < nowMs ? 'EXPIRED' : 'PENDING_VERIFICATION';
  }

  // Mask buyer PII outside active delivery window for riders, or when already masked
  const isTerminal = isTerminalState(delivery.state);
  const riderActiveWindow =
    viewer.role === 'RIDER' &&
    viewer.driverId === delivery.assignedDriverId &&
    !isTerminal &&
    delivery.state !== 'QUEUED' &&
    delivery.state !== 'ASSIGNING';

  const shouldMaskDrop =
    Boolean(delivery.dropMaskedAt) ||
    (viewer.role === 'RIDER' && !riderActiveWindow) ||
    (viewer.role === 'PARTNER_ADMIN' && isTerminal);

  const shouldMaskPickup = viewer.role === 'RIDER' && !riderActiveWindow;

  return {
    ...delivery,
    pickup: shouldMaskPickup ? maskContact(delivery.pickup) : delivery.pickup,
    drop: shouldMaskDrop ? maskContact(delivery.drop) : delivery.drop,
    piiMasked: shouldMaskDrop,
    verifierStatus,
    verifierExpiresAt: latestVerifier ? latestVerifier.expiresAt : null,
  };
}

export function filterZonesForUser(user: PlatformUser, db: DemoDatabase): OperationalZone[] {
  const allowed = getAllowedZoneIds(user, db);
  return db.zones.filter((z) => allowed.has(z.id));
}
