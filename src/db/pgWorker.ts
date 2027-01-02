import crypto from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  auditRecords,
  commandInbox,
  deliveries,
  driverOffers,
  fakeShippingInbox,
  outboxEvents,
  quarantinedEvents,
  reconciliationRuns,
  workerHeartbeats,
} from './schema.ts';
import type { Delivery, DeliveryState, ReconciliationIssue } from '../../shared/types.ts';
import { STATE_TRANSITION_RULES } from '../../shared/stateMachine.ts';
import { deliverEventToFakeSaa9viShipping } from '../../server/adapters/fakeSaa9viShipping.ts';
import { sha256Hex } from '../../server/modules/signing/hmac.ts';
import { pgPruneExpiredSignatures } from './pgIntegrationRepository.ts';
import { pgDispatchWaveForDeliveryTx } from './pgOperationalRepository.ts';
import { DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS, type PresenceStore } from '../../server/modules/dispatch/policy.ts';

export const SIGNATURE_RETENTION_SECONDS = STATE_TRANSITION_RULES.timestampSkewLimitSeconds + 60;

export interface PgWorkerCycleSummary {
  workerId: string;
  ranAt: string;
  outboxClaimed: number;
  outboxPublished: number;
  outboxRetried: number;
  outboxQuarantined: number;
  offersExpired: number;
  deliveriesTimedOut: number;
  offersAutoDispatched: number;
  deliveriesReassigned: number;
  deliveriesEscalated: number;
  reconciliationIssuesFound: number;
  prunedSignatures: number;
  signatureCleanupStatus: 'OK' | 'ERROR';
  signatureCleanupError: string | null;
}

const DEFAULT_LOCK_LEASE_MS = 60_000;

/**
 * Safely claims a batch of due outbox events using PostgreSQL `FOR UPDATE SKIP LOCKED`.
 * Also recovers stale locks whose lease (`locked_at + leaseMs`) expired after a worker crash.
 */
export async function claimPendingOutboxEvents(
  workerId: string,
  options?: { batchSize?: number; leaseMs?: number; nowMs?: number }
) {
  const batchSize = Math.max(1, Math.min(100, options?.batchSize ?? 25));
  const leaseMs = options?.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const staleLockCutoff = new Date(nowMs - leaseMs);

  return db.transaction(async (tx) => {
    const claimedIdsRes = await tx.execute<{ event_id: string }>(sql`
      SELECT event_id
      FROM outbox_events
      WHERE status IN ('PENDING', 'RETRYING')
        AND next_retry_at <= ${now}
        AND (locked_at IS NULL OR locked_at < ${staleLockCutoff})
        AND NOT EXISTS (
          SELECT 1
          FROM outbox_events earlier
          WHERE earlier.delivery_id = outbox_events.delivery_id
            AND earlier.status IN ('PENDING', 'RETRYING')
            AND (
              earlier.created_at < outbox_events.created_at
              OR (earlier.created_at = outbox_events.created_at AND earlier.event_id < outbox_events.event_id)
            )
        )
      ORDER BY next_retry_at ASC, created_at ASC, event_id ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);

    const eventIds = claimedIdsRes.rows.map((r) => r.event_id);
    if (eventIds.length === 0) return [];

    return tx
      .update(outboxEvents)
      .set({ lockedAt: now, lockedBy: workerId })
      .where(inArray(outboxEvents.eventId, eventIds))
      .returning();
  });
}

/**
 * Runs one durable, crash-recoverable PostgreSQL background worker cycle.
 * Safe to run simultaneously across multiple worker processes.
 */
export async function runPgWorkerCycle(
  workerId: string = `worker_${process.pid}`,
  options?: {
    batchSize?: number;
    leaseMs?: number;
    simulateFailureEventIds?: Set<string>;
    pruneSignaturesFn?: (nowMs: number) => Promise<number>;
    nowMs?: number;
    /** Default false: keeps supervised single-partner mode until automated dispatch is approved. */
    autoDispatch?: boolean;
    /** Optional filter so tests can scope automated dispatch strictly to their own delivery IDs. */
    autoDispatchDeliveryIds?: string[];
    maxOffersPerWave?: number;
    offerTimeoutMs?: number;
    requireKnownPresence?: boolean;
    excludeBusy?: boolean;
    presenceStore?: Pick<PresenceStore, 'get'>;
  }
): Promise<PgWorkerCycleSummary> {
  const nowMs = options?.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const nowIso = now.toISOString();

  await db
    .insert(workerHeartbeats)
    .values({
      workerId,
      startedAt: now,
      lastHeartbeatAt: now,
      lastStatus: 'RUNNING',
    })
    .onConflictDoUpdate({
      target: workerHeartbeats.workerId,
      set: { lastHeartbeatAt: now, lastStatus: 'RUNNING', lastError: null },
    });

  try {
    // 1. Scheduled replay-signature cleanup (isolated so failures never starve outbox processing)
    let prunedSignatures = 0;
    let signatureCleanupStatus: 'OK' | 'ERROR' = 'OK';
    let signatureCleanupError: string | null = null;
    try {
      const pruneFn = options?.pruneSignaturesFn ?? pgPruneExpiredSignatures;
      prunedSignatures = await pruneFn(nowMs);
    } catch (cleanupErr) {
      signatureCleanupStatus = 'ERROR';
      signatureCleanupError = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'worker',
          workerId,
          task: 'signature_cleanup',
          error: signatureCleanupError,
          timestamp: new Date().toISOString(),
        })
      );
    }

    // 2. Expire stale pending driver offers
    const expiredOffers = await db
      .update(driverOffers)
      .set({ outcome: 'EXPIRED', respondedAt: now })
      .where(and(eq(driverOffers.outcome, 'PENDING'), lte(driverOffers.expiresAt, now)))
      .returning({ id: driverOffers.id });

    // 3. Time out ASSIGNING deliveries whose acceptance window expired (atomic with outbox insert)
    let deliveriesTimedOut = 0;
    await db.transaction(async (tx) => {
      const timedOutRows = await tx
        .select()
        .from(deliveries)
        .where(
          and(
            eq(deliveries.state, 'ASSIGNING'),
            isNull(deliveries.assignedDriverId),
            lte(deliveries.acceptanceWindowExpiresAt, now)
          )
        )
        .for('update', { skipLocked: true });

      for (const d of timedOutRows) {
        const nextHistory = [
          ...(d.stateHistoryJson ?? []),
          {
            from: 'ASSIGNING' as const,
            to: 'FAILED' as const,
            actorId: workerId,
            actorRole: 'WORKER',
            reason: 'Acceptance window expired before any rider accepted',
            timestamp: nowIso,
          },
        ];

        await tx
          .update(deliveries)
          .set({
            state: 'FAILED',
            failureReason: 'NO_ELIGIBLE_RIDER_BEFORE_DEADLINE',
            lifecycleCursor: d.lifecycleCursor + 1,
            stateHistoryJson: nextHistory,
            updatedAt: now,
          })
          .where(eq(deliveries.id, d.id));

        const eventId = crypto.randomUUID();
        await tx.insert(outboxEvents).values({
          eventId,
          deliveryId: d.id,
          envelopeJson: {
            event: 'DELIVERY_FAILED_V1',
            version: 1,
            eventId,
            timestamp: nowIso,
            dispatchRequestId: d.dispatchRequestId,
            deliveryId: d.id,
            channelId: d.channelId,
            payload: { failureReason: 'NO_ELIGIBLE_RIDER_BEFORE_DEADLINE' },
          },
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 5,
          nextRetryAt: now,
          publishedAt: null,
          createdAt: now,
        });
        await tx.insert(auditRecords).values({
          id: `aud_${crypto.randomBytes(4).toString('hex')}`,
          actorId: workerId,
          actorRole: 'WORKER',
          action: 'ESCALATED_TO_OPS',
          targetType: 'DELIVERY',
          targetId: d.id,
          reason: 'NO_ELIGIBLE_RIDER_BEFORE_DEADLINE',
          correlationId: `corr_${crypto.randomBytes(4).toString('hex')}`,
          summary: `Escalated ${d.id} to Operations: acceptance window expired before rider acceptance.`,
          isOverride: false,
          timestamp: now,
        });
        deliveriesTimedOut += 1;
      }
    });

    // 3b. Optional automated dispatch wave (PR 5 / Section D; off by default for supervised pilot mode)
    let offersAutoDispatched = 0;
    let deliveriesReassigned = 0;
    let deliveriesEscalated = deliveriesTimedOut;
    if (options?.autoDispatch) {
      await db.transaction(async (tx) => {
        const filters = [
          isNull(deliveries.assignedDriverId),
          or(
            eq(deliveries.state, 'QUEUED'),
            and(eq(deliveries.state, 'ASSIGNING'), gt(deliveries.acceptanceWindowExpiresAt, now))
          ),
        ];
        if (options.autoDispatchDeliveryIds && options.autoDispatchDeliveryIds.length > 0) {
          filters.push(inArray(deliveries.id, options.autoDispatchDeliveryIds));
        }

        const candidateRows = await tx
          .select()
          .from(deliveries)
          .where(and(...filters))
          .for('update', { skipLocked: true });

        for (const row of candidateRows) {
          const isAssigning = row.state === 'ASSIGNING';
          if (isAssigning) {
            const pendingOffer = await tx
              .select({ id: driverOffers.id })
              .from(driverOffers)
              .where(and(eq(driverOffers.deliveryId, row.id), eq(driverOffers.outcome, 'PENDING')))
              .limit(1);
            if (pendingOffer.length > 0) continue;
          }

          const mapped: Delivery = {
            id: row.id,
            dispatchRequestId: row.dispatchRequestId,
            saa9viFulfillmentRef: row.saa9viFulfillmentRef,
            channelId: row.channelId,
            saa9viZoneId: row.saa9viZoneId,
            operationalZoneId: row.operationalZoneId,
            providerLane: (row.providerLane as Delivery['providerLane']) ?? null,
            state: row.state as DeliveryState,
            distanceKm: Number(row.distanceKm),
            pickup: row.pickupJson,
            drop: row.dropJson,
            dropMaskedAt: row.dropMaskedAt ? row.dropMaskedAt.toISOString() : null,
            dropPurgeScheduledAt: row.dropPurgeScheduledAt ? row.dropPurgeScheduledAt.toISOString() : null,
            acceptanceWindowExpiresAt: row.acceptanceWindowExpiresAt.toISOString(),
            constraintsNote: row.constraintsNote ?? undefined,
            assignedDriverId: row.assignedDriverId,
            assignedPartnerId: row.assignedPartnerId,
            currentVerifierGeneration: row.currentVerifierGeneration,
            physicalAttemptCount: row.physicalAttemptCount,
            maxDeliveryAttempts: row.maxDeliveryAttempts,
            wrongCodeAttemptCount: row.wrongCodeAttemptCount,
            handoverLockedUntil: row.handoverLockedUntil ? row.handoverLockedUntil.toISOString() : null,
            handoverVerifiedAt: row.handoverVerifiedAt ? row.handoverVerifiedAt.toISOString() : null,
            lastProximityOutcome: (row.lastProximityOutcome as Delivery['lastProximityOutcome']) ?? null,
            failureReason: row.failureReason ?? undefined,
            cancelReason: row.cancelReason ?? undefined,
            returnReason: row.returnReason ?? undefined,
            overrideApplied: row.overrideApplied,
            lifecycleCursor: row.lifecycleCursor,
            stateHistory: row.stateHistoryJson ?? [],
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          };

          const res = await pgDispatchWaveForDeliveryTx(
            tx,
            mapped,
            { id: workerId, role: 'WORKER' },
            {
              mode: 'AUTOMATED',
              maxOffersPerWave: options.maxOffersPerWave ?? 1,
              offerTimeoutMs: options.offerTimeoutMs ?? DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS,
              requireKnownPresence: options.requireKnownPresence ?? true,
              excludeBusy: options.excludeBusy ?? true,
              presenceStore: options.presenceStore,
              nowMs,
            }
          );

          offersAutoDispatched += res.offersCreated;
          if (res.escalated) {
            deliveriesEscalated += 1;
          } else if (isAssigning && res.offersCreated > 0) {
            deliveriesReassigned += 1;
          }
        }
      });
    }

    // 4. Claim pending/retrying outbox events safely via FOR UPDATE SKIP LOCKED
    const claimed = await claimPendingOutboxEvents(workerId, {
      batchSize: options?.batchSize ?? 25,
      leaseMs: options?.leaseMs ?? DEFAULT_LOCK_LEASE_MS,
      nowMs,
    });

    let outboxPublished = 0;
    let outboxRetried = 0;
    let outboxQuarantined = 0;
    const blockedDeliveryIds = new Set<string>();

    for (const item of claimed) {
      if (blockedDeliveryIds.has(item.deliveryId)) {
        await db
          .update(outboxEvents)
          .set({ lockedAt: null, lockedBy: null })
          .where(eq(outboxEvents.eventId, item.eventId));
        continue;
      }
      const nextAttempts = item.attempts + 1;
      await db.transaction(async (tx) => {
        const fakeRows = await tx
          .select()
          .from(fakeShippingInbox)
          .where(eq(fakeShippingInbox.dispatchRequestId, item.envelopeJson.dispatchRequestId))
          .limit(1);

        const simulatedFail = options?.simulateFailureEventIds?.has(item.eventId) ?? false;

        let accepted = false;
        let note = 'Simulated delivery rejected';

        if (!simulatedFail) {
          const fakeDbShim = {
            fakeShippingInbox: fakeRows.map((r) => ({
              dispatchRequestId: r.dispatchRequestId,
              fulfillmentRef: r.fulfillmentRef,
              channelId: r.channelId,
              deliveryId: r.deliveryId,
              lastKnownDriverState: (r.lastKnownDriverState as never) ?? null,
              receivedEventIds: r.receivedEventIds ?? [],
              lastEvent: r.lastEvent ?? undefined,
              simulatedPlaintextCode: r.simulatedPlaintextCode ?? undefined,
              simulatedVerifierGeneration: r.simulatedVerifierGeneration,
              note: r.note,
              updatedAt: r.updatedAt.toISOString(),
            })),
          };
          const res = deliverEventToFakeSaa9viShipping(fakeDbShim as never, item.envelopeJson);
          accepted = res.accepted;
          note = res.note;

          if (accepted && fakeDbShim.fakeShippingInbox[0]) {
            const updatedFake = fakeDbShim.fakeShippingInbox[0];
            await tx
              .insert(fakeShippingInbox)
              .values({
                dispatchRequestId: updatedFake.dispatchRequestId,
                fulfillmentRef: updatedFake.fulfillmentRef,
                channelId: updatedFake.channelId,
                deliveryId: updatedFake.deliveryId,
                lastKnownDriverState: updatedFake.lastKnownDriverState,
                receivedEventIds: updatedFake.receivedEventIds,
                lastEvent: updatedFake.lastEvent ?? null,
                simulatedPlaintextCode: updatedFake.simulatedPlaintextCode ?? null,
                simulatedVerifierGeneration: updatedFake.simulatedVerifierGeneration,
                note: updatedFake.note,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: fakeShippingInbox.dispatchRequestId,
                set: {
                  deliveryId: updatedFake.deliveryId,
                  lastKnownDriverState: updatedFake.lastKnownDriverState,
                  receivedEventIds: updatedFake.receivedEventIds,
                  lastEvent: updatedFake.lastEvent ?? null,
                  updatedAt: now,
                },
              });
          }
        } else {
          note = 'Simulated transient publish failure';
        }

        if (accepted) {
          await tx
            .update(outboxEvents)
            .set({
              status: 'PUBLISHED',
              attempts: nextAttempts,
              publishedAt: now,
              lastError: null,
              lockedAt: null,
              lockedBy: null,
            })
            .where(eq(outboxEvents.eventId, item.eventId));
          outboxPublished += 1;
        } else if (nextAttempts >= item.maxAttempts) {
          await tx
            .update(outboxEvents)
            .set({
              status: 'QUARANTINED',
              attempts: nextAttempts,
              lastError: note,
              lockedAt: null,
              lockedBy: null,
            })
            .where(eq(outboxEvents.eventId, item.eventId));

          await tx.insert(quarantinedEvents).values({
            id: `qev_${crypto.randomBytes(4).toString('hex')}`,
            eventId: item.eventId,
            source: 'OUTBOX_DLQ',
            deliveryId: item.deliveryId,
            reason: `Outbox max retries exceeded: ${note}`,
            payloadHashSha256: sha256Hex(JSON.stringify(item.envelopeJson)),
            signatureResult: 'VALID',
            reviewStatus: 'OPEN',
            receivedAt: now,
          });
          outboxQuarantined += 1;
        } else {
          const backoffMs = Math.min(60_000, 1000 * Math.pow(2, nextAttempts));
          await tx
            .update(outboxEvents)
            .set({
              status: 'RETRYING',
              attempts: nextAttempts,
              lastError: note,
              nextRetryAt: new Date(nowMs + backoffMs),
              lockedAt: null,
              lockedBy: null,
            })
            .where(eq(outboxEvents.eventId, item.eventId));
          outboxRetried += 1;
          blockedDeliveryIds.add(item.deliveryId);
        }
      });
    }

    // 5. Reconciliation snapshot
    const [unprocessedCmds, pendingOutbox, cancelReqDeliveries, allFake, cmdCountRes, delCountRes, outCountRes] =
      await Promise.all([
        db
          .select()
          .from(commandInbox)
          .where(and(eq(commandInbox.status, 'ACCEPTED'), isNull(commandInbox.processedAt))),
        db
          .select()
          .from(outboxEvents)
          .where(or(eq(outboxEvents.status, 'PENDING'), eq(outboxEvents.status, 'RETRYING'))),
        db.select().from(deliveries).where(eq(deliveries.state, 'CANCEL_REQUESTED')),
        db.select().from(fakeShippingInbox),
        db.select({ count: sql<number>`count(*)::int` }).from(commandInbox),
        db.select({ count: sql<number>`count(*)::int` }).from(deliveries),
        db.select({ count: sql<number>`count(*)::int` }).from(outboxEvents),
      ]);

    const issues: ReconciliationIssue[] = [];
    for (const cmd of unprocessedCmds) {
      issues.push({
        id: `iss_${crypto.randomBytes(3).toString('hex')}`,
        kind: 'UNPROCESSED_COMMAND',
        referenceId: cmd.commandId,
        description: `Command ${cmd.operation} accepted at ${cmd.receivedAt.toISOString()} has not completed.`,
        severity: 'CRITICAL',
      });
    }
    for (const ev of pendingOutbox) {
      issues.push({
        id: `iss_${crypto.randomBytes(3).toString('hex')}`,
        kind: 'UNPUBLISHED_OUTBOX',
        referenceId: ev.eventId,
        description: `${ev.envelopeJson.event} has not been acknowledged by Saa9vi Shipping inbox.`,
        severity: 'WARNING',
      });
    }
    for (const d of cancelReqDeliveries) {
      issues.push({
        id: `iss_${crypto.randomBytes(3).toString('hex')}`,
        kind: 'STALE_ASSIGNMENT',
        referenceId: d.id,
        description: `Delivery ${d.id} is awaiting cancellation acknowledgement (pending ADR-017).`,
        severity: 'WARNING',
      });
    }

    const fakeMap = new Map(allFake.map((f) => [f.dispatchRequestId, f]));
    const activeDeliveries = await db.select({ id: deliveries.id, dispatchRequestId: deliveries.dispatchRequestId, state: deliveries.state }).from(deliveries);
    for (const d of activeDeliveries) {
      const f = fakeMap.get(d.dispatchRequestId);
      if (f && f.lastKnownDriverState && f.lastKnownDriverState !== d.state) {
        issues.push({
          id: `iss_${crypto.randomBytes(3).toString('hex')}`,
          kind: 'SA9VI_STATE_DRIFT',
          referenceId: d.id,
          description: `Driver state is ${d.state}, fake Saa9vi Shipping last saw ${f.lastKnownDriverState}.`,
          severity: 'WARNING',
        });
      }
    }

    await db.insert(reconciliationRuns).values({
      id: `rec_${crypto.randomBytes(4).toString('hex')}`,
      ranAt: now,
      checkedCommands: cmdCountRes[0]?.count ?? 0,
      checkedDeliveries: delCountRes[0]?.count ?? 0,
      checkedOutbox: outCountRes[0]?.count ?? 0,
      issuesJson: issues,
    });

    const summary: PgWorkerCycleSummary = {
      workerId,
      ranAt: nowIso,
      outboxClaimed: claimed.length,
      outboxPublished,
      outboxRetried,
      outboxQuarantined,
      offersExpired: expiredOffers.length,
      deliveriesTimedOut,
      offersAutoDispatched,
      deliveriesReassigned,
      deliveriesEscalated,
      reconciliationIssuesFound: issues.length,
      prunedSignatures,
      signatureCleanupStatus,
      signatureCleanupError,
    };

    const needsAttention =
      signatureCleanupStatus === 'ERROR' || issues.some((i) => i.severity === 'CRITICAL');

    await db
      .update(workerHeartbeats)
      .set({
        lastHeartbeatAt: new Date(),
        lastCycleAt: now,
        lastStatus: needsAttention ? 'ATTENTION_REQUIRED' : 'HEALTHY',
        lastSummaryJson: summary as unknown as Record<string, unknown>,
        lastError: signatureCleanupError ? `signature_cleanup: ${signatureCleanupError}` : null,
      })
      .where(eq(workerHeartbeats.workerId, workerId));

    return summary;
  } catch (err) {
    await db
      .update(workerHeartbeats)
      .set({
        lastHeartbeatAt: new Date(),
        lastStatus: 'ERROR',
        lastError: err instanceof Error ? err.message : 'Worker cycle error',
      })
      .where(eq(workerHeartbeats.workerId, workerId));
    throw err;
  }
}

export async function getLatestWorkerHealth() {
  const rows = await db
    .select()
    .from(workerHeartbeats)
    .orderBy(desc(workerHeartbeats.lastHeartbeatAt))
    .limit(5);
  return rows.map((r) => ({
    workerId: r.workerId,
    startedAt: r.startedAt.toISOString(),
    lastHeartbeatAt: r.lastHeartbeatAt.toISOString(),
    lastCycleAt: r.lastCycleAt?.toISOString() ?? null,
    lastStatus: r.lastStatus,
    lastSummary: r.lastSummaryJson ?? null,
    lastError: r.lastError ?? null,
  }));
}
