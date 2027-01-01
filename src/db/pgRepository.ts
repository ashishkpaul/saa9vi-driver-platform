import { desc, inArray, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  assignments,
  auditRecords,
  backupRecords,
  commandInbox,
  deliveries,
  deliveryAttempts,
  deliveryEvidence,
  driverOffers,
  drivers,
  fakeShippingInbox,
  fleetPartners,
  handoverVerifiers,
  operationalZones,
  outboxEvents,
  platformSettingsTable,
  platformUsers,
  quarantinedEvents,
  reconciliationRuns,
  regions,
  seenSignatures,
  settingsRevisions,
  trackingSamples,
} from './schema.ts';
import type {
  Assignment,
  AuditRecord,
  BackupSnapshotRecord,
  CommandInboxEntry,
  Delivery,
  DeliveryAttempt,
  DeliveryEvidence,
  DemoDatabase,
  Driver,
  DriverOffer,
  DriverPresence,
  FakeShippingRecord,
  FleetPartner,
  HandoverVerifierRecord,
  OperationalZone,
  OutboxEventRecord,
  PlatformRole,
  PlatformSettings,
  PlatformUser,
  QuarantinedEvent,
  ReconciliationRun,
  Region,
  SettingsRevision,
  SettingsSectionKey,
  TrackingSample,
} from '../../shared/types.ts';
import { createDefaultPlatformSettings } from '../../server/store/seed.ts';
import type { LocalDurableStore } from '../../server/store/db.ts';

type PgExecutor = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db;

// Transaction-scoped advisory lock key dedicated to Saa9vi Driver Platform state mutations.
const WORKSPACE_TX_LOCK_ID = 79030660n;

function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function jsonEq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Loads the complete normalized operational dataset from PostgreSQL inside the given executor/transaction.
 */
export async function loadDatabaseFromPg(executor: PgExecutor = db, isTransactionClient = false): Promise<DemoDatabase> {
  const queries = [
    () => executor.select().from(regions),
    () => executor.select().from(operationalZones),
    () => executor.select().from(fleetPartners),
    () => executor.select().from(drivers),
    () => executor.select().from(platformUsers),
    () => executor.select().from(deliveries).orderBy(desc(deliveries.createdAt)),
    () => executor.select().from(driverOffers).orderBy(desc(driverOffers.offeredAt)),
    () => executor.select().from(assignments).orderBy(desc(assignments.assignedAt)),
    () => executor.select().from(deliveryAttempts).orderBy(desc(deliveryAttempts.timestamp)),
    () => executor.select().from(deliveryEvidence).orderBy(desc(deliveryEvidence.capturedAt)),
    () => executor.select().from(handoverVerifiers).orderBy(desc(handoverVerifiers.generation)),
    () => executor.select().from(trackingSamples).orderBy(desc(trackingSamples.recordedAt)),
    () => executor.select().from(commandInbox).orderBy(desc(commandInbox.receivedAt)),
    () => executor.select().from(outboxEvents).orderBy(desc(outboxEvents.createdAt)),
    () => executor.select().from(quarantinedEvents).orderBy(desc(quarantinedEvents.receivedAt)),
    () => executor.select().from(auditRecords).orderBy(desc(auditRecords.timestamp)),
    () => executor.select().from(reconciliationRuns).orderBy(desc(reconciliationRuns.ranAt)),
    () => executor.select().from(fakeShippingInbox).orderBy(desc(fakeShippingInbox.updatedAt)),
    () => executor.select().from(seenSignatures),
    () => executor.select().from(platformSettingsTable),
    () => executor.select().from(settingsRevisions).orderBy(desc(settingsRevisions.version)),
    () => executor.select().from(backupRecords).orderBy(desc(backupRecords.createdAt)),
  ] as const;

  let results: unknown[];
  if (isTransactionClient) {
    results = [];
    for (const q of queries) {
      results.push(await q());
    }
  } else {
    results = await Promise.all(queries.map((q) => q()));
  }

  const [
    regionRows,
    zoneRows,
    partnerRows,
    driverRows,
    userRows,
    deliveryRows,
    offerRows,
    assignmentRows,
    attemptRows,
    evidenceRows,
    verifierRows,
    trackingRows,
    commandRows,
    outboxRows,
    quarantineRows,
    auditRows,
    reconRows,
    fakeRows,
    sigRows,
    settingsRows,
    settingsRevRows,
    backupRows,
  ] = results as [
    Array<typeof regions.$inferSelect>,
    Array<typeof operationalZones.$inferSelect>,
    Array<typeof fleetPartners.$inferSelect>,
    Array<typeof drivers.$inferSelect>,
    Array<typeof platformUsers.$inferSelect>,
    Array<typeof deliveries.$inferSelect>,
    Array<typeof driverOffers.$inferSelect>,
    Array<typeof assignments.$inferSelect>,
    Array<typeof deliveryAttempts.$inferSelect>,
    Array<typeof deliveryEvidence.$inferSelect>,
    Array<typeof handoverVerifiers.$inferSelect>,
    Array<typeof trackingSamples.$inferSelect>,
    Array<typeof commandInbox.$inferSelect>,
    Array<typeof outboxEvents.$inferSelect>,
    Array<typeof quarantinedEvents.$inferSelect>,
    Array<typeof auditRecords.$inferSelect>,
    Array<typeof reconciliationRuns.$inferSelect>,
    Array<typeof fakeShippingInbox.$inferSelect>,
    Array<typeof seenSignatures.$inferSelect>,
    Array<typeof platformSettingsTable.$inferSelect>,
    Array<typeof settingsRevisions.$inferSelect>,
    Array<typeof backupRecords.$inferSelect>,
  ];

  const activeSettings: PlatformSettings =
    settingsRows.find((r) => r.id === 'global')?.settingsJson ?? createDefaultPlatformSettings();

  const seenMap: Record<string, string> = {};
  for (const row of sigRows) {
    seenMap[row.replayKey] = row.recordedAt.toISOString();
  }

  return {
    regions: regionRows.map(
      (r): Region => ({
        id: r.id,
        code: r.code,
        name: r.name,
        description: r.description ?? undefined,
        active: r.active,
        updatedAt: r.updatedAt.toISOString(),
      })
    ),
    zones: zoneRows.map(
      (z): OperationalZone => ({
        id: z.id,
        code: z.code,
        regionId: z.regionId,
        name: z.name,
        description: z.description ?? undefined,
        pincodes: z.pincodes ?? [],
        enabled: z.enabled,
        localDistanceCapKm: Number(z.localDistanceCapKm),
        maxDeliveryAttempts: z.maxDeliveryAttempts,
        maxPinAccuracyM: z.maxPinAccuracyM,
        center: { lat: z.centerLat, lng: z.centerLng },
        radiusKm: Number(z.radiusKm),
        activeCapacityLimit: z.activeCapacityLimit,
        workingDays: z.workingDays ?? [1, 2, 3, 4, 5, 6],
        workingHoursStart: z.workingHoursStart,
        workingHoursEnd: z.workingHoursEnd,
        blackoutDates: z.blackoutDates ?? [],
        assignedManagerIds: z.assignedManagerIds ?? [],
        saa9viDispatchZoneRef: z.saa9viDispatchZoneRef,
        updatedAt: z.updatedAt.toISOString(),
      })
    ),
    partners: partnerRows.map(
      (p): FleetPartner => ({
        id: p.id,
        code: p.code,
        displayName: p.displayName,
        legalName: p.legalName,
        verificationState: p.verificationState as FleetPartner['verificationState'],
        zoneIds: p.zoneIds ?? [],
        dailyCapacity: p.dailyCapacity,
        contactRef: p.contactRef,
        complianceRef: p.complianceRef,
        applicationNotes: p.applicationNotes ?? undefined,
        internalNotes: p.internalNotes ?? undefined,
        documents: p.documentsJson ?? [],
        statusReason: p.statusReason ?? undefined,
        approvedBy: p.approvedBy ?? undefined,
        approvedAt: toIso(p.approvedAt) ?? undefined,
        suspendedAt: toIso(p.suspendedAt) ?? undefined,
        createdAt: p.createdAt.toISOString(),
        updatedAt: p.updatedAt.toISOString(),
      })
    ),
    drivers: driverRows.map(
      (d): Driver => ({
        id: d.id,
        code: d.code,
        name: d.name,
        phoneMasked: d.phoneMasked,
        vehicleLabel: d.vehicleLabel,
        partnerId: d.partnerId,
        zoneIds: d.zoneIds ?? [],
        verificationState: d.verificationState as Driver['verificationState'],
        documents: d.documentsJson ?? [],
        statusReason: d.statusReason ?? undefined,
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
      })
    ),
    users: userRows.map(
      (u): PlatformUser => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role as PlatformRole,
        active: u.active,
        assignedRegionIds: u.assignedRegionIds ?? [],
        assignedZoneIds: u.assignedZoneIds ?? [],
        partnerId: u.partnerId,
        driverId: u.driverId,
        canOverride: u.canOverride,
        lastLoginAt: toIso(u.lastLoginAt),
        invitedBy: u.invitedBy,
        statusReason: u.statusReason ?? undefined,
        createdAt: u.createdAt.toISOString(),
        updatedAt: u.updatedAt.toISOString(),
      })
    ),
    deliveries: deliveryRows.map(
      (d): Delivery => ({
        id: d.id,
        dispatchRequestId: d.dispatchRequestId,
        saa9viFulfillmentRef: d.saa9viFulfillmentRef,
        channelId: d.channelId,
        saa9viZoneId: d.saa9viZoneId,
        operationalZoneId: d.operationalZoneId,
        providerLane: (d.providerLane as Delivery['providerLane']) ?? null,
        state: d.state as Delivery['state'],
        distanceKm: Number(d.distanceKm),
        pickup: d.pickupJson,
        drop: d.dropJson,
        dropMaskedAt: toIso(d.dropMaskedAt),
        dropPurgeScheduledAt: toIso(d.dropPurgeScheduledAt),
        acceptanceWindowExpiresAt: d.acceptanceWindowExpiresAt.toISOString(),
        constraintsNote: d.constraintsNote ?? undefined,
        assignedDriverId: d.assignedDriverId,
        assignedPartnerId: d.assignedPartnerId,
        currentVerifierGeneration: d.currentVerifierGeneration,
        physicalAttemptCount: d.physicalAttemptCount,
        maxDeliveryAttempts: d.maxDeliveryAttempts,
        wrongCodeAttemptCount: d.wrongCodeAttemptCount,
        handoverLockedUntil: toIso(d.handoverLockedUntil),
        handoverVerifiedAt: toIso(d.handoverVerifiedAt),
        lastProximityOutcome: d.lastProximityOutcome as Delivery['lastProximityOutcome'],
        failureReason: d.failureReason ?? undefined,
        cancelReason: d.cancelReason ?? undefined,
        returnReason: d.returnReason ?? undefined,
        overrideApplied: d.overrideApplied,
        lifecycleCursor: d.lifecycleCursor,
        stateHistory: d.stateHistoryJson ?? [],
        createdAt: d.createdAt.toISOString(),
        updatedAt: d.updatedAt.toISOString(),
      })
    ),
    offers: offerRows.map(
      (o): DriverOffer => ({
        id: o.id,
        deliveryId: o.deliveryId,
        driverId: o.driverId,
        zoneId: o.zoneId,
        offeredAt: o.offeredAt.toISOString(),
        expiresAt: o.expiresAt.toISOString(),
        respondedAt: toIso(o.respondedAt),
        outcome: o.outcome as DriverOffer['outcome'],
        declineReason: o.declineReason ?? undefined,
      })
    ),
    assignments: assignmentRows.map(
      (a): Assignment => ({
        id: a.id,
        deliveryId: a.deliveryId,
        driverId: a.driverId,
        partnerId: a.partnerId,
        assignedAt: a.assignedAt.toISOString(),
        releasedAt: toIso(a.releasedAt),
        releaseReason: a.releaseReason ?? undefined,
        active: a.active,
      })
    ),
    attempts: attemptRows.map(
      (a): DeliveryAttempt => ({
        id: a.id,
        deliveryId: a.deliveryId,
        attemptNumber: a.attemptNumber,
        driverId: a.driverId,
        outcome: a.outcome as DeliveryAttempt['outcome'],
        reasonCode: a.reasonCode,
        notes: a.notes,
        timestamp: a.timestamp.toISOString(),
        evidenceId: a.evidenceId ?? undefined,
      })
    ),
    evidence: evidenceRows.map(
      (e): DeliveryEvidence => ({
        id: e.id,
        deliveryId: e.deliveryId,
        type: e.type as DeliveryEvidence['type'],
        objectKey: e.objectKey,
        contentHashSha256: e.contentHashSha256,
        mimeType: e.mimeType,
        sizeBytes: e.sizeBytes,
        actorId: e.actorId,
        actorRole: e.actorRole,
        source: e.source as DeliveryEvidence['source'],
        notes: e.notes ?? undefined,
        proximityOutcome: (e.proximityOutcome as DeliveryEvidence['proximityOutcome']) ?? undefined,
        distanceFromDropM: e.distanceFromDropM ?? undefined,
        reviewEligible: e.reviewEligible,
        capturedAt: e.capturedAt.toISOString(),
        retentionExpiresAt: e.retentionExpiresAt.toISOString(),
      })
    ),
    verifiers: verifierRows.map(
      (v): HandoverVerifierRecord => ({
        id: v.id,
        deliveryId: v.deliveryId,
        generation: v.generation,
        saltHex: v.saltHex,
        verifierHex: v.verifierHex,
        algorithmLabel: v.algorithmLabel as HandoverVerifierRecord['algorithmLabel'],
        expiresAt: v.expiresAt.toISOString(),
        consumedAt: toIso(v.consumedAt),
        createdAt: v.createdAt.toISOString(),
      })
    ),
    trackingSamples: trackingRows.map(
      (t): TrackingSample => ({
        id: t.id,
        deliveryId: t.deliveryId,
        driverId: t.driverId,
        location: t.locationJson,
        recordedAt: t.recordedAt.toISOString(),
        source: t.source as TrackingSample['source'],
      })
    ),
    commandInbox: commandRows.map(
      (c): CommandInboxEntry => ({
        commandId: c.commandId,
        operation: c.operation as CommandInboxEntry['operation'],
        idempotencyKey: c.idempotencyKey,
        requestHashSha256: c.requestHashSha256,
        signatureStatus: c.signatureStatus as CommandInboxEntry['signatureStatus'],
        receivedAt: c.receivedAt.toISOString(),
        processedAt: toIso(c.processedAt),
        status: c.status as CommandInboxEntry['status'],
        deliveryId: c.deliveryId ?? undefined,
        outcomeCode: c.outcomeCode ?? undefined,
        errorMessage: c.errorMessage ?? undefined,
        attempts: c.attempts,
      })
    ),
    outbox: outboxRows.map(
      (o): OutboxEventRecord => ({
        eventId: o.eventId,
        deliveryId: o.deliveryId,
        envelope: o.envelopeJson,
        status: o.status as OutboxEventRecord['status'],
        attempts: o.attempts,
        maxAttempts: o.maxAttempts,
        nextRetryAt: o.nextRetryAt.toISOString(),
        lastError: o.lastError ?? undefined,
        publishedAt: toIso(o.publishedAt),
        createdAt: o.createdAt.toISOString(),
      })
    ),
    quarantine: quarantineRows.map(
      (q): QuarantinedEvent => ({
        id: q.id,
        eventId: q.eventId,
        source: q.source as QuarantinedEvent['source'],
        deliveryId: q.deliveryId ?? undefined,
        reason: q.reason,
        payloadHashSha256: q.payloadHashSha256,
        signatureResult: q.signatureResult as QuarantinedEvent['signatureResult'],
        reviewStatus: q.reviewStatus as QuarantinedEvent['reviewStatus'],
        receivedAt: q.receivedAt.toISOString(),
        resolutionNote: q.resolutionNote ?? undefined,
        resolvedBy: q.resolvedBy ?? undefined,
        resolvedAt: toIso(q.resolvedAt) ?? undefined,
      })
    ),
    audit: auditRows.map(
      (a): AuditRecord => ({
        id: a.id,
        actorId: a.actorId,
        actorRole: a.actorRole,
        action: a.action,
        targetType: a.targetType as AuditRecord['targetType'],
        targetId: a.targetId,
        reason: a.reason,
        correlationId: a.correlationId,
        summary: a.summary,
        isOverride: a.isOverride,
        timestamp: a.timestamp.toISOString(),
      })
    ),
    reconciliationRuns: reconRows.map(
      (r): ReconciliationRun => ({
        id: r.id,
        ranAt: r.ranAt.toISOString(),
        checkedCommands: r.checkedCommands,
        checkedDeliveries: r.checkedDeliveries,
        checkedOutbox: r.checkedOutbox,
        issues: r.issuesJson ?? [],
      })
    ),
    fakeShippingInbox: fakeRows.map(
      (f): FakeShippingRecord => ({
        dispatchRequestId: f.dispatchRequestId,
        fulfillmentRef: f.fulfillmentRef,
        channelId: f.channelId,
        deliveryId: f.deliveryId,
        lastKnownDriverState: (f.lastKnownDriverState as FakeShippingRecord['lastKnownDriverState']) ?? null,
        receivedEventIds: f.receivedEventIds ?? [],
        lastEvent: f.lastEvent ?? undefined,
        simulatedPlaintextCode: f.simulatedPlaintextCode ?? undefined,
        simulatedVerifierGeneration: f.simulatedVerifierGeneration,
        note: f.note,
        updatedAt: f.updatedAt.toISOString(),
      })
    ),
    seenSignatures: seenMap,
    settings: activeSettings,
    settingsHistory: settingsRevRows.map(
      (s): SettingsRevision => ({
        id: s.id,
        version: s.version,
        section: s.section as SettingsSectionKey | 'rollback' | 'restore',
        actorId: s.actorId,
        actorRole: s.actorRole,
        reason: s.reason,
        summary: s.summary,
        changedKeys: s.changedKeys ?? [],
        snapshot: s.snapshotJson,
        timestamp: s.timestamp.toISOString(),
      })
    ),
    backupHistory: backupRows.map(
      (b): BackupSnapshotRecord => ({
        id: b.id,
        label: b.label,
        operation: b.operation as BackupSnapshotRecord['operation'],
        createdBy: b.createdBy,
        createdAt: b.createdAt.toISOString(),
        sizeBytes: b.sizeBytes,
        checksumSha256: b.checksumSha256,
        recordCounts: b.recordCountsJson,
        note: b.note,
      })
    ),
  };
}

function diffById<T>(
  before: T[],
  after: T[],
  getId: (item: T) => string
): { inserted: T[]; updated: T[]; deletedIds: string[] } {
  const beforeMap = new Map(before.map((item) => [getId(item), item]));
  const afterMap = new Map(after.map((item) => [getId(item), item]));
  const inserted: T[] = [];
  const updated: T[] = [];
  const deletedIds: string[] = [];

  for (const [id, item] of afterMap.entries()) {
    const prev = beforeMap.get(id);
    if (!prev) {
      inserted.push(item);
    } else if (!jsonEq(prev, item)) {
      updated.push(item);
    }
  }
  for (const id of beforeMap.keys()) {
    if (!afterMap.has(id)) {
      deletedIds.push(id);
    }
  }
  return { inserted, updated, deletedIds };
}

/**
 * Commits exact row-level INSERT / UPDATE / DELETE diffs between two DemoDatabase snapshots
 * inside an active PostgreSQL transaction in FK-safe order.
 * Preserves platform_users.uid so linked Firebase identities are never wiped by RBAC updates.
 */
export async function commitDatabaseDiff(
  tx: PgExecutor,
  before: DemoDatabase,
  after: DemoDatabase
): Promise<boolean> {
  let wrote = false;

  const rDiff = diffById(before.regions, after.regions, (x) => x.id);
  const zDiff = diffById(before.zones, after.zones, (x) => x.id);
  const pDiff = diffById(before.partners, after.partners, (x) => x.id);
  const dDiff = diffById(before.drivers, after.drivers, (x) => x.id);
  const uDiff = diffById(before.users, after.users, (x) => x.id);
  const delDiff = diffById(before.deliveries, after.deliveries, (x) => x.id);
  const oDiff = diffById(before.offers, after.offers, (x) => x.id);
  const asDiff = diffById(before.assignments, after.assignments, (x) => x.id);
  const attDiff = diffById(before.attempts, after.attempts, (x) => x.id);
  const evDiff = diffById(before.evidence, after.evidence, (x) => x.id);
  const verDiff = diffById(before.verifiers, after.verifiers, (x) => x.id);
  const trDiff = diffById(before.trackingSamples, after.trackingSamples, (x) => x.id);
  const cmdDiff = diffById(before.commandInbox, after.commandInbox, (x) => x.commandId);
  const outDiff = diffById(before.outbox, after.outbox, (x) => x.eventId);
  const qDiff = diffById(before.quarantine, after.quarantine, (x) => x.id);
  const audDiff = diffById(before.audit, after.audit, (x) => x.id);
  const recDiff = diffById(before.reconciliationRuns, after.reconciliationRuns, (x) => x.id);
  const fsDiff = diffById(before.fakeShippingInbox, after.fakeShippingInbox, (x) => x.dispatchRequestId);
  const revDiff = diffById(before.settingsHistory ?? [], after.settingsHistory ?? [], (x) => x.id);
  const bkpDiff = diffById(before.backupHistory ?? [], after.backupHistory ?? [], (x) => x.id);

  // ---- DELETES (children first) ----
  if (bkpDiff.deletedIds.length) {
    await tx.delete(backupRecords).where(inArray(backupRecords.id, bkpDiff.deletedIds));
    wrote = true;
  }
  if (revDiff.deletedIds.length) {
    await tx.delete(settingsRevisions).where(inArray(settingsRevisions.id, revDiff.deletedIds));
    wrote = true;
  }
  if (fsDiff.deletedIds.length) {
    await tx.delete(fakeShippingInbox).where(inArray(fakeShippingInbox.dispatchRequestId, fsDiff.deletedIds));
    wrote = true;
  }
  if (recDiff.deletedIds.length) {
    await tx.delete(reconciliationRuns).where(inArray(reconciliationRuns.id, recDiff.deletedIds));
    wrote = true;
  }
  if (audDiff.deletedIds.length) {
    await tx.delete(auditRecords).where(inArray(auditRecords.id, audDiff.deletedIds));
    wrote = true;
  }
  if (qDiff.deletedIds.length) {
    await tx.delete(quarantinedEvents).where(inArray(quarantinedEvents.id, qDiff.deletedIds));
    wrote = true;
  }
  if (outDiff.deletedIds.length) {
    await tx.delete(outboxEvents).where(inArray(outboxEvents.eventId, outDiff.deletedIds));
    wrote = true;
  }
  if (cmdDiff.deletedIds.length) {
    await tx.delete(commandInbox).where(inArray(commandInbox.commandId, cmdDiff.deletedIds));
    wrote = true;
  }
  if (trDiff.deletedIds.length) {
    await tx.delete(trackingSamples).where(inArray(trackingSamples.id, trDiff.deletedIds));
    wrote = true;
  }
  if (verDiff.deletedIds.length) {
    await tx.delete(handoverVerifiers).where(inArray(handoverVerifiers.id, verDiff.deletedIds));
    wrote = true;
  }
  if (evDiff.deletedIds.length) {
    await tx.delete(deliveryEvidence).where(inArray(deliveryEvidence.id, evDiff.deletedIds));
    wrote = true;
  }
  if (attDiff.deletedIds.length) {
    await tx.delete(deliveryAttempts).where(inArray(deliveryAttempts.id, attDiff.deletedIds));
    wrote = true;
  }
  if (asDiff.deletedIds.length) {
    await tx.delete(assignments).where(inArray(assignments.id, asDiff.deletedIds));
    wrote = true;
  }
  if (oDiff.deletedIds.length) {
    await tx.delete(driverOffers).where(inArray(driverOffers.id, oDiff.deletedIds));
    wrote = true;
  }
  if (delDiff.deletedIds.length) {
    await tx.delete(deliveries).where(inArray(deliveries.id, delDiff.deletedIds));
    wrote = true;
  }
  if (uDiff.deletedIds.length) {
    await tx.delete(platformUsers).where(inArray(platformUsers.id, uDiff.deletedIds));
    wrote = true;
  }
  if (dDiff.deletedIds.length) {
    await tx.delete(drivers).where(inArray(drivers.id, dDiff.deletedIds));
    wrote = true;
  }
  if (pDiff.deletedIds.length) {
    await tx.delete(fleetPartners).where(inArray(fleetPartners.id, pDiff.deletedIds));
    wrote = true;
  }
  if (zDiff.deletedIds.length) {
    await tx.delete(operationalZones).where(inArray(operationalZones.id, zDiff.deletedIds));
    wrote = true;
  }
  if (rDiff.deletedIds.length) {
    await tx.delete(regions).where(inArray(regions.id, rDiff.deletedIds));
    wrote = true;
  }

  // ---- UPSERTS (parents first) ----
  for (const r of [...rDiff.inserted, ...rDiff.updated]) {
    wrote = true;
    await tx
      .insert(regions)
      .values({
        id: r.id,
        code: r.code,
        name: r.name,
        description: r.description ?? null,
        active: r.active,
        updatedAt: toDate(r.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: regions.id,
        set: {
          code: r.code,
          name: r.name,
          description: r.description ?? null,
          active: r.active,
          updatedAt: toDate(r.updatedAt) ?? new Date(),
        },
      });
  }

  for (const z of [...zDiff.inserted, ...zDiff.updated]) {
    wrote = true;
    await tx
      .insert(operationalZones)
      .values({
        id: z.id,
        code: z.code,
        regionId: z.regionId,
        name: z.name,
        description: z.description ?? null,
        pincodes: z.pincodes,
        enabled: z.enabled,
        localDistanceCapKm: String(z.localDistanceCapKm),
        maxDeliveryAttempts: z.maxDeliveryAttempts,
        maxPinAccuracyM: z.maxPinAccuracyM,
        centerLat: z.center.lat,
        centerLng: z.center.lng,
        radiusKm: String(z.radiusKm),
        activeCapacityLimit: z.activeCapacityLimit,
        workingDays: z.workingDays ?? [1, 2, 3, 4, 5, 6],
        workingHoursStart: z.workingHoursStart ?? '07:00',
        workingHoursEnd: z.workingHoursEnd ?? '22:00',
        blackoutDates: z.blackoutDates ?? [],
        assignedManagerIds: z.assignedManagerIds ?? [],
        saa9viDispatchZoneRef: z.saa9viDispatchZoneRef,
        updatedAt: toDate(z.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: operationalZones.id,
        set: {
          code: z.code,
          regionId: z.regionId,
          name: z.name,
          description: z.description ?? null,
          pincodes: z.pincodes,
          enabled: z.enabled,
          localDistanceCapKm: String(z.localDistanceCapKm),
          maxDeliveryAttempts: z.maxDeliveryAttempts,
          maxPinAccuracyM: z.maxPinAccuracyM,
          centerLat: z.center.lat,
          centerLng: z.center.lng,
          radiusKm: String(z.radiusKm),
          activeCapacityLimit: z.activeCapacityLimit,
          workingDays: z.workingDays ?? [1, 2, 3, 4, 5, 6],
          workingHoursStart: z.workingHoursStart ?? '07:00',
          workingHoursEnd: z.workingHoursEnd ?? '22:00',
          blackoutDates: z.blackoutDates ?? [],
          assignedManagerIds: z.assignedManagerIds ?? [],
          saa9viDispatchZoneRef: z.saa9viDispatchZoneRef,
          updatedAt: toDate(z.updatedAt) ?? new Date(),
        },
      });
  }

  for (const p of [...pDiff.inserted, ...pDiff.updated]) {
    wrote = true;
    await tx
      .insert(fleetPartners)
      .values({
        id: p.id,
        code: p.code,
        displayName: p.displayName,
        legalName: p.legalName,
        verificationState: p.verificationState,
        zoneIds: p.zoneIds,
        dailyCapacity: p.dailyCapacity,
        contactRef: p.contactRef,
        complianceRef: p.complianceRef,
        applicationNotes: p.applicationNotes ?? null,
        internalNotes: p.internalNotes ?? null,
        documentsJson: p.documents ?? [],
        statusReason: p.statusReason ?? null,
        approvedBy: p.approvedBy ?? null,
        approvedAt: toDate(p.approvedAt),
        suspendedAt: toDate(p.suspendedAt),
        createdAt: toDate(p.createdAt) ?? new Date(),
        updatedAt: toDate(p.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: fleetPartners.id,
        set: {
          code: p.code,
          displayName: p.displayName,
          legalName: p.legalName,
          verificationState: p.verificationState,
          zoneIds: p.zoneIds,
          dailyCapacity: p.dailyCapacity,
          contactRef: p.contactRef,
          complianceRef: p.complianceRef,
          applicationNotes: p.applicationNotes ?? null,
          internalNotes: p.internalNotes ?? null,
          documentsJson: p.documents ?? [],
          statusReason: p.statusReason ?? null,
          approvedBy: p.approvedBy ?? null,
          approvedAt: toDate(p.approvedAt),
          suspendedAt: toDate(p.suspendedAt),
          updatedAt: toDate(p.updatedAt) ?? new Date(),
        },
      });
  }

  for (const d of [...dDiff.inserted, ...dDiff.updated]) {
    wrote = true;
    await tx
      .insert(drivers)
      .values({
        id: d.id,
        code: d.code,
        name: d.name,
        phoneMasked: d.phoneMasked,
        vehicleLabel: d.vehicleLabel,
        partnerId: d.partnerId,
        zoneIds: d.zoneIds,
        verificationState: d.verificationState,
        documentsJson: d.documents ?? [],
        statusReason: d.statusReason ?? null,
        createdAt: toDate(d.createdAt) ?? new Date(),
        updatedAt: toDate(d.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: drivers.id,
        set: {
          code: d.code,
          name: d.name,
          phoneMasked: d.phoneMasked,
          vehicleLabel: d.vehicleLabel,
          partnerId: d.partnerId,
          zoneIds: d.zoneIds,
          verificationState: d.verificationState,
          documentsJson: d.documents ?? [],
          statusReason: d.statusReason ?? null,
          updatedAt: toDate(d.updatedAt) ?? new Date(),
        },
      });
  }

  for (const u of [...uDiff.inserted, ...uDiff.updated]) {
    wrote = true;
    await tx
      .insert(platformUsers)
      .values({
        id: u.id,
        email: u.email.toLowerCase(),
        name: u.name,
        role: u.role,
        active: u.active,
        assignedRegionIds: u.assignedRegionIds,
        assignedZoneIds: u.assignedZoneIds,
        partnerId: u.partnerId,
        driverId: u.driverId,
        canOverride: u.canOverride,
        lastLoginAt: toDate(u.lastLoginAt),
        invitedBy: u.invitedBy ?? null,
        statusReason: u.statusReason ?? null,
        createdAt: toDate(u.createdAt) ?? new Date(),
        updatedAt: toDate(u.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: platformUsers.id,
        set: {
          email: u.email.toLowerCase(),
          name: u.name,
          role: u.role,
          active: u.active,
          assignedRegionIds: u.assignedRegionIds,
          assignedZoneIds: u.assignedZoneIds,
          partnerId: u.partnerId,
          driverId: u.driverId,
          canOverride: u.canOverride,
          lastLoginAt: toDate(u.lastLoginAt),
          invitedBy: u.invitedBy ?? null,
          statusReason: u.statusReason ?? null,
          updatedAt: toDate(u.updatedAt) ?? new Date(),
        },
      });
  }

  for (const del of [...delDiff.inserted, ...delDiff.updated]) {
    wrote = true;
    await tx
      .insert(deliveries)
      .values({
        id: del.id,
        dispatchRequestId: del.dispatchRequestId,
        saa9viFulfillmentRef: del.saa9viFulfillmentRef,
        channelId: del.channelId,
        saa9viZoneId: del.saa9viZoneId,
        operationalZoneId: del.operationalZoneId,
        // Coalesce for pre-0002 DB compatibility until an admin applies 0002_nullable_provider_lane.sql.
        providerLane: del.providerLane ?? 'LOCAL_FLEET_PARTNER',
        state: del.state,
        distanceKm: String(del.distanceKm),
        pickupJson: del.pickup,
        dropJson: del.drop,
        dropMaskedAt: toDate(del.dropMaskedAt),
        dropPurgeScheduledAt: toDate(del.dropPurgeScheduledAt),
        acceptanceWindowExpiresAt: toDate(del.acceptanceWindowExpiresAt) ?? new Date(),
        constraintsNote: del.constraintsNote ?? null,
        assignedDriverId: del.assignedDriverId,
        assignedPartnerId: del.assignedPartnerId,
        currentVerifierGeneration: del.currentVerifierGeneration,
        physicalAttemptCount: del.physicalAttemptCount,
        maxDeliveryAttempts: del.maxDeliveryAttempts,
        wrongCodeAttemptCount: del.wrongCodeAttemptCount,
        handoverLockedUntil: toDate(del.handoverLockedUntil),
        handoverVerifiedAt: toDate(del.handoverVerifiedAt),
        lastProximityOutcome: del.lastProximityOutcome,
        failureReason: del.failureReason ?? null,
        cancelReason: del.cancelReason ?? null,
        returnReason: del.returnReason ?? null,
        overrideApplied: del.overrideApplied,
        lifecycleCursor: del.lifecycleCursor,
        stateHistoryJson: del.stateHistory,
        createdAt: toDate(del.createdAt) ?? new Date(),
        updatedAt: toDate(del.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: deliveries.id,
        set: {
          state: del.state,
          pickupJson: del.pickup,
          dropJson: del.drop,
          dropMaskedAt: toDate(del.dropMaskedAt),
          dropPurgeScheduledAt: toDate(del.dropPurgeScheduledAt),
          assignedDriverId: del.assignedDriverId,
          assignedPartnerId: del.assignedPartnerId,
          currentVerifierGeneration: del.currentVerifierGeneration,
          physicalAttemptCount: del.physicalAttemptCount,
          maxDeliveryAttempts: del.maxDeliveryAttempts,
          wrongCodeAttemptCount: del.wrongCodeAttemptCount,
          handoverLockedUntil: toDate(del.handoverLockedUntil),
          handoverVerifiedAt: toDate(del.handoverVerifiedAt),
          lastProximityOutcome: del.lastProximityOutcome,
          failureReason: del.failureReason ?? null,
          cancelReason: del.cancelReason ?? null,
          returnReason: del.returnReason ?? null,
          overrideApplied: del.overrideApplied,
          lifecycleCursor: del.lifecycleCursor,
          stateHistoryJson: del.stateHistory,
          updatedAt: toDate(del.updatedAt) ?? new Date(),
        },
      });
  }

  for (const o of [...oDiff.inserted, ...oDiff.updated]) {
    wrote = true;
    await tx
      .insert(driverOffers)
      .values({
        id: o.id,
        deliveryId: o.deliveryId,
        driverId: o.driverId,
        zoneId: o.zoneId,
        offeredAt: toDate(o.offeredAt) ?? new Date(),
        expiresAt: toDate(o.expiresAt) ?? new Date(),
        respondedAt: toDate(o.respondedAt),
        outcome: o.outcome,
        declineReason: o.declineReason ?? null,
      })
      .onConflictDoUpdate({
        target: driverOffers.id,
        set: {
          respondedAt: toDate(o.respondedAt),
          outcome: o.outcome,
          declineReason: o.declineReason ?? null,
        },
      });
  }

  for (const a of [...asDiff.inserted, ...asDiff.updated]) {
    wrote = true;
    await tx
      .insert(assignments)
      .values({
        id: a.id,
        deliveryId: a.deliveryId,
        driverId: a.driverId,
        partnerId: a.partnerId,
        assignedAt: toDate(a.assignedAt) ?? new Date(),
        releasedAt: toDate(a.releasedAt),
        releaseReason: a.releaseReason ?? null,
        active: a.active,
      })
      .onConflictDoUpdate({
        target: assignments.id,
        set: {
          releasedAt: toDate(a.releasedAt),
          releaseReason: a.releaseReason ?? null,
          active: a.active,
        },
      });
  }

  for (const att of [...attDiff.inserted, ...attDiff.updated]) {
    wrote = true;
    await tx
      .insert(deliveryAttempts)
      .values({
        id: att.id,
        deliveryId: att.deliveryId,
        attemptNumber: att.attemptNumber,
        driverId: att.driverId,
        outcome: att.outcome,
        reasonCode: att.reasonCode,
        notes: att.notes,
        timestamp: toDate(att.timestamp) ?? new Date(),
        evidenceId: att.evidenceId ?? null,
      })
      .onConflictDoNothing();
  }

  for (const ev of [...evDiff.inserted, ...evDiff.updated]) {
    wrote = true;
    await tx
      .insert(deliveryEvidence)
      .values({
        id: ev.id,
        deliveryId: ev.deliveryId,
        type: ev.type,
        objectKey: ev.objectKey,
        contentHashSha256: ev.contentHashSha256,
        mimeType: ev.mimeType,
        sizeBytes: ev.sizeBytes,
        actorId: ev.actorId,
        actorRole: ev.actorRole,
        source: ev.source,
        notes: ev.notes ?? null,
        proximityOutcome: ev.proximityOutcome ?? null,
        distanceFromDropM: ev.distanceFromDropM ?? null,
        reviewEligible: ev.reviewEligible,
        capturedAt: toDate(ev.capturedAt) ?? new Date(),
        retentionExpiresAt: toDate(ev.retentionExpiresAt) ?? new Date(),
      })
      .onConflictDoNothing();
  }

  for (const v of [...verDiff.inserted, ...verDiff.updated]) {
    wrote = true;
    await tx
      .insert(handoverVerifiers)
      .values({
        id: v.id,
        deliveryId: v.deliveryId,
        generation: v.generation,
        saltHex: v.saltHex,
        verifierHex: v.verifierHex,
        algorithmLabel: v.algorithmLabel,
        expiresAt: toDate(v.expiresAt) ?? new Date(),
        consumedAt: toDate(v.consumedAt),
        createdAt: toDate(v.createdAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: handoverVerifiers.id,
        set: { consumedAt: toDate(v.consumedAt) },
      });
  }

  for (const t of [...trDiff.inserted, ...trDiff.updated]) {
    wrote = true;
    await tx
      .insert(trackingSamples)
      .values({
        id: t.id,
        deliveryId: t.deliveryId,
        driverId: t.driverId,
        locationJson: t.location,
        recordedAt: toDate(t.recordedAt) ?? new Date(),
        source: t.source,
      })
      .onConflictDoNothing();
  }

  for (const c of [...cmdDiff.inserted, ...cmdDiff.updated]) {
    wrote = true;
    await tx
      .insert(commandInbox)
      .values({
        commandId: c.commandId,
        operation: c.operation,
        idempotencyKey: c.idempotencyKey,
        requestHashSha256: c.requestHashSha256,
        signatureStatus: c.signatureStatus,
        receivedAt: toDate(c.receivedAt) ?? new Date(),
        processedAt: toDate(c.processedAt),
        status: c.status,
        deliveryId: c.deliveryId ?? null,
        outcomeCode: c.outcomeCode ?? null,
        errorMessage: c.errorMessage ?? null,
        attempts: c.attempts,
      })
      .onConflictDoUpdate({
        target: commandInbox.commandId,
        set: {
          processedAt: toDate(c.processedAt),
          status: c.status,
          deliveryId: c.deliveryId ?? null,
          outcomeCode: c.outcomeCode ?? null,
          errorMessage: c.errorMessage ?? null,
          attempts: c.attempts,
        },
      });
  }

  for (const o of [...outDiff.inserted, ...outDiff.updated]) {
    wrote = true;
    await tx
      .insert(outboxEvents)
      .values({
        eventId: o.eventId,
        deliveryId: o.deliveryId,
        envelopeJson: o.envelope,
        status: o.status,
        attempts: o.attempts,
        maxAttempts: o.maxAttempts,
        nextRetryAt: toDate(o.nextRetryAt) ?? new Date(),
        lastError: o.lastError ?? null,
        publishedAt: toDate(o.publishedAt),
        createdAt: toDate(o.createdAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: outboxEvents.eventId,
        set: {
          status: o.status,
          attempts: o.attempts,
          nextRetryAt: toDate(o.nextRetryAt) ?? new Date(),
          lastError: o.lastError ?? null,
          publishedAt: toDate(o.publishedAt),
        },
      });
  }

  for (const q of [...qDiff.inserted, ...qDiff.updated]) {
    wrote = true;
    await tx
      .insert(quarantinedEvents)
      .values({
        id: q.id,
        eventId: q.eventId,
        source: q.source,
        deliveryId: q.deliveryId ?? null,
        reason: q.reason,
        payloadHashSha256: q.payloadHashSha256,
        signatureResult: q.signatureResult,
        reviewStatus: q.reviewStatus,
        receivedAt: toDate(q.receivedAt) ?? new Date(),
        resolutionNote: q.resolutionNote ?? null,
        resolvedBy: q.resolvedBy ?? null,
        resolvedAt: toDate(q.resolvedAt),
      })
      .onConflictDoUpdate({
        target: quarantinedEvents.id,
        set: {
          reviewStatus: q.reviewStatus,
          resolutionNote: q.resolutionNote ?? null,
          resolvedBy: q.resolvedBy ?? null,
          resolvedAt: toDate(q.resolvedAt),
        },
      });
  }

  for (const a of [...audDiff.inserted, ...audDiff.updated]) {
    wrote = true;
    await tx
      .insert(auditRecords)
      .values({
        id: a.id,
        actorId: a.actorId,
        actorRole: a.actorRole,
        action: a.action,
        targetType: a.targetType,
        targetId: a.targetId,
        reason: a.reason,
        correlationId: a.correlationId,
        summary: a.summary,
        isOverride: a.isOverride,
        timestamp: toDate(a.timestamp) ?? new Date(),
      })
      .onConflictDoNothing();
  }

  for (const rec of [...recDiff.inserted, ...recDiff.updated]) {
    wrote = true;
    await tx
      .insert(reconciliationRuns)
      .values({
        id: rec.id,
        ranAt: toDate(rec.ranAt) ?? new Date(),
        checkedCommands: rec.checkedCommands,
        checkedDeliveries: rec.checkedDeliveries,
        checkedOutbox: rec.checkedOutbox,
        issuesJson: rec.issues,
      })
      .onConflictDoNothing();
  }

  for (const fsRow of [...fsDiff.inserted, ...fsDiff.updated]) {
    wrote = true;
    await tx
      .insert(fakeShippingInbox)
      .values({
        dispatchRequestId: fsRow.dispatchRequestId,
        fulfillmentRef: fsRow.fulfillmentRef,
        channelId: fsRow.channelId,
        deliveryId: fsRow.deliveryId,
        lastKnownDriverState: fsRow.lastKnownDriverState,
        receivedEventIds: fsRow.receivedEventIds,
        lastEvent: fsRow.lastEvent ?? null,
        simulatedPlaintextCode: fsRow.simulatedPlaintextCode ?? null,
        simulatedVerifierGeneration: fsRow.simulatedVerifierGeneration,
        note: fsRow.note,
        updatedAt: toDate(fsRow.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: fakeShippingInbox.dispatchRequestId,
        set: {
          deliveryId: fsRow.deliveryId,
          lastKnownDriverState: fsRow.lastKnownDriverState,
          receivedEventIds: fsRow.receivedEventIds,
          lastEvent: fsRow.lastEvent ?? null,
          simulatedPlaintextCode: fsRow.simulatedPlaintextCode ?? null,
          simulatedVerifierGeneration: fsRow.simulatedVerifierGeneration,
          updatedAt: toDate(fsRow.updatedAt) ?? new Date(),
        },
      });
  }

  // Seen signatures map diff
  const beforeSigs = before.seenSignatures ?? {};
  const afterSigs = after.seenSignatures ?? {};
  const deletedKeys = Object.keys(beforeSigs).filter((k) => !(k in afterSigs));
  if (deletedKeys.length) {
    await tx.delete(seenSignatures).where(inArray(seenSignatures.replayKey, deletedKeys));
    wrote = true;
  }
  for (const [k, ts] of Object.entries(afterSigs)) {
    if (beforeSigs[k] !== ts) {
      wrote = true;
      await tx
        .insert(seenSignatures)
        .values({ replayKey: k, recordedAt: toDate(ts) ?? new Date() })
        .onConflictDoNothing();
    }
  }

  if (after.settings && !jsonEq(before.settings, after.settings)) {
    wrote = true;
    await tx
      .insert(platformSettingsTable)
      .values({
        id: 'global',
        version: after.settings.version,
        settingsJson: after.settings,
        updatedBy: after.settings.updatedBy,
        updatedAt: toDate(after.settings.updatedAt) ?? new Date(),
      })
      .onConflictDoUpdate({
        target: platformSettingsTable.id,
        set: {
          version: after.settings.version,
          settingsJson: after.settings,
          updatedBy: after.settings.updatedBy,
          updatedAt: toDate(after.settings.updatedAt) ?? new Date(),
        },
      });
  }

  for (const rev of [...revDiff.inserted, ...revDiff.updated]) {
    wrote = true;
    await tx
      .insert(settingsRevisions)
      .values({
        id: rev.id,
        version: rev.version,
        section: rev.section,
        actorId: rev.actorId,
        actorRole: rev.actorRole,
        reason: rev.reason,
        summary: rev.summary,
        changedKeys: rev.changedKeys,
        snapshotJson: rev.snapshot,
        timestamp: toDate(rev.timestamp) ?? new Date(),
      })
      .onConflictDoNothing();
  }

  for (const bkp of [...bkpDiff.inserted, ...bkpDiff.updated]) {
    wrote = true;
    await tx
      .insert(backupRecords)
      .values({
        id: bkp.id,
        label: bkp.label,
        operation: bkp.operation ?? 'EXPORT',
        createdBy: bkp.createdBy,
        createdAt: toDate(bkp.createdAt) ?? new Date(),
        sizeBytes: bkp.sizeBytes,
        checksumSha256: bkp.checksumSha256,
        recordCountsJson: bkp.recordCounts,
        note: bkp.note,
      })
      .onConflictDoNothing();
  }

  return wrote;
}

/**
 * Ephemeral in-memory presence adapter (never used as durable delivery ledger).
 * Mirrors the future Redis boundary without introducing Redis in this milestone.
 */
const ephemeralPresence = new Map<string, DriverPresence>();
let presenceSeeded = false;

function ensurePresenceSeeded() {
  if (presenceSeeded) return;
  presenceSeeded = true;
  const now = new Date().toISOString();
  const seeds: DriverPresence[] = [
    {
      driverId: 'drv_arjun',
      availability: 'BUSY',
      lastHeartbeatAt: now,
      location: { lat: 12.9728, lng: 77.6285, accuracyM: 12 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    },
    {
      driverId: 'drv_meera',
      availability: 'AVAILABLE',
      lastHeartbeatAt: now,
      location: { lat: 12.9688, lng: 77.6195, accuracyM: 16 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    },
    {
      driverId: 'drv_vikram',
      availability: 'BUSY',
      lastHeartbeatAt: now,
      location: { lat: 12.9692, lng: 77.744, accuracyM: 18 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    },
    {
      driverId: 'drv_rohan',
      availability: 'AVAILABLE',
      lastHeartbeatAt: now,
      location: { lat: 18.5612, lng: 73.7921, accuracyM: 14 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    },
  ];
  for (const s of seeds) ephemeralPresence.set(s.driverId, s);
}

export function getEphemeralPresence(driverId: string): DriverPresence | null {
  ensurePresenceSeeded();
  return ephemeralPresence.get(driverId) ?? null;
}

export function listEphemeralPresence(): DriverPresence[] {
  ensurePresenceSeeded();
  return Array.from(ephemeralPresence.values());
}

export function setEphemeralPresence(presence: DriverPresence): void {
  ensurePresenceSeeded();
  ephemeralPresence.set(presence.driverId, presence);
}

/**
 * Runs a domain operation atomically against PostgreSQL.
 * - Opens a real PostgreSQL transaction.
 * - Acquires a transaction-scoped advisory lock when mutating so concurrent API instances & workers serialize safely.
 * - Loads fresh normalized state from PostgreSQL (zero JSON reads).
 * - Exposes a synchronous LocalDurableStore-compatible proxy strictly scoped to this transaction.
 * - If the callback succeeds and mutated state, commits row-level diffs atomically.
 * - If the callback throws, the PostgreSQL transaction rolls back completely.
 */
export async function withPgTransaction<T>(
  fn: (txStore: LocalDurableStore) => T | Promise<T>,
  options?: { readOnly?: boolean; allowReset?: () => DemoDatabase }
): Promise<T> {
  if (options?.readOnly) {
    const before = await loadDatabaseFromPg(db, false);
    const readStoreProxy = {
      read: () => structuredClone(before),
      runTransaction: () => {
        throw new Error('Cannot mutate inside a read-only PostgreSQL snapshot.');
      },
      resetDemoData: () => {
        throw new Error('Cannot reset inside a read-only PostgreSQL snapshot.');
      },
      getPresence: (driverId: string) => getEphemeralPresence(driverId),
      listPresence: () => listEphemeralPresence(),
      setPresence: (p: DriverPresence) => setEphemeralPresence(p),
    } as unknown as LocalDurableStore;
    return fn(readStoreProxy);
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${WORKSPACE_TX_LOCK_ID})`);

    const before = await loadDatabaseFromPg(tx, true);
    let working = structuredClone(before);
    let mutated = false;

    const txStoreProxy = {
      read: () => structuredClone(working),
      runTransaction: <R,>(mutator: (draft: DemoDatabase) => R): R => {
        const draft = structuredClone(working);
        const res = mutator(draft);
        working = draft;
        mutated = true;
        return res;
      },
      resetDemoData: (): DemoDatabase => {
        if (!options?.allowReset) {
          throw new Error('resetDemoData is disabled in this context.');
        }
        working = structuredClone(options.allowReset());
        mutated = true;
        return structuredClone(working);
      },
      getPresence: (driverId: string) => getEphemeralPresence(driverId),
      listPresence: () => listEphemeralPresence(),
      setPresence: (p: DriverPresence) => setEphemeralPresence(p),
    } as unknown as LocalDurableStore;

    const result = await fn(txStoreProxy);

    if (mutated) {
      await commitDatabaseDiff(tx, before, working);
    }

    return result;
  });
}

export async function runPgRead<T>(fn: (readStore: LocalDurableStore) => T | Promise<T>): Promise<T> {
  return withPgTransaction(fn, { readOnly: true });
}
