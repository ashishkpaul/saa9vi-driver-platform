import crypto from 'node:crypto';
import type { ReconciliationIssue, ReconciliationRun } from '../../../shared/types.ts';
import type { LocalDurableStore } from '../../store/db.ts';
import { deliverEventToFakeSaa9viShipping } from '../../adapters/fakeSaa9viShipping.ts';
import { pruneSeenSignatures, sha256Hex } from '../signing/hmac.ts';
import { dispatchWaveForDeliveryInDb } from '../delivery/service.ts';
import { DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS, type PresenceStore } from '../dispatch/policy.ts';

export interface WorkerCycleSummary {
  ranAt: string;
  outboxPublished: number;
  outboxRetried: number;
  outboxQuarantined: number;
  offersExpired: number;
  deliveriesTimedOut: number;
  offersAutoDispatched: number;
  deliveriesReassigned: number;
  deliveriesEscalated: number;
  reconciliationIssuesFound: number;
}

export interface RunWorkerCycleOptions {
  /** Default false: keeps supervised single-partner mode until automated dispatch is approved. */
  autoDispatch?: boolean;
  /** Default 1 offer per automated wave (reassigned to next ranked driver on expiry/decline). */
  maxOffersPerWave?: number;
  offerTimeoutMs?: number;
  requireKnownPresence?: boolean;
  excludeBusy?: boolean;
  presenceStore?: Pick<PresenceStore, 'get'>;
  nowMs?: number;
}

/**
 * Background worker cycle — executed by standalone `worker.ts` process
 * or triggered on demand in Demo Mode from the System Health / Reconciliation screen.
 *
 * Processes:
 * - Expired driver offers
 * - Expired acceptance windows for ASSIGNING deliveries -> FAILED + DELIVERY_FAILED_V1
 * - Optional automated dispatch (auto-start QUEUED, reassign ASSIGNING with no pending offer, escalate if exhausted)
 * - Transactional outbox publication with bounded retries & DLQ/quarantine
 * - Signature replay cache pruning
 * - Reconciliation check comparing CommandInbox, Outbox, and Delivery state
 */
export function runWorkerCycle(store: LocalDurableStore, options?: RunWorkerCycleOptions): WorkerCycleSummary {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return store.runTransaction((db) => {
    let outboxPublished = 0;
    let outboxRetried = 0;
    let outboxQuarantined = 0;
    let offersExpired = 0;
    let deliveriesTimedOut = 0;
    let offersAutoDispatched = 0;
    let deliveriesReassigned = 0;
    let deliveriesEscalated = 0;

    pruneSeenSignatures(db.seenSignatures, nowMs);

    // 1. Expire stale driver offers
    for (const offer of db.offers) {
      if (offer.outcome === 'PENDING' && Date.parse(offer.expiresAt) <= nowMs) {
        offer.outcome = 'EXPIRED';
        offer.respondedAt = nowIso;
        offersExpired += 1;
      }
    }

    // 2. Check ASSIGNING deliveries whose acceptance window expired
    for (const delivery of db.deliveries) {
      if (
        delivery.state === 'ASSIGNING' &&
        delivery.assignedDriverId === null &&
        Date.parse(delivery.acceptanceWindowExpiresAt) <= nowMs
      ) {
        delivery.state = 'FAILED';
        delivery.failureReason = 'NO_ELIGIBLE_RIDER_BEFORE_DEADLINE';
        delivery.lifecycleCursor += 1;
        delivery.updatedAt = nowIso;
        delivery.stateHistory.push({
          from: 'ASSIGNING',
          to: 'FAILED',
          actorId: 'worker_dispatch',
          actorRole: 'WORKER',
          reason: 'Acceptance window expired before any rider accepted',
          timestamp: nowIso,
        });
        db.outbox.unshift({
          eventId: crypto.randomUUID(),
          deliveryId: delivery.id,
          envelope: {
            event: 'DELIVERY_FAILED_V1',
            version: 1,
            eventId: crypto.randomUUID(),
            timestamp: nowIso,
            dispatchRequestId: delivery.dispatchRequestId,
            deliveryId: delivery.id,
            channelId: delivery.channelId,
            payload: { failureReason: delivery.failureReason },
          },
          status: 'PENDING',
          attempts: 0,
          maxAttempts: 5,
          nextRetryAt: nowIso,
          publishedAt: null,
          createdAt: nowIso,
        });
        // Keep envelope.eventId consistent with outbox record eventId
        db.outbox[0].envelope.eventId = db.outbox[0].eventId;
        db.audit.unshift({
          id: `aud_${crypto.randomBytes(4).toString('hex')}`,
          actorId: 'worker_dispatch',
          actorRole: 'WORKER',
          action: 'ESCALATED_TO_OPS',
          targetType: 'DELIVERY',
          targetId: delivery.id,
          reason: 'NO_ELIGIBLE_RIDER_BEFORE_DEADLINE',
          correlationId: `corr_${crypto.randomBytes(4).toString('hex')}`,
          summary: `Escalated ${delivery.id} to Operations: acceptance window expired before rider acceptance.`,
          isOverride: false,
          timestamp: nowIso,
        });
        deliveriesTimedOut += 1;
        deliveriesEscalated += 1;
      }
    }

    // 2b. Optional automated dispatch wave (PR 5 / Section D; off by default for supervised pilot mode)
    if (options?.autoDispatch) {
      const presenceGetter = (driverId: string) =>
        options.presenceStore ? options.presenceStore.get(driverId) : store.getPresence(driverId);

      for (const delivery of db.deliveries) {
        if (delivery.assignedDriverId !== null) continue;
        const isQueued = delivery.state === 'QUEUED';
        const isAssigningWithoutPending =
          delivery.state === 'ASSIGNING' &&
          Date.parse(delivery.acceptanceWindowExpiresAt) > nowMs &&
          !db.offers.some((o) => o.deliveryId === delivery.id && o.outcome === 'PENDING');

        if (!isQueued && !isAssigningWithoutPending) continue;

        const res = dispatchWaveForDeliveryInDb(
          db,
          delivery,
          { id: 'worker_dispatch', role: 'WORKER' },
          presenceGetter,
          {
            mode: 'AUTOMATED',
            maxOffersPerWave: options.maxOffersPerWave ?? 1,
            offerTimeoutMs: options.offerTimeoutMs ?? DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS,
            requireKnownPresence: options.requireKnownPresence ?? true,
            excludeBusy: options.excludeBusy ?? true,
            nowMs,
          }
        );

        offersAutoDispatched += res.offersCreated;
        if (res.escalated) {
          deliveriesEscalated += 1;
        } else if (isAssigningWithoutPending && res.offersCreated > 0) {
          deliveriesReassigned += 1;
        }
      }
    }

    // 3. Publish pending transactional outbox events to fake Saa9vi Shipping adapter (FIFO per delivery)
    const blockedDeliveryIds = new Set<string>();
    const dueOutbox = db.outbox
      .filter((item) => item.status === 'PENDING' || item.status === 'RETRYING')
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.eventId.localeCompare(b.eventId));

    for (const item of dueOutbox) {
      if (blockedDeliveryIds.has(item.deliveryId)) continue;
      if (Date.parse(item.nextRetryAt) > nowMs) {
        blockedDeliveryIds.add(item.deliveryId);
        continue;
      }

      item.attempts += 1;
      const result = deliverEventToFakeSaa9viShipping(db, item.envelope);
      if (result.accepted) {
        item.status = 'PUBLISHED';
        item.publishedAt = nowIso;
        item.lastError = undefined;
        outboxPublished += 1;
      } else if (item.attempts >= item.maxAttempts) {
        item.status = 'QUARANTINED';
        item.lastError = result.note;
        db.quarantine.unshift({
          id: `qev_${crypto.randomBytes(4).toString('hex')}`,
          eventId: item.eventId,
          source: 'OUTBOX_DLQ',
          deliveryId: item.deliveryId,
          reason: `Outbox max retries exceeded: ${result.note}`,
          payloadHashSha256: sha256Hex(JSON.stringify(item.envelope)),
          signatureResult: 'VALID',
          reviewStatus: 'OPEN',
          receivedAt: nowIso,
        });
        outboxQuarantined += 1;
      } else {
        item.status = 'RETRYING';
        item.lastError = result.note;
        const backoffMs = Math.min(60_000, 1000 * Math.pow(2, item.attempts));
        item.nextRetryAt = new Date(nowMs + backoffMs).toISOString();
        outboxRetried += 1;
        blockedDeliveryIds.add(item.deliveryId);
      }
    }

    // 4. Reconciliation run
    const issues: ReconciliationIssue[] = [];
    for (const cmd of db.commandInbox) {
      if (cmd.status === 'ACCEPTED' && !cmd.processedAt) {
        issues.push({
          id: `iss_${crypto.randomBytes(3).toString('hex')}`,
          kind: 'UNPROCESSED_COMMAND',
          referenceId: cmd.commandId,
          description: `Command ${cmd.operation} accepted at ${cmd.receivedAt} has not completed.`,
          severity: 'CRITICAL',
        });
      }
    }

    for (const ev of db.outbox) {
      if (ev.status === 'PENDING' || ev.status === 'RETRYING') {
        issues.push({
          id: `iss_${crypto.randomBytes(3).toString('hex')}`,
          kind: 'UNPUBLISHED_OUTBOX',
          referenceId: ev.eventId,
          description: `${ev.envelope.event} has not been acknowledged by Saa9vi Shipping inbox.`,
          severity: 'WARNING',
        });
      }
    }

    for (const d of db.deliveries) {
      if (d.state === 'CANCEL_REQUESTED') {
        issues.push({
          id: `iss_${crypto.randomBytes(3).toString('hex')}`,
          kind: 'STALE_ASSIGNMENT',
          referenceId: d.id,
          description: `Delivery ${d.id} is awaiting cancellation acknowledgement (pending ADR-017).`,
          severity: 'WARNING',
        });
      }
      const fakeRec = db.fakeShippingInbox.find((r) => r.dispatchRequestId === d.dispatchRequestId);
      if (fakeRec && fakeRec.lastKnownDriverState && fakeRec.lastKnownDriverState !== d.state) {
        issues.push({
          id: `iss_${crypto.randomBytes(3).toString('hex')}`,
          kind: 'SA9VI_STATE_DRIFT',
          referenceId: d.id,
          description: `Driver state is ${d.state}, fake Saa9vi Shipping last saw ${fakeRec.lastKnownDriverState}.`,
          severity: 'WARNING',
        });
      }
    }

    const run: ReconciliationRun = {
      id: `rec_${crypto.randomBytes(4).toString('hex')}`,
      ranAt: nowIso,
      checkedCommands: db.commandInbox.length,
      checkedDeliveries: db.deliveries.length,
      checkedOutbox: db.outbox.length,
      issues,
    };
    db.reconciliationRuns.unshift(run);
    if (db.reconciliationRuns.length > 20) {
      db.reconciliationRuns = db.reconciliationRuns.slice(0, 20);
    }

    return {
      ranAt: nowIso,
      outboxPublished,
      outboxRetried,
      outboxQuarantined,
      offersExpired,
      deliveriesTimedOut,
      offersAutoDispatched,
      deliveriesReassigned,
      deliveriesEscalated,
      reconciliationIssuesFound: issues.length,
    };
  });
}
