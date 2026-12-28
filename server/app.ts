import express, { type Request, type Response, type NextFunction } from 'express';
import type { LocalDurableStore } from './store/db.ts';
import { defaultStore } from './store/db.ts';
import { INTEGRATION_CONTRACT, OPEN_GOVERNANCE_GATES } from '../shared/contract.ts';
import { EVENT_TO_SAA9VI_MAPPING } from '../shared/stateMachine.ts';
import {
  assertCanViewDelivery,
  assertCanViewDriver,
  assertCanViewPartner,
  canViewDelivery,
  canViewDriver,
  canViewPartner,
  DomainError,
  filterZonesForUser,
  getAllowedZoneIds,
  issueDemoSession,
  resolveSessionUser,
  revokeSession,
  toScopedDeliveryDTO,
} from './modules/auth/rbac.ts';
import { verifySignedRequest } from './modules/signing/hmac.ts';
import {
  applyAdminOverrideAction,
  changeDriverStatus,
  changePartnerStatus,
  confirmPickupAction,
  createOperationalZone,
  dispatchOffersForDelivery,
  executeCancelCommand,
  executeCreateCommand,
  executeReadCommand,
  executeSetHandoverVerifierCommand,
  markOutForDeliveryAction,
  recordFailedAttemptAction,
  recordReturnEvidenceAction,
  resolveCancelRequestAction,
  resolveQuarantinedEvent,
  respondToOffer,
  submitEvidenceMetadata,
  updateOperationalZone,
  updateTrackingLocation,
  verifyHandoverAction,
} from './modules/delivery/service.ts';
import {
  simulateCreateDispatchFromFakeShipping,
  simulatePostShippedVerifierFromFakeShipping,
} from './adapters/fakeSaa9viShipping.ts';
import { runWorkerCycle } from './modules/worker/processor.ts';
import {
  buildCommandCentreSummary,
  createOrInviteUser,
  createPartnerApplication,
  createRegion,
  listUsersWithSessions,
  revokeUserSessionsAction,
  sanitizePartnerForViewer,
  setUserActiveState,
  updatePartnerInternalNotes,
  updatePartnerProfile,
  updateRegion,
  updateUserProfileAndAccess,
  updateZoneFullConfig,
  verifyPartnerDocument,
} from './modules/admin/service.ts';
import { getInfrastructureStatus } from './infra/status.ts';
import {
  createBackupExport,
  getPlatformSettings,
  getPublicBrandingConfig,
  getSettingsHistory,
  listBackupHistory,
  restoreFromBackupSnapshot,
  rollbackSettingsToVersion,
  updateSettingsSection,
} from './modules/settings/service.ts';
import { assertIsSuperAdmin, countActiveSessionsForUser } from './modules/auth/rbac.ts';
import type { PlatformUser, SettingsSectionKey } from '../shared/types.ts';
import { requireFirebaseAuth, type FirebaseAuthRequest } from '../src/middleware/auth.ts';
import { isPostgresConfigured } from '../src/db/index.ts';
import {
  createDurableSession,
  revokeDurableSession,
  seedPostgresIfEmpty,
  upsertFirebaseUser,
} from '../src/db/repository.ts';

interface RequestWithRawBody extends Request {
  rawBody?: string;
  authUser?: PlatformUser;
}

function extractBearer(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return undefined;
  return header.slice(7).trim();
}

export function createApiRouter(store: LocalDurableStore = defaultStore): express.Router {
  const router = express.Router();

  router.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as RequestWithRawBody).rawBody = buf.toString('utf8');
      },
    })
  );

  const requireAuth = (req: RequestWithRawBody, _res: Response, next: NextFunction) => {
    const db = store.read();
    const sec = db.settings?.security;
    const user = resolveSessionUser(extractBearer(req), db, {
      sessionMaxAgeMinutes: sec?.sessionMaxAgeMinutes,
      sessionIdleTimeoutMinutes: sec?.sessionIdleTimeoutMinutes,
    });
    if (!user) {
      return next(new DomainError(401, 'UNAUTHENTICATED', 'Sign in with a valid demo session token.'));
    }
    req.authUser = user;
    next();
  };

  // Require mandatory HMAC-SHA256 signature verification on service-to-service endpoints
  const requireSignedService = (req: RequestWithRawBody, _res: Response, next: NextFunction) => {
    const db = store.read();
    const rawBody = req.rawBody ?? '';
    const check = verifySignedRequest({
      timestampHeader: req.header('X-Timestamp'),
      signatureHeader: req.header('X-Signature'),
      rawBody,
      seenSignatures: db.seenSignatures,
    });
    if (!check.valid) {
      return next(
        new DomainError(
          401,
          check.reason ?? 'INVALID_SIGNATURE',
          `Service request signature rejected (${check.reason}). Live integration remains disabled.`
        )
      );
    }
    if (check.signatureHex) {
      store.runTransaction((tx) => {
        tx.seenSignatures[`${req.header('X-Timestamp')}:${check.signatureHex}`] = new Date().toISOString();
      });
    }
    next();
  };

  // Public metadata & demo user directory (fictional non-sensitive profiles only)
  router.get('/meta', (_req, res) => {
    const branding = getPublicBrandingConfig(store);
    res.json({
      appName: branding.platformName,
      branding,
      environment: 'DEMO_LOCAL_ONLY',
      integrationContract: INTEGRATION_CONTRACT,
      governanceGates: OPEN_GOVERNANCE_GATES,
      eventMapping: EVENT_TO_SAA9VI_MAPPING,
      demoModeNotice:
        'Demo / Mock Mode only. No Vendure connection, no live Saa9vi Shipping integration, no real buyer data or payments.',
    });
  });

  router.get('/auth/demo-users', (_req, res) => {
    const db = store.read();
    res.json({
      users: db.users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        active: u.active,
        assignedZoneIds: u.assignedZoneIds,
        partnerId: u.partnerId,
        driverId: u.driverId,
        canOverride: u.canOverride,
      })),
    });
  });

  router.post('/auth/demo-signin', (req, res, next) => {
    try {
      const userId = String(req.body?.userId ?? '');
      const result = store.runTransaction((db) => {
        const user = db.users.find((u) => u.id === userId);
        if (!user) return null;
        if (!user.active) {
          throw new DomainError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended and cannot sign in.');
        }
        user.lastLoginAt = new Date().toISOString();
        return { user: { ...user }, security: db.settings?.security };
      });
      if (!result) throw new DomainError(404, 'USER_NOT_FOUND', 'Demo user not found.');
      const session = issueDemoSession(result.user, {
        allowMultipleSessionsPerUser: result.security?.allowMultipleSessionsPerUser,
      });
      res.json(session);
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/firebase-signin', requireFirebaseAuth, async (req: FirebaseAuthRequest, res, next) => {
    try {
      const decoded = req.firebaseUser!;
      const email = (decoded.email ?? '').trim().toLowerCase();
      if (!email) {
        throw new DomainError(400, 'EMAIL_REQUIRED', 'Verified Google/Firebase account must include an email address.');
      }

      let syncedUser: PlatformUser;
      if (isPostgresConfigured()) {
        await seedPostgresIfEmpty();
        syncedUser = await upsertFirebaseUser(decoded.uid, email, decoded.name);
      } else {
        syncedUser = store.runTransaction((db) => {
          const existing = db.users.find((u) => u.email.toLowerCase() === email);
          if (existing) {
            existing.lastLoginAt = new Date().toISOString();
            return { ...existing };
          }
          const created: PlatformUser = {
            id: `usr_fb_${decoded.uid.slice(0, 12)}`,
            email,
            name: (decoded.name ?? email.split('@')[0] ?? 'Operator').slice(0, 100),
            role: 'ZONE_ADMIN',
            active: true,
            assignedRegionIds: [],
            assignedZoneIds: [],
            partnerId: null,
            driverId: null,
            canOverride: false,
            lastLoginAt: new Date().toISOString(),
            invitedBy: 'FIREBASE_AUTH',
            statusReason: 'Authenticated via Google/Firebase; awaiting Super Admin role/zone assignment.',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          db.users.push(created);
          return created;
        });
      }

      if (!syncedUser.active) {
        throw new DomainError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended and cannot sign in.');
      }

      const sec = store.read().settings?.security;
      const session = issueDemoSession(syncedUser, {
        allowMultipleSessionsPerUser: sec?.allowMultipleSessionsPerUser,
      });

      if (isPostgresConfigured()) {
        await createDurableSession(syncedUser.id, session.token);
      }

      res.json(session);
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/signout', async (req, res) => {
    const token = extractBearer(req);
    if (token) {
      revokeSession(token);
      if (isPostgresConfigured()) {
        try {
          await revokeDurableSession(token);
        } catch (err) {
          console.error('Durable session revocation failed during sign-out:', err);
        }
      }
    }
    res.json({ ok: true });
  });

  // ============================================================
  // Signed Service-to-Service Integration Contract Endpoints
  // (Always HMAC-SHA256 verified; live integration disabled)
  // ============================================================

  router.post('/integration/v1/deliveries', requireSignedService, (req: RequestWithRawBody, res, next) => {
    try {
      const result = executeCreateCommand(store, req.body, 'VALID', req.rawBody ?? '');
      res.status(result.idempotentReplay ? 200 : 202).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/integration/v1/deliveries/cancel', requireSignedService, (req: RequestWithRawBody, res, next) => {
    try {
      const result = executeCancelCommand(store, req.body, 'VALID', req.rawBody ?? '');
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/integration/v1/handover-verifiers', requireSignedService, (req: RequestWithRawBody, res, next) => {
    try {
      const result = executeSetHandoverVerifierCommand(store, req.body, 'VALID', req.rawBody ?? '');
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/integration/v1/deliveries/:ref', requireSignedService, (req, res, next) => {
    try {
      const result = executeReadCommand(store, String(req.params.ref));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // ============================================================
  // Protected Operations Console & Rider PWA Endpoints
  // ============================================================

  router.get('/workspace', requireAuth, (req: RequestWithRawBody, res) => {
    const user = req.authUser!;
    const db = store.read();
    const allowedZones = filterZonesForUser(user, db);
    const allowedZoneSet = getAllowedZoneIds(user, db);

    const partners = db.partners
      .filter((p) => canViewPartner(user, p, db))
      .map((p) => sanitizePartnerForViewer(p, user));
    const drivers = db.drivers.filter((d) => canViewDriver(user, d, db));
    const presence = store.listPresence().filter((p) => drivers.some((d) => d.id === p.driverId));

    const deliveries = db.deliveries
      .filter((d) => canViewDelivery(user, d, db))
      .map((d) => toScopedDeliveryDTO(d, user, db.verifiers));

    const deliveryIdSet = new Set(deliveries.map((d) => d.id));

    const offers = db.offers.filter((o) => {
      if (user.role === 'RIDER') return o.driverId === user.driverId;
      if (user.role === 'PARTNER_ADMIN') {
        const d = db.drivers.find((drv) => drv.id === o.driverId);
        return Boolean(d && d.partnerId === user.partnerId);
      }
      return allowedZoneSet.has(o.zoneId);
    });

    const attempts = db.attempts.filter((a) => deliveryIdSet.has(a.deliveryId));
    const evidence = db.evidence.filter((e) => deliveryIdSet.has(e.deliveryId));
    const assignments = db.assignments.filter((a) => deliveryIdSet.has(a.deliveryId));
    const trackingSamples = db.trackingSamples.filter((t) => deliveryIdSet.has(t.deliveryId));

    // Ops-only views (never exposed to Partner Admin or Riders)
    const isPlatformAdmin = user.role === 'SUPER_ADMIN' || user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN';
    const commandInbox = isPlatformAdmin ? db.commandInbox : [];
    const outbox = isPlatformAdmin ? db.outbox : [];
    const quarantine = isPlatformAdmin ? db.quarantine : [];
    const reconciliationRuns = isPlatformAdmin ? db.reconciliationRuns : [];
    const audit =
      user.role === 'SUPER_ADMIN'
        ? db.audit
        : isPlatformAdmin
          ? db.audit.filter((a) => a.targetType === 'DELIVERY' ? deliveryIdSet.has(a.targetId) : true).slice(0, 60)
          : user.role === 'PARTNER_ADMIN'
            ? db.audit.filter((a) => a.targetId === user.partnerId || deliveryIdSet.has(a.targetId))
            : [];

    // Isolated fake Saa9vi Shipping simulator records (visible only to Super Admin & Demo Rider testing helper note)
    const fakeShippingInbox = user.role === 'SUPER_ADMIN' ? db.fakeShippingInbox : [];

    res.json({
      user,
      regions: db.regions,
      zones: allowedZones,
      partners,
      drivers,
      presence,
      deliveries,
      offers,
      attempts,
      evidence,
      assignments,
      trackingSamples,
      commandInbox,
      outbox,
      quarantine,
      reconciliationRuns,
      audit,
      fakeShippingInbox,
      platformUsers:
        user.role === 'SUPER_ADMIN'
          ? db.users.map((u) => ({ ...u, activeSessionCount: countActiveSessionsForUser(u.id) }))
          : [],
    });
  });

  // Control Centre summary & truthful infrastructure status
  router.get('/control-centre/summary', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      res.json(buildCommandCentreSummary(store, req.authUser!));
    } catch (err) {
      next(err);
    }
  });

  router.get('/control-centre/infrastructure', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      assertIsSuperAdmin(req.authUser!);
      res.json(getInfrastructureStatus());
    } catch (err) {
      next(err);
    }
  });

  // Global Settings & Configuration Centre (Super Admin only)
  const ALLOWED_SETTINGS_SECTIONS = new Set<SettingsSectionKey>([
    'application',
    'operationalPolicy',
    'security',
    'notifications',
    'evidencePrivacy',
    'features',
  ]);

  router.get('/settings', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        settings: getPlatformSettings(store, req.authUser!),
        history: getSettingsHistory(store, req.authUser!),
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/settings/:section', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const section = String(req.params.section) as SettingsSectionKey;
      if (!ALLOWED_SETTINGS_SECTIONS.has(section)) {
        throw new DomainError(400, 'INVALID_SETTINGS_SECTION', `Unknown settings section: ${section}`);
      }
      const result = updateSettingsSection(store, section, req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/rollback', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = rollbackSettingsToVersion(store, req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Demo Snapshot Export/Import (local JSON only; not production backup/DR; Super Admin only)
  router.get('/backups', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ backups: listBackupHistory(store, req.authUser!) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/backups/export', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const result = createBackupExport(store, req.authUser!, req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/backups/restore', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const result = restoreFromBackupSnapshot(store, req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // User & Access Management (Super Admin only)
  router.get('/admin/users', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      res.json({ users: listUsersWithSessions(store, req.authUser!) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const user = createOrInviteUser(store, req.authUser!, req.body);
      res.status(201).json(user);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/admin/users/:userId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const user = updateUserProfileAndAccess(store, String(req.params.userId), req.authUser!, req.body);
      res.json(user);
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:userId/status', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const active = Boolean(req.body?.active);
      const result = setUserActiveState(store, String(req.params.userId), active, req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:userId/revoke-sessions', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = revokeUserSessionsAction(store, String(req.params.userId), req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Regions (Super Admin only)
  router.post('/regions', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const region = createRegion(store, req.authUser!, req.body);
      res.status(201).json(region);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/regions/:regionId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const region = updateRegion(store, String(req.params.regionId), req.authUser!, req.body);
      res.json(region);
    } catch (err) {
      next(err);
    }
  });

  // Zones
  router.post('/zones', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const zone = createOperationalZone(store, req.authUser!, req.body);
      res.status(201).json(zone);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/zones/:zoneId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const zone = updateZoneFullConfig(store, String(req.params.zoneId), req.authUser!, req.body);
      res.json(zone);
    } catch (err) {
      next(err);
    }
  });

  // Partners
  router.post('/partners/applications', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const partner = createPartnerApplication(store, req.authUser!, req.body);
      res.status(201).json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.get('/partners/:partnerId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const db = store.read();
      const partner = db.partners.find((p) => p.id === String(req.params.partnerId));
      if (!partner) throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Partner not found.');
      assertCanViewPartner(req.authUser!, partner, db);
      res.json(sanitizePartnerForViewer(partner, req.authUser!));
    } catch (err) {
      next(err);
    }
  });

  router.patch('/partners/:partnerId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      if (req.authUser!.role === 'PARTNER_ADMIN') {
        const db = store.read();
        if (db.settings?.features.partnerSelfProfileEditEnabled === false) {
          throw new DomainError(
            403,
            'FEATURE_DISABLED',
            'Partner self-service profile editing is currently disabled by Platform Settings.'
          );
        }
      }
      const partner = updatePartnerProfile(store, String(req.params.partnerId), req.authUser!, req.body);
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/partners/:partnerId/internal-notes', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const partner = updatePartnerInternalNotes(store, String(req.params.partnerId), req.authUser!, req.body);
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.post('/partners/:partnerId/documents/:docId/verify', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const partner = verifyPartnerDocument(
        store,
        String(req.params.partnerId),
        String(req.params.docId),
        req.authUser!,
        req.body
      );
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.post('/partners/:partnerId/approve', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const partner = changePartnerStatus(store, String(req.params.partnerId), 'APPROVED', req.authUser!, req.body);
      res.json(sanitizePartnerForViewer(partner, req.authUser!));
    } catch (err) {
      next(err);
    }
  });

  router.post('/partners/:partnerId/suspend', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const partner = changePartnerStatus(store, String(req.params.partnerId), 'SUSPENDED', req.authUser!, req.body);
      res.json(sanitizePartnerForViewer(partner, req.authUser!));
    } catch (err) {
      next(err);
    }
  });

  // Drivers
  router.get('/drivers/:driverId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const db = store.read();
      const driver = db.drivers.find((d) => d.id === String(req.params.driverId));
      if (!driver) throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');
      assertCanViewDriver(req.authUser!, driver, db);
      res.json(driver);
    } catch (err) {
      next(err);
    }
  });

  router.post('/drivers/:driverId/approve', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const driver = changeDriverStatus(store, String(req.params.driverId), 'APPROVED', req.authUser!, req.body);
      res.json(driver);
    } catch (err) {
      next(err);
    }
  });

  router.post('/drivers/:driverId/suspend', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const driver = changeDriverStatus(store, String(req.params.driverId), 'SUSPENDED', req.authUser!, req.body);
      res.json(driver);
    } catch (err) {
      next(err);
    }
  });

  // Availability / presence (Redis boundary)
  router.post('/presence', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const user = req.authUser!;
      const targetDriverId = String(req.body?.driverId ?? user.driverId ?? '');
      const availability = String(req.body?.availability ?? '');
      if (!['OFFLINE', 'AVAILABLE', 'BUSY'].includes(availability)) {
        throw new DomainError(400, 'INVALID_AVAILABILITY', 'Invalid availability status.');
      }

      const db = store.read();
      const driver = db.drivers.find((d) => d.id === targetDriverId);
      if (!driver) throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');

      if (user.role === 'RIDER' && user.driverId !== driver.id) {
        throw new DomainError(403, 'PRESENCE_DENIED', 'Riders can only update their own availability.');
      }
      if (user.role === 'PARTNER_ADMIN' && driver.partnerId !== user.partnerId) {
        throw new DomainError(403, 'PRESENCE_DENIED', 'Partner admins can only update their own drivers.');
      }
      if (user.role === 'ZONE_ADMIN') {
        assertCanViewDriver(user, driver, db);
      }

      const prev = store.getPresence(driver.id);
      const updated = {
        driverId: driver.id,
        availability: availability as 'OFFLINE' | 'AVAILABLE' | 'BUSY',
        lastHeartbeatAt: new Date().toISOString(),
        location: prev?.location ?? { lat: 12.9716, lng: 77.619, accuracyM: 18 },
        locationUpdatedAt: prev?.locationUpdatedAt ?? new Date().toISOString(),
        source: user.role === 'RIDER' ? ('RIDER_PWA' as const) : ('DEMO_SIMULATOR' as const),
      };
      store.setPresence(updated);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Deliveries
  router.get('/deliveries/:deliveryId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const db = store.read();
      const delivery = db.deliveries.find((d) => d.id === String(req.params.deliveryId));
      if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
      assertCanViewDelivery(req.authUser!, delivery, db);
      res.json(toScopedDeliveryDTO(delivery, req.authUser!, db.verifiers));
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/dispatch-offers', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = dispatchOffersForDelivery(store, String(req.params.deliveryId), req.authUser!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/offers/:offerId/respond', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const decision = req.body?.decision === 'ACCEPT' ? 'ACCEPT' : 'DECLINE';
      const result = respondToOffer(store, String(req.params.offerId), decision, req.authUser!, req.body?.reason);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/pickup', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = confirmPickupAction(store, String(req.params.deliveryId), req.authUser!, req.body?.note);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/out-for-delivery', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = markOutForDeliveryAction(store, String(req.params.deliveryId), req.authUser!);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/attempt-failed', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = recordFailedAttemptAction(store, String(req.params.deliveryId), req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/verify-handover', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = verifyHandoverAction(store, String(req.params.deliveryId), req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/return-evidence', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = recordReturnEvidenceAction(
        store,
        String(req.params.deliveryId),
        req.authUser!,
        String(req.body?.reason ?? '')
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/cancel-decision', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const decision = req.body?.decision === 'ACKNOWLEDGE_CANCEL' ? 'ACKNOWLEDGE_CANCEL' : 'REFUSE_CANCEL';
      const result = resolveCancelRequestAction(
        store,
        String(req.params.deliveryId),
        decision,
        req.authUser!,
        String(req.body?.reason ?? 'Operational acknowledgement')
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/override', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const db = store.read();
      if (db.settings?.features.adminOverrideEnabled === false) {
        throw new DomainError(403, 'FEATURE_DISABLED', 'Admin override is disabled by Platform Settings.');
      }
      const minLen = db.settings?.security.requireOverrideReasonMinChars ?? 8;
      if (String(req.body?.reason ?? '').trim().length < minLen) {
        throw new DomainError(
          400,
          'OVERRIDE_REASON_TOO_SHORT',
          `Override reason must be at least ${minLen} characters per current security policy.`
        );
      }
      const result = applyAdminOverrideAction(store, String(req.params.deliveryId), req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/evidence', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const db = store.read();
      const allowedMimes = db.settings?.evidencePrivacy.allowedMimeTypes;
      if (allowedMimes && req.body?.mimeType && !allowedMimes.includes(req.body.mimeType)) {
        throw new DomainError(
          400,
          'EVIDENCE_MIME_BLOCKED',
          `Evidence MIME type ${String(req.body.mimeType)} is blocked by Evidence & Privacy settings.`
        );
      }
      const evidence = submitEvidenceMetadata(store, String(req.params.deliveryId), req.authUser!, req.body);
      res.status(201).json(evidence);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/tracking', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const result = updateTrackingLocation(store, String(req.params.deliveryId), req.authUser!, req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Quarantine resolution
  router.post('/quarantine/:id/resolve', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const status = req.body?.status === 'RESOLVED' ? 'RESOLVED' : 'ACKNOWLEDGED';
      const item = resolveQuarantinedEvent(
        store,
        String(req.params.id),
        status,
        req.authUser!,
        String(req.body?.note ?? 'Reviewed in operations console')
      );
      res.json(item);
    } catch (err) {
      next(err);
    }
  });

  // Worker cycle trigger & Demo Reset (Super Admin only)
  router.post('/ops/run-worker-cycle', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      if (req.authUser!.role !== 'SUPER_ADMIN') {
        throw new DomainError(403, 'OPS_DENIED', 'Only Super Admin can manually trigger a worker cycle.');
      }
      if (store.read().settings?.features.manualWorkerTriggerEnabled === false) {
        throw new DomainError(403, 'FEATURE_DISABLED', 'Manual worker trigger is disabled by Platform Settings.');
      }
      const summary = runWorkerCycle(store);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  router.post('/demo/reset', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      if (req.authUser!.role !== 'SUPER_ADMIN') {
        throw new DomainError(403, 'RESET_DENIED', 'Only Super Admin can reset demo seed data.');
      }
      store.resetDemoData();
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Fake Saa9vi Shipping simulator routes (isolated Demo adapter; Super Admin only)
  router.post('/demo/shipping/create', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      if (req.authUser!.role !== 'SUPER_ADMIN') {
        throw new DomainError(403, 'SIMULATOR_DENIED', 'Fake shipping simulator requires Super Admin demo role.');
      }
      if (store.read().settings?.features.fakeShippingSimulatorEnabled === false) {
        throw new DomainError(403, 'FEATURE_DISABLED', 'Fake Saa9vi Shipping simulator is disabled by Feature Management.');
      }
      const result = simulateCreateDispatchFromFakeShipping(store, req.body);
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/demo/shipping/send-verifier/:deliveryId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      if (req.authUser!.role !== 'SUPER_ADMIN') {
        throw new DomainError(403, 'SIMULATOR_DENIED', 'Fake shipping simulator requires Super Admin demo role.');
      }
      if (store.read().settings?.features.fakeShippingSimulatorEnabled === false) {
        throw new DomainError(403, 'FEATURE_DISABLED', 'Fake Saa9vi Shipping simulator is disabled by Feature Management.');
      }
      const result = simulatePostShippedVerifierFromFakeShipping(store, String(req.params.deliveryId));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/demo/shipping/cancel/:dispatchRequestId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      if (req.authUser!.role !== 'SUPER_ADMIN') {
        throw new DomainError(403, 'SIMULATOR_DENIED', 'Fake shipping simulator requires Super Admin demo role.');
      }
      if (store.read().settings?.features.fakeShippingSimulatorEnabled === false) {
        throw new DomainError(403, 'FEATURE_DISABLED', 'Fake Saa9vi Shipping simulator is disabled by Feature Management.');
      }
      const payload = {
        schemaVersion: 1 as const,
        dispatchRequestId: String(req.params.dispatchRequestId),
        reason: String(req.body?.reason ?? 'Simulated cancellation request from Saa9vi Shipping'),
      };
      const result = executeCancelCommand(store, payload, 'VALID', JSON.stringify(payload));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Demo helper strictly for displaying the simulated buyer code inside the Rider PWA helper panel
  router.get('/demo/shipping/simulated-code/:dispatchRequestId', requireAuth, (req: RequestWithRawBody, res, next) => {
    try {
      const db = store.read();
      const rec = db.fakeShippingInbox.find((r) => r.dispatchRequestId === String(req.params.dispatchRequestId));
      res.json({
        dispatchRequestId: String(req.params.dispatchRequestId),
        simulatedBuyerCode: rec?.simulatedPlaintextCode ?? null,
        generation: rec?.simulatedVerifierGeneration ?? 0,
        notice: 'Demo simulator readout only — represents the SMS/email code sent by Saa9vi to the buyer.',
      });
    } catch (err) {
      next(err);
    }
  });

  // Error handler
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DomainError) {
      res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
      return;
    }
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message } });
  });

  return router;
}
