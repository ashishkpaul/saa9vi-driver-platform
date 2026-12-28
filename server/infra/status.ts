import type { InfrastructureStatusReport } from './ports.ts';

/**
 * Reports truthful infrastructure status.
 * Even when target environment variables are set, production adapters are NOT marked active
 * until real drivers/credentials are approved, installed, and verified.
 */
export function getInfrastructureStatus(): InfrastructureStatusReport {
  const hasDbUrl = Boolean(process.env.DATABASE_URL?.trim());
  const hasRedisUrl = Boolean(process.env.REDIS_URL?.trim());
  const hasS3Bucket = Boolean(process.env.EVIDENCE_S3_BUCKET?.trim());

  return {
    environment: 'DEMO_LOCAL_ONLY',
    checkedAt: new Date().toISOString(),
    migrationPath: 'server/infra/migrations/001_initial_schema.sql',
    components: [
      {
        component: 'DATABASE',
        label: 'Durable source of truth',
        activeAdapter: 'LocalDurableStore (atomic JSON file)',
        targetProductionTech: 'PostgreSQL 16 + SQL migrations',
        configuredEnvVar: 'DATABASE_URL',
        envPresent: hasDbUrl,
        liveActive: false,
        status: hasDbUrl ? 'PENDING_APPROVAL' : 'DEMO_ACTIVE',
        notes: hasDbUrl
          ? 'DATABASE_URL detected, but PostgreSQL driver is not enabled until owner approves production provisioning.'
          : 'Using atomic JSON file store (.demo-data/saa9vi-driver-platform-db.json) for Demo Mode.',
      },
      {
        component: 'PRESENCE_CACHE',
        label: 'Ephemeral presence & offer timers',
        activeAdapter: 'In-memory Map (Demo Mode)',
        targetProductionTech: 'Redis 7+',
        configuredEnvVar: 'REDIS_URL',
        envPresent: hasRedisUrl,
        liveActive: false,
        status: hasRedisUrl ? 'PENDING_APPROVAL' : 'DEMO_ACTIVE',
        notes: hasRedisUrl
          ? 'REDIS_URL detected, but Redis client is not yet installed/enabled.'
          : 'Ephemeral presence stored in memory. Never used as durable delivery ledger.',
      },
      {
        component: 'EVIDENCE_STORAGE',
        label: 'Delivery evidence blobs',
        activeAdapter: 'Metadata + SHA-256 hash store (Demo Mode)',
        targetProductionTech: 'S3-compatible object storage',
        configuredEnvVar: 'EVIDENCE_S3_BUCKET',
        envPresent: hasS3Bucket,
        liveActive: false,
        status: hasS3Bucket ? 'PENDING_APPROVAL' : 'DEMO_ACTIVE',
        notes: 'Metadata, object keys, hashes, and retention dates stored locally; no external bucket connected.',
      },
      {
        component: 'INTEGRATION_CONTRACT',
        label: 'Saa9vi Shipping service contract',
        activeAdapter: 'Schema-validated Fake Saa9vi Shipping adapter',
        targetProductionTech: 'Signed OpenAPI 3.1 + JSON Schema webhooks',
        configuredEnvVar: 'INTEGRATION_HMAC_SECRET',
        envPresent: Boolean(process.env.INTEGRATION_HMAC_SECRET?.trim()),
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
        liveActive: false,
        status: 'NOT_CONFIGURED',
        notes: 'No paid map provider or live GPS feed configured.',
      },
    ],
    proposedDependencies: [
      {
        packageName: 'pg + drizzle-orm (or node-postgres + SQL migrations)',
        purpose: 'PostgreSQL connection pool, transactions, and durable migrations',
        costOrLockInNote: 'Requires hosted PostgreSQL instance decision & backup runbook approval.',
        status: 'REQUIRES_OWNER_APPROVAL',
      },
      {
        packageName: 'ioredis (or redis)',
        purpose: 'Shared ephemeral rider presence, heartbeat TTL, and offer coordination',
        costOrLockInNote: 'Requires managed Redis or self-hosted Redis approval.',
        status: 'REQUIRES_OWNER_APPROVAL',
      },
      {
        packageName: '@aws-sdk/client-s3 + @aws-sdk/s3-request-presigner',
        purpose: 'Private S3-compatible evidence uploads and short-lived presigned read URLs',
        costOrLockInNote: 'Works with AWS S3, R2, or MinIO; requires Legal retention approval.',
        status: 'REQUIRES_OWNER_APPROVAL',
      },
    ],
  };
}
