import crypto from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import { LocalDurableStore, defaultStore } from './store/db.ts';
import { createDefaultPlatformSettings, createSeedDatabase } from './store/seed.ts';
import { INTEGRATION_CONTRACT, OPEN_GOVERNANCE_GATES } from '../shared/contract.ts';
import { EVENT_TO_SAA9VI_MAPPING } from '../shared/stateMachine.ts';
import {
  assertCanViewDelivery,
  assertCanViewDriver,
  assertCanViewPartner,
  assertIsSuperAdmin,
  canViewDelivery,
  canViewDriver,
  canViewPartner,
  countActiveSessionsForUser,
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
import { getInfrastructureStatus, getInfrastructureStatusAsync } from './infra/status.ts';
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
import type { PlatformUser, SettingsSectionKey } from '../shared/types.ts';
import {
  createFirebaseAuthMiddleware,
  type FirebaseAuthRequest,
  type FirebaseTokenVerifier,
} from '../src/middleware/auth.ts';
import {
  checkDatabaseHealth,
  getAppMode,
  isDemoModeAllowed,
  isPostgresConfigured,
} from '../src/db/index.ts';
import { sanitizeLogText } from '../src/lib/log-sanitize.ts';
import {
  createDurableSession,
  generateSessionToken,
  getActiveSessionCountsMap,
  revokeAllDurableSessionsForUser,
  revokeDurableSession,
  upsertFirebaseUser,
  validateDurableSession,
} from '../src/db/authRepository.ts';
import { runPgRead, withPgTransaction } from '../src/db/pgRepository.ts';
import {
  pgApplyAdminOverride,
  pgConfirmPickup,
  pgDispatchOffersForDelivery,
  pgGetDeliveryById,
  pgGetGlobalSettings,
  pgMarkOutForDelivery,
  pgRecordFailedAttempt,
  pgRecordReturnEvidence,
  pgResolveCancelRequest,
  pgRespondToOffer,
  pgSubmitEvidenceMetadata,
  pgUpdateDriverPresence,
  pgUpdateTrackingLocation,
  pgVerifyHandover,
} from '../src/db/pgOperationalRepository.ts';
import {
  pgExecuteCancelCommand,
  pgExecuteCreateCommand,
  pgExecuteReadCommand,
  pgExecuteSetHandoverVerifierCommand,
  pgVerifyAndRecordSignature,
} from '../src/db/pgIntegrationRepository.ts';
import { getLatestWorkerHealth, runPgWorkerCycle } from '../src/db/pgWorker.ts';
import { adminAuth } from '../src/lib/firebase-admin.ts';
import { inspectFirebaseConfig } from '../src/lib/firebase-config-check.ts';

interface RequestWithContext extends Request {
  rawBody?: string;
  authUser?: PlatformUser;
  authToken?: string;
  correlationId?: string;
}

export interface ApiRouterOptions {
  mode?: 'postgres' | 'local-store';
  store?: LocalDurableStore;
  allowDemoMode?: boolean;
  /**
   * Test-only opt-in to exercise signed `/api/integration/v1/*` handlers in isolated tests.
   * Always clamped to `false` in production and never controlled by environment variables.
   */
  allowIntegrationEndpointsForTests?: boolean;
  firebaseVerifier?: FirebaseTokenVerifier;
}

function extractBearer(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return undefined;
  return header.slice(7).trim();
}

function resolveOptions(arg?: LocalDurableStore | ApiRouterOptions) {
  const isProd = getAppMode() === 'production';
  if (!arg) {
    return {
      mode: isPostgresConfigured() ? ('postgres' as const) : ('local-store' as const),
      store: defaultStore,
      allowDemoMode: isProd ? false : isDemoModeAllowed(),
      allowIntegrationEndpoints: false,
      firebaseVerifier: undefined,
    };
  }
  if (arg instanceof LocalDurableStore) {
    return {
      mode: 'local-store' as const,
      store: arg,
      allowDemoMode: isProd ? false : true,
      allowIntegrationEndpoints: false,
      firebaseVerifier: undefined,
    };
  }
  const mode = arg.mode ?? (arg.store ? 'local-store' : isPostgresConfigured() ? 'postgres' : 'local-store');
  return {
    mode,
    store: arg.store ?? defaultStore,
    allowDemoMode: isProd ? false : (arg.allowDemoMode ?? isDemoModeAllowed()),
    allowIntegrationEndpoints: isProd ? false : (arg.allowIntegrationEndpointsForTests === true),
    firebaseVerifier: arg.firebaseVerifier,
  };
}

function logError(correlationId: string, err: unknown, path: string, method: string) {
  const message = err instanceof Error ? sanitizeLogText(err.message) : 'Unknown error';
  const code = err instanceof DomainError ? err.code : 'INTERNAL_ERROR';
  const status = err instanceof DomainError ? err.statusCode : 500;
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  const causeObj = cause && typeof cause === 'object' ? (cause as { code?: unknown; message?: unknown; detail?: unknown }) : undefined;
  const causeCode = typeof causeObj?.code === 'string' ? causeObj.code : undefined;
  const causeMessage = typeof causeObj?.message === 'string' ? sanitizeLogText(causeObj.message) : undefined;
  if (status >= 500) {
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'api',
        correlationId,
        method,
        path,
        status,
        code,
        error: message,
        ...(causeCode ? { causeCode } : {}),
        ...(causeMessage ? { causeMessage } : {}),
        timestamp: new Date().toISOString(),
      })
    );
  }
}

export function createApiRouter(storeOrOptions?: LocalDurableStore | ApiRouterOptions): express.Router {
  const opts = resolveOptions(storeOrOptions);
  const usePg = opts.mode === 'postgres';
  const localStore = opts.store;
  const allowDemo = opts.allowDemoMode;
  const allowIntegration = opts.allowIntegrationEndpoints;
  const firebaseAuthMiddleware = createFirebaseAuthMiddleware(opts.firebaseVerifier);

  const router = express.Router();

  // Correlation ID propagation
  router.use((req: RequestWithContext, res: Response, next: NextFunction) => {
    const incoming = req.header('X-Correlation-Id')?.trim();
    const correlationId = incoming && incoming.length <= 64 ? incoming : `req_${crypto.randomBytes(6).toString('hex')}`;
    req.correlationId = correlationId;
    res.setHeader('X-Correlation-Id', correlationId);
    next();
  });

  router.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as RequestWithContext).rawBody = buf.toString('utf8');
      },
    })
  );

  // Unified transaction runners — ZERO JSON access when usePg === true.
  const runRead = async <T,>(fn: (s: LocalDurableStore) => T | Promise<T>): Promise<T> => {
    if (usePg) {
      return runPgRead(fn);
    }
    return fn(localStore);
  };

  const runTx = async <T,>(
    fn: (s: LocalDurableStore) => T | Promise<T>,
    txOptions?: { allowReset?: boolean }
  ): Promise<T> => {
    if (usePg) {
      return withPgTransaction(fn, {
        allowReset: txOptions?.allowReset ? () => createSeedDatabase() : undefined,
      });
    }
    return fn(localStore);
  };

  // Strict production vs demo gate
  const requireDemoEnabled = (_req: Request, _res: Response, next: NextFunction) => {
    if (!allowDemo) {
      return next(
        new DomainError(
          403,
          'DEMO_MODE_DISABLED',
          'Demo endpoints and fictional role selection are disabled in this environment.'
        )
      );
    }
    next();
  };

  // Authentication middleware:
  // - PostgreSQL mode ALWAYS validates durable SHA-256 session hashes in PostgreSQL `auth_sessions`
  //   and live `platform_users` rows. NEVER consults process-local memory maps.
  // - Local-store unit-test mode validates via in-memory demo session map.
  const requireAuth = async (req: RequestWithContext, _res: Response, next: NextFunction) => {
    try {
      const token = extractBearer(req);
      if (!token) {
        return next(new DomainError(401, 'UNAUTHENTICATED', 'Authentication bearer token is required.'));
      }

      if (usePg) {
        const sec = (await pgGetGlobalSettings())?.security;
        const validated = await validateDurableSession(token, {
          sessionMaxAgeMinutes: sec?.sessionMaxAgeMinutes,
          sessionIdleTimeoutMinutes: sec?.sessionIdleTimeoutMinutes,
        });
        if (!validated) {
          return next(new DomainError(401, 'UNAUTHENTICATED', 'Session is invalid, expired, or revoked.'));
        }
        req.authUser = validated.user;
        req.authToken = token;
        return next();
      }

      const db = localStore.read();
      const sec = db.settings?.security;
      const user = resolveSessionUser(token, db, {
        sessionMaxAgeMinutes: sec?.sessionMaxAgeMinutes,
        sessionIdleTimeoutMinutes: sec?.sessionIdleTimeoutMinutes,
      });
      if (!user) {
        return next(new DomainError(401, 'UNAUTHENTICATED', 'Sign in with a valid session token.'));
      }
      req.authUser = user;
      req.authToken = token;
      next();
    } catch (err) {
      next(err);
    }
  };

  // Mandatory DEC-117 HMAC-SHA256 verification on service-to-service endpoints
  const requireSignedService = async (req: RequestWithContext, _res: Response, next: NextFunction) => {
    try {
      const rawBody = req.rawBody ?? '';
      const keyIdHeader = req.header('X-Key-Id');
      const timestampHeader = req.header('X-Timestamp');
      const signatureHeader = req.header('X-Signature');
      const target = req.originalUrl;
      if (usePg) {
        await pgVerifyAndRecordSignature({
          keyIdHeader,
          timestampHeader,
          signatureHeader,
          method: req.method,
          target,
          rawBody,
        });
        next();
        return;
      }
      await runTx((s) => {
        const db = s.read();
        const check = verifySignedRequest({
          keyIdHeader,
          timestampHeader,
          signatureHeader,
          method: req.method,
          target,
          rawBody,
          seenSignatures: db.seenSignatures,
        });
        if (!check.valid) {
          throw new DomainError(
            401,
            check.reason ?? 'INVALID_SIGNATURE',
            `Service request signature rejected (${check.reason}). Live integration remains disabled.`
          );
        }
        if (check.replayKey) {
          s.runTransaction((tx) => {
            tx.seenSignatures[check.replayKey!] = new Date().toISOString();
          });
        }
      });
      next();
    } catch (err) {
      next(err);
    }
  };

  // ============================================================
  // Liveness & Readiness Endpoints
  // ============================================================

  router.get('/health', (req: RequestWithContext, res) => {
    res.json({
      ok: true,
      service: 'saa9vi-driver-platform-api',
      mode: usePg ? 'POSTGRES' : 'LOCAL_STORE',
      appMode: getAppMode(),
      demoModeAllowed: allowDemo,
      correlationId: req.correlationId,
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/ready', async (req: RequestWithContext, res) => {
    if (!usePg) {
      res.json({
        ready: true,
        mode: 'LOCAL_STORE',
        demoModeAllowed: allowDemo,
        database: { configured: false, connected: false, migrationStatus: 'LOCAL_DEMO_MODE' },
        workers: [],
        correlationId: req.correlationId,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    const dbHealth = await checkDatabaseHealth();
    let workers: Awaited<ReturnType<typeof getLatestWorkerHealth>> = [];
    if (dbHealth.connected && dbHealth.requiredTablesPresent) {
      try {
        workers = await getLatestWorkerHealth();
      } catch {
        workers = [];
      }
    }

    let adminProjectId: string | null = null;
    try {
      adminProjectId = adminAuth.app.options.projectId ?? null;
    } catch {
      adminProjectId = null;
    }
    const firebaseConfig = inspectFirebaseConfig(adminProjectId);

    const ready =
      dbHealth.connected &&
      dbHealth.requiredTablesPresent &&
      dbHealth.migrationStatus !== 'DRIFT_DETECTED' &&
      !(dbHealth.trackerTablePresent && dbHealth.migrationStatus === 'UNKNOWN');
    res.status(ready ? 200 : 503).json({
      ready,
      mode: 'POSTGRES',
      appMode: getAppMode(),
      demoModeAllowed: allowDemo,
      database: {
        configured: dbHealth.configured,
        connected: dbHealth.connected,
        latencyMs: dbHealth.latencyMs,
        tableCount: dbHealth.tableCount,
        requiredTablesPresent: dbHealth.requiredTablesPresent,
        missingTables: dbHealth.missingTables,
        trackerTablePresent: dbHealth.trackerTablePresent,
        appliedMigrationCount: dbHealth.appliedMigrationCount,
        pendingMigrationCount: dbHealth.pendingMigrationCount,
        pendingMigrationTags: dbHealth.pendingMigrationTags,
        driftedMigrationTags: dbHealth.driftedMigrationTags,
        migrationStatus: dbHealth.migrationStatus,
        migrationError: dbHealth.migrationError,
        poolTotal: dbHealth.poolTotal,
        poolIdle: dbHealth.poolIdle,
        poolWaiting: dbHealth.poolWaiting,
      },
      firebaseConfig,
      workers,
      correlationId: req.correlationId,
      checkedAt: new Date().toISOString(),
    });
  });

  // ============================================================
  // Public metadata & Authentication Endpoints
  // ============================================================

  router.get('/meta', async (_req, res, next) => {
    try {
      const branding = usePg
        ? await pgGetGlobalSettings().then((row) => {
            const s = row ?? createDefaultPlatformSettings();
            return {
              platformName: s.application.platformName,
              controlCentreLabel: s.application.controlCentreLabel,
              accentHex: s.application.accentHex,
              showDemoBanner: s.application.showDemoBanner,
              settingsVersion: s.version,
            };
          })
        : await runRead((s) => getPublicBrandingConfig(s));
      res.json({
        appName: branding.platformName,
        branding,
        environment: usePg
          ? allowDemo
            ? 'POSTGRES_PREVIEW'
            : 'POSTGRES_PRODUCTION'
          : 'DEMO_LOCAL_ONLY',
        demoModeAllowed: allowDemo,
        integrationContract: INTEGRATION_CONTRACT,
        governanceGates: OPEN_GOVERNANCE_GATES,
        eventMapping: EVENT_TO_SAA9VI_MAPPING,
        demoModeNotice: allowDemo
          ? 'Live Saa9vi Shipping integration disabled. Demo role selection is explicitly enabled for preview inspection.'
          : 'Production mode. Live Saa9vi Shipping integration remains disabled pending Stage 0 approval gates.',
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/auth/demo-users', requireDemoEnabled, async (_req, res, next) => {
    try {
      const users = await runRead((s) =>
        s.read().users.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          active: u.active,
          assignedZoneIds: u.assignedZoneIds,
          partnerId: u.partnerId,
          driverId: u.driverId,
          canOverride: u.canOverride,
        }))
      );
      res.json({ users });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/demo-signin', requireDemoEnabled, async (req, res, next) => {
    try {
      const userId = String(req.body?.userId ?? '');
      const result = await runTx((s) =>
        s.runTransaction((db) => {
          const user = db.users.find((u) => u.id === userId);
          if (!user) return null;
          if (!user.active) {
            throw new DomainError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended and cannot sign in.');
          }
          user.lastLoginAt = new Date().toISOString();
          return { user: { ...user }, security: db.settings?.security };
        })
      );
      if (!result) throw new DomainError(404, 'USER_NOT_FOUND', 'User not found.');

      if (usePg) {
        const token = generateSessionToken();
        const created = await createDurableSession(result.user.id, token, {
          authProvider: 'DEMO_MODE',
          sessionMaxAgeMinutes: result.security?.sessionMaxAgeMinutes,
          allowMultipleSessionsPerUser: result.security?.allowMultipleSessionsPerUser,
        });
        res.json({ token, user: result.user, issuedAt: created.issuedAt });
        return;
      }

      const session = issueDemoSession(result.user, {
        allowMultipleSessionsPerUser: result.security?.allowMultipleSessionsPerUser,
      });
      res.json(session);
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/firebase-signin', firebaseAuthMiddleware, async (req: FirebaseAuthRequest, res, next) => {
    try {
      const decoded = req.firebaseUser!;
      const email = (decoded.email ?? '').trim().toLowerCase();
      if (!email) {
        throw new DomainError(400, 'EMAIL_REQUIRED', 'Verified Google/Firebase account must include an email address.');
      }

      if (usePg) {
        const { user, createdPendingApproval } = await upsertFirebaseUser(decoded.uid, email, decoded.name);
        if (createdPendingApproval) {
          throw new DomainError(
            403,
            'ACCOUNT_PENDING_APPROVAL',
            'Your account has been registered and is pending Super Admin approval and role assignment.'
          );
        }
        if (!user.active) {
          const isPending = user.statusReason?.startsWith('PENDING_APPROVAL');
          throw new DomainError(
            403,
            isPending ? 'ACCOUNT_PENDING_APPROVAL' : 'ACCOUNT_SUSPENDED',
            isPending
              ? 'Your account is pending Super Admin approval and role assignment.'
              : 'Account is suspended and cannot sign in.'
          );
        }

        const sec = (await pgGetGlobalSettings())?.security;
        const token = generateSessionToken();
        const created = await createDurableSession(user.id, token, {
          authProvider: 'FIREBASE',
          sessionMaxAgeMinutes: sec?.sessionMaxAgeMinutes,
          allowMultipleSessionsPerUser: sec?.allowMultipleSessionsPerUser,
        });
        res.json({ token, user, issuedAt: created.issuedAt });
        return;
      }

      // Local-store unit test mode only
      const synced = localStore.runTransaction((db) => {
        const existing = db.users.find((u) => u.email.toLowerCase() === email);
        if (existing) {
          if (!existing.active) {
            throw new DomainError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended and cannot sign in.');
          }
          existing.lastLoginAt = new Date().toISOString();
          return { user: { ...existing }, security: db.settings?.security };
        }
        const created: PlatformUser = {
          id: `usr_fb_${decoded.uid.slice(0, 12)}`,
          email,
          name: (decoded.name ?? email.split('@')[0] ?? 'Applicant').slice(0, 100),
          role: 'ZONE_ADMIN',
          active: false,
          assignedRegionIds: [],
          assignedZoneIds: [],
          partnerId: null,
          driverId: null,
          canOverride: false,
          lastLoginAt: null,
          invitedBy: 'FIREBASE_AUTH_SELF_SIGNIN',
          statusReason: 'PENDING_APPROVAL: Awaiting Super Admin approval and scope assignment.',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        db.users.push(created);
        throw new DomainError(
          403,
          'ACCOUNT_PENDING_APPROVAL',
          'Your account has been registered and is pending Super Admin approval and role assignment.'
        );
      });

      const session = issueDemoSession(synced.user, {
        allowMultipleSessionsPerUser: synced.security?.allowMultipleSessionsPerUser,
      });
      res.json(session);
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/signout', async (req, res, next) => {
    try {
      const token = extractBearer(req);
      if (token) {
        if (usePg) {
          await revokeDurableSession(token, 'SIGN_OUT');
        } else {
          revokeSession(token);
        }
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ============================================================
  // Signed Service-to-Service Integration Contract Endpoints
  // (Fail-closed disabled gate runs BEFORE signature verification or any DB write)
  // ============================================================

  const requireIntegrationEnabled = (_req: Request, _res: Response, next: NextFunction) => {
    if (!allowIntegration) {
      next(
        new DomainError(
          503,
          'LIVE_INTEGRATION_DISABLED',
          'Live Saa9vi Shipping integration is disabled pending Stage 0 contract freeze and owner approval.'
        )
      );
      return;
    }
    next();
  };

  router.post(
    '/integration/v1/deliveries',
    requireIntegrationEnabled,
    requireSignedService,
    async (req: RequestWithContext, res, next) => {
      try {
        const result = usePg
          ? await pgExecuteCreateCommand(req.body, 'VALID', req.rawBody ?? '')
          : await runTx((s) => executeCreateCommand(s, req.body, 'VALID', req.rawBody ?? ''));
        res.status(result.idempotentReplay ? 200 : 202).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/integration/v1/deliveries/cancel',
    requireIntegrationEnabled,
    requireSignedService,
    async (req: RequestWithContext, res, next) => {
      try {
        const result = usePg
          ? await pgExecuteCancelCommand(req.body, 'VALID', req.rawBody ?? '')
          : await runTx((s) => executeCancelCommand(s, req.body, 'VALID', req.rawBody ?? ''));
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/integration/v1/handover-verifiers',
    requireIntegrationEnabled,
    requireSignedService,
    async (req: RequestWithContext, res, next) => {
      try {
        const result = usePg
          ? await pgExecuteSetHandoverVerifierCommand(req.body, 'VALID', req.rawBody ?? '')
          : await runTx((s) => executeSetHandoverVerifierCommand(s, req.body, 'VALID', req.rawBody ?? ''));
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/integration/v1/deliveries/:ref',
    requireIntegrationEnabled,
    requireSignedService,
    async (req, res, next) => {
      try {
        const ref = String(req.params.ref);
        const result = usePg ? await pgExecuteReadCommand(ref) : await runRead((s) => executeReadCommand(s, ref));
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  // ============================================================
  // Protected Operations Console & Rider PWA Endpoints
  // ============================================================

  router.get('/workspace', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const user = req.authUser!;
      const sessionCounts = usePg && user.role === 'SUPER_ADMIN' ? await getActiveSessionCountsMap() : null;

      const payload = await runRead((s) => {
        const db = s.read();
        const allowedZones = filterZonesForUser(user, db);
        const allowedZoneSet = getAllowedZoneIds(user, db);

        const partners = db.partners
          .filter((p) => canViewPartner(user, p, db))
          .map((p) => sanitizePartnerForViewer(p, user));
        const drivers = db.drivers.filter((d) => canViewDriver(user, d, db));
        const presence = s.listPresence().filter((p) => drivers.some((d) => d.id === p.driverId));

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

        const isPlatformAdmin =
          user.role === 'SUPER_ADMIN' || user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN';
        const commandInbox = isPlatformAdmin ? db.commandInbox : [];
        const outbox = isPlatformAdmin ? db.outbox : [];
        const quarantine = isPlatformAdmin ? db.quarantine : [];
        const reconciliationRuns = isPlatformAdmin ? db.reconciliationRuns : [];
        const audit =
          user.role === 'SUPER_ADMIN'
            ? db.audit
            : isPlatformAdmin
              ? db.audit
                  .filter((a) => (a.targetType === 'DELIVERY' ? deliveryIdSet.has(a.targetId) : true))
                  .slice(0, 60)
              : user.role === 'PARTNER_ADMIN'
                ? db.audit.filter((a) => a.targetId === user.partnerId || deliveryIdSet.has(a.targetId))
                : [];

        const fakeShippingInbox = user.role === 'SUPER_ADMIN' ? db.fakeShippingInbox : [];

        return {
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
              ? db.users.map((u) => ({
                  ...u,
                  activeSessionCount: sessionCounts
                    ? (sessionCounts.get(u.id) ?? 0)
                    : countActiveSessionsForUser(u.id),
                }))
              : [],
        };
      });

      res.json(payload);
    } catch (err) {
      next(err);
    }
  });

  // Control Centre summary & truthful infrastructure status
  router.get('/control-centre/summary', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const summary = await runRead((s) => buildCommandCentreSummary(s, req.authUser!));
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  router.get('/control-centre/infrastructure', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      assertIsSuperAdmin(req.authUser!);
      const status = usePg ? await getInfrastructureStatusAsync() : getInfrastructureStatus();
      res.json(status);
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

  router.get('/settings', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const data = await runRead((s) => ({
        settings: getPlatformSettings(s, req.authUser!),
        history: getSettingsHistory(s, req.authUser!),
      }));
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/settings/:section', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const section = String(req.params.section) as SettingsSectionKey;
      if (!ALLOWED_SETTINGS_SECTIONS.has(section)) {
        throw new DomainError(400, 'INVALID_SETTINGS_SECTION', `Unknown settings section: ${section}`);
      }
      const result = await runTx((s) => updateSettingsSection(s, section, req.authUser!, req.body));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/rollback', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const result = await runTx((s) => rollbackSettingsToVersion(s, req.authUser!, req.body));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Snapshot Export/Import (Super Admin only)
  router.get('/backups', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const backups = await runRead((s) => listBackupHistory(s, req.authUser!));
      res.json({ backups });
    } catch (err) {
      next(err);
    }
  });

  router.post('/backups/export', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const result = await runTx((s) => createBackupExport(s, req.authUser!, req.body));
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/backups/restore', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const userIdsBefore = usePg ? await runRead((s) => s.read().users.map((u) => u.id)) : [];
      const result = await runTx((s) => restoreFromBackupSnapshot(s, req.authUser!, req.body));
      if (usePg) {
        let revokedPg = 0;
        for (const uid of userIdsBefore) {
          revokedPg += await revokeAllDurableSessionsForUser(uid, 'BACKUP_RESTORE');
        }
        res.json({ ...result, revokedSessions: revokedPg });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // User & Access Management (Super Admin only)
  router.get('/admin/users', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const counts = usePg ? await getActiveSessionCountsMap() : null;
      const users = await runRead((s) =>
        listUsersWithSessions(s, req.authUser!).map((u) => ({
          ...u,
          activeSessionCount: counts ? (counts.get(u.id) ?? 0) : u.activeSessionCount,
        }))
      );
      res.json({ users });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const user = await runTx((s) => createOrInviteUser(s, req.authUser!, req.body));
      res.status(201).json(user);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/admin/users/:userId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const userId = String(req.params.userId);
      const user = await runTx((s) => updateUserProfileAndAccess(s, userId, req.authUser!, req.body));
      if (usePg && req.body?.role !== undefined) {
        await revokeAllDurableSessionsForUser(userId, 'ROLE_UPDATED');
      }
      res.json(user);
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:userId/status', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const userId = String(req.params.userId);
      const active = Boolean(req.body?.active);
      const result = await runTx((s) => setUserActiveState(s, userId, active, req.authUser!, req.body));
      if (usePg && !active) {
        const revoked = await revokeAllDurableSessionsForUser(userId, 'ACCOUNT_SUSPENDED');
        res.json({ ...result, revokedSessions: revoked });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:userId/revoke-sessions', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const userId = String(req.params.userId);
      const result = await runTx((s) => revokeUserSessionsAction(s, userId, req.authUser!, req.body));
      if (usePg) {
        const revoked = await revokeAllDurableSessionsForUser(userId, 'ADMIN_REVOKE_ALL');
        res.json({ ...result, revokedSessions: revoked });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Regions (Super Admin only)
  router.post('/regions', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const region = await runTx((s) => createRegion(s, req.authUser!, req.body));
      res.status(201).json(region);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/regions/:regionId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const region = await runTx((s) => updateRegion(s, String(req.params.regionId), req.authUser!, req.body));
      res.json(region);
    } catch (err) {
      next(err);
    }
  });

  // Zones
  router.post('/zones', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const zone = await runTx((s) => createOperationalZone(s, req.authUser!, req.body));
      res.status(201).json(zone);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/zones/:zoneId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const zone = await runTx((s) => updateZoneFullConfig(s, String(req.params.zoneId), req.authUser!, req.body));
      res.json(zone);
    } catch (err) {
      next(err);
    }
  });

  // Partners
  router.post('/partners/applications', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runTx((s) => createPartnerApplication(s, req.authUser!, req.body));
      res.status(201).json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.get('/partners/:partnerId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runRead((s) => {
        const db = s.read();
        const found = db.partners.find((p) => p.id === String(req.params.partnerId));
        if (!found) throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Partner not found.');
        assertCanViewPartner(req.authUser!, found, db);
        return sanitizePartnerForViewer(found, req.authUser!);
      });
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/partners/:partnerId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runTx((s) => {
        if (req.authUser!.role === 'PARTNER_ADMIN') {
          const db = s.read();
          if (db.settings?.features.partnerSelfProfileEditEnabled === false) {
            throw new DomainError(
              403,
              'FEATURE_DISABLED',
              'Partner self-service profile editing is currently disabled by Platform Settings.'
            );
          }
        }
        return updatePartnerProfile(s, String(req.params.partnerId), req.authUser!, req.body);
      });
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/partners/:partnerId/internal-notes', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runTx((s) =>
        updatePartnerInternalNotes(s, String(req.params.partnerId), req.authUser!, req.body)
      );
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.post('/partners/:partnerId/documents/:docId/verify', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runTx((s) =>
        verifyPartnerDocument(s, String(req.params.partnerId), String(req.params.docId), req.authUser!, req.body)
      );
      res.json(partner);
    } catch (err) {
      next(err);
    }
  });

  router.post('/partners/:partnerId/approve', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runTx((s) =>
        changePartnerStatus(s, String(req.params.partnerId), 'APPROVED', req.authUser!, req.body)
      );
      res.json(sanitizePartnerForViewer(partner, req.authUser!));
    } catch (err) {
      next(err);
    }
  });

  router.post('/partners/:partnerId/suspend', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const partner = await runTx((s) =>
        changePartnerStatus(s, String(req.params.partnerId), 'SUSPENDED', req.authUser!, req.body)
      );
      res.json(sanitizePartnerForViewer(partner, req.authUser!));
    } catch (err) {
      next(err);
    }
  });

  // Drivers
  router.get('/drivers/:driverId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const driver = await runRead((s) => {
        const db = s.read();
        const found = db.drivers.find((d) => d.id === String(req.params.driverId));
        if (!found) throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');
        assertCanViewDriver(req.authUser!, found, db);
        return found;
      });
      res.json(driver);
    } catch (err) {
      next(err);
    }
  });

  router.post('/drivers/:driverId/approve', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const driver = await runTx((s) =>
        changeDriverStatus(s, String(req.params.driverId), 'APPROVED', req.authUser!, req.body)
      );
      res.json(driver);
    } catch (err) {
      next(err);
    }
  });

  router.post('/drivers/:driverId/suspend', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const driver = await runTx((s) =>
        changeDriverStatus(s, String(req.params.driverId), 'SUSPENDED', req.authUser!, req.body)
      );
      res.json(driver);
    } catch (err) {
      next(err);
    }
  });

  // Ephemeral availability / presence (future Redis boundary — never durable ledger)
  router.post('/presence', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const user = req.authUser!;
      const targetDriverId = String(req.body?.driverId ?? user.driverId ?? '');
      const availability = String(req.body?.availability ?? '');
      if (!['OFFLINE', 'AVAILABLE', 'BUSY'].includes(availability)) {
        throw new DomainError(400, 'INVALID_AVAILABILITY', 'Invalid availability status.');
      }

      if (usePg) {
        res.json(await pgUpdateDriverPresence(targetDriverId, availability as 'OFFLINE' | 'AVAILABLE' | 'BUSY', user));
        return;
      }

      const updated = await runRead((s) => {
        const db = s.read();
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

        const prev = s.getPresence(driver.id);
        const nextPresence = {
          driverId: driver.id,
          availability: availability as 'OFFLINE' | 'AVAILABLE' | 'BUSY',
          lastHeartbeatAt: new Date().toISOString(),
          location: prev?.location ?? { lat: 12.9716, lng: 77.619, accuracyM: 18 },
          locationUpdatedAt: prev?.locationUpdatedAt ?? new Date().toISOString(),
          source: user.role === 'RIDER' ? ('RIDER_PWA' as const) : ('DEMO_SIMULATOR' as const),
        };
        s.setPresence(nextPresence);
        return nextPresence;
      });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Deliveries (targeted row-level SQL transactions in PostgreSQL mode)
  router.get('/deliveries/:deliveryId', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      if (usePg) {
        res.json(await pgGetDeliveryById(deliveryId, req.authUser!));
        return;
      }
      const dto = await runRead((s) => {
        const db = s.read();
        const delivery = db.deliveries.find((d) => d.id === deliveryId);
        if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
        assertCanViewDelivery(req.authUser!, delivery, db);
        return toScopedDeliveryDTO(delivery, req.authUser!, db.verifiers);
      });
      res.json(dto);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/dispatch-offers', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgDispatchOffersForDelivery(deliveryId, req.authUser!)
        : await runTx((s) => dispatchOffersForDelivery(s, deliveryId, req.authUser!));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/offers/:offerId/respond', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const offerId = String(req.params.offerId);
      const decision = req.body?.decision === 'ACCEPT' ? 'ACCEPT' : 'DECLINE';
      const result = usePg
        ? await pgRespondToOffer(offerId, decision, req.authUser!, req.body?.reason)
        : await runTx((s) => respondToOffer(s, offerId, decision, req.authUser!, req.body?.reason));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/pickup', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgConfirmPickup(deliveryId, req.authUser!, req.body?.note)
        : await runTx((s) => confirmPickupAction(s, deliveryId, req.authUser!, req.body?.note));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/out-for-delivery', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgMarkOutForDelivery(deliveryId, req.authUser!)
        : await runTx((s) => markOutForDeliveryAction(s, deliveryId, req.authUser!));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/attempt-failed', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgRecordFailedAttempt(deliveryId, req.authUser!, req.body)
        : await runTx((s) => recordFailedAttemptAction(s, deliveryId, req.authUser!, req.body));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/verify-handover', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgVerifyHandover(deliveryId, req.authUser!, req.body)
        : await runTx((s) => verifyHandoverAction(s, deliveryId, req.authUser!, req.body));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/return-evidence', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const reason = String(req.body?.reason ?? '');
      const result = usePg
        ? await pgRecordReturnEvidence(deliveryId, req.authUser!, reason)
        : await runTx((s) => recordReturnEvidenceAction(s, deliveryId, req.authUser!, reason));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/cancel-decision', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const decision = req.body?.decision === 'ACKNOWLEDGE_CANCEL' ? 'ACKNOWLEDGE_CANCEL' : 'REFUSE_CANCEL';
      const reason = String(req.body?.reason ?? 'Operational acknowledgement');
      const result = usePg
        ? await pgResolveCancelRequest(deliveryId, decision, req.authUser!, reason)
        : await runTx((s) => resolveCancelRequestAction(s, deliveryId, decision, req.authUser!, reason));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/override', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgApplyAdminOverride(deliveryId, req.authUser!, req.body)
        : await runTx((s) => {
            const db = s.read();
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
            return applyAdminOverrideAction(s, deliveryId, req.authUser!, req.body);
          });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/evidence', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const evidence = usePg
        ? await pgSubmitEvidenceMetadata(deliveryId, req.authUser!, req.body)
        : await runTx((s) => {
            const db = s.read();
            const allowedMimes = db.settings?.evidencePrivacy.allowedMimeTypes;
            if (allowedMimes && req.body?.mimeType && !allowedMimes.includes(req.body.mimeType)) {
              throw new DomainError(
                400,
                'EVIDENCE_MIME_BLOCKED',
                `Evidence MIME type ${String(req.body.mimeType)} is blocked by Evidence & Privacy settings.`
              );
            }
            return submitEvidenceMetadata(s, deliveryId, req.authUser!, req.body);
          });
      res.status(201).json(evidence);
    } catch (err) {
      next(err);
    }
  });

  router.post('/deliveries/:deliveryId/tracking', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const deliveryId = String(req.params.deliveryId);
      const result = usePg
        ? await pgUpdateTrackingLocation(deliveryId, req.authUser!, req.body)
        : await runTx((s) => updateTrackingLocation(s, deliveryId, req.authUser!, req.body));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Quarantine resolution
  router.post('/quarantine/:id/resolve', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      const status = req.body?.status === 'RESOLVED' ? 'RESOLVED' : 'ACKNOWLEDGED';
      const item = await runTx((s) =>
        resolveQuarantinedEvent(
          s,
          String(req.params.id),
          status,
          req.authUser!,
          String(req.body?.note ?? 'Reviewed in operations console')
        )
      );
      res.json(item);
    } catch (err) {
      next(err);
    }
  });

  // Manual worker cycle trigger (Super Admin only)
  router.post('/ops/run-worker-cycle', requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      assertIsSuperAdmin(req.authUser!);
      const enabled = await runRead((s) => s.read().settings?.features.manualWorkerTriggerEnabled !== false);
      if (!enabled) {
        throw new DomainError(403, 'FEATURE_DISABLED', 'Manual worker trigger is disabled by Platform Settings.');
      }
      if (usePg) {
        const summary = await runPgWorkerCycle(`api_trigger_${req.authUser!.id}`);
        res.json(summary);
        return;
      }
      res.json(runWorkerCycle(localStore));
    } catch (err) {
      next(err);
    }
  });

  // Demo-only reset & Fake Saa9vi Shipping simulator (hard-blocked when Demo Mode is disabled)
  router.post('/demo/reset', requireDemoEnabled, requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      assertIsSuperAdmin(req.authUser!);
      await runTx(
        (s) => {
          s.resetDemoData();
        },
        { allowReset: true }
      );
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/demo/shipping/create', requireDemoEnabled, requireAuth, async (req: RequestWithContext, res, next) => {
    try {
      assertIsSuperAdmin(req.authUser!);
      const result = await runTx((s) => {
        if (s.read().settings?.features.fakeShippingSimulatorEnabled === false) {
          throw new DomainError(
            403,
            'FEATURE_DISABLED',
            'Fake Saa9vi Shipping simulator is disabled by Feature Management.'
          );
        }
        return simulateCreateDispatchFromFakeShipping(s, req.body);
      });
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/demo/shipping/send-verifier/:deliveryId',
    requireDemoEnabled,
    requireAuth,
    async (req: RequestWithContext, res, next) => {
      try {
        assertIsSuperAdmin(req.authUser!);
        const result = await runTx((s) => {
          if (s.read().settings?.features.fakeShippingSimulatorEnabled === false) {
            throw new DomainError(
              403,
              'FEATURE_DISABLED',
              'Fake Saa9vi Shipping simulator is disabled by Feature Management.'
            );
          }
          return simulatePostShippedVerifierFromFakeShipping(s, String(req.params.deliveryId));
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/demo/shipping/cancel/:dispatchRequestId',
    requireDemoEnabled,
    requireAuth,
    async (req: RequestWithContext, res, next) => {
      try {
        assertIsSuperAdmin(req.authUser!);
        const payload = {
          schemaVersion: 1 as const,
          dispatchRequestId: String(req.params.dispatchRequestId),
          reason: String(req.body?.reason ?? 'Simulated cancellation request from Saa9vi Shipping'),
        };
        const result = await runTx((s) => {
          if (s.read().settings?.features.fakeShippingSimulatorEnabled === false) {
            throw new DomainError(
              403,
              'FEATURE_DISABLED',
              'Fake Saa9vi Shipping simulator is disabled by Feature Management.'
            );
          }
          return executeCancelCommand(s, payload, 'VALID', JSON.stringify(payload));
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/demo/shipping/simulated-code/:dispatchRequestId',
    requireDemoEnabled,
    requireAuth,
    async (req: RequestWithContext, res, next) => {
      try {
        const rec = await runRead((s) =>
          s.read().fakeShippingInbox.find((r) => r.dispatchRequestId === String(req.params.dispatchRequestId))
        );
        res.json({
          dispatchRequestId: String(req.params.dispatchRequestId),
          simulatedBuyerCode: rec?.simulatedPlaintextCode ?? null,
          generation: rec?.simulatedVerifierGeneration ?? 0,
          notice: 'Demo simulator readout only — represents the SMS/email code sent by Saa9vi to the buyer.',
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // Error handler with correlation ID & sanitized responses (never leaks SQL/credentials)
  router.use((err: unknown, req: RequestWithContext, res: Response, _next: NextFunction) => {
    const correlationId = req.correlationId ?? 'unknown';
    logError(correlationId, err, req.path, req.method);

    if (err instanceof DomainError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          correlationId,
        },
      });
      return;
    }

    const pgCode = (err as { code?: string; cause?: { code?: string } })?.code ??
      (err as { cause?: { code?: string } })?.cause?.code;

    if (pgCode === '23505') {
      res.status(409).json({
        error: { code: 'DUPLICATE_RECORD', message: 'A record with the same unique key already exists.', correlationId },
      });
      return;
    }
    if (pgCode === '23503') {
      res.status(400).json({
        error: {
          code: 'FOREIGN_KEY_VIOLATION',
          message: 'Referenced record does not exist or cannot be removed.',
          correlationId,
        },
      });
      return;
    }

    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected server error occurred. Please try again later.',
        correlationId,
      },
    });
  });

  return router;
}
