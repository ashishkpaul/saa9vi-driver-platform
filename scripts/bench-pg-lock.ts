import crypto from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { closePool, db } from '../src/db/index.ts';
import { deliveries, drivers, fleetPartners, operationalZones, regions, trackingSamples } from '../src/db/schema.ts';
import { withPgTransaction } from '../src/db/pgRepository.ts';
import { pgUpdateTrackingLocation } from '../src/db/pgOperationalRepository.ts';
import type { PlatformUser } from '../shared/types.ts';

interface LatencyStats {
  label: string;
  concurrency: number;
  totalOps: number;
  successes: number;
  failures: number;
  totalDurationMs: number;
  throughputOpsPerSec: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function computeStats(label: string, concurrency: number, durations: number[], failures: number, wallMs: number): LatencyStats {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    label,
    concurrency,
    totalOps: durations.length + failures,
    successes: durations.length,
    failures,
    totalDurationMs: Number(wallMs.toFixed(1)),
    throughputOpsPerSec: Number(((durations.length / Math.max(1, wallMs)) * 1000).toFixed(2)),
    minMs: Number((sorted[0] ?? 0).toFixed(2)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
}

async function runLevel(
  label: string,
  concurrency: number,
  opsPerWorker: number,
  opFn: (workerIdx: number, opIdx: number) => Promise<void>
): Promise<LatencyStats> {
  const durations: number[] = [];
  let failures = 0;
  const wallStart = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, wIdx) => {
      for (let i = 0; i < opsPerWorker; i++) {
        const start = performance.now();
        try {
          await opFn(wIdx, i);
          durations.push(performance.now() - start);
        } catch {
          failures += 1;
        }
      }
    })
  );

  return computeStats(label, concurrency, durations, failures, performance.now() - wallStart);
}

async function main() {
  const rowsArg = process.argv.find((a) => a.startsWith('--rows='));
  const targetRows = Math.max(20, Math.min(500, Number(rowsArg?.split('=')[1] ?? 100) || 100));

  const P = `bench_${crypto.randomBytes(3).toString('hex')}`;
  const regionId = `${P}_reg`;
  const zoneId = `${P}_zone`;
  const partnerId = `${P}_partner`;
  const driverId = `${P}_driver`;
  const deliveryIds: string[] = [];

  const riderActor: PlatformUser = {
    id: `${P}_rider_user`,
    email: `${P}@bench.test`,
    name: 'Bench Rider',
    role: 'RIDER',
    active: true,
    assignedRegionIds: [],
    assignedZoneIds: [zoneId],
    partnerId,
    driverId,
    canOverride: false,
    lastLoginAt: null,
    invitedBy: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  try {
    const now = new Date();
    const future = new Date(Date.now() + 3600_000);
    await db.insert(regions).values({ id: regionId, code: `${P}-R`, name: 'Bench Region', active: true, updatedAt: now });
    await db.insert(operationalZones).values({
      id: zoneId,
      code: `${P}-Z`,
      regionId,
      name: 'Bench Zone',
      pincodes: ['560001'],
      enabled: true,
      localDistanceCapKm: '7.00',
      maxDeliveryAttempts: 2,
      maxPinAccuracyM: 100,
      centerLat: 12.97,
      centerLng: 77.6,
      radiusKm: '7.00',
      activeCapacityLimit: 40,
      saa9viDispatchZoneRef: 'BENCH-REF',
      updatedAt: now,
    });
    await db.insert(fleetPartners).values({
      id: partnerId,
      code: `${P}-P`,
      displayName: 'Bench Partner',
      legalName: 'Bench Partner Pvt Ltd',
      verificationState: 'APPROVED',
      zoneIds: [zoneId],
      dailyCapacity: 100,
      contactRef: 'bench@test',
      complianceRef: 'CMP-BENCH',
    });
    await db.insert(drivers).values({
      id: driverId,
      code: `${P}-D`,
      name: 'Bench Driver',
      phoneMasked: '••••0000',
      vehicleLabel: 'EV',
      partnerId,
      zoneIds: [zoneId],
      verificationState: 'APPROVED',
    });

    const contact = {
      label: 'Bench',
      phone: '9999990000',
      addressLine: 'Bench Address',
      pincode: '560001',
      location: { lat: 12.97, lng: 77.6, accuracyM: 10 },
      coordSource: 'BUYER_PIN' as const,
    };

    const deliveryRows = Array.from({ length: targetRows }, (_, i) => {
      const id = `${P}_del_${i}`;
      deliveryIds.push(id);
      return {
        id,
        dispatchRequestId: `${P}_disp_${i}`,
        saa9viFulfillmentRef: `FUL-${i}`,
        channelId: 'ch_bench',
        saa9viZoneId: 'sz_bench',
        operationalZoneId: zoneId,
        providerLane: 'LOCAL_FLEET_PARTNER',
        state: 'ACCEPTED',
        distanceKm: '2.50',
        pickupJson: contact,
        dropJson: contact,
        acceptanceWindowExpiresAt: future,
        assignedDriverId: driverId,
        assignedPartnerId: partnerId,
      };
    });
    await db.insert(deliveries).values(deliveryRows);

    const levels = [1, 5, 10, 20];
    const results: LatencyStats[] = [];

    for (const c of levels) {
      const opsPerWorker = c === 1 ? 5 : 2;
      // 1. Legacy global pg_advisory_xact_lock + full snapshot load + diff commit
      const advisoryStats = await runLevel('global_advisory_lock_snapshot_diff', c, opsPerWorker, async (wIdx, opIdx) => {
        const targetId = deliveryIds[wIdx % deliveryIds.length];
        await withPgTransaction((txStore) => {
          txStore.runTransaction((draft) => {
            const d = draft.deliveries.find((x) => x.id === targetId);
            if (!d) throw new Error('missing bench delivery');
            d.lifecycleCursor += 1;
            d.constraintsNote = `c=${c}:w=${wIdx}:i=${opIdx}`;
            d.updatedAt = new Date().toISOString();
          });
        });
      });
      results.push(advisoryStats);

      // 2. Refactored targeted row-level operational repository (real pgUpdateTrackingLocation tx)
      const baseTs = Date.now() + c * 1000;
      const targetedTxStats = await runLevel('targeted_pg_operational_tracking', c, opsPerWorker, async (wIdx, opIdx) => {
        const targetId = deliveryIds[wIdx % deliveryIds.length];
        await pgUpdateTrackingLocation(targetId, riderActor, {
          location: { lat: 12.971 + wIdx * 0.0001, lng: 77.601 + opIdx * 0.0001, accuracyM: 12 },
          recordedAt: new Date(baseTs + wIdx * 10 + opIdx * 100).toISOString(),
        });
      });
      results.push(targetedTxStats);

      // 3. Raw targeted row-level UPDATE baseline
      const rowStats = await runLevel('targeted_row_update', c, opsPerWorker, async (wIdx, opIdx) => {
        const targetId = deliveryIds[wIdx % deliveryIds.length];
        await db
          .update(deliveries)
          .set({
            lifecycleCursor: sql`${deliveries.lifecycleCursor} + 1`,
            constraintsNote: `row:c=${c}:w=${wIdx}:i=${opIdx}`,
            updatedAt: new Date(),
          })
          .where(eq(deliveries.id, targetId));
      });
      results.push(rowStats);
    }

    console.log(
      JSON.stringify(
        {
          ranAt: new Date().toISOString(),
          targetRows: deliveryIds.length,
          note: 'Measured against live Cloud SQL PostgreSQL from this container. Includes network RTT between container and asia-southeast1.',
          results,
        },
        null,
        2
      )
    );
  } finally {
    if (deliveryIds.length > 0) {
      await db.delete(trackingSamples).where(inArray(trackingSamples.deliveryId, deliveryIds));
      await db.delete(deliveries).where(inArray(deliveries.id, deliveryIds));
    }
    await db.delete(drivers).where(eq(drivers.id, driverId));
    await db.delete(fleetPartners).where(eq(fleetPartners.id, partnerId));
    await db.delete(operationalZones).where(eq(operationalZones.id, zoneId));
    await db.delete(regions).where(eq(regions.id, regionId));
    await closePool();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
