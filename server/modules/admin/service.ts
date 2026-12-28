import crypto from 'node:crypto';
import type {
  AuditRecord,
  CommandCentreSummary,
  DeliveryState,
  DemoDatabase,
  FleetPartner,
  OperationalZone,
  PlatformUser,
  PlatformUserDTO,
  Region,
} from '../../../shared/types.ts';
import {
  CreatePartnerApplicationSchema,
  CreateRegionSchema,
  InviteUserSchema,
  StatusChangeInputSchema,
  UpdatePartnerInternalNotesSchema,
  UpdatePartnerProfileSchema,
  UpdateRegionSchema,
  UpdateUserAccessSchema,
  UpdateZoneInputSchema,
  VerifyPartnerDocumentSchema,
} from '../../../shared/schemas.ts';
import { isTerminalState } from '../../../shared/stateMachine.ts';
import type { LocalDurableStore } from '../../store/db.ts';
import {
  assertCanManageZone,
  assertCanViewPartner,
  assertIsSuperAdmin,
  canViewDelivery,
  canViewDriver,
  canViewPartner,
  countActiveSessionsForUser,
  DomainError,
  getAllowedZoneIds,
  revokeAllSessionsForUser,
} from '../auth/rbac.ts';

function appendAudit(
  db: DemoDatabase,
  actor: PlatformUser,
  entry: Omit<AuditRecord, 'id' | 'actorId' | 'actorRole' | 'correlationId' | 'timestamp'>
): void {
  db.audit.unshift({
    id: `aud_${crypto.randomBytes(6).toString('hex')}`,
    actorId: actor.id,
    actorRole: actor.role,
    correlationId: `corr_${crypto.randomBytes(5).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...entry,
  });
}

function assertValid<T>(
  parsed: { success: true; data: T } | { success: false; error: { issues: Array<{ message: string; path: PropertyKey[] }> } },
  code: string
): T {
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.length ? `${i.path.map(String).join('.')}: ` : ''}${i.message}`)
      .join('; ');
    throw new DomainError(400, code, msg);
  }
  return parsed.data;
}

/**
 * Strips ops-only internalNotes from FleetPartner whenever viewed by a PARTNER_ADMIN.
 * Enforced strictly server-side — never rely on UI hiding alone.
 */
export function sanitizePartnerForViewer(partner: FleetPartner, viewer: PlatformUser): FleetPartner {
  if (viewer.role === 'PARTNER_ADMIN') {
    const { internalNotes: _hidden, ...safe } = partner;
    return safe;
  }
  return partner;
}

// ============================================================
// User & Access Management (Super Admin only)
// ============================================================

export function listUsersWithSessions(store: LocalDurableStore, actor: PlatformUser): PlatformUserDTO[] {
  assertIsSuperAdmin(actor);
  const db = store.read();
  return db.users.map((u) => ({
    ...u,
    activeSessionCount: countActiveSessionsForUser(u.id),
  }));
}

export function createOrInviteUser(store: LocalDurableStore, actor: PlatformUser, rawInput: unknown): PlatformUserDTO {
  assertIsSuperAdmin(actor);
  const input = assertValid(InviteUserSchema.safeParse(rawInput), 'INVALID_USER_INPUT');

  return store.runTransaction((db) => {
    const normalizedEmail = input.email.toLowerCase();
    if (db.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
      throw new DomainError(409, 'USER_EMAIL_EXISTS', `A user with email ${input.email} already exists.`);
    }

    if (input.role === 'PARTNER_ADMIN' && !input.partnerId) {
      throw new DomainError(400, 'PARTNER_REQUIRED', 'Partner Admin accounts must be linked to a fleet partner.');
    }
    if (input.partnerId && !db.partners.some((p) => p.id === input.partnerId)) {
      throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Linked fleet partner does not exist.');
    }
    if (input.role === 'RIDER' && !input.driverId) {
      throw new DomainError(400, 'DRIVER_REQUIRED', 'Rider accounts must be linked to a driver record.');
    }
    if (input.driverId && !db.drivers.some((d) => d.id === input.driverId)) {
      throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Linked driver record does not exist.');
    }

    for (const rId of input.assignedRegionIds) {
      if (!db.regions.some((r) => r.id === rId)) {
        throw new DomainError(400, 'REGION_NOT_FOUND', `Unknown region ID: ${rId}`);
      }
    }
    for (const zId of input.assignedZoneIds) {
      if (!db.zones.some((z) => z.id === zId)) {
        throw new DomainError(400, 'ZONE_NOT_FOUND', `Unknown operational zone ID: ${zId}`);
      }
    }

    const now = new Date().toISOString();
    const user: PlatformUser = {
      id: `usr_${crypto.randomBytes(4).toString('hex')}`,
      email: normalizedEmail,
      name: input.name,
      role: input.role,
      active: true,
      assignedRegionIds: input.assignedRegionIds,
      assignedZoneIds: input.assignedZoneIds,
      partnerId: input.role === 'PARTNER_ADMIN' || input.role === 'RIDER' ? input.partnerId ?? null : null,
      driverId: input.role === 'RIDER' ? input.driverId ?? null : null,
      canOverride: input.role === 'SUPER_ADMIN' ? input.canOverride : false,
      lastLoginAt: null,
      invitedBy: actor.id,
      updatedAt: now,
      createdAt: now,
    };

    db.users.push(user);
    appendAudit(db, actor, {
      action: 'USER_INVITED',
      targetType: 'USER',
      targetId: user.id,
      reason: input.reason,
      summary: `Created ${user.role} account for ${user.name} (${user.email}).`,
      isOverride: false,
    });

    return { ...user, activeSessionCount: 0 };
  });
}

export function updateUserProfileAndAccess(
  store: LocalDurableStore,
  userId: string,
  actor: PlatformUser,
  rawInput: unknown
): PlatformUserDTO {
  assertIsSuperAdmin(actor);
  const input = assertValid(UpdateUserAccessSchema.safeParse(rawInput), 'INVALID_USER_UPDATE');

  return store.runTransaction((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) throw new DomainError(404, 'USER_NOT_FOUND', 'Platform user not found.');

    const nextRole = input.role ?? user.role;
    if (user.id === actor.id && nextRole !== 'SUPER_ADMIN') {
      throw new DomainError(400, 'SELF_DEMOTION_BLOCKED', 'You cannot remove your own Super Admin role.');
    }

    if (input.email && input.email.toLowerCase() !== user.email.toLowerCase()) {
      const normalized = input.email.toLowerCase();
      if (db.users.some((u) => u.id !== user.id && u.email.toLowerCase() === normalized)) {
        throw new DomainError(409, 'USER_EMAIL_EXISTS', `Email ${input.email} is already in use.`);
      }
      user.email = normalized;
    }

    const nextPartnerId = input.partnerId !== undefined ? input.partnerId : user.partnerId;
    const nextDriverId = input.driverId !== undefined ? input.driverId : user.driverId;

    if (nextRole === 'PARTNER_ADMIN' && !nextPartnerId) {
      throw new DomainError(400, 'PARTNER_REQUIRED', 'Partner Admin accounts require a fleet partner assignment.');
    }
    if (nextPartnerId && !db.partners.some((p) => p.id === nextPartnerId)) {
      throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Linked fleet partner not found.');
    }
    if (nextRole === 'RIDER' && !nextDriverId) {
      throw new DomainError(400, 'DRIVER_REQUIRED', 'Rider accounts require a linked driver record.');
    }
    if (nextDriverId && !db.drivers.some((d) => d.id === nextDriverId)) {
      throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Linked driver record not found.');
    }

    if (input.assignedRegionIds) {
      for (const rId of input.assignedRegionIds) {
        if (!db.regions.some((r) => r.id === rId)) {
          throw new DomainError(400, 'REGION_NOT_FOUND', `Unknown region ID: ${rId}`);
        }
      }
      user.assignedRegionIds = input.assignedRegionIds;
    }
    if (input.assignedZoneIds) {
      for (const zId of input.assignedZoneIds) {
        if (!db.zones.some((z) => z.id === zId)) {
          throw new DomainError(400, 'ZONE_NOT_FOUND', `Unknown operational zone ID: ${zId}`);
        }
      }
      user.assignedZoneIds = input.assignedZoneIds;
    }

    if (input.name !== undefined) user.name = input.name;
    const roleChanged = nextRole !== user.role;
    user.role = nextRole;
    user.partnerId = nextRole === 'PARTNER_ADMIN' || nextRole === 'RIDER' ? nextPartnerId ?? null : null;
    user.driverId = nextRole === 'RIDER' ? nextDriverId ?? null : null;
    user.canOverride = nextRole === 'SUPER_ADMIN' ? (input.canOverride ?? user.canOverride) : false;
    user.updatedAt = new Date().toISOString();

    let revokedCount = 0;
    if (roleChanged && user.id !== actor.id) {
      revokedCount = revokeAllSessionsForUser(user.id);
    }

    appendAudit(db, actor, {
      action: 'USER_ACCESS_UPDATED',
      targetType: 'USER',
      targetId: user.id,
      reason: input.reason,
      summary: `Updated access profile for ${user.name} (${user.role}, zones: ${user.assignedZoneIds.length}, override: ${user.canOverride ? 'yes' : 'no'}${revokedCount ? `, revoked ${revokedCount} session(s)` : ''}).`,
      isOverride: false,
    });

    return {
      ...user,
      activeSessionCount: countActiveSessionsForUser(user.id),
    };
  });
}

export function setUserActiveState(
  store: LocalDurableStore,
  userId: string,
  active: boolean,
  actor: PlatformUser,
  rawInput: unknown
): { user: PlatformUserDTO; revokedSessions: number } {
  assertIsSuperAdmin(actor);
  const input = assertValid(StatusChangeInputSchema.safeParse(rawInput), 'INVALID_STATUS_REASON');

  if (!active && userId === actor.id) {
    throw new DomainError(400, 'SELF_DEACTIVATION_BLOCKED', 'You cannot deactivate your own active Super Admin account.');
  }

  return store.runTransaction((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) throw new DomainError(404, 'USER_NOT_FOUND', 'Platform user not found.');

    user.active = active;
    user.statusReason = input.reason;
    user.updatedAt = new Date().toISOString();

    const revokedSessions = active ? 0 : revokeAllSessionsForUser(user.id);

    appendAudit(db, actor, {
      action: active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
      targetType: 'USER',
      targetId: user.id,
      reason: input.reason,
      summary: active
        ? `Reactivated account ${user.name} (${user.email}).`
        : `Deactivated account ${user.name} (${user.email}) and revoked ${revokedSessions} active session(s).`,
      isOverride: false,
    });

    return {
      user: { ...user, activeSessionCount: countActiveSessionsForUser(user.id) },
      revokedSessions,
    };
  });
}

export function revokeUserSessionsAction(
  store: LocalDurableStore,
  userId: string,
  actor: PlatformUser,
  rawInput: unknown
): { userId: string; revokedSessions: number } {
  assertIsSuperAdmin(actor);
  const input = assertValid(StatusChangeInputSchema.safeParse(rawInput), 'INVALID_REVOKE_REASON');

  return store.runTransaction((db) => {
    const user = db.users.find((u) => u.id === userId);
    if (!user) throw new DomainError(404, 'USER_NOT_FOUND', 'Platform user not found.');

    const revokedSessions = revokeAllSessionsForUser(user.id);
    appendAudit(db, actor, {
      action: 'USER_SESSIONS_REVOKED',
      targetType: 'SESSION',
      targetId: user.id,
      reason: input.reason,
      summary: `Revoked ${revokedSessions} active session(s) for ${user.name} (${user.email}).`,
      isOverride: false,
    });

    return { userId: user.id, revokedSessions };
  });
}

// ============================================================
// Regions & Extended Operational Zones
// ============================================================

export function createRegion(store: LocalDurableStore, actor: PlatformUser, rawInput: unknown): Region {
  assertIsSuperAdmin(actor);
  const input = assertValid(CreateRegionSchema.safeParse(rawInput), 'INVALID_REGION_INPUT');

  return store.runTransaction((db) => {
    if (db.regions.some((r) => r.code.toLowerCase() === input.code.toLowerCase())) {
      throw new DomainError(409, 'REGION_CODE_EXISTS', `Region code ${input.code} already exists.`);
    }
    const region: Region = {
      id: `reg_${crypto.randomBytes(4).toString('hex')}`,
      code: input.code.toUpperCase(),
      name: input.name,
      description: input.description ?? `${input.name} operating region.`,
      active: true,
      updatedAt: new Date().toISOString(),
    };
    db.regions.push(region);
    appendAudit(db, actor, {
      action: 'REGION_CREATED',
      targetType: 'REGION',
      targetId: region.id,
      reason: input.reason,
      summary: `Created region ${region.name} (${region.code}).`,
      isOverride: false,
    });
    return region;
  });
}

export function updateRegion(
  store: LocalDurableStore,
  regionId: string,
  actor: PlatformUser,
  rawInput: unknown
): Region {
  assertIsSuperAdmin(actor);
  const input = assertValid(UpdateRegionSchema.safeParse(rawInput), 'INVALID_REGION_UPDATE');

  return store.runTransaction((db) => {
    const region = db.regions.find((r) => r.id === regionId);
    if (!region) throw new DomainError(404, 'REGION_NOT_FOUND', 'Region not found.');

    if (input.name !== undefined) region.name = input.name;
    if (input.description !== undefined) region.description = input.description;
    if (input.active !== undefined) region.active = input.active;
    region.updatedAt = new Date().toISOString();

    appendAudit(db, actor, {
      action: input.active === false ? 'REGION_DEACTIVATED' : 'REGION_UPDATED',
      targetType: 'REGION',
      targetId: region.id,
      reason: input.reason,
      summary: `Updated region ${region.name} (${region.code}) · active=${region.active}.`,
      isOverride: false,
    });
    return region;
  });
}

export function updateZoneFullConfig(
  store: LocalDurableStore,
  zoneId: string,
  actor: PlatformUser,
  rawInput: unknown
): OperationalZone {
  const input = assertValid(UpdateZoneInputSchema.safeParse(rawInput), 'INVALID_ZONE_UPDATE');

  return store.runTransaction((db) => {
    assertCanManageZone(actor, zoneId, db);
    const zone = db.zones.find((z) => z.id === zoneId);
    if (!zone) throw new DomainError(404, 'ZONE_NOT_FOUND', 'Operational zone not found.');

    if (input.localDistanceCapKm !== undefined && input.localDistanceCapKm > 7) {
      throw new DomainError(422, 'DISTANCE_CAP_EXCEEDED', 'Local operational distance cap cannot exceed 7 km.');
    }
    if (input.radiusKm !== undefined && input.radiusKm > 7) {
      throw new DomainError(422, 'RADIUS_CAP_EXCEEDED', 'Operational zone radius cannot exceed 7 km.');
    }
    if (input.assignedManagerIds) {
      for (const mId of input.assignedManagerIds) {
        if (!db.users.some((u) => u.id === mId && (u.role === 'ZONE_ADMIN' || u.role === 'REGIONAL_ADMIN' || u.role === 'SUPER_ADMIN'))) {
          throw new DomainError(400, 'INVALID_MANAGER', `User ${mId} is not an eligible zone manager.`);
        }
      }
    }

    if (input.name !== undefined) zone.name = input.name;
    if (input.description !== undefined) zone.description = input.description;
    if (input.enabled !== undefined) zone.enabled = input.enabled;
    if (input.localDistanceCapKm !== undefined) zone.localDistanceCapKm = input.localDistanceCapKm;
    if (input.radiusKm !== undefined) zone.radiusKm = input.radiusKm;
    if (input.activeCapacityLimit !== undefined) zone.activeCapacityLimit = input.activeCapacityLimit;
    if (input.pincodes !== undefined) zone.pincodes = input.pincodes;
    if (input.maxDeliveryAttempts !== undefined) zone.maxDeliveryAttempts = input.maxDeliveryAttempts;
    if (input.workingDays !== undefined) zone.workingDays = input.workingDays;
    if (input.workingHoursStart !== undefined) zone.workingHoursStart = input.workingHoursStart;
    if (input.workingHoursEnd !== undefined) zone.workingHoursEnd = input.workingHoursEnd;
    if (input.blackoutDates !== undefined) zone.blackoutDates = input.blackoutDates;
    if (input.assignedManagerIds !== undefined) zone.assignedManagerIds = input.assignedManagerIds;
    if (input.saa9viDispatchZoneRef !== undefined) zone.saa9viDispatchZoneRef = input.saa9viDispatchZoneRef;
    zone.updatedAt = new Date().toISOString();

    appendAudit(db, actor, {
      action: 'ZONE_CONFIG_UPDATED',
      targetType: 'ZONE',
      targetId: zone.id,
      reason: input.reason,
      summary: `Updated operational zone ${zone.code} (enabled=${zone.enabled}, cap=${zone.localDistanceCapKm} km, capacity=${zone.activeCapacityLimit}).`,
      isOverride: false,
    });
    return zone;
  });
}

// ============================================================
// Fleet Partner Management
// ============================================================

export function createPartnerApplication(
  store: LocalDurableStore,
  actor: PlatformUser,
  rawInput: unknown
): FleetPartner {
  if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'REGIONAL_ADMIN') {
    throw new DomainError(403, 'PARTNER_CREATE_DENIED', 'Only Super Admin or Regional Admin can record partner applications.');
  }
  const input = assertValid(CreatePartnerApplicationSchema.safeParse(rawInput), 'INVALID_PARTNER_APPLICATION');

  return store.runTransaction((db) => {
    if (db.partners.some((p) => p.code.toLowerCase() === input.code.toLowerCase())) {
      throw new DomainError(409, 'PARTNER_CODE_EXISTS', `Partner code ${input.code} already exists.`);
    }
    const allowedZones = getAllowedZoneIds(actor, db);
    for (const zId of input.zoneIds) {
      if (!db.zones.some((z) => z.id === zId)) {
        throw new DomainError(400, 'ZONE_NOT_FOUND', `Operational zone ${zId} not found.`);
      }
      if (!allowedZones.has(zId)) {
        throw new DomainError(403, 'ZONE_ACCESS_DENIED', `You cannot assign partner coverage outside your allowed zones (${zId}).`);
      }
    }

    const now = new Date().toISOString();
    const expiresDefault = new Date(Date.now() + 1000 * 60 * 60 * 24 * 365).toISOString();
    const partner: FleetPartner = {
      id: `prt_${crypto.randomBytes(4).toString('hex')}`,
      code: input.code.toUpperCase(),
      displayName: input.displayName,
      legalName: input.legalName,
      verificationState: 'PENDING_REVIEW',
      zoneIds: input.zoneIds,
      dailyCapacity: input.dailyCapacity,
      contactRef: input.contactRef,
      complianceRef: input.complianceRef,
      applicationNotes: input.applicationNotes ?? '',
      internalNotes: '',
      documents: [
        {
          id: `pdoc_${crypto.randomBytes(4).toString('hex')}`,
          type: 'BUSINESS_REGISTRATION',
          referenceCode: `${input.code.toUpperCase()}-REG`,
          verified: false,
          expiresAt: expiresDefault,
        },
        {
          id: `pdoc_${crypto.randomBytes(4).toString('hex')}`,
          type: 'INSURANCE',
          referenceCode: `${input.code.toUpperCase()}-INS`,
          verified: false,
          expiresAt: expiresDefault,
        },
      ],
      statusReason: 'Application submitted; pending compliance verification.',
      createdAt: now,
      updatedAt: now,
    };

    db.partners.push(partner);
    appendAudit(db, actor, {
      action: 'PARTNER_APPLICATION_CREATED',
      targetType: 'PARTNER',
      targetId: partner.id,
      reason: input.reason,
      summary: `Created fleet partner application ${partner.displayName} (${partner.code}) in PENDING_REVIEW.`,
      isOverride: false,
    });
    return sanitizePartnerForViewer(partner, actor);
  });
}

export function updatePartnerProfile(
  store: LocalDurableStore,
  partnerId: string,
  actor: PlatformUser,
  rawInput: unknown
): FleetPartner {
  const input = assertValid(UpdatePartnerProfileSchema.safeParse(rawInput), 'INVALID_PARTNER_UPDATE');

  return store.runTransaction((db) => {
    const partner = db.partners.find((p) => p.id === partnerId);
    if (!partner) throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Fleet partner not found.');
    assertCanViewPartner(actor, partner, db);

    if (actor.role === 'ZONE_ADMIN') {
      throw new DomainError(403, 'PARTNER_EDIT_DENIED', 'Zone Admins have read-only access to partner records.');
    }

    // Partner Admins may only update their own contact/capacity/notes — never verificationState or zone coverage
    if (actor.role === 'PARTNER_ADMIN') {
      if (input.zoneIds !== undefined || input.legalName !== undefined || input.complianceRef !== undefined) {
        throw new DomainError(
          403,
          'PARTNER_SCOPE_DENIED',
          'Partner Admins cannot change legal identity, compliance reference, or zone coverage.'
        );
      }
    }

    if (input.zoneIds) {
      for (const zId of input.zoneIds) {
        if (!db.zones.some((z) => z.id === zId)) {
          throw new DomainError(400, 'ZONE_NOT_FOUND', `Operational zone ${zId} not found.`);
        }
      }
      partner.zoneIds = input.zoneIds;
    }

    if (input.displayName !== undefined) partner.displayName = input.displayName;
    if (input.legalName !== undefined) partner.legalName = input.legalName;
    if (input.contactRef !== undefined) partner.contactRef = input.contactRef;
    if (input.complianceRef !== undefined) partner.complianceRef = input.complianceRef;
    if (input.dailyCapacity !== undefined) partner.dailyCapacity = input.dailyCapacity;
    if (input.applicationNotes !== undefined) partner.applicationNotes = input.applicationNotes;
    partner.updatedAt = new Date().toISOString();

    appendAudit(db, actor, {
      action: 'PARTNER_PROFILE_UPDATED',
      targetType: 'PARTNER',
      targetId: partner.id,
      reason: input.reason,
      summary: `Updated profile details for partner ${partner.displayName} (${partner.code}).`,
      isOverride: false,
    });
    return sanitizePartnerForViewer(partner, actor);
  });
}

export function updatePartnerInternalNotes(
  store: LocalDurableStore,
  partnerId: string,
  actor: PlatformUser,
  rawInput: unknown
): FleetPartner {
  if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'REGIONAL_ADMIN') {
    throw new DomainError(403, 'INTERNAL_NOTES_DENIED', 'Only platform operations admins can edit internal partner notes.');
  }
  const input = assertValid(UpdatePartnerInternalNotesSchema.safeParse(rawInput), 'INVALID_NOTES_INPUT');

  return store.runTransaction((db) => {
    const partner = db.partners.find((p) => p.id === partnerId);
    if (!partner) throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Fleet partner not found.');
    assertCanViewPartner(actor, partner, db);

    partner.internalNotes = input.internalNotes;
    partner.updatedAt = new Date().toISOString();
    appendAudit(db, actor, {
      action: 'PARTNER_INTERNAL_NOTES_UPDATED',
      targetType: 'PARTNER',
      targetId: partner.id,
      reason: input.reason,
      summary: `Updated ops-only internal notes for ${partner.displayName} (${partner.code}).`,
      isOverride: false,
    });
    return partner;
  });
}

export function verifyPartnerDocument(
  store: LocalDurableStore,
  partnerId: string,
  docId: string,
  actor: PlatformUser,
  rawInput: unknown
): FleetPartner {
  if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'REGIONAL_ADMIN') {
    throw new DomainError(
      403,
      'PARTNER_DOC_VERIFY_DENIED',
      'Partner Admins and Zone Admins cannot verify compliance documents.'
    );
  }
  const input = assertValid(VerifyPartnerDocumentSchema.safeParse(rawInput), 'INVALID_DOC_VERIFY');

  return store.runTransaction((db) => {
    const partner = db.partners.find((p) => p.id === partnerId);
    if (!partner) throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Fleet partner not found.');
    assertCanViewPartner(actor, partner, db);

    const doc = (partner.documents ?? []).find((d) => d.id === docId);
    if (!doc) throw new DomainError(404, 'DOCUMENT_NOT_FOUND', 'Verification document not found.');

    doc.verified = input.verified;
    doc.verifiedBy = input.verified ? actor.id : undefined;
    doc.verifiedAt = input.verified ? new Date().toISOString() : undefined;
    partner.updatedAt = new Date().toISOString();

    appendAudit(db, actor, {
      action: input.verified ? 'PARTNER_DOC_VERIFIED' : 'PARTNER_DOC_UNVERIFIED',
      targetType: 'PARTNER',
      targetId: partner.id,
      reason: input.reason,
      summary: `${input.verified ? 'Verified' : 'Marked unverified'} ${doc.type} (${doc.referenceCode}) for ${partner.displayName}.`,
      isOverride: false,
    });
    return partner;
  });
}

// ============================================================
// Command Centre Summary Analytics (actual API data only)
// ============================================================

export function buildCommandCentreSummary(store: LocalDurableStore, viewer: PlatformUser): CommandCentreSummary {
  const db = store.read();
  const allowedZoneIds = getAllowedZoneIds(viewer, db);
  const visibleZones = db.zones.filter((z) => allowedZoneIds.has(z.id));
  const visiblePartners = db.partners.filter((p) => canViewPartner(viewer, p, db));
  const visibleDrivers = db.drivers.filter((d) => canViewDriver(viewer, d, db));
  const visibleDeliveries = db.deliveries.filter((d) => canViewDelivery(viewer, d, db));
  const visibleOffers = db.offers.filter((o) => {
    if (viewer.role === 'RIDER') return o.driverId === viewer.driverId;
    if (viewer.role === 'PARTNER_ADMIN') {
      const drv = db.drivers.find((d) => d.id === o.driverId);
      return Boolean(drv && drv.partnerId === viewer.partnerId);
    }
    return allowedZoneIds.has(o.zoneId);
  });

  const presenceMap = new Map(store.listPresence().map((p) => [p.driverId, p]));

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const totalDeliveriesToday = visibleDeliveries.filter(
    (d) => d.createdAt.slice(0, 10) === todayPrefix || !isTerminalState(d.state)
  ).length;
  const activeDeliveries = visibleDeliveries.filter((d) => !isTerminalState(d.state)).length;
  const pendingAssignments = visibleDeliveries.filter((d) => d.state === 'QUEUED' || d.state === 'ASSIGNING').length;
  const unacceptedOffers = visibleOffers.filter((o) => o.outcome === 'PENDING').length;

  let availableDrivers = 0;
  let busyDrivers = 0;
  let offlineDrivers = 0;
  let pendingReviewDrivers = 0;
  let suspendedDrivers = 0;

  for (const drv of visibleDrivers) {
    if (drv.verificationState === 'PENDING_REVIEW') pendingReviewDrivers += 1;
    if (drv.verificationState === 'SUSPENDED' || drv.verificationState === 'DOCUMENTS_EXPIRED') suspendedDrivers += 1;
    const pr = presenceMap.get(drv.id);
    if (!pr || pr.availability === 'OFFLINE') offlineDrivers += 1;
    else if (pr.availability === 'AVAILABLE') availableDrivers += 1;
    else busyDrivers += 1;
  }

  const failedDeliveries = visibleDeliveries.filter(
    (d) => d.state === 'FAILED' || d.state === 'ATTEMPT_FAILED'
  ).length;
  const exceptionQueueCount = visibleDeliveries.filter(
    (d) =>
      d.state === 'ATTEMPT_FAILED' ||
      d.state === 'CANCEL_REQUESTED' ||
      d.state === 'FAILED' ||
      d.state === 'RETURNED' ||
      Boolean(d.handoverLockedUntil && Date.parse(d.handoverLockedUntil) > Date.now())
  ).length;

  const isOps = viewer.role === 'SUPER_ADMIN' || viewer.role === 'REGIONAL_ADMIN' || viewer.role === 'ZONE_ADMIN';
  const quarantinedEventsOpen = isOps ? db.quarantine.filter((q) => q.reviewStatus !== 'RESOLVED').length : 0;
  const outboxPending = isOps ? db.outbox.filter((o) => o.status === 'PENDING').length : 0;
  const outboxRetrying = isOps ? db.outbox.filter((o) => o.status === 'RETRYING').length : 0;
  const outboxQuarantined = isOps ? db.outbox.filter((o) => o.status === 'QUARANTINED').length : 0;
  const outboxPublished = isOps ? db.outbox.filter((o) => o.status === 'PUBLISHED').length : 0;

  const latestRecon = isOps ? db.reconciliationRuns[0] ?? null : null;

  // Delivery state distribution across visible scope
  const stateCounts = new Map<DeliveryState, number>();
  for (const d of visibleDeliveries) {
    stateCounts.set(d.state, (stateCounts.get(d.state) ?? 0) + 1);
  }
  const stateOrder: DeliveryState[] = [
    'QUEUED',
    'ASSIGNING',
    'ACCEPTED',
    'CANCEL_REQUESTED',
    'PICKED_UP',
    'OUT_FOR_DELIVERY',
    'ATTEMPT_FAILED',
    'DELIVERED',
    'RETURNED',
    'FAILED',
    'CANCELLED',
  ];
  const stateDistribution = stateOrder
    .map((state) => ({ state, count: stateCounts.get(state) ?? 0 }))
    .filter((entry) => entry.count > 0);

  // Zone-level breakdown
  const zoneActivity = visibleZones.map((zone) => {
    const zDeliveries = visibleDeliveries.filter((d) => d.operationalZoneId === zone.id);
    const zDrivers = visibleDrivers.filter((d) => d.zoneIds.includes(zone.id));
    const zPartners = visiblePartners.filter(
      (p) => p.verificationState === 'APPROVED' && p.zoneIds.includes(zone.id)
    );
    return {
      zoneId: zone.id,
      code: zone.code,
      name: zone.name,
      enabled: zone.enabled,
      activeCount: zDeliveries.filter((d) => !isTerminalState(d.state)).length,
      capacityLimit: zone.activeCapacityLimit,
      deliveredCount: zDeliveries.filter((d) => d.state === 'DELIVERED').length,
      failedCount: zDeliveries.filter((d) => d.state === 'FAILED' || d.state === 'ATTEMPT_FAILED').length,
      availableRiders: zDrivers.filter((d) => presenceMap.get(d.id)?.availability === 'AVAILABLE').length,
      busyRiders: zDrivers.filter((d) => presenceMap.get(d.id)?.availability === 'BUSY').length,
      approvedPartners: zPartners.length,
    };
  });

  // Honest 7-day bucket view computed from actual delivery timestamps (never invented)
  const trendPoints: CommandCentreSummary['trends']['points'] = [];
  for (let i = 6; i >= 0; i -= 1) {
    const day = new Date(Date.now() - i * 86400_000);
    const key = day.toISOString().slice(0, 10);
    const dayDeliveries = visibleDeliveries.filter((d) => d.createdAt.slice(0, 10) === key);
    const dayOffers = visibleOffers.filter((o) => o.offeredAt.slice(0, 10) === key);
    const acceptedOffers = dayOffers.filter((o) => o.outcome === 'ACCEPTED').length;
    trendPoints.push({
      dateLabel: day.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' }),
      deliveries: dayDeliveries.length,
      completed: dayDeliveries.filter((d) => d.state === 'DELIVERED').length,
      failed: dayDeliveries.filter((d) => d.state === 'FAILED' || d.state === 'ATTEMPT_FAILED').length,
      acceptanceRatePct: dayOffers.length > 0 ? Math.round((acceptedOffers / dayOffers.length) * 100) : 0,
    });
  }

  // Actionable alerts derived from live DB conditions and internal operations notification prefs
  const notif = db.settings?.notifications;
  const outboxThreshold = notif?.inAppOutboxBacklogThreshold ?? 1;
  const alerts: CommandCentreSummary['alerts'] = [];
  if (quarantinedEventsOpen > 0 && (notif?.inAppQuarantineAlerts ?? true) && (notif?.inAppCriticalAlerts ?? true)) {
    alerts.push({
      id: 'alt_quarantine',
      severity: 'CRITICAL',
      title: `${quarantinedEventsOpen} quarantined event(s) awaiting review`,
      detail: 'Inspect signature failures, DLQ items, or policy-held returns before resolving.',
      targetNav: 'exceptions',
    });
  }
  const cancelReqCount = visibleDeliveries.filter((d) => d.state === 'CANCEL_REQUESTED').length;
  if (cancelReqCount > 0 && (notif?.inAppCriticalAlerts ?? true)) {
    alerts.push({
      id: 'alt_cancel_req',
      severity: 'WARNING',
      title: `${cancelReqCount} cancellation request(s) pending decision`,
      detail: 'Acknowledge or refuse cancellation per pending ADR-017 §8 amendment.',
      targetNav: 'deliveries',
    });
  }
  const pendingPartners = visiblePartners.filter((p) => p.verificationState === 'PENDING_REVIEW').length;
  if (
    pendingPartners > 0 &&
    (viewer.role === 'SUPER_ADMIN' || viewer.role === 'REGIONAL_ADMIN') &&
    (notif?.inAppPartnerOnboardingAlerts ?? true)
  ) {
    alerts.push({
      id: 'alt_partners_pending',
      severity: 'WARNING',
      title: `${pendingPartners} fleet partner application(s) pending review`,
      detail: 'Verify compliance documents before approving partner onboarding.',
      targetNav: 'partners',
    });
  }
  if (pendingReviewDrivers > 0 && isOps) {
    alerts.push({
      id: 'alt_drivers_pending',
      severity: 'INFO',
      title: `${pendingReviewDrivers} driver onboarding record(s) awaiting ops sign-off`,
      detail: 'Review driver verification documents in the Drivers directory.',
      targetNav: 'drivers',
    });
  }
  if (outboxPending + outboxRetrying >= outboxThreshold && isOps) {
    alerts.push({
      id: 'alt_outbox_pending',
      severity: 'WARNING',
      title: `${outboxPending + outboxRetrying} outbox event(s) pending publication`,
      detail: `Threshold reached (${outboxThreshold}). Run a worker cycle to flush pending events.`,
      targetNav: 'exceptions',
    });
  }
  if (viewer.role === 'SUPER_ADMIN') {
    alerts.push({
      id: 'alt_demo_mode',
      severity: 'INFO',
      title: 'Running in Demo Mode — production adapters not active',
      detail: 'PostgreSQL, Redis, S3 storage, and live Saa9vi Shipping integration await owner approval.',
      targetNav: 'infrastructure',
    });
  }

  const scopedAudit =
    viewer.role === 'SUPER_ADMIN'
      ? db.audit.slice(0, 10)
      : isOps
        ? db.audit.filter((a) => a.targetType !== 'USER' && a.targetType !== 'SESSION').slice(0, 10)
        : db.audit.filter((a) => a.targetId === viewer.partnerId).slice(0, 10);

  return {
    generatedAt: new Date().toISOString(),
    scopeLabel:
      viewer.role === 'SUPER_ADMIN'
        ? 'All Regions & Zones'
        : viewer.role === 'PARTNER_ADMIN'
          ? visiblePartners[0]?.displayName ?? 'Partner Scope'
          : `${visibleZones.length} Assigned Zone${visibleZones.length === 1 ? '' : 's'}`,
    dataSourceLabel: 'DEMO_DATA',
    kpis: {
      totalDeliveriesToday,
      activeDeliveries,
      pendingAssignments,
      unacceptedOffers,
      availableDrivers,
      busyDrivers,
      offlineDrivers,
      activeOperationalZones: visibleZones.filter((z) => z.enabled).length,
      approvedFleetPartners: visiblePartners.filter((p) => p.verificationState === 'APPROVED').length,
      failedDeliveries,
      exceptionQueueCount,
      quarantinedEventsOpen,
      outboxPendingOrRetrying: outboxPending + outboxRetrying,
      outboxQuarantined,
      outboxPublished,
    },
    workerHealth: {
      status:
        quarantinedEventsOpen > 0 || outboxQuarantined > 0 || (latestRecon?.issues.length ?? 0) > 0
          ? 'ATTENTION_REQUIRED'
          : 'DEMO_HEALTHY',
      lastReconciliationAt: latestRecon?.ranAt ?? null,
      reconciliationIssuesCount: latestRecon?.issues.length ?? 0,
      outboxPending,
      outboxRetrying,
      outboxQuarantined,
      outboxPublished,
      adapterMode: 'DEMO_LOCAL_ONLY',
    },
    stateDistribution,
    zoneActivity,
    riderAvailability: {
      available: availableDrivers,
      busy: busyDrivers,
      offline: offlineDrivers,
      pendingReview: pendingReviewDrivers,
      suspended: suspendedDrivers,
    },
    trends: {
      label: 'Actual last 7 days in local demo store (no synthetic padding)',
      points: trendPoints,
    },
    alerts,
    recentActivity: scopedAudit,
  };
}
