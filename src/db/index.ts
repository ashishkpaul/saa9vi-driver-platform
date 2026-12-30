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

export function getAppMode(env: NodeJS.ProcessEnv = process.env): AppMode {
  const raw = env['APP_MODE']?.trim().toLowerCase();
  if (raw === 'production') return 'production';
  if (raw === 'demo') return 'demo';
  return env['NODE_ENV'] === 'production' ? 'production' : 'demo';
}

export function isDemoModeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (getAppMode(env) === 'production') return false;
  const explicit = env['ALLOW_DEMO_MODE']?.trim().toLowerCase();
  if (explicit === 'false') return false;
  if (explicit === 'true') return true;
  return true;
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

export type DatabaseMigrationStatus =
  | 'UNKNOWN'
  | 'UP_TO_DATE'
  | 'PENDING_MIGRATIONS'
  | 'UNTRACKED_EXISTING_SCHEMA'
  | 'MISSING_TABLES'
  | 'DRIFT_DETECTED';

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
  driftedMigrationTags: string[];
  migrationStatus: DatabaseMigrationStatus;
  migrationError?: string;
  poolTotal: number;
  poolIdle: number;
  poolWaiting: number;
  error?: string;
}

export interface MigrationJournalEvalResult {
  migrationStatus: DatabaseMigrationStatus;
  pendingMigrationTags: string[];
  driftedMigrationTags: string[];
  migrationError?: string;
}

/**
 * Pure fail-closed evaluator for Drizzle migration journal vs applied hashes.
 * Returns UP_TO_DATE ONLY when journal is readable, non-empty, every SQL file exists,
 * every journal hash is applied, and no unknown hashes exist in the tracker table.
 */
export async function evaluateMigrationStatusFromFs(params: {
  appliedHashes: Set<string>;
  missingTables: string[];
  migrationsDir?: string;
}): Promise<MigrationJournalEvalResult> {
  const { appliedHashes, missingTables } = params;
  if (missingTables.length > 0) {
    return {
      migrationStatus: 'MISSING_TABLES',
      pendingMigrationTags: [],
      driftedMigrationTags: [],
    };
  }

  const fs = await import('node:fs');
  const path = await import('node:path');
  const crypto = await import('node:crypto');

  const migrationsDir = params.migrationsDir ?? path.resolve(process.cwd(), 'drizzle');
  const journalPath = path.join(migrationsDir, 'meta', '_journal.json');

  if (!fs.existsSync(journalPath)) {
    return {
      migrationStatus: 'UNKNOWN',
      pendingMigrationTags: [],
      driftedMigrationTags: [],
      migrationError: `Migration journal missing at ${journalPath}. Cannot verify schema version.`,
    };
  }

  let parsed: { entries?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as { entries?: unknown };
  } catch (err) {
    return {
      migrationStatus: 'UNKNOWN',
      pendingMigrationTags: [],
      driftedMigrationTags: [],
      migrationError: `Failed to read/parse migration journal: ${err instanceof Error ? err.message : 'unknown error'}`,
    };
  }

  if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    return {
      migrationStatus: 'UNKNOWN',
      pendingMigrationTags: [],
      driftedMigrationTags: [],
      migrationError: 'Migration journal contains no valid entries.',
    };
  }

  const pendingMigrationTags: string[] = [];
  const driftedMigrationTags: string[] = [];
  const journalHashes = new Set<string>();
  const missingSqlTags: string[] = [];

  for (const rawEntry of parsed.entries) {
    const tag = (rawEntry as { tag?: unknown })?.tag;
    if (typeof tag !== 'string' || !tag.trim()) {
      return {
        migrationStatus: 'UNKNOWN',
        pendingMigrationTags: [],
        driftedMigrationTags: [],
        migrationError: 'Migration journal contains an entry without a valid tag.',
      };
    }

    const sqlPath = path.join(migrationsDir, `${tag}.sql`);
    if (!fs.existsSync(sqlPath)) {
      missingSqlTags.push(tag);
      driftedMigrationTags.push(`missing_sql:${tag}`);
      continue;
    }

    let sqlContent: string;
    try {
      sqlContent = fs.readFileSync(sqlPath, 'utf8');
    } catch {
      missingSqlTags.push(tag);
      driftedMigrationTags.push(`unreadable_sql:${tag}`);
      continue;
    }

    const hash = crypto.createHash('sha256').update(sqlContent).digest('hex');
    journalHashes.add(hash);
    if (!appliedHashes.has(hash)) {
      pendingMigrationTags.push(tag);
    }
  }

  for (const appliedHash of appliedHashes) {
    if (!journalHashes.has(appliedHash)) {
      driftedMigrationTags.push(`unknown_hash:${appliedHash.slice(0, 12)}`);
    }
  }

  if (missingSqlTags.length > 0) {
    return {
      migrationStatus: 'DRIFT_DETECTED',
      pendingMigrationTags,
      driftedMigrationTags,
      migrationError: `Missing or unreadable migration SQL file(s): ${missingSqlTags.join(', ')}.`,
    };
  }

  if (driftedMigrationTags.length > 0) {
    return {
      migrationStatus: 'DRIFT_DETECTED',
      pendingMigrationTags,
      driftedMigrationTags,
      migrationError: `Applied migration hashes do not match journal (${driftedMigrationTags.join(', ')}).`,
    };
  }

  if (pendingMigrationTags.length > 0) {
    return {
      migrationStatus: 'PENDING_MIGRATIONS',
      pendingMigrationTags,
      driftedMigrationTags: [],
    };
  }

  return {
    migrationStatus: 'UP_TO_DATE',
    pendingMigrationTags: [],
    driftedMigrationTags: [],
  };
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
      driftedMigrationTags: [],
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
    let driftedMigrationTags: string[] = [];
    let migrationError: string | undefined;
    let migrationStatus: DatabaseMigrationStatus =
      missingTables.length === 0 ? 'UNTRACKED_EXISTING_SCHEMA' : 'MISSING_TABLES';

    if (trackerTablePresent) {
      try {
        const appliedRes = await p.query<{ hash: string }>(
          'SELECT hash FROM "drizzle"."__drizzle_migrations"'
        );
        appliedMigrationCount = appliedRes.rows.length;
        const appliedHashes = new Set(appliedRes.rows.map((r) => r.hash));
        const evalResult = await evaluateMigrationStatusFromFs({
          appliedHashes,
          missingTables: [...missingTables],
        });
        migrationStatus = evalResult.migrationStatus;
        pendingMigrationTags = evalResult.pendingMigrationTags;
        driftedMigrationTags = evalResult.driftedMigrationTags;
        migrationError = evalResult.migrationError;
      } catch (err) {
        // Fail closed if the tracker table exists but cannot be read (e.g. permissions error)
        migrationStatus = 'UNKNOWN';
        migrationError = `Unable to query drizzle.__drizzle_migrations: ${err instanceof Error ? err.message : 'unknown error'}`;
      }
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
      driftedMigrationTags,
      migrationStatus,
      migrationError,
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
      driftedMigrationTags: [],
      migrationStatus: 'UNKNOWN',
      poolTotal: p.totalCount,
      poolIdle: p.idleCount,
      poolWaiting: p.waitingCount,
      error: err instanceof Error ? err.message : 'Database connectivity check failed',
    };
  }
}
