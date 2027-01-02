import crypto from 'node:crypto';
import { and, count, desc, eq, lt, or, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  auditRecords,
  commandInbox,
  deliveries as deliveriesTable,
  deliveryAttempts,
  deliveryEvidence,
  driverOffers,
  handoverVerifiers,
  operationalZones,
  outboxEvents,
  seenSignatures,
} from './schema.ts';
import type {
  CanonicalEventEnvelope,
  CanonicalEventName,
  Delivery,
  DeliveryState,
} from '../../shared/types.ts';
import { canTransition, isTerminalState, STATE_TRANSITION_RULES } from '../../shared/stateMachine.ts';
import {
  CancelDeliveryCommandSchema,
  CreateDeliveryCommandSchema,
  SetHandoverVerifierCommandSchema,
} from '../../shared/schemas.ts';
import { DomainError } from '../../server/modules/auth/rbac.ts';
import { sha256Hex, verifySignedRequest, type SigningKeyEntry } from '../../server/modules/signing/hmac.ts';

type PgTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function mapDeliveryRow(r: typeof deliveriesTable.$inferSelect): Delivery {
  return {
    id: r.id,
    dispatchRequestId: r.dispatchRequestId,
    saa9viFulfillmentRef: r.saa9viFulfillmentRef,
    channelId: r.channelId,
    saa9viZoneId: r.saa9viZoneId,
    operationalZoneId: r.operationalZoneId,
    providerLane: (r.providerLane as Delivery['providerLane']) ?? null,
    state: r.state as DeliveryState,
    distanceKm: Number(r.distanceKm),
    pickup: r.pickupJson,
    drop: r.dropJson,
    dropMaskedAt: toIso(r.dropMaskedAt),
    dropPurgeScheduledAt: toIso(r.dropPurgeScheduledAt),
    acceptanceWindowExpiresAt: r.acceptanceWindowExpiresAt.toISOString(),
    constraintsNote: r.constraintsNote ?? undefined,
    assignedDriverId: r.assignedDriverId,
    assignedPartnerId: r.assignedPartnerId,
    currentVerifierGeneration: r.currentVerifierGeneration,
    physicalAttemptCount: r.physicalAttemptCount,
    maxDeliveryAttempts: r.maxDeliveryAttempts,
    wrongCodeAttemptCount: r.wrongCodeAttemptCount,
    handoverLockedUntil: toIso(r.handoverLockedUntil),
    handoverVerifiedAt: toIso(r.handoverVerifiedAt),
    lastProximityOutcome: (r.lastProximityOutcome as Delivery['lastProximityOutcome']) ?? null,
    failureReason: r.failureReason ?? undefined,
    cancelReason: r.cancelReason ?? undefined,
    returnReason: r.returnReason ?? undefined,
    overrideApplied: r.overrideApplied,
    lifecycleCursor: r.lifecycleCursor,
    stateHistory: r.stateHistoryJson ?? [],
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

function applyTransition(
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

async function insertAuditTx(
  tx: PgTx,
  params: {
    actorId: string;
    actorRole: string;
    action: string;
    targetType: 'DELIVERY' | 'COMMAND' | 'HANDOVER';
    targetId: string;
    reason: string;
    correlationId: string;
    summary: string;
    isOverride: boolean;
    timestamp: string;
  }
): Promise<void> {
  await tx.insert(auditRecords).values({
    id: genId('aud'),
    actorId: params.actorId,
    actorRole: params.actorRole,
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    reason: params.reason,
    correlationId: params.correlationId,
    summary: params.summary,
    isOverride: params.isOverride,
    timestamp: new Date(params.timestamp),
  });
}

async function insertOutboxTx(
  tx: PgTx,
  delivery: Delivery,
  event: CanonicalEventName,
  payload: Record<string, unknown>,
  nowIso: string
): Promise<void> {
  const eventId = crypto.randomUUID();
  const nowDate = new Date(nowIso);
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
  await tx.insert(outboxEvents).values({
    eventId,
    deliveryId: delivery.id,
    envelopeJson: envelope,
    status: 'PENDING',
    attempts: 0,
    maxAttempts: 5,
    nextRetryAt: nowDate,
    publishedAt: null,
    createdAt: nowDate,
  });
}

/**
 * Atomic, race-free HMAC-SHA256 verification and replay protection backed directly
 * by PostgreSQL `seen_signatures` primary key uniqueness (`ON CONFLICT DO NOTHING`).
 * Zero global locks and zero full-table reads.
 */
export async function pgVerifyAndRecordSignature(params: {
  keyIdHeader: string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  method: string;
  target: string;
  rawBody: string;
  nowMs?: number;
  keys?: SigningKeyEntry[];
}): Promise<void> {
  const check = verifySignedRequest({
    keyIdHeader: params.keyIdHeader,
    timestampHeader: params.timestampHeader,
    signatureHeader: params.signatureHeader,
    method: params.method,
    target: params.target,
    rawBody: params.rawBody,
    nowMs: params.nowMs,
    seenSignatures: {},
    keys: params.keys,
  });
  if (!check.valid || !check.replayKey) {
    throw new DomainError(
      401,
      check.reason ?? 'INVALID_SIGNATURE',
      `Service request signature rejected (${check.reason}). Live integration remains disabled.`
    );
  }

  const nowDate = new Date(params.nowMs ?? Date.now());
  const inserted = await db
    .insert(seenSignatures)
    .values({ replayKey: check.replayKey, recordedAt: nowDate })
    .onConflictDoNothing({ target: seenSignatures.replayKey })
    .returning({ replayKey: seenSignatures.replayKey });

  if (inserted.length === 0) {
    throw new DomainError(
      401,
      'REPLAY_DETECTED',
      'Service request signature rejected (REPLAY_DETECTED). Live integration remains disabled.'
    );
  }
}

/**
 * Prunes expired replay keys outside the timestamp skew window + 60s safety margin.
 */
export async function pgPruneExpiredSignatures(nowMs: number = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - (STATE_TRANSITION_RULES.timestampSkewLimitSeconds + 60) * 1000);
  const deleted = await db
    .delete(seenSignatures)
    .where(lt(seenSignatures.recordedAt, cutoff))
    .returning({ replayKey: seenSignatures.replayKey });
  return deleted.length;
}

/**
 * Targeted PostgreSQL transaction for signed `create` integration command.
 * Enforces idempotency via `uniq_command_op_key` + `dispatch_request_id`, detects payload
 * hash conflicts, and enforces 7 km + enabled zone defense-in-depth without global locks.
 */
export async function pgExecuteCreateCommand(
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
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);

  const txResult = await db.transaction(async (tx) => {
    const [existingCmd] = await tx
      .select()
      .from(commandInbox)
      .where(
        and(eq(commandInbox.operation, 'create'), eq(commandInbox.idempotencyKey, input.dispatchRequestId))
      )
      .limit(1);

    if (existingCmd) {
      if (existingCmd.requestHashSha256 !== requestHash) {
        await insertAuditTx(tx, {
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

      const [existingDelivery] = await tx
        .select()
        .from(deliveriesTable)
        .where(eq(deliveriesTable.dispatchRequestId, input.dispatchRequestId))
        .limit(1);

      if (existingDelivery) {
        const [existingZone] = await tx
          .select({ code: operationalZones.code })
          .from(operationalZones)
          .where(eq(operationalZones.id, existingDelivery.operationalZoneId))
          .limit(1);
        return {
          ok: {
            idempotentReplay: true,
            deliveryId: existingDelivery.id,
            dispatchRequestId: existingDelivery.dispatchRequestId,
            state: existingDelivery.state as DeliveryState,
            operationalZoneCode: existingZone?.code ?? existingDelivery.operationalZoneId,
            lifecycleCursor: existingDelivery.lifecycleCursor,
          },
        };
      }

      if (existingCmd.status === 'FAILED') {
        return {
          error: new DomainError(
            422,
            existingCmd.outcomeCode ?? 'COMMAND_FAILED',
            existingCmd.errorMessage ?? 'Previous create command failed validation.'
          ),
        };
      }
    }

    // Guard against late create replays after 30-day command_inbox retention purge:
    // deliveries.dispatch_request_id is permanently UNIQUE, so return 409 instead of a 500.
    if (!existingCmd) {
      const [permanentDelivery] = await tx
        .select({ id: deliveriesTable.id })
        .from(deliveriesTable)
        .where(eq(deliveriesTable.dispatchRequestId, input.dispatchRequestId))
        .limit(1);
      if (permanentDelivery) {
        await insertAuditTx(tx, {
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

    // Reserve command inbox row atomically to prevent concurrent duplicate creates
    const commandId = genId('cmd');
    const reserved = await tx
      .insert(commandInbox)
      .values({
        commandId,
        operation: 'create',
        idempotencyKey: input.dispatchRequestId,
        requestHashSha256: requestHash,
        signatureStatus,
        receivedAt: nowDate,
        processedAt: null,
        status: 'ACCEPTED',
        attempts: 1,
      })
      .onConflictDoNothing()
      .returning({ commandId: commandInbox.commandId });

    if (reserved.length === 0) {
      const [concurrentCmd] = await tx
        .select()
        .from(commandInbox)
        .where(
          and(eq(commandInbox.operation, 'create'), eq(commandInbox.idempotencyKey, input.dispatchRequestId))
        )
        .limit(1);
      if (concurrentCmd && concurrentCmd.requestHashSha256 !== requestHash) {
        return {
          error: new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'dispatchRequestId was already used with a different request payload.'
          ),
        };
      }
      const [concurrentDelivery] = await tx
        .select()
        .from(deliveriesTable)
        .where(eq(deliveriesTable.dispatchRequestId, input.dispatchRequestId))
        .limit(1);
      if (concurrentDelivery) {
        const [concurrentZone] = await tx
          .select({ code: operationalZones.code })
          .from(operationalZones)
          .where(eq(operationalZones.id, concurrentDelivery.operationalZoneId))
          .limit(1);
        return {
          ok: {
            idempotentReplay: true,
            deliveryId: concurrentDelivery.id,
            dispatchRequestId: concurrentDelivery.dispatchRequestId,
            state: concurrentDelivery.state as DeliveryState,
            operationalZoneCode: concurrentZone?.code ?? concurrentDelivery.operationalZoneId,
            lifecycleCursor: concurrentDelivery.lifecycleCursor,
          },
        };
      }
      return {
        error: new DomainError(409, 'COMMAND_IN_FLIGHT', 'A create command for this dispatchRequestId is already in progress.'),
      };
    }

    // Operational coverage validation (defense-in-depth, NOT commercial DispatchZoneConfig)
    const [zone] = await tx
      .select()
      .from(operationalZones)
      .where(and(eq(operationalZones.enabled, true), sql`${input.pincode} = ANY(${operationalZones.pincodes})`))
      .limit(1);

    if (!zone) {
      await tx
        .update(commandInbox)
        .set({
          status: 'FAILED',
          outcomeCode: 'OUT_OF_RANGE',
          errorMessage: `No enabled operational zone covers pincode ${input.pincode}.`,
          processedAt: nowDate,
        })
        .where(eq(commandInbox.commandId, commandId));
      return {
        error: new DomainError(422, 'OUT_OF_RANGE', `No enabled operational zone covers pincode ${input.pincode}.`),
      };
    }

    const cap = Math.min(Number(zone.localDistanceCapKm), STATE_TRANSITION_RULES.maxLocalDistanceKm);
    if (input.distanceKm > cap) {
      await tx
        .update(commandInbox)
        .set({
          status: 'FAILED',
          outcomeCode: 'OUT_OF_RANGE',
          errorMessage: `Distance ${input.distanceKm} km exceeds local ${STATE_TRANSITION_RULES.maxLocalDistanceKm} km cap.`,
          processedAt: nowDate,
        })
        .where(eq(commandInbox.commandId, commandId));
      return {
        error: new DomainError(
          422,
          'OUT_OF_RANGE',
          `Distance ${input.distanceKm} km exceeds configured ${STATE_TRANSITION_RULES.maxLocalDistanceKm} km local delivery cap.`
        ),
      };
    }

    // Legacy column fallback kept non-null until an authorized admin applies 0002_nullable_provider_lane.sql to live Cloud SQL (DEC-107).
    const internalProviderLane = 'LOCAL_FLEET_PARTNER';
    const effectiveMaxDeliveryAttempts =
      input.maxDeliveryAttempts !== undefined
        ? Math.min(input.maxDeliveryAttempts, zone.maxDeliveryAttempts)
        : zone.maxDeliveryAttempts;

    const deliveryId = genId('del');
    const history = [
      {
        from: null,
        to: 'QUEUED' as const,
        actorId: 'svc_saa9vi_shipping',
        actorRole: 'SERVICE',
        timestamp: nowIso,
      },
    ];

    try {
      await tx.insert(deliveriesTable).values({
        id: deliveryId,
        dispatchRequestId: input.dispatchRequestId,
        saa9viFulfillmentRef: input.saa9viFulfillmentRef,
        channelId: input.channelId,
        saa9viZoneId: input.saa9viZoneId,
        operationalZoneId: zone.id,
        providerLane: internalProviderLane,
        state: 'QUEUED',
        distanceKm: input.distanceKm.toFixed(2),
        pickupJson: input.pickup,
        dropJson: input.drop,
        dropMaskedAt: null,
        dropPurgeScheduledAt: null,
        acceptanceWindowExpiresAt: new Date(nowMs + input.acceptanceWindowMinutes * 60 * 1000),
        constraintsNote: input.constraintsNote ?? null,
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
        stateHistoryJson: history,
        createdAt: nowDate,
        updatedAt: nowDate,
      });
    } catch (err) {
      const pgCode =
        (err as { code?: string; cause?: { code?: string } })?.code ??
        (err as { cause?: { code?: string } })?.cause?.code;
      if (pgCode === '23505') {
        return {
          error: new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'dispatchRequestId already exists in permanent delivery records.'
          ),
        };
      }
      throw err;
    }

    await tx
      .update(commandInbox)
      .set({
        status: 'PROCESSED',
        deliveryId,
        outcomeCode: 'ACCEPTED',
        processedAt: nowDate,
      })
      .where(eq(commandInbox.commandId, commandId));

    await insertAuditTx(tx, {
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
        deliveryId,
        dispatchRequestId: input.dispatchRequestId,
        state: 'QUEUED' as DeliveryState,
        operationalZoneCode: zone.code,
        lifecycleCursor: 1,
      },
    };
  });

  if (txResult.error) throw txResult.error;
  return txResult.ok!;
}

/**
 * Targeted PostgreSQL transaction for signed `cancel` integration command.
 * Preserves acknowledgement-first policy pending ADR-017 amendment.
 */
export async function pgExecuteCancelCommand(
  rawInput: unknown,
  signatureStatus: 'VALID' | 'INVALID' | 'DEMO_UNSIGNED_INTERNAL',
  rawBodyForHash: string
) {
  const parsed = CancelDeliveryCommandSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_CANCEL_PAYLOAD', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const requestHash = sha256Hex(rawBodyForHash);
  const nowIso = new Date().toISOString();
  const nowDate = new Date(nowIso);

  const txResult = await db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.dispatchRequestId, input.dispatchRequestId))
      .for('update');
    if (!deliveryRow) {
      return {
        error: new DomainError(404, 'DELIVERY_NOT_FOUND', `No delivery found for ${input.dispatchRequestId}.`),
      };
    }

    const delivery = mapDeliveryRow(deliveryRow);
    const commandId = genId('cmd');
    const idempotencyKey = `cancel:${input.dispatchRequestId}`;

    const [existingCmd] = await tx
      .select()
      .from(commandInbox)
      .where(and(eq(commandInbox.operation, 'cancel'), eq(commandInbox.idempotencyKey, idempotencyKey)))
      .limit(1);

    if (existingCmd) {
      if (existingCmd.requestHashSha256 !== requestHash) {
        await insertAuditTx(tx, {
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

      await tx
        .update(commandInbox)
        .set({
          processedAt: nowDate,
          attempts: sql`${commandInbox.attempts} + 1`,
        })
        .where(eq(commandInbox.commandId, existingCmd.commandId));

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

    const insertCommand = async (outcomeCode: 'CANCELLED' | 'CANCEL_REQUESTED' | 'CANCEL_REFUSED') => {
      await tx.insert(commandInbox).values({
        commandId,
        operation: 'cancel',
        idempotencyKey,
        requestHashSha256: requestHash,
        signatureStatus,
        receivedAt: nowDate,
        processedAt: nowDate,
        status: 'PROCESSED',
        deliveryId: delivery.id,
        outcomeCode,
        attempts: 1,
      });
    };

    if (delivery.state === 'CANCELLED') {
      await insertCommand('CANCELLED');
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
      applyTransition(delivery, 'CANCELLED', 'svc_saa9vi_shipping', 'SERVICE', nowIso, input.reason);
      delivery.cancelReason = input.reason;

      await tx
        .update(deliveriesTable)
        .set({
          state: delivery.state,
          cancelReason: delivery.cancelReason,
          lifecycleCursor: delivery.lifecycleCursor,
          stateHistoryJson: delivery.stateHistory,
          updatedAt: nowDate,
        })
        .where(eq(deliveriesTable.id, delivery.id));

      await tx
        .update(driverOffers)
        .set({ outcome: 'SUPERSEDED', respondedAt: nowDate })
        .where(and(eq(driverOffers.deliveryId, delivery.id), eq(driverOffers.outcome, 'PENDING')));

      await insertOutboxTx(tx, delivery, 'DELIVERY_CANCELLED_V1', { reason: input.reason }, nowIso);
      await insertCommand('CANCELLED');
      await insertAuditTx(tx, {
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
        applyTransition(
          delivery,
          'CANCEL_REQUESTED',
          'svc_saa9vi_shipping',
          'SERVICE',
          nowIso,
          `Pending ADR-017 amendment: ${input.reason}`
        );
        delivery.cancelReason = input.reason;
        await tx
          .update(deliveriesTable)
          .set({
            state: delivery.state,
            cancelReason: delivery.cancelReason,
            lifecycleCursor: delivery.lifecycleCursor,
            stateHistoryJson: delivery.stateHistory,
            updatedAt: nowDate,
          })
          .where(eq(deliveriesTable.id, delivery.id));
      }
      await insertCommand('CANCEL_REQUESTED');
      await insertAuditTx(tx, {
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

    if (!isTerminalState(delivery.state)) {
      await insertOutboxTx(
        tx,
        delivery,
        'DELIVERY_CANCEL_REFUSED_V1',
        {
          reason: `Cannot cancel after state ${delivery.state}`,
          finalRefusal: true,
        },
        nowIso
      );
    }
    await insertCommand('CANCEL_REFUSED');
    await insertAuditTx(tx, {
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

  if (txResult.error) throw txResult.error;
  return txResult.ok!;
}

/**
 * Targeted PostgreSQL transaction for signed `setHandoverVerifier` integration command.
 * Enforces monotonic generation and NEVER resets wrong-code counters or handover lockouts.
 */
export async function pgExecuteSetHandoverVerifierCommand(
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
  const nowDate = new Date(nowIso);

  const txResult = await db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, input.deliveryId))
      .for('update');
    if (!deliveryRow) {
      return { error: new DomainError(404, 'DELIVERY_NOT_FOUND', `Delivery ${input.deliveryId} not found.`) };
    }

    const commandId = genId('cmd');
    const idempotencyKey = `${input.deliveryId}:gen:${input.verifierGeneration}`;

    const [existingCmd] = await tx
      .select()
      .from(commandInbox)
      .where(
        and(eq(commandInbox.operation, 'setHandoverVerifier'), eq(commandInbox.idempotencyKey, idempotencyKey))
      )
      .limit(1);

    if (existingCmd) {
      if (existingCmd.requestHashSha256 !== requestHash) {
        await insertAuditTx(tx, {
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

      await tx
        .update(commandInbox)
        .set({
          processedAt: nowDate,
          attempts: sql`${commandInbox.attempts} + 1`,
        })
        .where(eq(commandInbox.commandId, existingCmd.commandId));

      if (existingCmd.outcomeCode === 'VERIFIER_SET') {
        return {
          ok: {
            idempotentReplay: true,
            deliveryId: deliveryRow.id,
            acceptedGeneration: input.verifierGeneration,
            outcome: 'VERIFIER_SET' as const,
            wrongCodeAttemptCountPreserved: deliveryRow.wrongCodeAttemptCount,
          },
        };
      }

      return {
        error: new DomainError(
          409,
          'STALE_VERIFIER_GENERATION',
          `Verifier generation ${input.verifierGeneration} must be strictly greater than current generation ${deliveryRow.currentVerifierGeneration}.`
        ),
      };
    }

    if (input.verifierGeneration <= deliveryRow.currentVerifierGeneration) {
      await tx.insert(commandInbox).values({
        commandId,
        operation: 'setHandoverVerifier',
        idempotencyKey,
        requestHashSha256: requestHash,
        signatureStatus,
        receivedAt: nowDate,
        processedAt: nowDate,
        status: 'CONFLICT',
        deliveryId: deliveryRow.id,
        outcomeCode: 'STALE_VERIFIER_GENERATION',
        errorMessage: `Received generation ${input.verifierGeneration} <= current ${deliveryRow.currentVerifierGeneration}`,
        attempts: 1,
      });
      return {
        error: new DomainError(
          409,
          'STALE_VERIFIER_GENERATION',
          `Verifier generation ${input.verifierGeneration} must be strictly greater than current generation ${deliveryRow.currentVerifierGeneration}.`
        ),
      };
    }

    await tx.insert(handoverVerifiers).values({
      id: genId('ver'),
      deliveryId: deliveryRow.id,
      generation: input.verifierGeneration,
      saltHex: input.saltHex.toLowerCase(),
      verifierHex: input.verifierHex.toLowerCase(),
      algorithmLabel: input.algorithmLabel,
      expiresAt: new Date(input.expiresAt),
      consumedAt: null,
      createdAt: nowDate,
    });

    await tx
      .update(deliveriesTable)
      .set({ currentVerifierGeneration: input.verifierGeneration, updatedAt: nowDate })
      .where(eq(deliveriesTable.id, deliveryRow.id));

    await tx.insert(commandInbox).values({
      commandId,
      operation: 'setHandoverVerifier',
      idempotencyKey,
      requestHashSha256: requestHash,
      signatureStatus,
      receivedAt: nowDate,
      processedAt: nowDate,
      status: 'PROCESSED',
      deliveryId: deliveryRow.id,
      outcomeCode: 'VERIFIER_SET',
      attempts: 1,
    });

    await insertAuditTx(tx, {
      actorId: 'svc_saa9vi_shipping',
      actorRole: 'SERVICE',
      action: 'HANDOVER_VERIFIER_SET',
      targetType: 'HANDOVER',
      targetId: deliveryRow.id,
      reason: `Stored verifier generation ${input.verifierGeneration} (wrong-code counter preserved at ${deliveryRow.wrongCodeAttemptCount}).`,
      correlationId: input.correlationId ?? commandId,
      summary: `Accepted verifier generation ${input.verifierGeneration} for ${deliveryRow.id}.`,
      isOverride: false,
      timestamp: nowIso,
    });

    return {
      ok: {
        idempotentReplay: false,
        deliveryId: deliveryRow.id,
        acceptedGeneration: input.verifierGeneration,
        outcome: 'VERIFIER_SET' as const,
        wrongCodeAttemptCountPreserved: deliveryRow.wrongCodeAttemptCount,
      },
    };
  });

  if (txResult.error) throw txResult.error;
  return txResult.ok!;
}

/**
 * Targeted PostgreSQL read for signed `read` integration endpoint.
 * Deliberately excludes buyer phone/address dump, plaintext code, and verifier digest.
 */
export async function pgExecuteReadCommand(deliveryIdOrDispatchId: string) {
  const [deliveryRow] = await db
    .select()
    .from(deliveriesTable)
    .where(
      or(
        eq(deliveriesTable.id, deliveryIdOrDispatchId),
        eq(deliveriesTable.dispatchRequestId, deliveryIdOrDispatchId)
      )
    )
    .limit(1);

  if (!deliveryRow) {
    throw new DomainError(404, 'DELIVERY_NOT_FOUND', `No delivery found for ${deliveryIdOrDispatchId}.`);
  }

  const [attemptStats] = await db
    .select({ cnt: count() })
    .from(deliveryAttempts)
    .where(eq(deliveryAttempts.deliveryId, deliveryRow.id));

  const evidenceRows = await db
    .select({
      id: deliveryEvidence.id,
      type: deliveryEvidence.type,
      contentHashSha256: deliveryEvidence.contentHashSha256,
      proximityOutcome: deliveryEvidence.proximityOutcome,
      reviewEligible: deliveryEvidence.reviewEligible,
      capturedAt: deliveryEvidence.capturedAt,
    })
    .from(deliveryEvidence)
    .where(eq(deliveryEvidence.deliveryId, deliveryRow.id))
    .orderBy(desc(deliveryEvidence.capturedAt));

  return {
    deliveryId: deliveryRow.id,
    dispatchRequestId: deliveryRow.dispatchRequestId,
    channelId: deliveryRow.channelId,
    state: deliveryRow.state as DeliveryState,
    lifecycleCursor: deliveryRow.lifecycleCursor,
    physicalAttemptCount: deliveryRow.physicalAttemptCount,
    wrongCodeAttemptCount: deliveryRow.wrongCodeAttemptCount,
    handoverVerifiedAt: toIso(deliveryRow.handoverVerifiedAt),
    lastProximityOutcome: deliveryRow.lastProximityOutcome,
    overrideApplied: deliveryRow.overrideApplied,
    attemptsCount: Number(attemptStats?.cnt ?? 0),
    verificationEvidence: evidenceRows.map((e) => ({
      id: e.id,
      type: e.type,
      contentHashSha256: e.contentHashSha256,
      proximityOutcome: e.proximityOutcome ?? undefined,
      reviewEligible: e.reviewEligible,
      capturedAt: e.capturedAt.toISOString(),
    })),
    updatedAt: deliveryRow.updatedAt.toISOString(),
  };
}
