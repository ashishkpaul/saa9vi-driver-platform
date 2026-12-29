import { defaultStore } from './server/store/db.ts';
import { runWorkerCycle } from './server/modules/worker/processor.ts';
import { runPgWorkerCycle, SIGNATURE_RETENTION_SECONDS } from './src/db/pgWorker.ts';
import { closePool, getAppMode, isPostgresConfigured, validateRuntimeSqlEnv } from './src/db/index.ts';

/**
 * Separately runnable background worker process for Saa9vi Driver Platform.
 * Uses PostgreSQL (`FOR UPDATE SKIP LOCKED`) when SQL_* variables are configured.
 * Run via: npm run worker
 */
const INTERVAL_MS = Math.max(2_000, Number(process.env.WORKER_INTERVAL_MS ?? 15_000) || 15_000);
const WORKER_ID = process.env.WORKER_ID?.trim() || `worker_${process.pid}`;
const appMode = getAppMode();
const usePostgres = isPostgresConfigured();

function log(level: 'info' | 'error', message: string, extra?: Record<string, unknown>) {
  const payload = {
    level,
    component: 'worker',
    workerId: WORKER_ID,
    message,
    timestamp: new Date().toISOString(),
    ...extra,
  };
  if (level === 'error') console.error(JSON.stringify(payload));
  else console.log(JSON.stringify(payload));
}

if (appMode === 'production' && !usePostgres) {
  log('error', 'Production worker requires PostgreSQL runtime environment variables', {
    missing: validateRuntimeSqlEnv().missing,
  });
  process.exit(1);
}

let inFlight = false;
let shuttingDown = false;
let timer: NodeJS.Timeout | undefined;

async function tick() {
  if (inFlight || shuttingDown) return;
  inFlight = true;
  try {
    if (usePostgres) {
      const summary = await runPgWorkerCycle(WORKER_ID);
      log('info', 'PostgreSQL worker cycle complete', { ...summary });
    } else {
      const summary = runWorkerCycle(defaultStore);
      log('info', 'Demo local worker cycle complete', { ...summary });
    }
  } catch (err) {
    log('error', 'Worker cycle failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
  } finally {
    inFlight = false;
  }
}

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', `Received ${signal}; draining worker`);
  if (timer) clearInterval(timer);

  const deadline = Date.now() + 10_000;
  while (inFlight && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    if (usePostgres) {
      await closePool();
      log('info', 'PostgreSQL pool closed cleanly');
    }
    process.exit(0);
  } catch (err) {
    log('error', 'Error closing PostgreSQL pool', { error: err instanceof Error ? err.message : 'unknown' });
    process.exit(1);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

log('info', 'Starting background worker', {
  appMode,
  persistenceMode: usePostgres ? 'postgres' : 'local-store',
  intervalMs: INTERVAL_MS,
  signatureCleanupSchedule: usePostgres ? 'every_worker_cycle' : 'in_memory_manual',
  signatureRetentionSeconds: SIGNATURE_RETENTION_SECONDS,
});

void tick();
timer = setInterval(() => void tick(), INTERVAL_MS);
