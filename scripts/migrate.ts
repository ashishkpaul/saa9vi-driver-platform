import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as dotenv from 'dotenv';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { REQUIRED_PUBLIC_TABLES } from '../src/db/index.ts';

dotenv.config();

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'drizzle');
const JOURNAL_PATH = path.join(MIGRATIONS_DIR, 'meta', '_journal.json');
const MIGRATION_ADVISORY_LOCK_ID = 79030661n;

export interface MigrationJournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  hash: string;
}

export interface MigrationStatusReport {
  checkedAt: string;
  trackerTablePresent: boolean;
  journalCount: number;
  appliedCount: number;
  pendingTags: string[];
  driftedTags: string[];
  missingTables: string[];
  status: 'UP_TO_DATE' | 'PENDING_MIGRATIONS' | 'UNTRACKED_EXISTING_SCHEMA' | 'EMPTY_DB' | 'DRIFT_DETECTED';
}

export function readMigrationJournal(): MigrationJournalEntry[] {
  if (!fs.existsSync(JOURNAL_PATH)) return [];
  const raw = JSON.parse(fs.readFileSync(JOURNAL_PATH, 'utf8')) as {
    entries?: Array<{ idx: number; version: string; when: number; tag: string }>;
  };
  return (raw.entries ?? []).map((entry) => {
    const sqlPath = path.join(MIGRATIONS_DIR, `${entry.tag}.sql`);
    const content = fs.existsSync(sqlPath) ? fs.readFileSync(sqlPath, 'utf8') : '';
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    return { ...entry, hash };
  });
}

function buildPool(useRuntimeEnv: boolean): Pool {
  const host = process.env['SQL_HOST']?.trim();
  const database = process.env['SQL_DB_NAME']?.trim();
  const user = useRuntimeEnv
    ? process.env['SQL_USER']?.trim()
    : process.env['SQL_ADMIN_USER']?.trim();
  const password = useRuntimeEnv
    ? process.env['SQL_PASSWORD']
    : process.env['SQL_ADMIN_PASSWORD'];

  const missing: string[] = [];
  if (!host) missing.push('SQL_HOST');
  if (!database) missing.push('SQL_DB_NAME');
  if (!user) missing.push(useRuntimeEnv ? 'SQL_USER' : 'SQL_ADMIN_USER');
  if (password === undefined) missing.push(useRuntimeEnv ? 'SQL_PASSWORD' : 'SQL_ADMIN_PASSWORD');
  if (missing.length > 0) {
    throw new Error(`Missing required migration credentials: ${missing.join(', ')}`);
  }

  const sslMode = process.env['SQL_SSL']?.trim().toLowerCase();
  const ssl =
    sslMode === 'true' || sslMode === 'require'
      ? { rejectUnauthorized: process.env['SQL_SSL_REJECT_UNAUTHORIZED'] !== 'false' }
      : false;

  return new Pool({
    host,
    port: process.env['SQL_PORT'] ? Number(process.env['SQL_PORT']) : 5432,
    user,
    password,
    database,
    ssl,
    max: 2,
    connectionTimeoutMillis: 15_000,
    application_name: 'saa9vi-driver-platform-migrator',
  });
}

export async function inspectMigrationStatus(pool: Pool): Promise<MigrationStatusReport> {
  const journal = readMigrationJournal();

  const tablesRes = await pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
  );
  const publicTables = new Set(tablesRes.rows.map((r) => r.table_name));
  const missingTables = REQUIRED_PUBLIC_TABLES.filter((t) => !publicTables.has(t));

  const trackerRes = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'drizzle' AND table_name = '__drizzle_migrations'
     ) AS exists`
  );
  const trackerTablePresent = Boolean(trackerRes.rows[0]?.exists);

  if (!trackerTablePresent) {
    const status =
      missingTables.length === 0
        ? 'UNTRACKED_EXISTING_SCHEMA'
        : missingTables.length === REQUIRED_PUBLIC_TABLES.length
          ? 'EMPTY_DB'
          : 'PENDING_MIGRATIONS';
    return {
      checkedAt: new Date().toISOString(),
      trackerTablePresent: false,
      journalCount: journal.length,
      appliedCount: 0,
      pendingTags: journal.map((e) => e.tag),
      driftedTags: [],
      missingTables: [...missingTables],
      status,
    };
  }

  const appliedRes = await pool.query<{ hash: string; created_at: string }>(
    'SELECT hash, created_at FROM "drizzle"."__drizzle_migrations" ORDER BY created_at ASC'
  );
  const appliedHashes = new Set(appliedRes.rows.map((r) => r.hash));
  const pendingTags = journal.filter((e) => !appliedHashes.has(e.hash)).map((e) => e.tag);
  const journalHashes = new Set(journal.map((e) => e.hash));
  const driftedTags = appliedRes.rows
    .filter((r) => !journalHashes.has(r.hash))
    .map((r) => `unknown:${r.hash.slice(0, 12)}`);

  let status: MigrationStatusReport['status'] = 'UP_TO_DATE';
  if (driftedTags.length > 0) status = 'DRIFT_DETECTED';
  else if (pendingTags.length > 0 || missingTables.length > 0) status = 'PENDING_MIGRATIONS';

  return {
    checkedAt: new Date().toISOString(),
    trackerTablePresent: true,
    journalCount: journal.length,
    appliedCount: appliedRes.rows.length,
    pendingTags,
    driftedTags,
    missingTables: [...missingTables],
    status,
  };
}

async function runCli() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const baseline = args.includes('--baseline');
  const useRuntimeEnv = args.includes('--use-runtime-env');
  const statusOnly = !apply && !baseline;

  const pool = buildPool(useRuntimeEnv || statusOnly);
  const client = await pool.connect();

  try {
    if (statusOnly) {
      const report = await inspectMigrationStatus(pool);
      console.log(JSON.stringify(report, null, 2));
      if (report.status === 'DRIFT_DETECTED') process.exitCode = 1;
      return;
    }

    await client.query(`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_ID.toString()})`);
    try {
      if (baseline) {
        const current = await inspectMigrationStatus(pool);
        if (current.missingTables.length > 0) {
          throw new Error(
            `Cannot baseline: database is missing required tables (${current.missingTables.join(', ')}). Run --apply on a fresh or incomplete DB instead.`
          );
        }
        const journal = readMigrationJournal();
        if (journal.length === 0) {
          throw new Error('No Drizzle migration journal entries found in drizzle/meta/_journal.json.');
        }

        await client.query('BEGIN');
        try {
          await client.query('CREATE SCHEMA IF NOT EXISTS "drizzle"');
          await client.query(`
            CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
              id SERIAL PRIMARY KEY,
              hash text NOT NULL,
              created_at bigint
            )
          `);
          for (const entry of journal) {
            const exists = await client.query(
              'SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE hash = $1 LIMIT 1',
              [entry.hash]
            );
            if (exists.rowCount === 0) {
              await client.query(
                'INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)',
                [entry.hash, entry.when]
              );
            }
          }
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }

        const after = await inspectMigrationStatus(pool);
        console.log(JSON.stringify({ action: 'baseline', report: after }, null, 2));
        return;
      }

      // Controlled forward migration using official Drizzle migrator
      const db = drizzle(pool);
      await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
      const after = await inspectMigrationStatus(pool);
      console.log(JSON.stringify({ action: 'apply', report: after }, null, 2));
      if (after.status !== 'UP_TO_DATE') {
        throw new Error(`Post-migration verification failed: status=${after.status}`);
      }
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_ID.toString()})`);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli().catch((err) => {
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'migrator',
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      })
    );
    process.exit(1);
  });
}
