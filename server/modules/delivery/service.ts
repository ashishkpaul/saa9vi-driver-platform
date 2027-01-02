import crypto from 'node:crypto';
import type {
  AuditRecord,
  CanonicalEventEnvelope,
  CanonicalEventName,
  Delivery,
  DeliveryAttempt,
  DeliveryEvidence,
  DeliveryState,
  DemoDatabase,
  DriverOffer,
  GeoPoint,
  HandoverVerifierRecord,
  OutboxEventRecord,
  PlatformUser,
} from '../../../shared/types.ts';
import { canTransition, isTerminalState, STATE_TRANSITION_RULES } from '../../../shared/stateMachine.ts';
import {
  AdminOverrideInputSchema,
  CancelDeliveryCommandSchema,
  CreateDeliveryCommandSchema,
  CreateZoneInputSchema,
  EvidenceSubmissionSchema,
  FailedAttemptInputSchema,
  HandoverVerifyInputSchema,
  SetHandoverVerifierCommandSchema,
  StatusChangeInputSchema,
  TrackingUpdateSchema,
  UpdateZoneInputSchema,
} from '../../../shared/schemas.ts';
import {
  assertCanActAsAssignedDriver,
  assertCanApproveOrSuspendDriver,
  assertCanApproveOrSuspendPartner,
  assertCanManageZone,
  assertCanOverride,
  assertCanViewDelivery,
  DomainError,
} from '../auth/rbac.ts';
import {
  computeHandoverVerifierDigest,
  evaluateHandoverProximity,
  verifyCodeConstantTime,
} from '../handover/verifier.ts';
import { sha256Hex } from '../signing/hmac.ts';
import {
  computeOfferExpiryMs,
  DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS,
  DEFAULT_SUPERVISED_OFFER_TIMEOUT_MS,
  rankAndSelectEligibleDrivers,
  startOfUtcDay,
  type DispatchMode,
  type PresenceStore,
} from '../dispatch/policy.ts';
import type { LocalDurableStore } from '../../store/db.ts';

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function appendAudit(
  db: DemoDatabase,
  params: Omit<AuditRecord, 'id' | 'timestamp'> & { timestamp?: string }
): AuditRecord {
  const entry: AuditRecord = {
    id: genId('aud'),
    timestamp: params.timestamp ?? new Date().toISOString(),
    actorId: params.actorId,
    actorRole: params.actorRole,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    reason: params.reason,
    correlationId: params.correlationId,
    summary: params.summary,
    isOverride: params.isOverride,
  };
  db.audit.unshift(entry);
  return entry;
}

function enqueueOutbox(
  db: DemoDatabase,
  delivery: Delivery,
  event: CanonicalEventName,
  payload: Record<string, unknown>,
  nowIso: string
): OutboxEventRecord {
  const eventId = crypto.randomUUID();
  const envelope: CanonicalEventEnvelope = {
    event,
    version: 1,
    eventId,
    timestamp: nowIso,
    dispatchRequestId: delivery.dispatchRequestId,
    deliveryId: delivery.id,
    channelId: delivery.channelId,
    payload,
  };
  const record: OutboxEventRecord = {
    eventId,
    deliveryId: delivery.id,
    envelope,
    status: 'PENDING',
    attempts: 0,
    maxAttempts: 5,
    nextRetryAt: nowIso,
    publishedAt: null,
    createdAt: nowIso,
  };
  db.outbox.unshift(record);
  return record;
}

function transitionDelivery(
  delivery: Delivery,
  to: DeliveryState,
  actorId: string,
  actorRole: string,
  nowIso: string,
  reason?: string
): void {
  if (!canTransition(delivery.state, to)) {
    throw new DomainError(
      409,
      'INVALID_STATE_TRANSITION',
      `Transition from ${delivery.state} to ${to} is not permitted.`
    );
  }
  const from = delivery.state;
  delivery.state = to;
  delivery.lifecycleCursor += 1;
  delivery.updatedAt = nowIso;
  delivery.stateHistory.push({
    from,
    to,
    actorId,
    actorRole,
    reason,
    timestamp: nowIso,
  });
}

export interface DispatchOfferOptions {
  mode?: DispatchMode;
  maxOffersPerWave?: number;
  offerTimeoutMs?: number;
  requireKnownPresence?: boolean;
  excludeBusy?: boolean;
  presenceStore?: Pick<PresenceStore, 'get'>;
  nowMs?: number;
}

function countPartnerDailyAssigned(db: DemoDatabase, nowMs: number): Map<string, number> {
  const dayStartMs = startOfUtcDay(nowMs).getTime();
  const counts = new Map<string, number>();
  for (const d of db.deliveries) {
    if (!d.assignedPartnerId) continue;
    if (d.state === 'FAILED' || d.state === 'CANCELLED') continue;
    if (Date.parse(d.createdAt) < dayStartMs) continue;
    counts.set(d.assignedPartnerId, (counts.get(d.assignedPartnerId) ?? 0) + 1);
  }
  return counts;
}

/**
 * Shared in-transaction offer wave selector used by both manual ops dispatch
 * and automated worker dispatch / reassignment (PR 5 / Section D).
 */
export function dispatchWaveForDeliveryInDb(
  db: DemoDatabase,
  delivery: Delivery,
  actor: { id: string; role: string },
  getPresence: (driverId: string) => ReturnType<LocalDurableStore['getPresence']>,
  options?: DispatchOfferOptions
): { delivery: Delivery; offersCreated: number; failed: boolean; escalated: boolean; offeredDriverIds: string[] } {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const mode = options?.mode ?? 'SUPERVISED';
  const defaultTimeout = mode === 'AUTOMATED' ? DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS : DEFAULT_SUPERVISED_OFFER_TIMEOUT_MS;

  const excludedDriverIds = new Set<string>(
    db.offers.filter((o) => o.deliveryId === delivery.id).map((o) => o.driverId)
  );

  const selection = rankAndSelectEligibleDrivers(
    {
      delivery,
      drivers: db.drivers,
      partners: db.partners,
      partnerDailyAssignedCount: countPartnerDailyAssigned(db, nowMs),
      getPresence,
    },
    {
      nowMs,
      requireKnownPresence: options?.requireKnownPresence ?? true,
      excludeBusy: options?.excludeBusy ?? true,
      excludedDriverIds,
      maxOffersPerWave: options?.maxOffersPerWave,
    }
  );

  if (selection.selected.length === 0) {
    if (delivery.state === 'QUEUED') {
      transitionDelivery(delivery, 'ASSIGNING', actor.id, actor.role, nowIso, 'Dispatch check started');
    }
    transitionDelivery(delivery, 'FAILED', actor.id, actor.role, nowIso, 'NO_ELIGIBLE_RIDER');
    delivery.failureReason = 'NO_ELIGIBLE_RIDER';
    enqueueOutbox(db, delivery, 'DELIVERY_FAILED_V1', { failureReason: 'NO_ELIGIBLE_RIDER' }, nowIso);
    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ESCALATED_TO_OPS',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: 'NO_ELIGIBLE_RIDER',
      correlationId: genId('corr'),
      summary: `Escalated ${delivery.id} to Operations: no eligible available partner rider remained.`,
      isOverride: false,
      timestamp: nowIso,
    });
    return { delivery, offersCreated: 0, failed: true, escalated: true, offeredDriverIds: [] };
  }

  if (delivery.state === 'QUEUED') {
    transitionDelivery(
      delivery,
      'ASSIGNING',
      actor.id,
      actor.role,
      nowIso,
      mode === 'AUTOMATED' ? 'Auto-dispatching offer wave to ranked rider(s)' : 'Dispatching offers to eligible riders'
    );
  }

  const expiresAtIso = new Date(
    computeOfferExpiryMs(nowMs, delivery.acceptanceWindowExpiresAt, options?.offerTimeoutMs ?? defaultTimeout)
  ).toISOString();

  const offeredDriverIds: string[] = [];
  for (const candidate of selection.selected) {
    db.offers.unshift({
      id: genId('off'),
      deliveryId: delivery.id,
      driverId: candidate.driver.id,
      zoneId: delivery.operationalZoneId,
      offeredAt: nowIso,
      expiresAt: expiresAtIso,
      respondedAt: null,
      outcome: 'PENDING',
    });
    offeredDriverIds.push(candidate.driver.id);
  }

  appendAudit(db, {
    actorId: actor.id,
    actorRole: actor.role,
    action: mode === 'AUTOMATED' ? 'OFFERS_AUTO_DISPATCHED' : 'OFFERS_DISPATCHED',
    targetType: 'OFFER',
    targetId: delivery.id,
    reason: `Sent ${offeredDriverIds.length} ranked offer(s) (mode=${mode})`,
    correlationId: genId('corr'),
    summary: `Created ${offeredDriverIds.length} offer(s) for ${delivery.id} (${mode}).`,
    isOverride: false,
    timestamp: nowIso,
  });

  return { delivery, offersCreated: offeredDriverIds.length, failed: false, escalated: false, offeredDriverIds };
}

// ============================================================
// Integration Service Operations (create / cancel / setHandoverVerifier / read)
// ============================================================

export function executeCreateCommand(
  store: LocalDurableStore,
  rawInput: unknown,
  signatureStatus: 'VALID' | 'INVALID' | 'DEMO_UNSIGNED_INTERNAL',
  rawBodyForHash: string
) {
  const parsed = CreateDeliveryCommandSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_CREATE_PAYLOAD', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const requestHash = sha256Hex(rawBodyForHash);
  const nowIso = new Date().toISOString();

  const txResult = store.runTransaction((db) => {
    const existingCmd = db.commandInbox.find(
      (c) => c.operation === 'create' && c.idempotencyKey === input.dispatchRequestId
    );
    if (existingCmd) {
      if (existingCmd.requestHashSha256 !== requestHash) {
        appendAudit(db, {
          actorId: 'svc_saa9vi_shipping',
          actorRole: 'SERVICE',
          action: 'IDEMPOTENCY_CONFLICT',
          targetType: 'COMMAND',
          targetId: input.dispatchRequestId,
          reason: 'Reused dispatchRequestId with different request body hash',
          correlationId: input.correlationId ?? input.dispatchRequestId,
          summary: `Create command rejected for ${input.dispatchRequestId}: payload mismatch.`,
          isOverride: false,
          timestamp: nowIso,
        });
        return {
          error: new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'dispatchRequestId was already used with a different request payload.'
          ),
        };
      }
      const existingDelivery = db.deliveries.find((d) => d.dispatchRequestId === input.dispatchRequestId);
      if (existingDelivery) {
        const existingZone = db.zones.find((z) => z.id === existingDelivery.operationalZoneId);
        return {
          ok: {
            idempotentReplay: true,
            deliveryId: existingDelivery.id,
            dispatchRequestId: existingDelivery.dispatchRequestId,
            state: existingDelivery.state,
            operationalZoneCode: existingZone?.code ?? existingDelivery.operationalZoneId,
            lifecycleCursor: existingDelivery.lifecycleCursor,
          },
        };
      }
    } else {
      const permanentDelivery = db.deliveries.find((d) => d.dispatchRequestId === input.dispatchRequestId);
      if (permanentDelivery) {
        appendAudit(db, {
          actorId: 'svc_saa9vi_shipping',
          actorRole: 'SERVICE',
          action: 'IDEMPOTENCY_CONFLICT',
          targetType: 'COMMAND',
          targetId: input.dispatchRequestId,
          reason: 'dispatchRequestId already exists in permanent delivery records past idempotency retention window',
          correlationId: input.correlationId ?? input.dispatchRequestId,
          summary: `Late create rejected for ${input.dispatchRequestId}: delivery already exists (${permanentDelivery.id}).`,
          isOverride: false,
          timestamp: nowIso,
        });
        return {
          error: new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'dispatchRequestId already exists in permanent delivery records past the idempotency retention window.'
          ),
        };
      }
    }

    // Durable command inbox entry recorded BEFORE processing
    const commandId = genId('cmd');
    const cmdEntry = {
      commandId,
      operation: 'create' as const,
      idempotencyKey: input.dispatchRequestId,
      requestHashSha256: requestHash,
      signatureStatus,
      receivedAt: nowIso,
      processedAt: null as string | null,
      status: 'ACCEPTED' as const,
      attempts: 1,
    };
    db.commandInbox.unshift(cmdEntry);

    // Operational coverage validation (defense-in-depth, NOT commercial DispatchZoneConfig)
    const zone = db.zones.find((z) => z.enabled && z.pincodes.includes(input.pincode));
    if (!zone) {
      Object.assign(cmdEntry, {
        status: 'FAILED',
        outcomeCode: 'OUT_OF_RANGE',
        errorMessage: `No enabled operational zone covers pincode ${input.pincode}.`,
        processedAt: nowIso,
      });
      return {
        error: new DomainError(422, 'OUT_OF_RANGE', `No enabled operational zone covers pincode ${input.pincode}.`),
      };
    }

    if (input.distanceKm > Math.min(zone.localDistanceCapKm, STATE_TRANSITION_RULES.maxLocalDistanceKm)) {
      Object.assign(cmdEntry, {
        status: 'FAILED',
        outcomeCode: 'OUT_OF_RANGE',
        errorMessage: `Distance ${input.distanceKm} km exceeds local ${STATE_TRANSITION_RULES.maxLocalDistanceKm} km cap.`,
        processedAt: nowIso,
      });
      return {
        error: new DomainError(
          422,
          'OUT_OF_RANGE',
          `Distance ${input.distanceKm} km exceeds configured ${STATE_TRANSITION_RULES.maxLocalDistanceKm} km local delivery cap.`
        ),
      };
    }

    const effectiveMaxDeliveryAttempts =
      input.maxDeliveryAttempts !== undefined
        ? Math.min(input.maxDeliveryAttempts, zone.maxDeliveryAttempts)
        : zone.maxDeliveryAttempts;

    const deliveryId = genId('del');
    const delivery: Delivery = {
      id: deliveryId,
      dispatchRequestId: input.dispatchRequestId,
      saa9viFulfillmentRef: input.saa9viFulfillmentRef,
      channelId: input.channelId,
      saa9viZoneId: input.saa9viZoneId,
      operationalZoneId: zone.id,
      providerLane: null,
      state: 'QUEUED',
      distanceKm: input.distanceKm,
      pickup: input.pickup,
      drop: input.drop,
      dropMaskedAt: null,
      dropPurgeScheduledAt: null,
      acceptanceWindowExpiresAt: new Date(Date.now() + input.acceptanceWindowMinutes * 60 * 1000).toISOString(),
      constraintsNote: input.constraintsNote,
      assignedDriverId: null,
      assignedPartnerId: null,
      currentVerifierGeneration: 0,
      physicalAttemptCount: 0,
      maxDeliveryAttempts: effectiveMaxDeliveryAttempts,
      wrongCodeAttemptCount: 0,
      handoverLockedUntil: null,
      handoverVerifiedAt: null,
      lastProximityOutcome: null,
      overrideApplied: false,
      lifecycleCursor: 1,
      stateHistory: [
        {
          from: null,
          to: 'QUEUED',
          actorId: 'svc_saa9vi_shipping',
          actorRole: 'SERVICE',
          timestamp: nowIso,
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    db.deliveries.unshift(delivery);
    Object.assign(cmdEntry, {
      status: 'PROCESSED',
      deliveryId,
      outcomeCode: 'ACCEPTED',
      processedAt: nowIso,
    });

    appendAudit(db, {
      actorId: 'svc_saa9vi_shipping',
      actorRole: 'SERVICE',
      action: 'DELIVERY_CREATED',
      targetType: 'DELIVERY',
      targetId: deliveryId,
      reason: `Signed create command for ${input.dispatchRequestId}`,
      correlationId: input.correlationId ?? commandId,
      summary: `Accepted delivery ${deliveryId} in ${zone.code} (maxAttempts=${effectiveMaxDeliveryAttempts}).`,
      isOverride: false,
      timestamp: nowIso,
    });

    return {
      ok: {
        idempotentReplay: false,
        deliveryId: delivery.id,
        dispatchRequestId: delivery.dispatchRequestId,
        state: delivery.state,
        operationalZoneCode: zone.code,
        lifecycleCursor: delivery.lifecycleCursor,
      },
    };
  });

  if ('error' in txResult && txResult.error) throw txResult.error;
  return txResult.ok!;
}

export function executeCancelCommand(
  store: LocalDurableStore,
  rawInput: unknown,
  signatureStatus: 'VALID' | 'INVALID' | 'DEMO_UNSIGNED_INTERNAL',
  rawBodyForHash: string
) {
  const parsed = CancelDeliveryCommandSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_CANCEL_PAYLOAD', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowIso = new Date().toISOString();

  const requestHash = sha256Hex(rawBodyForHash);

  const txResult = store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.dispatchRequestId === input.dispatchRequestId);
    if (!delivery) {
      return {
        error: new DomainError(404, 'DELIVERY_NOT_FOUND', `No delivery found for ${input.dispatchRequestId}.`),
      };
    }

    const commandId = genId('cmd');
    const idempotencyKey = `cancel:${input.dispatchRequestId}`;
    const existingCmd = db.commandInbox.find(
      (c) => c.operation === 'cancel' && c.idempotencyKey === idempotencyKey
    );

    if (existingCmd) {
      if (existingCmd.requestHashSha256 !== requestHash) {
        appendAudit(db, {
          actorId: 'svc_saa9vi_shipping',
          actorRole: 'SERVICE',
          action: 'IDEMPOTENCY_CONFLICT',
          targetType: 'COMMAND',
          targetId: idempotencyKey,
          reason: 'Reused cancel idempotency key with different request body hash',
          correlationId: input.correlationId ?? commandId,
          summary: `Cancel command rejected for ${input.dispatchRequestId}: payload mismatch.`,
          isOverride: false,
          timestamp: nowIso,
        });
        return {
          error: new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Cancel command idempotency key was already used with a different request payload.'
          ),
        };
      }

      existingCmd.attempts += 1;
      existingCmd.processedAt = nowIso;
      const replayOutcome =
        existingCmd.outcomeCode === 'CANCELLED' ||
        existingCmd.outcomeCode === 'CANCEL_REQUESTED' ||
        existingCmd.outcomeCode === 'CANCEL_REFUSED'
          ? existingCmd.outcomeCode
          : delivery.state === 'CANCELLED'
            ? ('CANCELLED' as const)
            : delivery.state === 'CANCEL_REQUESTED'
              ? ('CANCEL_REQUESTED' as const)
              : ('CANCEL_REFUSED' as const);

      return {
        ok: {
          idempotentReplay: true,
          deliveryId: delivery.id,
          state: delivery.state,
          outcome: replayOutcome,
          policyNote: 'Idempotent replay; original cancellation outcome returned without duplicate events.',
        },
      };
    }

    db.commandInbox.unshift({
      commandId,
      operation: 'cancel',
      idempotencyKey,
      requestHashSha256: requestHash,
      signatureStatus,
      receivedAt: nowIso,
      processedAt: nowIso,
      status: 'PROCESSED',
      deliveryId: delivery.id,
      attempts: 1,
    });

    // Already cancelled
    if (delivery.state === 'CANCELLED') {
      db.commandInbox[0].outcomeCode = 'CANCELLED';
      return {
        ok: {
          idempotentReplay: false,
          deliveryId: delivery.id,
          state: delivery.state,
          outcome: 'CANCELLED' as const,
          policyNote: 'Delivery is already cancelled.',
        },
      };
    }

    if (delivery.state === 'QUEUED' || delivery.state === 'ASSIGNING') {
      transitionDelivery(delivery, 'CANCELLED', 'svc_saa9vi_shipping', 'SERVICE', nowIso, input.reason);
      delivery.cancelReason = input.reason;
      for (const offer of db.offers) {
        if (offer.deliveryId === delivery.id && offer.outcome === 'PENDING') {
          offer.outcome = 'SUPERSEDED';
          offer.respondedAt = nowIso;
        }
      }
      enqueueOutbox(db, delivery, 'DELIVERY_CANCELLED_V1', { reason: input.reason }, nowIso);
      db.commandInbox[0].outcomeCode = 'CANCELLED';
      appendAudit(db, {
        actorId: 'svc_saa9vi_shipping',
        actorRole: 'SERVICE',
        action: 'DELIVERY_CANCELLED',
        targetType: 'DELIVERY',
        targetId: delivery.id,
        reason: input.reason,
        correlationId: input.correlationId ?? commandId,
        summary: `Cancelled ${delivery.id} prior to rider acceptance.`,
        isOverride: false,
        timestamp: nowIso,
      });
      return {
        ok: {
          idempotentReplay: false,
          deliveryId: delivery.id,
          state: delivery.state,
          outcome: 'CANCELLED' as const,
          policyNote: 'Immediate cancel before rider acceptance.',
        },
      };
    }

    if (delivery.state === 'ACCEPTED' || delivery.state === 'CANCEL_REQUESTED') {
      if (delivery.state === 'ACCEPTED') {
        transitionDelivery(
          delivery,
          'CANCEL_REQUESTED',
          'svc_saa9vi_shipping',
          'SERVICE',
          nowIso,
          `Pending ADR-017 amendment: ${input.reason}`
        );
        delivery.cancelReason = input.reason;
      }
      db.commandInbox[0].outcomeCode = 'CANCEL_REQUESTED';
      appendAudit(db, {
        actorId: 'svc_saa9vi_shipping',
        actorRole: 'SERVICE',
        action: 'DELIVERY_CANCEL_REQUESTED',
        targetType: 'DELIVERY',
        targetId: delivery.id,
        reason: input.reason,
        correlationId: input.correlationId ?? commandId,
        summary: `Recorded CANCEL_REQUESTED for ${delivery.id} (acknowledgement-first policy pending ADR-017).`,
        isOverride: false,
        timestamp: nowIso,
      });
      return {
        ok: {
          idempotentReplay: false,
          deliveryId: delivery.id,
          state: delivery.state,
          outcome: 'CANCEL_REQUESTED' as const,
          policyNote: 'Acknowledgement-first cancellation is pending ADR-017 amendment approval.',
        },
      };
    }

    // Pickup already started or terminal
    if (!isTerminalState(delivery.state)) {
      enqueueOutbox(
        db,
        delivery,
        'DELIVERY_CANCEL_REFUSED_V1',
        {
          reason: `Cannot cancel after state ${delivery.state}`,
          finalRefusal: true,
        },
        nowIso
      );
    }
    db.commandInbox[0].outcomeCode = 'CANCEL_REFUSED';
    appendAudit(db, {
      actorId: 'svc_saa9vi_shipping',
      actorRole: 'SERVICE',
      action: 'DELIVERY_CANCEL_REFUSED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: input.reason,
      correlationId: input.correlationId ?? commandId,
      summary: `Refused cancellation for ${delivery.id} in state ${delivery.state}.`,
      isOverride: false,
      timestamp: nowIso,
    });
    return {
      ok: {
        idempotentReplay: false,
        deliveryId: delivery.id,
        state: delivery.state,
        outcome: 'CANCEL_REFUSED' as const,
        policyNote: 'Cancellation refusal is final; DELIVERY_CANCEL_REFUSED_V1 emitted once per refused cancel (DEC-111).',
      },
    };
  });

  if ('error' in txResult && txResult.error) throw txResult.error;
  return txResult.ok!;
}

export function executeSetHandoverVerifierCommand(
  store: LocalDurableStore,
  rawInput: unknown,
  signatureStatus: 'VALID' | 'INVALID' | 'DEMO_UNSIGNED_INTERNAL',
  rawBodyForHash: string
) {
  const parsed = SetHandoverVerifierCommandSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_VERIFIER_PAYLOAD', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const requestHash = sha256Hex(rawBodyForHash);
  const nowIso = new Date().toISOString();

  const txResult = store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === input.deliveryId);
    if (!delivery) {
      return { error: new DomainError(404, 'DELIVERY_NOT_FOUND', `Delivery ${input.deliveryId} not found.`) };
    }

    const commandId = genId('cmd');
    const idempotencyKey = `${input.deliveryId}:gen:${input.verifierGeneration}`;
    const existingCmd = db.commandInbox.find(
      (c) => c.operation === 'setHandoverVerifier' && c.idempotencyKey === idempotencyKey
    );

    if (existingCmd) {
      if (existingCmd.requestHashSha256 !== requestHash) {
        appendAudit(db, {
          actorId: 'svc_saa9vi_shipping',
          actorRole: 'SERVICE',
          action: 'IDEMPOTENCY_CONFLICT',
          targetType: 'COMMAND',
          targetId: idempotencyKey,
          reason: 'Reused verifier generation idempotency key with different request body hash',
          correlationId: input.correlationId ?? commandId,
          summary: `Verifier command rejected for ${idempotencyKey}: payload mismatch.`,
          isOverride: false,
          timestamp: nowIso,
        });
        return {
          error: new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Verifier generation idempotency key was already used with a different request payload.'
          ),
        };
      }

      existingCmd.attempts += 1;
      existingCmd.processedAt = nowIso;

      if (existingCmd.outcomeCode === 'VERIFIER_SET') {
        return {
          ok: {
            idempotentReplay: true,
            deliveryId: delivery.id,
            acceptedGeneration: input.verifierGeneration,
            outcome: 'VERIFIER_SET' as const,
            wrongCodeAttemptCountPreserved: delivery.wrongCodeAttemptCount,
          },
        };
      }

      return {
        error: new DomainError(
          409,
          'STALE_VERIFIER_GENERATION',
          `Verifier generation ${input.verifierGeneration} must be strictly greater than current generation ${delivery.currentVerifierGeneration}.`
        ),
      };
    }

    if (input.verifierGeneration <= delivery.currentVerifierGeneration) {
      db.commandInbox.unshift({
        commandId,
        operation: 'setHandoverVerifier',
        idempotencyKey,
        requestHashSha256: requestHash,
        signatureStatus,
        receivedAt: nowIso,
        processedAt: nowIso,
        status: 'CONFLICT',
        deliveryId: delivery.id,
        outcomeCode: 'STALE_VERIFIER_GENERATION',
        errorMessage: `Received generation ${input.verifierGeneration} <= current ${delivery.currentVerifierGeneration}`,
        attempts: 1,
      });
      return {
        error: new DomainError(
          409,
          'STALE_VERIFIER_GENERATION',
          `Verifier generation ${input.verifierGeneration} must be strictly greater than current generation ${delivery.currentVerifierGeneration}.`
        ),
      };
    }

    // Store verifier ONLY. Never store plaintext code and NEVER reset wrong-code attempts or lock!
    const verifierRecord: HandoverVerifierRecord = {
      id: genId('ver'),
      deliveryId: delivery.id,
      generation: input.verifierGeneration,
      saltHex: input.saltHex.toLowerCase(),
      verifierHex: input.verifierHex.toLowerCase(),
      algorithmLabel: input.algorithmLabel,
      expiresAt: input.expiresAt,
      consumedAt: null,
      createdAt: nowIso,
    };
    db.verifiers.push(verifierRecord);
    delivery.currentVerifierGeneration = input.verifierGeneration;
    delivery.updatedAt = nowIso;

    db.commandInbox.unshift({
      commandId,
      operation: 'setHandoverVerifier',
      idempotencyKey,
      requestHashSha256: requestHash,
      signatureStatus,
      receivedAt: nowIso,
      processedAt: nowIso,
      status: 'PROCESSED',
      deliveryId: delivery.id,
      outcomeCode: 'VERIFIER_SET',
      attempts: 1,
    });

    appendAudit(db, {
      actorId: 'svc_saa9vi_shipping',
      actorRole: 'SERVICE',
      action: 'HANDOVER_VERIFIER_SET',
      targetType: 'HANDOVER',
      targetId: delivery.id,
      reason: `Stored verifier generation ${input.verifierGeneration} (wrong-code counter preserved at ${delivery.wrongCodeAttemptCount}).`,
      correlationId: input.correlationId ?? commandId,
      summary: `Accepted verifier generation ${input.verifierGeneration} for ${delivery.id}.`,
      isOverride: false,
      timestamp: nowIso,
    });

    return {
      ok: {
        idempotentReplay: false,
        deliveryId: delivery.id,
        acceptedGeneration: input.verifierGeneration,
        outcome: 'VERIFIER_SET' as const,
        wrongCodeAttemptCountPreserved: delivery.wrongCodeAttemptCount,
      },
    };
  });

  if ('error' in txResult && txResult.error) throw txResult.error;
  return txResult.ok!;
}

export function executeReadCommand(store: LocalDurableStore, deliveryIdOrDispatchId: string) {
  const db = store.read();
  const delivery = db.deliveries.find(
    (d) => d.id === deliveryIdOrDispatchId || d.dispatchRequestId === deliveryIdOrDispatchId
  );
  if (!delivery) {
    throw new DomainError(404, 'DELIVERY_NOT_FOUND', `No delivery found for ${deliveryIdOrDispatchId}.`);
  }
  const attempts = db.attempts.filter((a) => a.deliveryId === delivery.id);
  const evidenceRefs = db.evidence
    .filter((e) => e.deliveryId === delivery.id)
    .map((e) => ({
      id: e.id,
      type: e.type,
      contentHashSha256: e.contentHashSha256,
      proximityOutcome: e.proximityOutcome,
      reviewEligible: e.reviewEligible,
      capturedAt: e.capturedAt,
    }));

  // Deliberately excludes buyer phone/address dump, plaintext code, and verifier digest
  return {
    deliveryId: delivery.id,
    dispatchRequestId: delivery.dispatchRequestId,
    channelId: delivery.channelId,
    state: delivery.state,
    lifecycleCursor: delivery.lifecycleCursor,
    physicalAttemptCount: delivery.physicalAttemptCount,
    wrongCodeAttemptCount: delivery.wrongCodeAttemptCount,
    handoverVerifiedAt: delivery.handoverVerifiedAt,
    lastProximityOutcome: delivery.lastProximityOutcome,
    overrideApplied: delivery.overrideApplied,
    attemptsCount: attempts.length,
    verificationEvidence: evidenceRefs,
    updatedAt: delivery.updatedAt,
  };
}

// ============================================================
// Dispatch, Offer, Rider & Ops Workflows
// ============================================================

export function dispatchOffersForDelivery(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  options?: DispatchOfferOptions
) {
  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'REGIONAL_ADMIN' && actor.role !== 'ZONE_ADMIN') {
      throw new DomainError(403, 'DISPATCH_DENIED', 'Only operations administrators can trigger dispatch offers.');
    }
    assertCanViewDelivery(actor, delivery, db);

    if (delivery.state !== 'QUEUED' && delivery.state !== 'ASSIGNING') {
      throw new DomainError(409, 'INVALID_STATE', `Cannot dispatch offers when delivery is ${delivery.state}.`);
    }

    const presenceGetter = (driverId: string) =>
      options?.presenceStore ? options.presenceStore.get(driverId) : store.getPresence(driverId);

    const res = dispatchWaveForDeliveryInDb(
      db,
      delivery,
      { id: actor.id, role: actor.role },
      presenceGetter,
      options
    );
    return { delivery: res.delivery, offersCreated: res.offersCreated, failed: res.failed };
  });
}

export function respondToOffer(
  store: LocalDurableStore,
  offerId: string,
  decision: 'ACCEPT' | 'DECLINE',
  actor: PlatformUser,
  declineReason?: string
) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return store.runTransaction((db) => {
    const offer = db.offers.find((o) => o.id === offerId);
    if (!offer) throw new DomainError(404, 'OFFER_NOT_FOUND', 'Offer not found.');

    if (actor.role !== 'RIDER' || actor.driverId !== offer.driverId) {
      throw new DomainError(403, 'OFFER_OWNERSHIP_DENIED', 'You can only respond to your own delivery offers.');
    }

    if (offer.outcome !== 'PENDING') {
      throw new DomainError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.outcome}.`);
    }

    if (Date.parse(offer.expiresAt) <= nowMs) {
      offer.outcome = 'EXPIRED';
      offer.respondedAt = nowIso;
      throw new DomainError(409, 'OFFER_EXPIRED', 'This offer has expired.');
    }

    const driver = db.drivers.find((d) => d.id === offer.driverId);
    if (!driver || driver.verificationState !== 'APPROVED') {
      throw new DomainError(403, 'DRIVER_NOT_ELIGIBLE', 'Only approved drivers can accept offers.');
    }

    const delivery = db.deliveries.find((d) => d.id === offer.deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    if (decision === 'DECLINE') {
      offer.outcome = 'DECLINED';
      offer.respondedAt = nowIso;
      offer.declineReason = declineReason ?? 'Rider declined';
      appendAudit(db, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'OFFER_DECLINED',
        targetType: 'OFFER',
        targetId: offer.id,
        reason: offer.declineReason,
        correlationId: genId('corr'),
        summary: `Driver ${driver.code} declined offer for ${delivery.id}.`,
        isOverride: false,
        timestamp: nowIso,
      });
      return { offer, delivery };
    }

    // Concurrency-safe check: only ONE rider can win acceptance
    if (delivery.state !== 'ASSIGNING' || delivery.assignedDriverId !== null) {
      offer.outcome = 'SUPERSEDED';
      offer.respondedAt = nowIso;
      throw new DomainError(409, 'ALREADY_ASSIGNED', 'Another rider has already accepted this delivery.');
    }

    offer.outcome = 'ACCEPTED';
    offer.respondedAt = nowIso;

    // Supersede all competing pending offers for the same delivery
    for (const other of db.offers) {
      if (other.deliveryId === delivery.id && other.id !== offer.id && other.outcome === 'PENDING') {
        other.outcome = 'SUPERSEDED';
        other.respondedAt = nowIso;
      }
    }

    delivery.assignedDriverId = driver.id;
    delivery.assignedPartnerId = driver.partnerId;
    transitionDelivery(delivery, 'ACCEPTED', actor.id, actor.role, nowIso, 'Rider accepted offer');

    db.assignments.unshift({
      id: genId('asg'),
      deliveryId: delivery.id,
      driverId: driver.id,
      partnerId: driver.partnerId,
      assignedAt: nowIso,
      releasedAt: null,
      active: true,
    });

    enqueueOutbox(
      db,
      delivery,
      'DELIVERY_ASSIGNED_V1',
      { driverId: driver.id, driverCode: driver.code, partnerId: driver.partnerId },
      nowIso
    );

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'OFFER_ACCEPTED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: 'Rider accepted delivery offer',
      correlationId: genId('corr'),
      summary: `Assigned ${delivery.id} to ${driver.code}.`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { offer, delivery };
  });
}

export function confirmPickupAction(store: LocalDurableStore, deliveryId: string, actor: PlatformUser, note?: string) {
  const nowIso = new Date().toISOString();
  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    assertCanActAsAssignedDriver(actor, delivery);

    transitionDelivery(delivery, 'PICKED_UP', actor.id, actor.role, nowIso, note ?? 'Pickup confirmed at seller hub');
    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: 'PICKUP_PHOTO',
      objectKey: `demo-s3/${delivery.id}/pickup_${Date.now()}.jpg`,
      contentHashSha256: sha256Hex(`${delivery.id}:pickup:${nowIso}`),
      mimeType: 'image/jpeg',
      sizeBytes: 142800,
      actorId: actor.id,
      actorRole: actor.role,
      source: 'RIDER_PWA',
      notes: note ?? 'Pickup confirmed (demo metadata only).',
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    db.evidence.unshift(evidence);

    // Driver Platform emits fact ONLY; never changes a Vendure Fulfillment
    enqueueOutbox(
      db,
      delivery,
      'DELIVERY_PICKUP_CONFIRMED_V1',
      { driverId: actor.driverId, evidenceId: evidence.id },
      nowIso
    );

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'PICKUP_CONFIRMED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: 'Rider confirmed physical pickup',
      correlationId: genId('corr'),
      summary: `Pickup fact recorded for ${delivery.id}; DELIVERY_PICKUP_CONFIRMED_V1 queued.`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { delivery, evidence };
  });
}

export function markOutForDeliveryAction(store: LocalDurableStore, deliveryId: string, actor: PlatformUser) {
  const nowIso = new Date().toISOString();
  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    assertCanActAsAssignedDriver(actor, delivery);

    transitionDelivery(delivery, 'OUT_FOR_DELIVERY', actor.id, actor.role, nowIso, 'Rider en route to recipient');
    enqueueOutbox(
      db,
      delivery,
      'DELIVERY_OUT_FOR_DELIVERY_V1',
      { driverId: actor.driverId, optionalEvent: true },
      nowIso
    );
    return { delivery };
  });
}

export function recordFailedAttemptAction(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = FailedAttemptInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_ATTEMPT_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    assertCanActAsAssignedDriver(actor, delivery);

    transitionDelivery(delivery, 'ATTEMPT_FAILED', actor.id, actor.role, nowIso, input.reasonCode);
    delivery.physicalAttemptCount += 1;

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: 'FAILED_ATTEMPT_NOTE',
      objectKey: `demo-s3/${delivery.id}/attempt_${delivery.physicalAttemptCount}.txt`,
      contentHashSha256: sha256Hex(`${delivery.id}:attempt:${input.notes}:${nowIso}`),
      mimeType: 'text/plain',
      sizeBytes: Buffer.byteLength(input.notes, 'utf8'),
      actorId: actor.id,
      actorRole: actor.role,
      source: 'RIDER_PWA',
      notes: input.notes,
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    db.evidence.unshift(evidence);

    const attempt: DeliveryAttempt = {
      id: genId('att'),
      deliveryId: delivery.id,
      attemptNumber: delivery.physicalAttemptCount,
      driverId: actor.driverId!,
      outcome: 'FAILED',
      reasonCode: input.reasonCode,
      notes: input.notes,
      timestamp: nowIso,
      evidenceId: evidence.id,
    };
    db.attempts.unshift(attempt);

    enqueueOutbox(
      db,
      delivery,
      'DELIVERY_ATTEMPT_FAILED_V1',
      {
        attemptNumber: delivery.physicalAttemptCount,
        maxDeliveryAttempts: delivery.maxDeliveryAttempts,
        reasonCode: input.reasonCode,
        evidenceId: evidence.id,
      },
      nowIso
    );

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'DELIVERY_ATTEMPT_FAILED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: `${input.reasonCode}: ${input.notes}`,
      correlationId: genId('corr'),
      summary: `Physical attempt #${delivery.physicalAttemptCount} failed (wrong-code count remains ${delivery.wrongCodeAttemptCount}).`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { delivery, attempt, evidence };
  });
}

export function verifyHandoverAction(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = HandoverVerifyInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_HANDOVER_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const txResult = store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    assertCanActAsAssignedDriver(actor, delivery);

    if (delivery.state !== 'OUT_FOR_DELIVERY') {
      throw new DomainError(
        409,
        'INVALID_STATE',
        `Handover verification requires OUT_FOR_DELIVERY state (current: ${delivery.state}).`
      );
    }

    // Check delivery-wide lockout FIRST
    if (delivery.handoverLockedUntil && Date.parse(delivery.handoverLockedUntil) > nowMs) {
      const remainingMin = Math.ceil((Date.parse(delivery.handoverLockedUntil) - nowMs) / 60000);
      throw new DomainError(
        423,
        'HANDOVER_LOCKED',
        `Handover locked due to 5 wrong code attempts. Retry in ${remainingMin} min.`
      );
    }

    const latestVerifier = db.verifiers
      .filter((v) => v.deliveryId === delivery.id)
      .sort((a, b) => b.generation - a.generation)[0];

    // Verifier-not-yet-arrived is PENDING, never counted as a wrong attempt
    if (!latestVerifier) {
      throw new DomainError(
        409,
        'VERIFIER_PENDING',
        'Handover verifier has not yet arrived from Saa9vi Shipping. This does not count as a wrong attempt.'
      );
    }

    if (latestVerifier.consumedAt) {
      throw new DomainError(409, 'VERIFIER_CONSUMED', 'This handover verifier has already been used.');
    }

    if (Date.parse(latestVerifier.expiresAt) <= nowMs) {
      throw new DomainError(409, 'VERIFIER_EXPIRED', 'Handover verifier has expired. Request a resend via Saa9vi.');
    }

    // Verify code digest in constant time using the stored verifier's algorithmLabel
    let codeMatches = false;
    try {
      const candidateHex = computeHandoverVerifierDigest({
        code: input.code,
        saltHex: latestVerifier.saltHex,
        deliveryId: delivery.id,
        generation: latestVerifier.generation,
        algorithmLabel: latestVerifier.algorithmLabel,
      });
      codeMatches = verifyCodeConstantTime(candidateHex, latestVerifier.verifierHex);
    } catch {
      throw new DomainError(
        409,
        'VERIFIER_ALGORITHM_UNSUPPORTED',
        'Stored handover verifier version is not active. Request a new code via Saa9vi.'
      );
    }

    if (!codeMatches) {
      delivery.wrongCodeAttemptCount += 1;
      delivery.updatedAt = nowIso;
      if (delivery.wrongCodeAttemptCount >= STATE_TRANSITION_RULES.wrongCodeLockThreshold) {
        delivery.handoverLockedUntil = new Date(
          nowMs + STATE_TRANSITION_RULES.wrongCodeLockDurationMs
        ).toISOString();
      }
      appendAudit(db, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'HANDOVER_CODE_FAILED',
        targetType: 'HANDOVER',
        targetId: delivery.id,
        reason: 'Recipient code verification failed',
        correlationId: genId('corr'),
        summary: `Wrong code attempt #${delivery.wrongCodeAttemptCount}${delivery.handoverLockedUntil ? ' (15-min lock activated)' : ''}.`,
        isOverride: false,
        timestamp: nowIso,
      });
      return {
        error: new DomainError(
          delivery.handoverLockedUntil ? 423 : 400,
          delivery.handoverLockedUntil ? 'HANDOVER_LOCKED' : 'INVALID_HANDOVER_CODE',
          delivery.handoverLockedUntil
            ? '5 wrong code attempts reached. Handover locked for 15 minutes.'
            : `Incorrect code. Wrong-code attempts: ${delivery.wrongCodeAttemptCount}/${STATE_TRANSITION_RULES.wrongCodeLockThreshold}.`
        ),
      };
    }

    // Proximity evaluation
    const zone = db.zones.find((z) => z.id === delivery.operationalZoneId);
    const prox = evaluateHandoverProximity({
      dropLocation: delivery.drop.location,
      coordSource: delivery.drop.coordSource,
      riderLocation: input.riderLocation,
      maxPinAccuracyM: zone?.maxPinAccuracyM,
    });
    delivery.lastProximityOutcome = prox.outcome;

    if (prox.blocked) {
      appendAudit(db, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'HANDOVER_PROXIMITY_BLOCKED',
        targetType: 'HANDOVER',
        targetId: delivery.id,
        reason: prox.message,
        correlationId: genId('corr'),
        summary: `Handover blocked by BUYER_PIN 250m proximity check (${prox.distanceM}m).`,
        isOverride: false,
        timestamp: nowIso,
      });
      return {
        error: new DomainError(409, 'PROXIMITY_BLOCKED', prox.message),
      };
    }

    // Consume verifier & mark delivered atomically
    latestVerifier.consumedAt = nowIso;
    delivery.handoverVerifiedAt = nowIso;
    transitionDelivery(delivery, 'DELIVERED', actor.id, actor.role, nowIso, 'Verified recipient handover');
    // Note: proposed 15-min masking schedule pending Legal confirmation
    delivery.dropPurgeScheduledAt = new Date(
      nowMs + STATE_TRANSITION_RULES.proposedPurgeAfterDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const activeAssignment = db.assignments.find((a) => a.deliveryId === delivery.id && a.active);
    if (activeAssignment) {
      activeAssignment.active = false;
      activeAssignment.releasedAt = nowIso;
      activeAssignment.releaseReason = 'DELIVERED';
    }

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: 'VERIFIED_HANDOVER',
      objectKey: `demo-s3/${delivery.id}/handover_verified_gen${latestVerifier.generation}.json`,
      contentHashSha256: sha256Hex(`${delivery.id}:verified:${latestVerifier.generation}:${nowIso}`),
      mimeType: 'text/plain',
      sizeBytes: 256,
      actorId: actor.id,
      actorRole: actor.role,
      source: 'RIDER_PWA',
      notes: prox.message,
      proximityOutcome: prox.outcome,
      distanceFromDropM: prox.distanceM,
      reviewEligible: true,
      capturedAt: nowIso,
      retentionExpiresAt: delivery.dropPurgeScheduledAt,
    };
    db.evidence.unshift(evidence);

    // NEVER include plaintext code or verifier in outbound event!
    enqueueOutbox(
      db,
      delivery,
      'DELIVERY_DROPOFF_CONFIRMED_V1',
      {
        evidenceType: 'VERIFIED_HANDOVER',
        evidenceId: evidence.id,
        verifierGeneration: latestVerifier.generation,
        proximityOutcome: prox.outcome,
        distanceFromDropM: prox.distanceM,
      },
      nowIso
    );

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'HANDOVER_VERIFIED',
      targetType: 'HANDOVER',
      targetId: delivery.id,
      reason: 'Recipient 6-digit code matched verifier digest',
      correlationId: genId('corr'),
      summary: `Verified handover for ${delivery.id}; proximity=${prox.outcome}.`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { ok: { delivery, evidence, proximity: prox } };
  });

  if ('error' in txResult && txResult.error) throw txResult.error;
  return txResult.ok!;
}

export function recordReturnEvidenceAction(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  reason: string
) {
  const nowIso = new Date().toISOString();
  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    assertCanActAsAssignedDriver(actor, delivery);

    if (!reason || reason.trim().length < 5) {
      throw new DomainError(400, 'INVALID_REASON', 'Provide a return evidence reason.');
    }

    transitionDelivery(
      delivery,
      'RETURNED',
      actor.id,
      actor.role,
      nowIso,
      `Evidence only (pending ADR-011): ${reason.trim()}`
    );
    delivery.returnReason = reason.trim();

    const activeAssignment = db.assignments.find((a) => a.deliveryId === delivery.id && a.active);
    if (activeAssignment) {
      activeAssignment.active = false;
      activeAssignment.releasedAt = nowIso;
      activeAssignment.releaseReason = 'RETURNED_EVIDENCE';
    }

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: 'RETURN_PROOF',
      objectKey: `demo-s3/${delivery.id}/return_${Date.now()}.jpg`,
      contentHashSha256: sha256Hex(`${delivery.id}:return:${reason}:${nowIso}`),
      mimeType: 'image/jpeg',
      sizeBytes: 176400,
      actorId: actor.id,
      actorRole: actor.role,
      source: 'RIDER_PWA',
      notes: `${reason.trim()} (Evidence only — pending ADR-011)`,
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    db.evidence.unshift(evidence);

    enqueueOutbox(
      db,
      delivery,
      'DELIVERY_RETURNED_V1',
      { reason: reason.trim(), evidenceId: evidence.id, evidenceOnlyPendingAdr011: true },
      nowIso
    );

    db.quarantine.unshift({
      id: genId('qev'),
      eventId: db.outbox[0].eventId,
      source: 'POLICY_HOLD',
      deliveryId: delivery.id,
      reason: 'DELIVERY_RETURNED_V1 held as evidence only until Saa9vi ADR-011 defines return workflow.',
      payloadHashSha256: sha256Hex(`${delivery.id}:return-hold`),
      signatureResult: 'VALID',
      reviewStatus: 'OPEN',
      receivedAt: nowIso,
    });

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'RETURN_EVIDENCE_RECORDED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: reason.trim(),
      correlationId: genId('corr'),
      summary: `Physical return recorded as evidence only for ${delivery.id} (pending ADR-011).`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { delivery, evidence };
  });
}

export function resolveCancelRequestAction(
  store: LocalDurableStore,
  deliveryId: string,
  decision: 'ACKNOWLEDGE_CANCEL' | 'REFUSE_CANCEL',
  actor: PlatformUser,
  reason: string
) {
  const nowIso = new Date().toISOString();
  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const canAct =
      actor.role === 'SUPER_ADMIN' ||
      actor.role === 'REGIONAL_ADMIN' ||
      actor.role === 'ZONE_ADMIN' ||
      (actor.role === 'RIDER' && actor.driverId === delivery.assignedDriverId) ||
      (actor.role === 'PARTNER_ADMIN' && actor.partnerId === delivery.assignedPartnerId);
    if (!canAct) {
      throw new DomainError(403, 'CANCEL_ACK_DENIED', 'Not authorised to resolve this cancellation request.');
    }

    if (delivery.state !== 'CANCEL_REQUESTED') {
      throw new DomainError(409, 'NOT_CANCEL_REQUESTED', `Delivery state is ${delivery.state}, not CANCEL_REQUESTED.`);
    }

    if (decision === 'ACKNOWLEDGE_CANCEL') {
      transitionDelivery(delivery, 'CANCELLED', actor.id, actor.role, nowIso, `Acknowledged: ${reason}`);
      const activeAssignment = db.assignments.find((a) => a.deliveryId === delivery.id && a.active);
      if (activeAssignment) {
        activeAssignment.active = false;
        activeAssignment.releasedAt = nowIso;
        activeAssignment.releaseReason = 'CANCEL_ACKNOWLEDGED';
      }
      enqueueOutbox(db, delivery, 'DELIVERY_CANCELLED_V1', { reason, acknowledgedBy: actor.id }, nowIso);
    } else {
      transitionDelivery(delivery, 'ACCEPTED', actor.id, actor.role, nowIso, `Refused: ${reason}`);
      enqueueOutbox(
        db,
        delivery,
        'DELIVERY_CANCEL_REFUSED_V1',
        { reason, proposedEventPendingContractFreeze: true },
        nowIso
      );
    }

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: decision === 'ACKNOWLEDGE_CANCEL' ? 'CANCEL_ACKNOWLEDGED' : 'CANCEL_REFUSED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason,
      correlationId: genId('corr'),
      summary: `${decision} for ${delivery.id} (ADR-017 amendment remains pending).`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { delivery };
  });
}

export function applyAdminOverrideAction(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
) {
  assertCanOverride(actor);
  const parsed = AdminOverrideInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_OVERRIDE_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    let summary = '';
    if (input.action === 'FORCE_DROPOFF_OVERRIDE') {
      if (isTerminalState(delivery.state)) {
        throw new DomainError(409, 'ALREADY_TERMINAL', 'Cannot override a terminal delivery.');
      }
      if (delivery.state !== 'OUT_FOR_DELIVERY' && delivery.state !== 'ATTEMPT_FAILED') {
        throw new DomainError(409, 'INVALID_STATE', 'Dropoff override requires OUT_FOR_DELIVERY or ATTEMPT_FAILED.');
      }
      if (delivery.state === 'ATTEMPT_FAILED') {
        transitionDelivery(delivery, 'OUT_FOR_DELIVERY', actor.id, actor.role, nowIso, 'Admin override pre-step');
      }
      transitionDelivery(delivery, 'DELIVERED', actor.id, actor.role, nowIso, `ADMIN_OVERRIDE: ${input.reason}`);
      delivery.overrideApplied = true;
      delivery.handoverVerifiedAt = nowIso;

      const ev: DeliveryEvidence = {
        id: genId('ev'),
        deliveryId: delivery.id,
        type: 'ADMIN_OVERRIDE',
        objectKey: `demo-s3/${delivery.id}/admin_override_${Date.now()}.json`,
        contentHashSha256: sha256Hex(`${delivery.id}:override:${input.reason}:${nowIso}`),
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(input.reason, 'utf8'),
        actorId: actor.id,
        actorRole: actor.role,
        source: 'OPS_CONSOLE',
        notes: input.reason,
        reviewEligible: false, // NEVER review-eligible
        capturedAt: nowIso,
        retentionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      };
      db.evidence.unshift(ev);
      enqueueOutbox(
        db,
        delivery,
        'DELIVERY_DROPOFF_CONFIRMED_V1',
        { evidenceType: 'ADMIN_OVERRIDE', evidenceId: ev.id, reviewEligible: false },
        nowIso
      );
      summary = `Applied ADMIN_OVERRIDE dropoff on ${delivery.id}. Not review-eligible.`;
    } else if (input.action === 'REASSIGN_RIDER') {
      if (!input.targetDriverId) {
        throw new DomainError(400, 'MISSING_DRIVER', 'Select a target driver for reassignment.');
      }
      const targetDriver = db.drivers.find((d) => d.id === input.targetDriverId);
      if (!targetDriver || targetDriver.verificationState !== 'APPROVED') {
        throw new DomainError(422, 'DRIVER_NOT_ELIGIBLE', 'Target driver must be approved.');
      }
      const prev = db.assignments.find((a) => a.deliveryId === delivery.id && a.active);
      if (prev) {
        prev.active = false;
        prev.releasedAt = nowIso;
        prev.releaseReason = `ADMIN_REASSIGN: ${input.reason}`;
      }
      delivery.assignedDriverId = targetDriver.id;
      delivery.assignedPartnerId = targetDriver.partnerId;
      delivery.overrideApplied = true;
      delivery.updatedAt = nowIso;
      delivery.lifecycleCursor += 1;
      db.assignments.unshift({
        id: genId('asg'),
        deliveryId: delivery.id,
        driverId: targetDriver.id,
        partnerId: targetDriver.partnerId,
        assignedAt: nowIso,
        releasedAt: null,
        active: true,
      });
      summary = `Reassigned ${delivery.id} to ${targetDriver.code} via ADMIN_OVERRIDE.`;
    } else {
      delivery.overrideApplied = true;
      delivery.updatedAt = nowIso;
      summary = `Recorded ADMIN_OVERRIDE return evidence acknowledgement on ${delivery.id}.`;
    }

    const audit = appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: `ADMIN_OVERRIDE_${input.action}`,
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: input.reason,
      correlationId: genId('corr'),
      summary,
      isOverride: true,
      timestamp: nowIso,
    });

    return { delivery, audit };
  });
}

export function submitEvidenceMetadata(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = EvidenceSubmissionSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_EVIDENCE', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    if (actor.role === 'RIDER') {
      assertCanActAsAssignedDriver(actor, delivery);
    } else {
      assertCanViewDelivery(actor, delivery, db);
    }

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: input.type,
      objectKey: `demo-s3/${delivery.id}/${Date.now()}_${input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
      contentHashSha256: sha256Hex(`${delivery.id}:${input.fileName}:${input.contentSummary}:${nowIso}`),
      mimeType: input.mimeType,
      sizeBytes: Math.max(128, Buffer.byteLength(input.contentSummary, 'utf8')),
      actorId: actor.id,
      actorRole: actor.role,
      source: actor.role === 'RIDER' ? 'RIDER_PWA' : 'OPS_CONSOLE',
      notes: input.contentSummary,
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    db.evidence.unshift(evidence);
    return evidence;
  });
}

export function updateTrackingLocation(
  store: LocalDurableStore,
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = TrackingUpdateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_TRACKING', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;

  return store.runTransaction((db) => {
    const delivery = db.deliveries.find((d) => d.id === deliveryId);
    if (!delivery) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    assertCanActAsAssignedDriver(actor, delivery);

    // Reject stale out-of-order tracking samples; tracking never changes delivery state
    const latest = db.trackingSamples
      .filter((t) => t.deliveryId === delivery.id)
      .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))[0];

    if (latest && Date.parse(input.recordedAt) < Date.parse(latest.recordedAt)) {
      return { accepted: false, reason: 'STALE_SAMPLE_IGNORED' as const };
    }

    const sample = {
      id: genId('trk'),
      deliveryId: delivery.id,
      driverId: actor.driverId!,
      location: input.location as GeoPoint,
      recordedAt: input.recordedAt,
      source: 'RIDER_PWA' as const,
    };
    db.trackingSamples.unshift(sample);

    const existingPresence = store.getPresence(actor.driverId!);
    store.setPresence({
      driverId: actor.driverId!,
      availability: existingPresence?.availability ?? 'BUSY',
      lastHeartbeatAt: new Date().toISOString(),
      location: input.location,
      locationUpdatedAt: input.recordedAt,
      source: 'RIDER_PWA',
    });

    return { accepted: true, sample };
  });
}

// ============================================================
// Zone, Partner & Driver Administration
// ============================================================

export function createOperationalZone(store: LocalDurableStore, actor: PlatformUser, rawInput: unknown) {
  if (actor.role !== 'SUPER_ADMIN') {
    throw new DomainError(403, 'ZONE_CREATE_DENIED', 'Only Super Admin can create operational zones.');
  }
  const parsed = CreateZoneInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_ZONE', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    if (db.zones.some((z) => z.code === input.code)) {
      throw new DomainError(409, 'ZONE_CODE_EXISTS', `Zone code ${input.code} already exists.`);
    }
    const zone = {
      id: genId('zone'),
      code: input.code,
      regionId: input.regionId,
      name: input.name,
      pincodes: Array.from(new Set(input.pincodes)),
      enabled: true,
      localDistanceCapKm: input.localDistanceCapKm,
      maxDeliveryAttempts: input.maxDeliveryAttempts,
      maxPinAccuracyM: 100,
      center: { lat: 12.9716, lng: 77.5946 },
      radiusKm: input.localDistanceCapKm,
      activeCapacityLimit: input.activeCapacityLimit,
      saa9viDispatchZoneRef: input.saa9viDispatchZoneRef,
      updatedAt: nowIso,
    };
    db.zones.push(zone);
    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ZONE_CREATED',
      targetType: 'ZONE',
      targetId: zone.id,
      reason: 'Operational coverage onboarding',
      correlationId: genId('corr'),
      summary: `Created operational zone ${zone.code} (${zone.pincodes.join(', ')}).`,
      isOverride: false,
      timestamp: nowIso,
    });
    return zone;
  });
}

export function updateOperationalZone(
  store: LocalDurableStore,
  zoneId: string,
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = UpdateZoneInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_ZONE_UPDATE', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    assertCanManageZone(actor, zoneId, db);
    const zone = db.zones.find((z) => z.id === zoneId);
    if (!zone) throw new DomainError(404, 'ZONE_NOT_FOUND', 'Zone not found.');

    if (typeof input.enabled === 'boolean') zone.enabled = input.enabled;
    if (typeof input.activeCapacityLimit === 'number') zone.activeCapacityLimit = input.activeCapacityLimit;
    if (input.pincodes) zone.pincodes = Array.from(new Set(input.pincodes));
    if (typeof input.maxDeliveryAttempts === 'number') zone.maxDeliveryAttempts = input.maxDeliveryAttempts;
    zone.updatedAt = nowIso;

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ZONE_UPDATED',
      targetType: 'ZONE',
      targetId: zone.id,
      reason: input.reason,
      correlationId: genId('corr'),
      summary: `Updated ${zone.code}: enabled=${zone.enabled}, capacity=${zone.activeCapacityLimit}.`,
      isOverride: false,
      timestamp: nowIso,
    });
    return zone;
  });
}

export function changePartnerStatus(
  store: LocalDurableStore,
  partnerId: string,
  targetState: 'APPROVED' | 'SUSPENDED',
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = StatusChangeInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_REASON', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    const partner = db.partners.find((p) => p.id === partnerId);
    if (!partner) throw new DomainError(404, 'PARTNER_NOT_FOUND', 'Fleet partner not found.');
    assertCanApproveOrSuspendPartner(actor, partner, db);

    partner.verificationState = targetState;
    partner.statusReason = parsed.data.reason;
    partner.updatedAt = nowIso;
    if (targetState === 'APPROVED') {
      partner.approvedBy = actor.id;
      partner.approvedAt = nowIso;
    } else {
      partner.suspendedAt = nowIso;
    }

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: `PARTNER_${targetState}`,
      targetType: 'PARTNER',
      targetId: partner.id,
      reason: parsed.data.reason,
      correlationId: genId('corr'),
      summary: `Set partner ${partner.code} to ${targetState}. Historical deliveries preserved.`,
      isOverride: false,
      timestamp: nowIso,
    });
    return partner;
  });
}

export function changeDriverStatus(
  store: LocalDurableStore,
  driverId: string,
  targetState: 'APPROVED' | 'SUSPENDED',
  actor: PlatformUser,
  rawInput: unknown
) {
  const parsed = StatusChangeInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_REASON', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const nowIso = new Date().toISOString();

  return store.runTransaction((db) => {
    const driver = db.drivers.find((d) => d.id === driverId);
    if (!driver) throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');
    assertCanApproveOrSuspendDriver(actor, driver, db);

    driver.verificationState = targetState;
    driver.statusReason = parsed.data.reason;
    driver.updatedAt = nowIso;

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: `DRIVER_${targetState}`,
      targetType: 'DRIVER',
      targetId: driver.id,
      reason: parsed.data.reason,
      correlationId: genId('corr'),
      summary: `Set driver ${driver.code} to ${targetState}.`,
      isOverride: false,
      timestamp: nowIso,
    });
    return driver;
  });
}

export function resolveQuarantinedEvent(
  store: LocalDurableStore,
  quarantineId: string,
  status: 'ACKNOWLEDGED' | 'RESOLVED',
  actor: PlatformUser,
  note: string
) {
  if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'REGIONAL_ADMIN') {
    throw new DomainError(403, 'QUARANTINE_DENIED', 'Only Super Admin or Regional Admin can resolve quarantined events.');
  }
  const nowIso = new Date().toISOString();
  return store.runTransaction((db) => {
    const item = db.quarantine.find((q) => q.id === quarantineId);
    if (!item) throw new DomainError(404, 'QUARANTINE_NOT_FOUND', 'Quarantined event not found.');
    item.reviewStatus = status;
    item.resolutionNote = note;
    item.resolvedBy = actor.id;
    item.resolvedAt = nowIso;

    appendAudit(db, {
      actorId: actor.id,
      actorRole: actor.role,
      action: `QUARANTINE_${status}`,
      targetType: 'QUARANTINE',
      targetId: item.id,
      reason: note,
      correlationId: genId('corr'),
      summary: `Marked quarantined event ${item.id} as ${status}.`,
      isOverride: false,
      timestamp: nowIso,
    });
    return item;
  });
}
