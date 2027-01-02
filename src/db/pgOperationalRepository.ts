import crypto from 'node:crypto';
import { and, desc, eq, gte, isNotNull, ne, notInArray } from 'drizzle-orm';
import { db } from './index.ts';
import {
  assignments,
  auditRecords,
  deliveries as deliveriesTable,
  deliveryAttempts,
  deliveryEvidence,
  driverOffers,
  drivers,
  fleetPartners,
  handoverVerifiers,
  operationalZones,
  outboxEvents,
  platformSettingsTable,
  quarantinedEvents,
  trackingSamples,
} from './schema.ts';
import { getEphemeralPresence, setEphemeralPresence } from './pgRepository.ts';
import {
  computeOfferExpiryMs,
  DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS,
  DEFAULT_SUPERVISED_OFFER_TIMEOUT_MS,
  rankAndSelectEligibleDrivers,
  startOfUtcDay,
  type DispatchMode,
  type PresenceStore,
} from '../../server/modules/dispatch/policy.ts';
import type {
  Assignment,
  AuditRecord,
  CanonicalEventEnvelope,
  CanonicalEventName,
  Delivery,
  DeliveryAttempt,
  DeliveryEvidence,
  DeliveryState,
  DriverOffer,
  GeoPoint,
  HandoverVerifierRecord,
  PlatformSettings,
  PlatformUser,
  ScopedDeliveryDTO,
  TrackingSample,
} from '../../shared/types.ts';
import { canTransition, isTerminalState, STATE_TRANSITION_RULES } from '../../shared/stateMachine.ts';
import {
  AdminOverrideInputSchema,
  EvidenceSubmissionSchema,
  FailedAttemptInputSchema,
  HandoverVerifyInputSchema,
  TrackingUpdateSchema,
} from '../../shared/schemas.ts';
import {
  assertCanActAsAssignedDriver,
  assertCanOverride,
  DomainError,
  toScopedDeliveryDTO,
} from '../../server/modules/auth/rbac.ts';
import {
  computeHandoverVerifierDigest,
  evaluateHandoverProximity,
  verifyCodeConstantTime,
} from '../../server/modules/handover/verifier.ts';
import { sha256Hex } from '../../server/modules/signing/hmac.ts';

type PgTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function mapDeliveryRow(r: typeof import('./schema.ts').deliveries.$inferSelect): Delivery {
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

function mapOfferRow(r: typeof driverOffers.$inferSelect): DriverOffer {
  return {
    id: r.id,
    deliveryId: r.deliveryId,
    driverId: r.driverId,
    zoneId: r.zoneId,
    offeredAt: r.offeredAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    respondedAt: toIso(r.respondedAt),
    outcome: r.outcome as DriverOffer['outcome'],
    declineReason: r.declineReason ?? undefined,
  };
}

function mapVerifierRow(r: typeof handoverVerifiers.$inferSelect): HandoverVerifierRecord {
  return {
    id: r.id,
    deliveryId: r.deliveryId,
    generation: r.generation,
    saltHex: r.saltHex,
    verifierHex: r.verifierHex,
    algorithmLabel: r.algorithmLabel as HandoverVerifierRecord['algorithmLabel'],
    expiresAt: r.expiresAt.toISOString(),
    consumedAt: toIso(r.consumedAt),
    createdAt: r.createdAt.toISOString(),
  };
}

function mapAuditRow(r: typeof auditRecords.$inferSelect): AuditRecord {
  return {
    id: r.id,
    actorId: r.actorId,
    actorRole: r.actorRole as AuditRecord['actorRole'],
    action: r.action,
    targetType: r.targetType as AuditRecord['targetType'],
    targetId: r.targetId,
    reason: r.reason,
    correlationId: r.correlationId,
    summary: r.summary,
    isOverride: r.isOverride,
    timestamp: r.timestamp.toISOString(),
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
  params: Omit<AuditRecord, 'id' | 'timestamp'> & { timestamp?: string }
): Promise<AuditRecord> {
  const timestamp = params.timestamp ?? new Date().toISOString();
  const id = genId('aud');
  const [inserted] = await tx
    .insert(auditRecords)
    .values({
      id,
      actorId: params.actorId,
      actorRole: params.actorRole,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      reason: params.reason,
      correlationId: params.correlationId,
      summary: params.summary,
      isOverride: params.isOverride,
      timestamp: new Date(timestamp),
    })
    .returning();
  return mapAuditRow(inserted);
}

async function insertOutboxTx(
  tx: PgTx,
  delivery: Delivery,
  event: CanonicalEventName,
  payload: Record<string, unknown>,
  nowIso: string
): Promise<string> {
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
  return eventId;
}

async function insertEvidenceTx(tx: PgTx, evidence: DeliveryEvidence): Promise<void> {
  await tx.insert(deliveryEvidence).values({
    id: evidence.id,
    deliveryId: evidence.deliveryId,
    type: evidence.type,
    objectKey: evidence.objectKey,
    contentHashSha256: evidence.contentHashSha256,
    mimeType: evidence.mimeType,
    sizeBytes: evidence.sizeBytes,
    actorId: evidence.actorId,
    actorRole: evidence.actorRole,
    source: evidence.source,
    notes: evidence.notes ?? null,
    proximityOutcome: evidence.proximityOutcome ?? null,
    distanceFromDropM: evidence.distanceFromDropM ?? null,
    reviewEligible: evidence.reviewEligible,
    capturedAt: new Date(evidence.capturedAt),
    retentionExpiresAt: new Date(evidence.retentionExpiresAt),
  });
}

async function releaseActiveAssignmentTx(
  tx: PgTx,
  deliveryId: string,
  nowIso: string,
  releaseReason: string
): Promise<void> {
  await tx
    .update(assignments)
    .set({
      active: false,
      releasedAt: new Date(nowIso),
      releaseReason,
    })
    .where(and(eq(assignments.deliveryId, deliveryId), eq(assignments.active, true)));
}

async function canAdminAccessZone(user: PlatformUser, zoneId: string): Promise<boolean> {
  if (user.role === 'SUPER_ADMIN') return true;
  if (user.role === 'ZONE_ADMIN') return user.assignedZoneIds.includes(zoneId);
  if (user.role === 'REGIONAL_ADMIN') {
    if (user.assignedZoneIds.includes(zoneId)) return true;
    const [zone] = await db
      .select({ regionId: operationalZones.regionId })
      .from(operationalZones)
      .where(eq(operationalZones.id, zoneId))
      .limit(1);
    return Boolean(zone && user.assignedRegionIds.includes(zone.regionId));
  }
  return false;
}

async function assertViewerCanViewDeliveryTargeted(user: PlatformUser, delivery: Delivery): Promise<void> {
  if (user.role === 'SUPER_ADMIN') return;
  if (user.role === 'REGIONAL_ADMIN' || user.role === 'ZONE_ADMIN') {
    const ok = await canAdminAccessZone(user, delivery.operationalZoneId);
    if (!ok) {
      throw new DomainError(403, 'DELIVERY_ACCESS_DENIED', 'You do not have permission to view this delivery.');
    }
    return;
  }
  if (user.role === 'PARTNER_ADMIN') {
    if (user.partnerId !== null && delivery.assignedPartnerId === user.partnerId) return;
    throw new DomainError(403, 'DELIVERY_ACCESS_DENIED', 'You do not have permission to view this delivery.');
  }
  if (user.role === 'RIDER') {
    if (user.driverId && delivery.assignedDriverId === user.driverId) return;
    throw new DomainError(403, 'DELIVERY_ACCESS_DENIED', 'You do not have permission to view this delivery.');
  }
  throw new DomainError(403, 'DELIVERY_ACCESS_DENIED', 'You do not have permission to view this delivery.');
}

/**
 * Targeted single-row read of platform security settings for requireAuth
 * (avoids loading all 22 tables on every authenticated HTTP request).
 */
export async function pgGetGlobalSettings(): Promise<PlatformSettings | null> {
  const [row] = await db
    .select({ settingsJson: platformSettingsTable.settingsJson })
    .from(platformSettingsTable)
    .where(eq(platformSettingsTable.id, 'global'))
    .limit(1);
  return row?.settingsJson ?? null;
}

/**
 * Targeted single-delivery read with scoped RBAC and verifier status.
 */
export async function pgGetDeliveryById(deliveryId: string, viewer: PlatformUser): Promise<ScopedDeliveryDTO> {
  const [row] = await db
    .select()
    .from(deliveriesTable)
    .where(eq(deliveriesTable.id, deliveryId))
    .limit(1);
  if (!row) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

  const delivery = mapDeliveryRow(row);
  await assertViewerCanViewDeliveryTargeted(viewer, delivery);

  const verifierRows = await db
    .select()
    .from(handoverVerifiers)
    .where(eq(handoverVerifiers.deliveryId, delivery.id))
    .orderBy(desc(handoverVerifiers.generation))
    .limit(1);

  return toScopedDeliveryDTO(delivery, viewer, verifierRows.map(mapVerifierRow));
}

/**
 * Targeted presence access check without loading the full database.
 */
export async function pgUpdateDriverPresence(
  targetDriverId: string,
  availability: 'OFFLINE' | 'AVAILABLE' | 'BUSY',
  actor: PlatformUser
) {
  const [driver] = await db
    .select()
    .from(drivers)
    .where(eq(drivers.id, targetDriverId))
    .limit(1);
  if (!driver) throw new DomainError(404, 'DRIVER_NOT_FOUND', 'Driver not found.');

  if (actor.role === 'RIDER' && actor.driverId !== driver.id) {
    throw new DomainError(403, 'PRESENCE_DENIED', 'Riders can only update their own availability.');
  }
  if (actor.role === 'PARTNER_ADMIN' && driver.partnerId !== actor.partnerId) {
    throw new DomainError(403, 'PRESENCE_DENIED', 'Partner admins can only update their own drivers.');
  }
  if (actor.role === 'ZONE_ADMIN') {
    const allowed = driver.zoneIds.some((zId) => actor.assignedZoneIds.includes(zId));
    if (!allowed) {
      throw new DomainError(403, 'DRIVER_ACCESS_DENIED', 'You do not have permission to access this driver record.');
    }
  }

  const prev = getEphemeralPresence(driver.id);
  const nowIso = new Date().toISOString();
  const nextPresence = {
    driverId: driver.id,
    availability,
    lastHeartbeatAt: nowIso,
    location: prev?.location ?? { lat: 12.9716, lng: 77.619, accuracyM: 18 },
    locationUpdatedAt: prev?.locationUpdatedAt ?? nowIso,
    source: actor.role === 'RIDER' ? ('RIDER_PWA' as const) : ('DEMO_SIMULATOR' as const),
  };
  setEphemeralPresence(nextPresence);
  return nextPresence;
}

/**
 * Targeted row-level transaction for rider offer acceptance/decline.
 * Uses consistent lock ordering (delivery row FOR UPDATE -> offer row FOR UPDATE)
 * to eliminate AB/BA deadlocks while guaranteeing ONLY ONE rider wins acceptance.
 */
export async function pgRespondToOffer(
  offerId: string,
  decision: 'ACCEPT' | 'DECLINE',
  actor: PlatformUser,
  declineReason?: string
): Promise<{ offer: DriverOffer; delivery: Delivery }> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);

  const [offerRef] = await db
    .select({ id: driverOffers.id, deliveryId: driverOffers.deliveryId })
    .from(driverOffers)
    .where(eq(driverOffers.id, offerId))
    .limit(1);
  if (!offerRef) throw new DomainError(404, 'OFFER_NOT_FOUND', 'Offer not found.');

  const txResult = await db.transaction(async (tx): Promise<{ error?: DomainError; ok?: { offer: DriverOffer; delivery: Delivery } }> => {
    // Lock order: 1) delivery row, 2) offer row (prevents deadlocks across competing offers)
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, offerRef.deliveryId))
      .for('update');
    if (!deliveryRow) return { error: new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.') };

    const [offerRow] = await tx
      .select()
      .from(driverOffers)
      .where(eq(driverOffers.id, offerId))
      .for('update');
    if (!offerRow) return { error: new DomainError(404, 'OFFER_NOT_FOUND', 'Offer not found.') };

    const offer = mapOfferRow(offerRow);
    const delivery = mapDeliveryRow(deliveryRow);

    if (actor.role !== 'RIDER' || actor.driverId !== offer.driverId) {
      return {
        error: new DomainError(403, 'OFFER_OWNERSHIP_DENIED', 'You can only respond to your own delivery offers.'),
      };
    }

    if (offer.outcome !== 'PENDING') {
      return { error: new DomainError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.outcome}.`) };
    }

    if (Date.parse(offer.expiresAt) <= nowMs) {
      await tx
        .update(driverOffers)
        .set({ outcome: 'EXPIRED', respondedAt: nowDate })
        .where(eq(driverOffers.id, offer.id));
      return { error: new DomainError(409, 'OFFER_EXPIRED', 'This offer has expired.') };
    }

    const [driverRow] = await tx
      .select()
      .from(drivers)
      .where(eq(drivers.id, offer.driverId))
      .limit(1);
    if (!driverRow || driverRow.verificationState !== 'APPROVED') {
      return { error: new DomainError(403, 'DRIVER_NOT_ELIGIBLE', 'Only approved drivers can accept offers.') };
    }

    if (decision === 'DECLINE') {
      const reason = declineReason ?? 'Rider declined';
      await tx
        .update(driverOffers)
        .set({ outcome: 'DECLINED', respondedAt: nowDate, declineReason: reason })
        .where(eq(driverOffers.id, offer.id));
      offer.outcome = 'DECLINED';
      offer.respondedAt = nowIso;
      offer.declineReason = reason;

      await insertAuditTx(tx, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'OFFER_DECLINED',
        targetType: 'OFFER',
        targetId: offer.id,
        reason,
        correlationId: genId('corr'),
        summary: `Driver ${driverRow.code} declined offer for ${delivery.id}.`,
        isOverride: false,
        timestamp: nowIso,
      });
      return { ok: { offer, delivery } };
    }

    // Concurrency-safe check protected by delivery row FOR UPDATE lock
    if (delivery.state !== 'ASSIGNING' || delivery.assignedDriverId !== null) {
      await tx
        .update(driverOffers)
        .set({ outcome: 'SUPERSEDED', respondedAt: nowDate })
        .where(eq(driverOffers.id, offer.id));
      return {
        error: new DomainError(409, 'ALREADY_ASSIGNED', 'Another rider has already accepted this delivery.'),
      };
    }

    await tx
      .update(driverOffers)
      .set({ outcome: 'ACCEPTED', respondedAt: nowDate })
      .where(eq(driverOffers.id, offer.id));
    await tx
      .update(driverOffers)
      .set({ outcome: 'SUPERSEDED', respondedAt: nowDate })
      .where(
        and(
          eq(driverOffers.deliveryId, delivery.id),
          ne(driverOffers.id, offer.id),
          eq(driverOffers.outcome, 'PENDING')
        )
      );

    offer.outcome = 'ACCEPTED';
    offer.respondedAt = nowIso;

    delivery.assignedDriverId = driverRow.id;
    delivery.assignedPartnerId = driverRow.partnerId;
    applyTransition(delivery, 'ACCEPTED', actor.id, actor.role, nowIso, 'Rider accepted offer');

    await tx
      .update(deliveriesTable)
      .set({
        assignedDriverId: delivery.assignedDriverId,
        assignedPartnerId: delivery.assignedPartnerId,
        state: delivery.state,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

    const assignment: Assignment = {
      id: genId('asg'),
      deliveryId: delivery.id,
      driverId: driverRow.id,
      partnerId: driverRow.partnerId,
      assignedAt: nowIso,
      releasedAt: null,
      active: true,
    };
    await tx.insert(assignments).values({
      id: assignment.id,
      deliveryId: assignment.deliveryId,
      driverId: assignment.driverId,
      partnerId: assignment.partnerId,
      assignedAt: nowDate,
      releasedAt: null,
      releaseReason: null,
      active: true,
    });

    await insertOutboxTx(
      tx,
      delivery,
      'DELIVERY_ASSIGNED_V1',
      { driverId: driverRow.id, driverCode: driverRow.code, partnerId: driverRow.partnerId },
      nowIso
    );

    await insertAuditTx(tx, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'OFFER_ACCEPTED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: 'Rider accepted delivery offer',
      correlationId: genId('corr'),
      summary: `Assigned ${delivery.id} to ${driverRow.code}.`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { ok: { offer, delivery } };
  });

  if (txResult.error) throw txResult.error;
  return txResult.ok!;
}

export interface PgDispatchOfferOptions {
  mode?: DispatchMode;
  maxOffersPerWave?: number;
  offerTimeoutMs?: number;
  requireKnownPresence?: boolean;
  excludeBusy?: boolean;
  presenceStore?: Pick<PresenceStore, 'get'>;
  nowMs?: number;
}

/**
 * In-transaction offer wave selector shared by manual ops dispatch and
 * automated Postgres worker dispatch / reassignment (PR 5 / Section D).
 * Caller must already hold `FOR UPDATE` on the delivery row.
 */
export async function pgDispatchWaveForDeliveryTx(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  delivery: Delivery,
  actor: { id: string; role: string },
  options?: PgDispatchOfferOptions
): Promise<{ delivery: Delivery; offersCreated: number; failed: boolean; escalated: boolean }> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);
  const mode = options?.mode ?? 'SUPERVISED';
  const defaultTimeout = mode === 'AUTOMATED' ? DEFAULT_AUTOMATED_OFFER_TIMEOUT_MS : DEFAULT_SUPERVISED_OFFER_TIMEOUT_MS;

  const candidateDriverRows = await tx
    .select()
    .from(drivers)
    .where(eq(drivers.verificationState, 'APPROVED'));

  const partnerRows = await tx
    .select({
      id: fleetPartners.id,
      verificationState: fleetPartners.verificationState,
      zoneIds: fleetPartners.zoneIds,
      dailyCapacity: fleetPartners.dailyCapacity,
    })
    .from(fleetPartners);

  const dayStart = startOfUtcDay(nowMs);
  const assignedTodayRows = await tx
    .select({ assignedPartnerId: deliveriesTable.assignedPartnerId })
    .from(deliveriesTable)
    .where(
      and(
        isNotNull(deliveriesTable.assignedPartnerId),
        notInArray(deliveriesTable.state, ['FAILED', 'CANCELLED']),
        gte(deliveriesTable.createdAt, dayStart)
      )
    );
  const partnerDailyAssignedCount = new Map<string, number>();
  for (const row of assignedTodayRows) {
    if (!row.assignedPartnerId) continue;
    partnerDailyAssignedCount.set(
      row.assignedPartnerId,
      (partnerDailyAssignedCount.get(row.assignedPartnerId) ?? 0) + 1
    );
  }

  const priorOfferRows = await tx
    .select({ driverId: driverOffers.driverId })
    .from(driverOffers)
    .where(eq(driverOffers.deliveryId, delivery.id));
  const excludedDriverIds = new Set(priorOfferRows.map((r) => r.driverId));

  const getPresence = (driverId: string) =>
    options?.presenceStore ? options.presenceStore.get(driverId) : getEphemeralPresence(driverId);

  const selection = rankAndSelectEligibleDrivers(
    {
      delivery,
      drivers: candidateDriverRows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        phoneMasked: r.phoneMasked,
        vehicleLabel: r.vehicleLabel,
        partnerId: r.partnerId,
        zoneIds: r.zoneIds ?? [],
        verificationState: r.verificationState as Delivery['state'] extends never ? never : 'APPROVED',
        documents: r.documentsJson ?? [],
        statusReason: r.statusReason ?? undefined,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
      partners: partnerRows.map((p) => ({
        id: p.id,
        verificationState: p.verificationState as 'PENDING_REVIEW' | 'APPROVED' | 'SUSPENDED' | 'REJECTED',
        zoneIds: p.zoneIds ?? [],
        dailyCapacity: p.dailyCapacity,
      })),
      partnerDailyAssignedCount,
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
      applyTransition(delivery, 'ASSIGNING', actor.id, actor.role, nowIso, 'Dispatch check started');
    }
    applyTransition(delivery, 'FAILED', actor.id, actor.role, nowIso, 'NO_ELIGIBLE_RIDER');
    delivery.failureReason = 'NO_ELIGIBLE_RIDER';
    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        failureReason: delivery.failureReason,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));
    await insertOutboxTx(tx, delivery, 'DELIVERY_FAILED_V1', { failureReason: 'NO_ELIGIBLE_RIDER' }, nowIso);
    await insertAuditTx(tx, {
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
    return { delivery, offersCreated: 0, failed: true, escalated: true };
  }

  if (delivery.state === 'QUEUED') {
    applyTransition(
      delivery,
      'ASSIGNING',
      actor.id,
      actor.role,
      nowIso,
      mode === 'AUTOMATED' ? 'Auto-dispatching offer wave to ranked rider(s)' : 'Dispatching offers to eligible riders'
    );
    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));
  }

  const expiresAt = new Date(
    computeOfferExpiryMs(nowMs, delivery.acceptanceWindowExpiresAt, options?.offerTimeoutMs ?? defaultTimeout)
  );
  let created = 0;
  for (const candidate of selection.selected) {
    await tx.insert(driverOffers).values({
      id: genId('off'),
      deliveryId: delivery.id,
      driverId: candidate.driver.id,
      zoneId: delivery.operationalZoneId,
      offeredAt: nowDate,
      expiresAt,
      respondedAt: null,
      outcome: 'PENDING',
      declineReason: null,
    });
    created += 1;
  }

  await insertAuditTx(tx, {
    actorId: actor.id,
    actorRole: actor.role,
    action: mode === 'AUTOMATED' ? 'OFFERS_AUTO_DISPATCHED' : 'OFFERS_DISPATCHED',
    targetType: 'OFFER',
    targetId: delivery.id,
    reason: `Sent ${created} ranked offer(s) (mode=${mode})`,
    correlationId: genId('corr'),
    summary: `Created ${created} offer(s) for ${delivery.id} (${mode}).`,
    isOverride: false,
    timestamp: nowIso,
  });

  return { delivery, offersCreated: created, failed: false, escalated: false };
}

/**
 * Targeted row-level transaction for dispatching offers to eligible riders.
 */
export async function pgDispatchOffersForDelivery(
  deliveryId: string,
  actor: PlatformUser,
  options?: PgDispatchOfferOptions
): Promise<{ delivery: Delivery; offersCreated: number; failed: boolean }> {
  if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'REGIONAL_ADMIN' && actor.role !== 'ZONE_ADMIN') {
    throw new DomainError(403, 'DISPATCH_DENIED', 'Only operations administrators can trigger dispatch offers.');
  }

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    if (actor.role !== 'SUPER_ADMIN') {
      const hasAccess =
        actor.assignedZoneIds.includes(delivery.operationalZoneId) ||
        (actor.role === 'REGIONAL_ADMIN' &&
          (await tx
            .select({ regionId: operationalZones.regionId })
            .from(operationalZones)
            .where(eq(operationalZones.id, delivery.operationalZoneId))
            .limit(1)
            .then((rows) => Boolean(rows[0] && actor.assignedRegionIds.includes(rows[0].regionId)))));
      if (!hasAccess) {
        throw new DomainError(403, 'DELIVERY_ACCESS_DENIED', 'You do not have permission to view this delivery.');
      }
    }

    if (delivery.state !== 'QUEUED' && delivery.state !== 'ASSIGNING') {
      throw new DomainError(409, 'INVALID_STATE', `Cannot dispatch offers when delivery is ${delivery.state}.`);
    }

    const res = await pgDispatchWaveForDeliveryTx(tx, delivery, { id: actor.id, role: actor.role }, options);
    return { delivery: res.delivery, offersCreated: res.offersCreated, failed: res.failed };
  });
}

/**
 * Targeted row-level transaction for pickup confirmation.
 */
export async function pgConfirmPickup(
  deliveryId: string,
  actor: PlatformUser,
  note?: string
): Promise<{ delivery: Delivery; evidence: DeliveryEvidence }> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    assertCanActAsAssignedDriver(actor, delivery);

    applyTransition(delivery, 'PICKED_UP', actor.id, actor.role, nowIso, note ?? 'Pickup confirmed at seller hub');
    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: 'PICKUP_PHOTO',
      objectKey: `demo-s3/${delivery.id}/pickup_${nowMs}.jpg`,
      contentHashSha256: sha256Hex(`${delivery.id}:pickup:${nowIso}`),
      mimeType: 'image/jpeg',
      sizeBytes: 142800,
      actorId: actor.id,
      actorRole: actor.role,
      source: 'RIDER_PWA',
      notes: note ?? 'Pickup confirmed (demo metadata only).',
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    await insertEvidenceTx(tx, evidence);

    await insertOutboxTx(
      tx,
      delivery,
      'DELIVERY_PICKUP_CONFIRMED_V1',
      { driverId: actor.driverId, evidenceId: evidence.id },
      nowIso
    );

    await insertAuditTx(tx, {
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

/**
 * Targeted row-level transaction for marking a delivery OUT_FOR_DELIVERY.
 */
export async function pgMarkOutForDelivery(
  deliveryId: string,
  actor: PlatformUser
): Promise<{ delivery: Delivery }> {
  const nowIso = new Date().toISOString();
  const nowDate = new Date(nowIso);

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    assertCanActAsAssignedDriver(actor, delivery);

    applyTransition(delivery, 'OUT_FOR_DELIVERY', actor.id, actor.role, nowIso, 'Rider en route to recipient');
    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

    await insertOutboxTx(
      tx,
      delivery,
      'DELIVERY_OUT_FOR_DELIVERY_V1',
      { driverId: actor.driverId, optionalEvent: true },
      nowIso
    );

    return { delivery };
  });
}

/**
 * Targeted row-level transaction for recording a physical failed delivery attempt.
 */
export async function pgRecordFailedAttempt(
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
): Promise<{ delivery: Delivery; attempt: DeliveryAttempt; evidence: DeliveryEvidence }> {
  const parsed = FailedAttemptInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_ATTEMPT_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    assertCanActAsAssignedDriver(actor, delivery);

    applyTransition(delivery, 'ATTEMPT_FAILED', actor.id, actor.role, nowIso, input.reasonCode);
    delivery.physicalAttemptCount += 1;

    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        physicalAttemptCount: delivery.physicalAttemptCount,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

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
      retentionExpiresAt: new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    await insertEvidenceTx(tx, evidence);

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
    await tx.insert(deliveryAttempts).values({
      id: attempt.id,
      deliveryId: attempt.deliveryId,
      attemptNumber: attempt.attemptNumber,
      driverId: attempt.driverId,
      outcome: attempt.outcome,
      reasonCode: attempt.reasonCode,
      notes: attempt.notes,
      timestamp: nowDate,
      evidenceId: attempt.evidenceId,
    });

    await insertOutboxTx(
      tx,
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

    await insertAuditTx(tx, {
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

/**
 * Targeted row-level transaction for handover verification.
 * Persists wrong-code attempts and lockouts atomically even when throwing DomainError.
 */
export async function pgVerifyHandover(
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
  const nowDate = new Date(nowMs);

  const txResult = await db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) return { error: new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.') };

    const delivery = mapDeliveryRow(deliveryRow);
    try {
      assertCanActAsAssignedDriver(actor, delivery);
    } catch (err) {
      return { error: err as DomainError };
    }

    if (delivery.state !== 'OUT_FOR_DELIVERY') {
      return {
        error: new DomainError(
          409,
          'INVALID_STATE',
          `Handover verification requires OUT_FOR_DELIVERY state (current: ${delivery.state}).`
        ),
      };
    }

    if (delivery.handoverLockedUntil && Date.parse(delivery.handoverLockedUntil) > nowMs) {
      const remainingMin = Math.ceil((Date.parse(delivery.handoverLockedUntil) - nowMs) / 60000);
      return {
        error: new DomainError(
          423,
          'HANDOVER_LOCKED',
          `Handover locked due to 5 wrong code attempts. Retry in ${remainingMin} min.`
        ),
      };
    }

    const [verifierRow] = await tx
      .select()
      .from(handoverVerifiers)
      .where(eq(handoverVerifiers.deliveryId, delivery.id))
      .orderBy(desc(handoverVerifiers.generation))
      .limit(1)
      .for('update');

    if (!verifierRow) {
      return {
        error: new DomainError(
          409,
          'VERIFIER_PENDING',
          'Handover verifier has not yet arrived from Saa9vi Shipping. This does not count as a wrong attempt.'
        ),
      };
    }

    const latestVerifier = mapVerifierRow(verifierRow);
    if (latestVerifier.consumedAt) {
      return {
        error: new DomainError(409, 'VERIFIER_CONSUMED', 'This handover verifier has already been used.'),
      };
    }
    if (Date.parse(latestVerifier.expiresAt) <= nowMs) {
      return {
        error: new DomainError(
          409,
          'VERIFIER_EXPIRED',
          'Handover verifier has expired. Request a resend via Saa9vi.'
        ),
      };
    }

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
      return {
        error: new DomainError(
          409,
          'VERIFIER_ALGORITHM_UNSUPPORTED',
          'Stored handover verifier version is not active. Request a new code via Saa9vi.'
        ),
      };
    }

    if (!codeMatches) {
      delivery.wrongCodeAttemptCount += 1;
      delivery.updatedAt = nowIso;
      if (delivery.wrongCodeAttemptCount >= STATE_TRANSITION_RULES.wrongCodeLockThreshold) {
        delivery.handoverLockedUntil = new Date(
          nowMs + STATE_TRANSITION_RULES.wrongCodeLockDurationMs
        ).toISOString();
      }
      await tx
        .update(deliveriesTable)
        .set({
          wrongCodeAttemptCount: delivery.wrongCodeAttemptCount,
          handoverLockedUntil: delivery.handoverLockedUntil ? new Date(delivery.handoverLockedUntil) : null,
          updatedAt: nowDate,
        })
        .where(eq(deliveriesTable.id, delivery.id));

      await insertAuditTx(tx, {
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

    const [zoneRow] = await tx
      .select({ maxPinAccuracyM: operationalZones.maxPinAccuracyM })
      .from(operationalZones)
      .where(eq(operationalZones.id, delivery.operationalZoneId))
      .limit(1);

    const prox = evaluateHandoverProximity({
      dropLocation: delivery.drop.location,
      coordSource: delivery.drop.coordSource,
      riderLocation: input.riderLocation,
      maxPinAccuracyM: zoneRow?.maxPinAccuracyM,
    });
    delivery.lastProximityOutcome = prox.outcome;

    if (prox.blocked) {
      await tx
        .update(deliveriesTable)
        .set({ lastProximityOutcome: prox.outcome, updatedAt: nowDate })
        .where(eq(deliveriesTable.id, delivery.id));

      await insertAuditTx(tx, {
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
      return { error: new DomainError(409, 'PROXIMITY_BLOCKED', prox.message) };
    }

    // Consume verifier & mark delivered atomically
    await tx
      .update(handoverVerifiers)
      .set({ consumedAt: nowDate })
      .where(eq(handoverVerifiers.id, latestVerifier.id));

    delivery.handoverVerifiedAt = nowIso;
    applyTransition(delivery, 'DELIVERED', actor.id, actor.role, nowIso, 'Verified recipient handover');
    delivery.dropPurgeScheduledAt = new Date(
      nowMs + STATE_TRANSITION_RULES.proposedPurgeAfterDays * 24 * 60 * 60 * 1000
    ).toISOString();

    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        handoverVerifiedAt: nowDate,
        lastProximityOutcome: delivery.lastProximityOutcome,
        dropPurgeScheduledAt: new Date(delivery.dropPurgeScheduledAt),
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

    await releaseActiveAssignmentTx(tx, delivery.id, nowIso, 'DELIVERED');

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
    await insertEvidenceTx(tx, evidence);

    // NEVER include plaintext code or verifier in outbound event!
    await insertOutboxTx(
      tx,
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

    await insertAuditTx(tx, {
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

  if (txResult.error) throw txResult.error;
  return txResult.ok!;
}

/**
 * Targeted row-level transaction for recording return evidence (held pending ADR-011).
 */
export async function pgRecordReturnEvidence(
  deliveryId: string,
  actor: PlatformUser,
  reason: string
): Promise<{ delivery: Delivery; evidence: DeliveryEvidence }> {
  if (!reason || reason.trim().length < 5) {
    throw new DomainError(400, 'INVALID_REASON', 'Provide a return evidence reason.');
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);
  const { deliveries: deliveriesTable } = await import('./schema.ts');

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    assertCanActAsAssignedDriver(actor, delivery);

    const trimmed = reason.trim();
    applyTransition(delivery, 'RETURNED', actor.id, actor.role, nowIso, `Evidence only (pending ADR-011): ${trimmed}`);
    delivery.returnReason = trimmed;

    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        returnReason: delivery.returnReason,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

    await releaseActiveAssignmentTx(tx, delivery.id, nowIso, 'RETURNED_EVIDENCE');

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: 'RETURN_PROOF',
      objectKey: `demo-s3/${delivery.id}/return_${nowMs}.jpg`,
      contentHashSha256: sha256Hex(`${delivery.id}:return:${reason}:${nowIso}`),
      mimeType: 'image/jpeg',
      sizeBytes: 176400,
      actorId: actor.id,
      actorRole: actor.role,
      source: 'RIDER_PWA',
      notes: `${trimmed} (Evidence only — pending ADR-011)`,
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    await insertEvidenceTx(tx, evidence);

    const outboxEventId = await insertOutboxTx(
      tx,
      delivery,
      'DELIVERY_RETURNED_V1',
      { reason: trimmed, evidenceId: evidence.id, evidenceOnlyPendingAdr011: true },
      nowIso
    );

    await tx.insert(quarantinedEvents).values({
      id: genId('qev'),
      eventId: outboxEventId,
      source: 'POLICY_HOLD',
      deliveryId: delivery.id,
      reason: 'DELIVERY_RETURNED_V1 held as evidence only until Saa9vi ADR-011 defines return workflow.',
      payloadHashSha256: sha256Hex(`${delivery.id}:return-hold`),
      signatureResult: 'VALID',
      reviewStatus: 'OPEN',
      receivedAt: nowDate,
    });

    await insertAuditTx(tx, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'RETURN_EVIDENCE_RECORDED',
      targetType: 'DELIVERY',
      targetId: delivery.id,
      reason: trimmed,
      correlationId: genId('corr'),
      summary: `Physical return recorded as evidence only for ${delivery.id} (pending ADR-011).`,
      isOverride: false,
      timestamp: nowIso,
    });

    return { delivery, evidence };
  });
}

/**
 * Targeted row-level transaction for resolving CANCEL_REQUESTED deliveries.
 */
export async function pgResolveCancelRequest(
  deliveryId: string,
  decision: 'ACKNOWLEDGE_CANCEL' | 'REFUSE_CANCEL',
  actor: PlatformUser,
  reason: string
): Promise<{ delivery: Delivery }> {
  const nowIso = new Date().toISOString();
  const nowDate = new Date(nowIso);
  const { deliveries: deliveriesTable } = await import('./schema.ts');

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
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
      applyTransition(delivery, 'CANCELLED', actor.id, actor.role, nowIso, `Acknowledged: ${reason}`);
      await releaseActiveAssignmentTx(tx, delivery.id, nowIso, 'CANCEL_ACKNOWLEDGED');
      await insertOutboxTx(tx, delivery, 'DELIVERY_CANCELLED_V1', { reason, acknowledgedBy: actor.id }, nowIso);
    } else {
      applyTransition(delivery, 'ACCEPTED', actor.id, actor.role, nowIso, `Refused: ${reason}`);
      await insertOutboxTx(
        tx,
        delivery,
        'DELIVERY_CANCEL_REFUSED_V1',
        { reason, proposedEventPendingContractFreeze: true },
        nowIso
      );
    }

    await tx
      .update(deliveriesTable)
      .set({
        state: delivery.state,
        lifecycleCursor: delivery.lifecycleCursor,
        stateHistoryJson: delivery.stateHistory,
        updatedAt: nowDate,
      })
      .where(eq(deliveriesTable.id, delivery.id));

    await insertAuditTx(tx, {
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

/**
 * Targeted row-level transaction for audited Super Admin operational overrides.
 */
export async function pgApplyAdminOverride(
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
): Promise<{ delivery: Delivery; audit: AuditRecord }> {
  assertCanOverride(actor);
  const parsed = AdminOverrideInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_OVERRIDE_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);
  const { deliveries: deliveriesTable } = await import('./schema.ts');

  const settings = await pgGetGlobalSettings();
  if (settings?.features.adminOverrideEnabled === false) {
    throw new DomainError(403, 'FEATURE_DISABLED', 'Admin override is disabled by Platform Settings.');
  }
  const minLen = settings?.security.requireOverrideReasonMinChars ?? 8;
  if (input.reason.trim().length < minLen) {
    throw new DomainError(
      400,
      'OVERRIDE_REASON_TOO_SHORT',
      `Override reason must be at least ${minLen} characters per current security policy.`
    );
  }

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('update');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    let summary = '';

    if (input.action === 'FORCE_DROPOFF_OVERRIDE') {
      if (isTerminalState(delivery.state)) {
        throw new DomainError(409, 'ALREADY_TERMINAL', 'Cannot override a terminal delivery.');
      }
      if (delivery.state !== 'OUT_FOR_DELIVERY' && delivery.state !== 'ATTEMPT_FAILED') {
        throw new DomainError(409, 'INVALID_STATE', 'Dropoff override requires OUT_FOR_DELIVERY or ATTEMPT_FAILED.');
      }
      if (delivery.state === 'ATTEMPT_FAILED') {
        applyTransition(delivery, 'OUT_FOR_DELIVERY', actor.id, actor.role, nowIso, 'Admin override pre-step');
      }
      applyTransition(delivery, 'DELIVERED', actor.id, actor.role, nowIso, `ADMIN_OVERRIDE: ${input.reason}`);
      delivery.overrideApplied = true;
      delivery.handoverVerifiedAt = nowIso;

      await tx
        .update(deliveriesTable)
        .set({
          state: delivery.state,
          overrideApplied: true,
          handoverVerifiedAt: nowDate,
          lifecycleCursor: delivery.lifecycleCursor,
          stateHistoryJson: delivery.stateHistory,
          updatedAt: nowDate,
        })
        .where(eq(deliveriesTable.id, delivery.id));

      const ev: DeliveryEvidence = {
        id: genId('ev'),
        deliveryId: delivery.id,
        type: 'ADMIN_OVERRIDE',
        objectKey: `demo-s3/${delivery.id}/admin_override_${nowMs}.json`,
        contentHashSha256: sha256Hex(`${delivery.id}:override:${input.reason}:${nowIso}`),
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(input.reason, 'utf8'),
        actorId: actor.id,
        actorRole: actor.role,
        source: 'OPS_CONSOLE',
        notes: input.reason,
        reviewEligible: false,
        capturedAt: nowIso,
        retentionExpiresAt: new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString(),
      };
      await insertEvidenceTx(tx, ev);
      await insertOutboxTx(
        tx,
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
      const [targetDriver] = await tx
        .select()
        .from(drivers)
        .where(eq(drivers.id, input.targetDriverId))
        .limit(1);
      if (!targetDriver || targetDriver.verificationState !== 'APPROVED') {
        throw new DomainError(422, 'DRIVER_NOT_ELIGIBLE', 'Target driver must be approved.');
      }
      await releaseActiveAssignmentTx(tx, delivery.id, nowIso, `ADMIN_REASSIGN: ${input.reason}`);

      delivery.assignedDriverId = targetDriver.id;
      delivery.assignedPartnerId = targetDriver.partnerId;
      delivery.overrideApplied = true;
      delivery.updatedAt = nowIso;
      delivery.lifecycleCursor += 1;

      await tx
        .update(deliveriesTable)
        .set({
          assignedDriverId: targetDriver.id,
          assignedPartnerId: targetDriver.partnerId,
          overrideApplied: true,
          lifecycleCursor: delivery.lifecycleCursor,
          updatedAt: nowDate,
        })
        .where(eq(deliveriesTable.id, delivery.id));

      await tx.insert(assignments).values({
        id: genId('asg'),
        deliveryId: delivery.id,
        driverId: targetDriver.id,
        partnerId: targetDriver.partnerId,
        assignedAt: nowDate,
        releasedAt: null,
        releaseReason: null,
        active: true,
      });
      summary = `Reassigned ${delivery.id} to ${targetDriver.code} via ADMIN_OVERRIDE.`;
    } else {
      delivery.overrideApplied = true;
      delivery.updatedAt = nowIso;
      await tx
        .update(deliveriesTable)
        .set({ overrideApplied: true, updatedAt: nowDate })
        .where(eq(deliveriesTable.id, delivery.id));
      summary = `Recorded ADMIN_OVERRIDE return evidence acknowledgement on ${delivery.id}.`;
    }

    const audit = await insertAuditTx(tx, {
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

/**
 * Targeted row-level evidence metadata submission (checks MIME allowlist from platform_settings).
 */
export async function pgSubmitEvidenceMetadata(
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
): Promise<DeliveryEvidence> {
  const parsed = EvidenceSubmissionSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_EVIDENCE', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { deliveries: deliveriesTable } = await import('./schema.ts');

  const settings = await pgGetGlobalSettings();
  const allowedMimes = settings?.evidencePrivacy.allowedMimeTypes;
  if (allowedMimes && input.mimeType && !allowedMimes.includes(input.mimeType)) {
    throw new DomainError(
      400,
      'EVIDENCE_MIME_BLOCKED',
      `Evidence MIME type ${String(input.mimeType)} is blocked by Evidence & Privacy settings.`
    );
  }

  return db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select()
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .limit(1);
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');

    const delivery = mapDeliveryRow(deliveryRow);
    if (actor.role === 'RIDER') {
      assertCanActAsAssignedDriver(actor, delivery);
    } else {
      await assertViewerCanViewDeliveryTargeted(actor, delivery);
    }

    const evidence: DeliveryEvidence = {
      id: genId('ev'),
      deliveryId: delivery.id,
      type: input.type,
      objectKey: `demo-s3/${delivery.id}/${nowMs}_${input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
      contentHashSha256: sha256Hex(`${delivery.id}:${input.fileName}:${input.contentSummary}:${nowIso}`),
      mimeType: input.mimeType,
      sizeBytes: Math.max(128, Buffer.byteLength(input.contentSummary, 'utf8')),
      actorId: actor.id,
      actorRole: actor.role,
      source: actor.role === 'RIDER' ? 'RIDER_PWA' : 'OPS_CONSOLE',
      notes: input.contentSummary,
      reviewEligible: false,
      capturedAt: nowIso,
      retentionExpiresAt: new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    await insertEvidenceTx(tx, evidence);
    return evidence;
  });
}

/**
 * Targeted tracking location append — zero global lock, zero delivery state mutation.
 * Rejects stale out-of-order samples using a single indexed lookup per delivery.
 */
export async function pgUpdateTrackingLocation(
  deliveryId: string,
  actor: PlatformUser,
  rawInput: unknown
): Promise<{ accepted: false; reason: 'STALE_SAMPLE_IGNORED' } | { accepted: true; sample: TrackingSample }> {
  const parsed = TrackingUpdateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_TRACKING', parsed.error.issues.map((i) => i.message).join('; '));
  }
  const input = parsed.data;
  const { deliveries: deliveriesTable } = await import('./schema.ts');

  const result = await db.transaction(async (tx) => {
    const [deliveryRow] = await tx
      .select({
        id: deliveriesTable.id,
        assignedDriverId: deliveriesTable.assignedDriverId,
      })
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .for('share');
    if (!deliveryRow) throw new DomainError(404, 'DELIVERY_NOT_FOUND', 'Delivery not found.');
    if (actor.role !== 'RIDER' || !actor.driverId || deliveryRow.assignedDriverId !== actor.driverId) {
      throw new DomainError(403, 'RIDER_OWNERSHIP_DENIED', 'Only the assigned rider can perform this delivery action.');
    }

    const [latest] = await tx
      .select({ recordedAt: trackingSamples.recordedAt })
      .from(trackingSamples)
      .where(eq(trackingSamples.deliveryId, deliveryRow.id))
      .orderBy(desc(trackingSamples.recordedAt))
      .limit(1);

    if (latest && Date.parse(input.recordedAt) < latest.recordedAt.getTime()) {
      return { accepted: false as const, reason: 'STALE_SAMPLE_IGNORED' as const };
    }

    const sample: TrackingSample = {
      id: genId('trk'),
      deliveryId: deliveryRow.id,
      driverId: actor.driverId,
      location: input.location as GeoPoint,
      recordedAt: input.recordedAt,
      source: 'RIDER_PWA',
    };
    await tx.insert(trackingSamples).values({
      id: sample.id,
      deliveryId: sample.deliveryId,
      driverId: sample.driverId,
      locationJson: sample.location,
      recordedAt: new Date(sample.recordedAt),
      source: sample.source,
    });

    return { accepted: true as const, sample };
  });

  if (result.accepted) {
    const existingPresence = getEphemeralPresence(actor.driverId!);
    setEphemeralPresence({
      driverId: actor.driverId!,
      availability: existingPresence?.availability ?? 'BUSY',
      lastHeartbeatAt: new Date().toISOString(),
      location: input.location,
      locationUpdatedAt: input.recordedAt,
      source: 'RIDER_PWA',
    });
  }

  return result;
}
