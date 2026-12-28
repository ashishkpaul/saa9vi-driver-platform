import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export type AppMode = 'production' | 'demo';

export interface EnvValidationResult {
  valid: boolean;
  missing: string[];
}

export function getAppMode(): AppMode {
  const raw = process.env['APP_MODE']?.trim().toLowerCase();
  if (raw === 'production') return 'production';
  if (raw === 'demo') return 'demo';
  return process.env['NODE_ENV'] === 'production' ? 'production' : 'demo';
}

export function isDemoModeAllowed(): boolean {
  const explicit = process.env['ALLOW_DEMO_MODE']?.trim().toLowerCase();
  if (explicit === 'false') return false;
  if (explicit === 'true') return true;
  return getAppMode() !== 'production';
}

export function validateRuntimeSqlEnv(): EnvValidationResult {
  const missing: string[] = [];
  if (!process.env['SQL_HOST']?.trim()) missing.push('SQL_HOST');
  if (!process.env['SQL_USER']?.trim()) missing.push('SQL_USER');
  if (process.env['SQL_PASSWORD'] === undefined) missing.push('SQL_PASSWORD');
  if (!process.env['SQL_DB_NAME']?.trim()) missing.push('SQL_DB_NAME');
  return { valid: missing.length === 0, missing };
}

export function validateMigrationSqlEnv(): EnvValidationResult {
  const missing: string[] = [];
  if (!process.env['SQL_HOST']?.trim()) missing.push('SQL_HOST');
  if (!process.env['SQL_DB_NAME']?.trim()) missing.push('SQL_DB_NAME');
  if (!process.env['SQL_ADMIN_USER']?.trim()) missing.push('SQL_ADMIN_USER');
  if (process.env['SQL_ADMIN_PASSWORD'] === undefined) missing.push('SQL_ADMIN_PASSWORD');
  return { valid: missing.length === 0, missing };
}

export function isPostgresConfigured(): boolean {
  return validateRuntimeSqlEnv().valid;
}

function buildPoolConfig(): PoolConfig {
  const sslMode = process.env['SQL_SSL']?.trim().toLowerCase();
  const ssl =
    sslMode === 'true' || sslMode === 'require'
      ? { rejectUnauthorized: process.env['SQL_SSL_REJECT_UNAUTHORIZED'] !== 'false' }
      : false;

  const maxConnections = Math.max(2, Math.min(30, Number(process.env['SQL_POOL_MAX'] ?? 10) || 10));

  return {
    host: process.env['SQL_HOST'],
    port: process.env['SQL_PORT'] ? Number(process.env['SQL_PORT']) : 5432,
    user: process.env['SQL_USER'],
    password: process.env['SQL_PASSWORD'],
    database: process.env['SQL_DB_NAME'],
    ssl,
    max: maxConnections,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    application_name: 'saa9vi-driver-platform',
  };
}

/**
 * Lazy Cloud SQL PostgreSQL connection pool using discrete SQL_* parameters.
 * No eager startup probes, no secrets in logs, and no retry loops.
 */
export function createPool(): Pool {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildPoolConfig());

    global._postgresPool.on('error', (err) => {
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'postgres-pool',
          message: 'Unexpected error on idle SQL pool client',
          error: err.message,
          timestamp: new Date().toISOString(),
        })
      );
    });
  }
  return global._postgresPool;
}

export function getPool(): Pool {
  return createPool();
}

export async function closePool(): Promise<void> {
  if (global._postgresPool) {
    const active = global._postgresPool;
    global._postgresPool = undefined;
    await active.end();
  }
}

export const db = drizzle(createPool(), { schema });

export interface DatabaseHealthResult {
  configured: boolean;
  connected: boolean;
  latencyMs: number | null;
  databaseName: string | null;
  serverVersion: string | null;
  tableCount: number;
  requiredTablesPresent: boolean;
  missingTables: string[];
  trackerTablePresent: boolean;
  appliedMigrationCount: number;
  pendingMigrationCount: number;
  pendingMigrationTags: string[];
  migrationStatus: 'UNKNOWN' | 'UP_TO_DATE' | 'PENDING_MIGRATIONS' | 'UNTRACKED_EXISTING_SCHEMA' | 'MISSING_TABLES';
  poolTotal: number;
  poolIdle: number;
  poolWaiting: number;
  error?: string;
}

export const REQUIRED_PUBLIC_TABLES = [
  'regions',
  'operational_zones',
  'fleet_partners',
  'drivers',
  'platform_users',
  'auth_sessions',
  'deliveries',
  'driver_offers',
  'assignments',
  'delivery_attempts',
  'delivery_evidence',
  'handover_verifiers',
  'tracking_samples',
  'command_inbox',
  'outbox_events',
  'quarantined_events',
  'audit_records',
  'reconciliation_runs',
  'fake_shipping_inbox',
  'seen_signatures',
  'platform_settings',
  'settings_revisions',
  'backup_records',
  'worker_heartbeats',
] as const;

export async function checkDatabaseHealth(): Promise<DatabaseHealthResult> {
  const env = validateRuntimeSqlEnv();
  if (!env.valid) {
    return {
      configured: false,
      connected: false,
      latencyMs: null,
      databaseName: null,
      serverVersion: null,
      tableCount: 0,
      requiredTablesPresent: false,
      missingTables: [...REQUIRED_PUBLIC_TABLES],
      trackerTablePresent: false,
      appliedMigrationCount: 0,
      pendingMigrationCount: 0,
      pendingMigrationTags: [],
      migrationStatus: 'UNKNOWN',
      poolTotal: 0,
      poolIdle: 0,
      poolWaiting: 0,
      error: `Missing runtime environment variables: ${env.missing.join(', ')}`,
    };
  }

  const p = getPool();
  const started = Date.now();
  try {
    const metaRes = await p.query<{ db_name: string; ver: string }>(
      'SELECT current_database() AS db_name, version() AS ver'
    );
    const tablesRes = await p.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );
    const present = new Set(tablesRes.rows.map((r) => r.table_name));
    const missingTables = REQUIRED_PUBLIC_TABLES.filter((t) => !present.has(t));

    // Check Drizzle versioned migration tracking table when accessible
    const trackerRes = await p.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations'
       ) AS exists`
    );
    const trackerTablePresent = Boolean(trackerRes.rows[0]?.exists);
    let appliedMigrationCount = 0;
    let pendingMigrationTags: string[] = [];
    let migrationStatus: DatabaseHealthResult['migrationStatus'] =
      missingTables.length === 0 ? 'UNTRACKED_EXISTING_SCHEMA' : 'MISSING_TABLES';

    if (trackerTablePresent) {
      const appliedRes = await p.query<{ hash: string }>(
        'SELECT hash FROM "drizzle"."__drizzle_migrations"'
      );
      appliedMigrationCount = appliedRes.rows.length;
      const appliedHashes = new Set(appliedRes.rows.map((r) => r.hash));

      try {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const crypto = await import('node:crypto');
        const journalPath = path.resolve(process.cwd(), 'drizzle', 'meta', '_journal.json');
        if (fs.existsSync(journalPath)) {
          const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
            entries?: Array<{ tag: string }>;
          };
          pendingMigrationTags = (journal.entries ?? [])
            .filter((entry) => {
              const sqlPath = path.resolve(process.cwd(), 'drizzle', `${entry.tag}.sql`);
              if (!fs.existsSync(sqlPath)) return true;
              const hash = crypto.createHash('sha256').update(fs.readFileSync(sqlPath, 'utf8')).digest('hex');
              return !appliedHashes.has(hash);
            })
            .map((e) => e.tag);
        }
      } catch {
        // Leave pendingMigrationTags empty if journal cannot be read in bundled runtime
      }

      migrationStatus =
        missingTables.length > 0
          ? 'MISSING_TABLES'
          : pendingMigrationTags.length > 0
            ? 'PENDING_MIGRATIONS'
            : 'UP_TO_DATE';
    }

    return {
      configured: true,
      connected: true,
      latencyMs: Date.now() - started,
      databaseName: metaRes.rows[0]?.db_name ?? null,
      serverVersion: metaRes.rows[0]?.ver?.split(' ').slice(0, 2).join(' ') ?? null,
      tableCount: present.size,
      requiredTablesPresent: missingTables.length === 0,
      missingTables,
      trackerTablePresent,
      appliedMigrationCount,
      pendingMigrationCount: pendingMigrationTags.length,
      pendingMigrationTags,
      migrationStatus,
      poolTotal: p.totalCount,
      poolIdle: p.idleCount,
      poolWaiting: p.waitingCount,
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      latencyMs: Date.now() - started,
      databaseName: null,
      serverVersion: null,
      tableCount: 0,
      requiredTablesPresent: false,
      missingTables: [...REQUIRED_PUBLIC_TABLES],
      trackerTablePresent: false,
      appliedMigrationCount: 0,
      pendingMigrationCount: 0,
      pendingMigrationTags: [],
      migrationStatus: 'UNKNOWN',
      poolTotal: p.totalCount,
      poolIdle: p.idleCount,
      poolWaiting: p.waitingCount,
      error: err instanceof Error ? err.message : 'Database connectivity check failed',
    };
  }
}
