import { defaultStore } from './server/store/db.ts';
import { runWorkerCycle } from './server/modules/worker/processor.ts';

/**
 * Separately runnable background worker process for Saa9vi Driver Platform.
 * Shares domain modules and durable store with the API process.
 * Run via: npm run worker
 */
const INTERVAL_MS = Number(process.env.WORKER_INTERVAL_MS ?? 15000);

function tick() {
  try {
    const summary = runWorkerCycle(defaultStore);
    console.log(
      `[saa9vi-driver-platform:worker] ${summary.ranAt} published=${summary.outboxPublished} retried=${summary.outboxRetried} quarantined=${summary.outboxQuarantined} expiredOffers=${summary.offersExpired} reconIssues=${summary.reconciliationIssuesFound}`
    );
  } catch (err) {
    console.error('[saa9vi-driver-platform:worker] cycle failed', err);
  }
}

console.log(`[saa9vi-driver-platform:worker] starting background worker (interval=${INTERVAL_MS}ms, DEMO_LOCAL_ONLY)`);
tick();
setInterval(tick, INTERVAL_MS);
