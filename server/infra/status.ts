import type { InfrastructureStatusReport } from './ports.ts';
import {
  checkDatabaseHealth,
  getAppMode,
  isDemoModeAllowed,
  isPostgresConfigured,
  validateRuntimeSqlEnv,
} from '../../src/db/index.ts';
import { getLatestWorkerHealth } from '../../src/db/pgWorker.ts';

/**
 * Synchronous baseline infrastructure status (used in isolated unit tests and non-async checks).
 * Never reports a service as operational purely from environment variable presence.
 */
export function getInfrastructureStatus(): InfrastructureStatusReport {
  const sqlEnv = validateRuntimeSqlEnv();
  const hasRedisUrl = Boolean(process.env.REDIS_URL?.trim());
  const hasS3Bucket = Boolean(process.env.EVIDENCE_S3_BUCKET?.trim());
  const hasHmac = Boolean(process.env.INTEGRATION_HMAC_SECRET?.trim());

  return {
    environment: 'DEMO_LOCAL_ONLY',
    checkedAt: new Date().toISOString(),
    migrationPath: 'drizzle/0000_initial_postgres_cutover.sql',
    components: [
      {
        component: 'DATABASE',
        label: 'Durable source of truth',
        activeAdapter: sqlEnv.valid
          ? 'PostgreSQL (awaiting live readiness check)'
          : 'LocalDurableStore (atomic JSON file — Demo/Test only)',
        targetProductionTech: 'PostgreSQL / Cloud SQL + Drizzle migrations',
        configuredEnvVar: 'SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME',
        envPresent: sqlEnv.valid,
        configured: sqlEnv.valid,
        connected: false,
        migrated: false,
        verified: false,
        productionEnabled: false,
        liveActive: false,
        status: sqlEnv.valid ? 'CONFIGURED' : 'DEMO_ACTIVE',
        notes: sqlEnv.valid
          ? 'Discrete SQL_* runtime variables present. Use live status check to verify connectivity and migration state.'
          : `Missing runtime variables (${sqlEnv.missing.join(', ') || 'none'}). Using LocalDurableStore for local demo/test mode.`,
      },
      {
        component: 'PRESENCE_CACHE',
        label: 'Ephemeral presence & offer timers',
        activeAdapter: 'In-memory Map (never durable ledger)',
        targetProductionTech: 'Redis 7+',
        configuredEnvVar: 'REDIS_URL',
        envPresent: hasRedisUrl,
        configured: hasRedisUrl,
        connected: false,
        migrated: false,
        verified: false,
        productionEnabled: false,
        liveActive: false,
        status: hasRedisUrl ? 'CONFIGURED' : 'DEMO_ACTIVE',
        notes: 'Ephemeral presence only. Redis is intentionally not introduced in this milestone.',
      },
      {
        component: 'EVIDENCE_STORAGE',
        label: 'Delivery evidence blobs',
        activeAdapter: 'Metadata + SHA-256 hash store (PostgreSQL/local)',
        targetProductionTech: 'S3-compatible object storage',
        configuredEnvVar: 'EVIDENCE_S3_BUCKET',
        envPresent: hasS3Bucket,
        configured: hasS3Bucket,
        connected: false,
        migrated: false,
        verified: false,
        productionEnabled: false,
        liveActive: false,
        status: hasS3Bucket ? 'CONFIGURED' : 'NOT_CONFIGURED',
        notes: 'Metadata, object keys, SHA-256 hashes, and retention dates stored; no external blob bucket connected.',
      },
      {
        component: 'INTEGRATION_CONTRACT',
        label: 'Saa9vi Shipping service contract',
        activeAdapter: 'Schema-validated Fake Saa9vi Shipping adapter',
        targetProductionTech: 'Signed OpenAPI 3.1 + JSON Schema webhooks',
        configuredEnvVar: 'INTEGRATION_HMAC_SECRET',
        envPresent: hasHmac,
        configured: hasHmac,
        connected: false,
        migrated: false,
        verified: false,
        productionEnabled: false,
        liveActive: false,
        status: 'PENDING_APPROVAL',
        notes: 'Live integration disabled pending Stage 0 OpenAPI/event freeze and ADR-017 amendment.',
      },
      {
        component: 'MAP_PROVIDER',
        label: 'Operational map & geocoding',
        activeAdapter: 'Mock schematic SVG coverage adapter',
        targetProductionTech: 'Owner-approved map/geocoding vendor',
        configuredEnvVar: 'MAP_PROVIDER_KEY',
        envPresent: false,
        configured: false,
        connected: false,
        migrated: false,
        verified: false,
        productionEnabled: false,
        liveActive: false,
        status: 'NOT_CONFIGURED',
        notes: 'No paid map provider or live GPS feed configured.',
      },
    ],
    proposedDependencies: [
      {
        packageName: 'pg + drizzle-orm + drizzle-kit',
        purpose: 'PostgreSQL connection pool, transactions, advisory locks, and versioned migrations',
        costOrLockInNote: 'Provisioned on Cloud SQL (asia-southeast1).',
        status: 'INSTALLED_ACTIVE',
      },
      {
        packageName: 'firebase + firebase-admin',
        purpose: 'External Google identity provider verification (separated from app RBAC/sessions)',
        costOrLockInNote: 'Configured for OAuth/Google Sign-In; authorization remains strictly in PostgreSQL.',
        status: 'INSTALLED_ACTIVE',
      },
      {
        packageName: 'ioredis (or redis)',
        purpose: 'Shared ephemeral rider presence, heartbeat TTL, and offer coordination',
        costOrLockInNote: 'Deferred — requires managed Redis approval.',
        status: 'REQUIRES_OWNER_APPROVAL',
      },
      {
        packageName: '@aws-sdk/client-s3 + @aws-sdk/s3-request-presigner',
        purpose: 'Private S3-compatible evidence uploads and short-lived presigned read URLs',
        costOrLockInNote: 'Deferred — requires Legal retention approval.',
        status: 'REQUIRES_OWNER_APPROVAL',
      },
    ],
  };
}

/**
 * Live asynchronous infrastructure probe verifying real PostgreSQL connectivity,
 * schema migration completeness, and durable worker heartbeats.
 */
export async function getInfrastructureStatusAsync(): Promise<InfrastructureStatusReport> {
  const base = getInfrastructureStatus();
  const appMode = getAppMode();
  const demoAllowed = isDemoModeAllowed();

  if (!isPostgresConfigured()) {
    return base;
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

  const latestWorker = workers[0];
  const workerFresh =
    latestWorker && Date.now() - Date.parse(latestWorker.lastHeartbeatAt) < 120_000;

  const dbStatus = !dbHealth.configured
    ? 'NOT_CONFIGURED'
    : !dbHealth.connected
      ? 'CONFIGURED'
      : !dbHealth.requiredTablesPresent
        ? 'CONNECTED'
        : dbHealth.migrationStatus === 'PENDING_MIGRATIONS' ||
            dbHealth.migrationStatus === 'DRIFT_DETECTED' ||
            dbHealth.migrationStatus === 'UNKNOWN'
          ? 'CONNECTED'
          : appMode === 'production' && !demoAllowed && dbHealth.migrationStatus === 'UP_TO_DATE'
            ? 'PRODUCTION_ENABLED'
            : dbHealth.migrationStatus === 'UP_TO_DATE'
              ? 'MIGRATED'
              : 'CONNECTED';

  const dbComponent = base.components.find((c) => c.component === 'DATABASE');
  if (dbComponent) {
    dbComponent.activeAdapter = dbHealth.connected
      ? `Cloud SQL PostgreSQL (${dbHealth.serverVersion ?? 'connected'}) + Drizzle ORM`
      : 'PostgreSQL configured (connection failed)';
    dbComponent.configured = dbHealth.configured;
    dbComponent.connected = dbHealth.connected;
    dbComponent.migrated = dbHealth.requiredTablesPresent && dbHealth.migrationStatus === 'UP_TO_DATE';
    dbComponent.verified = dbHealth.connected && dbHealth.requiredTablesPresent && dbHealth.migrationStatus === 'UP_TO_DATE';
    dbComponent.productionEnabled =
      dbHealth.connected &&
      dbHealth.requiredTablesPresent &&
      dbHealth.migrationStatus === 'UP_TO_DATE' &&
      appMode === 'production' &&
      !demoAllowed;
    dbComponent.liveActive = dbHealth.connected && dbHealth.requiredTablesPresent;
    dbComponent.status = dbStatus;
    dbComponent.notes = dbHealth.connected
      ? dbHealth.requiredTablesPresent
        ? dbHealth.migrationStatus === 'UP_TO_DATE'
          ? `Connected (${dbHealth.latencyMs}ms). All ${dbHealth.tableCount} public tables present; ${dbHealth.appliedMigrationCount} versioned migration(s) verified in drizzle.__drizzle_migrations.`
          : dbHealth.migrationStatus === 'PENDING_MIGRATIONS'
            ? `Connected (${dbHealth.latencyMs}ms). Pending Drizzle migrations: ${dbHealth.pendingMigrationTags.join(', ')}.`
            : dbHealth.migrationStatus === 'DRIFT_DETECTED'
              ? `Connected (${dbHealth.latencyMs}ms). Migration drift detected: ${dbHealth.migrationError ?? dbHealth.driftedMigrationTags.join(', ')}.`
              : dbHealth.migrationStatus === 'UNKNOWN'
                ? `Connected (${dbHealth.latencyMs}ms). Migration state UNKNOWN (fail-closed): ${dbHealth.migrationError ?? 'unable to verify journal'}.`
                : `Connected (${dbHealth.latencyMs}ms). All ${dbHealth.tableCount} public tables present, but drizzle.__drizzle_migrations is missing (UNTRACKED_EXISTING_SCHEMA). Run db:migrate:baseline with admin credentials.`
        : `Connected (${dbHealth.latencyMs}ms), but missing tables: ${dbHealth.missingTables.join(', ')}.`
      : `Connection failed: ${dbHealth.error ?? 'Unknown error'}.`;
  }

  base.components.splice(1, 0, {
    component: 'AUTH',
    label: 'Identity & durable sessions',
    activeAdapter: 'Firebase Auth ID tokens + PostgreSQL auth_sessions (SHA-256 hashes)',
    targetProductionTech: 'Firebase Auth + PostgreSQL durable sessions',
    configuredEnvVar: 'firebase-applet-config.json + SQL_*',
    envPresent: true,
    configured: true,
    connected: dbHealth.connected,
    migrated: dbHealth.requiredTablesPresent,
    verified: dbHealth.connected && dbHealth.requiredTablesPresent,
    productionEnabled: appMode === 'production' && !demoAllowed && dbHealth.connected,
    liveActive: dbHealth.connected && dbHealth.requiredTablesPresent,
    status: dbHealth.connected && dbHealth.requiredTablesPresent
      ? appMode === 'production' && !demoAllowed
        ? 'PRODUCTION_ENABLED'
        : 'VERIFIED'
      : 'CONFIGURED',
    notes: demoAllowed
      ? 'Durable PostgreSQL sessions active. Demo role selection is explicitly enabled for preview inspection.'
      : 'Durable PostgreSQL sessions active. Demo role selection is disabled.',
  });

  base.components.splice(2, 0, {
    component: 'WORKER',
    label: 'Transactional outbox & reconciliation worker',
    activeAdapter: 'PostgreSQL FOR UPDATE SKIP LOCKED worker (worker_heartbeats)',
    targetProductionTech: 'Separate worker process sharing PostgreSQL',
    configuredEnvVar: 'WORKER_INTERVAL_MS + SQL_*',
    envPresent: true,
    configured: dbHealth.configured,
    connected: Boolean(latestWorker),
    migrated: dbHealth.requiredTablesPresent,
    verified: Boolean(workerFresh),
    productionEnabled: Boolean(workerFresh && appMode === 'production'),
    liveActive: Boolean(workerFresh),
    status: workerFresh ? 'VERIFIED' : latestWorker ? 'MIGRATED' : dbHealth.requiredTablesPresent ? 'MIGRATED' : 'CONFIGURED',
    notes: latestWorker
      ? `Last heartbeat ${latestWorker.lastHeartbeatAt} (${latestWorker.lastStatus}) by ${latestWorker.workerId}.`
      : 'No background worker heartbeat recorded yet. Run `npm run worker` or trigger a cycle.',
  });

  return {
    ...base,
    environment: appMode === 'production' && !demoAllowed ? 'POSTGRES_PRODUCTION' : 'POSTGRES_PREVIEW',
    databaseHealth: {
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
    workerHealth: workers.map((w) => ({
      workerId: w.workerId,
      lastHeartbeatAt: w.lastHeartbeatAt,
      lastCycleAt: w.lastCycleAt,
      lastStatus: w.lastStatus,
      lastError: w.lastError,
    })),
  };
}
