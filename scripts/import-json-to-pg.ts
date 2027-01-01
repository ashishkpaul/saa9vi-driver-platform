import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as dotenv from 'dotenv';
import { closePool, db, getAppMode, validateRuntimeSqlEnv } from '../src/db/index.ts';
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
} from '../src/db/schema.ts';
import { loadDatabaseFromPg } from '../src/db/pgRepository.ts';
import { createSeedDatabase } from '../server/store/seed.ts';
import { RestoreBackupRequestSchema } from '../shared/schemas.ts';
import type { DemoDatabase } from '../shared/types.ts';

dotenv.config();

export interface ImportSummary {
  mode: 'dry-run' | 'apply';
  source: string;
  valid: boolean;
  validationErrors: string[];
  duplicateConflicts: string[];
  counts: {
    regions: number;
    zones: number;
    partners: number;
    drivers: number;
    users: number;
    deliveries: number;
    offers: number;
    assignments: number;
    attempts: number;
    evidence: number;
    verifiers: number;
    trackingSamples: number;
    commandInbox: number;
    outbox: number;
    quarantine: number;
    audit: number;
    reconciliationRuns: number;
    fakeShippingInbox: number;
    seenSignatures: number;
    settingsHistory: number;
    backupHistory: number;
  };
  applied: boolean;
  auditId?: string;
}

function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function collectDuplicateSet<T>(items: T[], keyFn: (x: T) => string, label: string, errors: string[]) {
  const seen = new Set<string>();
  for (const item of items) {
    const k = keyFn(item);
    if (seen.has(k)) errors.push(`Duplicate ${label}: ${k}`);
    seen.add(k);
  }
  return seen;
}

export function validateSnapshotForImport(raw: unknown): {
  valid: boolean;
  errors: string[];
  snapshot?: DemoDatabase;
} {
  const parsed = RestoreBackupRequestSchema.shape.database.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((i) => `${i.path.map(String).join('.') || 'root'}: ${i.message}`),
    };
  }

  const snap = parsed.data as unknown as DemoDatabase;
  const errors: string[] = [];

  const regionIds = collectDuplicateSet(snap.regions, (x) => x.id, 'region.id', errors);
  collectDuplicateSet(snap.regions, (x) => x.code, 'region.code', errors);

  const zoneIds = collectDuplicateSet(snap.zones, (x) => x.id, 'zone.id', errors);
  collectDuplicateSet(snap.zones, (x) => x.code, 'zone.code', errors);

  const partnerIds = collectDuplicateSet(snap.partners, (x) => x.id, 'partner.id', errors);
  collectDuplicateSet(snap.partners, (x) => x.code, 'partner.code', errors);

  const driverIds = collectDuplicateSet(snap.drivers, (x) => x.id, 'driver.id', errors);
  collectDuplicateSet(snap.drivers, (x) => x.code, 'driver.code', errors);

  collectDuplicateSet(snap.users, (x) => x.id, 'user.id', errors);
  collectDuplicateSet(snap.users, (x) => x.email.toLowerCase(), 'user.email', errors);

  const deliveryIds = collectDuplicateSet(snap.deliveries, (x) => x.id, 'delivery.id', errors);
  collectDuplicateSet(snap.deliveries, (x) => x.dispatchRequestId, 'delivery.dispatchRequestId', errors);

  // FK integrity checks
  for (const z of snap.zones) {
    if (!regionIds.has(z.regionId)) errors.push(`Zone ${z.id} references unknown region ${z.regionId}`);
    if (z.localDistanceCapKm > 7) errors.push(`Zone ${z.id} exceeds 7km operational distance cap`);
  }
  for (const d of snap.drivers) {
    if (d.partnerId && !partnerIds.has(d.partnerId)) {
      errors.push(`Driver ${d.id} references unknown partner ${d.partnerId}`);
    }
    for (const zId of d.zoneIds) {
      if (!zoneIds.has(zId)) errors.push(`Driver ${d.id} references unknown zone ${zId}`);
    }
  }
  for (const u of snap.users) {
    if (u.partnerId && !partnerIds.has(u.partnerId)) {
      errors.push(`User ${u.id} references unknown partner ${u.partnerId}`);
    }
    if (u.driverId && !driverIds.has(u.driverId)) {
      errors.push(`User ${u.id} references unknown driver ${u.driverId}`);
    }
  }
  for (const del of snap.deliveries) {
    if (!zoneIds.has(del.operationalZoneId)) {
      errors.push(`Delivery ${del.id} references unknown zone ${del.operationalZoneId}`);
    }
    if (del.assignedDriverId && !driverIds.has(del.assignedDriverId)) {
      errors.push(`Delivery ${del.id} references unknown driver ${del.assignedDriverId}`);
    }
    if (del.assignedPartnerId && !partnerIds.has(del.assignedPartnerId)) {
      errors.push(`Delivery ${del.id} references unknown partner ${del.assignedPartnerId}`);
    }
  }
  for (const o of snap.offers) {
    if (!deliveryIds.has(o.deliveryId)) errors.push(`Offer ${o.id} references unknown delivery ${o.deliveryId}`);
    if (!driverIds.has(o.driverId)) errors.push(`Offer ${o.id} references unknown driver ${o.driverId}`);
    if (!zoneIds.has(o.zoneId)) errors.push(`Offer ${o.id} references unknown zone ${o.zoneId}`);
  }
  for (const a of snap.assignments) {
    if (!deliveryIds.has(a.deliveryId)) errors.push(`Assignment ${a.id} references unknown delivery ${a.deliveryId}`);
    if (!driverIds.has(a.driverId)) errors.push(`Assignment ${a.id} references unknown driver ${a.driverId}`);
  }
  for (const v of snap.verifiers) {
    if (!deliveryIds.has(v.deliveryId)) errors.push(`Verifier ${v.id} references unknown delivery ${v.deliveryId}`);
  }
  for (const e of snap.outbox) {
    if (!deliveryIds.has(e.deliveryId)) errors.push(`Outbox ${e.eventId} references unknown delivery ${e.deliveryId}`);
  }

  return { valid: errors.length === 0, errors, snapshot: errors.length === 0 ? snap : undefined };
}

export async function runJsonImportToPostgres(options: {
  sourceLabel: string;
  rawSnapshot: unknown;
  apply: boolean;
  actorId?: string;
}): Promise<ImportSummary> {
  const validation = validateSnapshotForImport(options.rawSnapshot);
  const emptyCounts: ImportSummary['counts'] = {
    regions: 0,
    zones: 0,
    partners: 0,
    drivers: 0,
    users: 0,
    deliveries: 0,
    offers: 0,
    assignments: 0,
    attempts: 0,
    evidence: 0,
    verifiers: 0,
    trackingSamples: 0,
    commandInbox: 0,
    outbox: 0,
    quarantine: 0,
    audit: 0,
    reconciliationRuns: 0,
    fakeShippingInbox: 0,
    seenSignatures: 0,
    settingsHistory: 0,
    backupHistory: 0,
  };

  if (!validation.valid || !validation.snapshot) {
    return {
      mode: options.apply ? 'apply' : 'dry-run',
      source: options.sourceLabel,
      valid: false,
      validationErrors: validation.errors,
      duplicateConflicts: [],
      counts: emptyCounts,
      applied: false,
    };
  }

  const snap = validation.snapshot;
  const counts: ImportSummary['counts'] = {
    regions: snap.regions.length,
    zones: snap.zones.length,
    partners: snap.partners.length,
    drivers: snap.drivers.length,
    users: snap.users.length,
    deliveries: snap.deliveries.length,
    offers: snap.offers.length,
    assignments: snap.assignments.length,
    attempts: snap.attempts.length,
    evidence: snap.evidence.length,
    verifiers: snap.verifiers.length,
    trackingSamples: snap.trackingSamples.length,
    commandInbox: snap.commandInbox.length,
    outbox: snap.outbox.length,
    quarantine: snap.quarantine.length,
    audit: snap.audit.length,
    reconciliationRuns: snap.reconciliationRuns.length,
    fakeShippingInbox: snap.fakeShippingInbox.length,
    seenSignatures: Object.keys(snap.seenSignatures ?? {}).length,
    settingsHistory: (snap.settingsHistory ?? []).length,
    backupHistory: (snap.backupHistory ?? []).length,
  };

  // Detect collisions with existing PostgreSQL records — never overwrite silently!
  const existing = await loadDatabaseFromPg(db);
  const duplicateConflicts: string[] = [];

  const checkCollision = (table: string, existingIds: Set<string>, incomingIds: string[]) => {
    for (const id of incomingIds) {
      if (existingIds.has(id)) duplicateConflicts.push(`${table}:${id}`);
    }
  };

  checkCollision('regions.id', new Set(existing.regions.map((x) => x.id)), snap.regions.map((x) => x.id));
  checkCollision('regions.code', new Set(existing.regions.map((x) => x.code)), snap.regions.map((x) => x.code));
  checkCollision('zones.id', new Set(existing.zones.map((x) => x.id)), snap.zones.map((x) => x.id));
  checkCollision('partners.id', new Set(existing.partners.map((x) => x.id)), snap.partners.map((x) => x.id));
  checkCollision('drivers.id', new Set(existing.drivers.map((x) => x.id)), snap.drivers.map((x) => x.id));
  checkCollision('users.id', new Set(existing.users.map((x) => x.id)), snap.users.map((x) => x.id));
  checkCollision(
    'users.email',
    new Set(existing.users.map((x) => x.email.toLowerCase())),
    snap.users.map((x) => x.email.toLowerCase())
  );
  checkCollision('deliveries.id', new Set(existing.deliveries.map((x) => x.id)), snap.deliveries.map((x) => x.id));

  if (duplicateConflicts.length > 0 || !options.apply) {
    return {
      mode: options.apply ? 'apply' : 'dry-run',
      source: options.sourceLabel,
      valid: duplicateConflicts.length === 0,
      validationErrors: [],
      duplicateConflicts,
      counts,
      applied: false,
    };
  }

  const auditId = `aud_import_${crypto.randomBytes(4).toString('hex')}`;
  await db.transaction(async (tx) => {
    for (const r of snap.regions) {
      await tx.insert(regions).values({
        id: r.id,
        code: r.code,
        name: r.name,
        description: r.description ?? null,
        active: r.active,
        updatedAt: toDate(r.updatedAt) ?? new Date(),
      });
    }
    for (const z of snap.zones) {
      await tx.insert(operationalZones).values({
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
      });
    }
    for (const p of snap.partners) {
      await tx.insert(fleetPartners).values({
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
      });
    }
    for (const d of snap.drivers) {
      await tx.insert(drivers).values({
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
      });
    }
    for (const u of snap.users) {
      await tx.insert(platformUsers).values({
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
      });
    }
    for (const del of snap.deliveries) {
      await tx.insert(deliveries).values({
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
      });
    }
    for (const o of snap.offers) {
      await tx.insert(driverOffers).values({
        id: o.id,
        deliveryId: o.deliveryId,
        driverId: o.driverId,
        zoneId: o.zoneId,
        offeredAt: toDate(o.offeredAt) ?? new Date(),
        expiresAt: toDate(o.expiresAt) ?? new Date(),
        respondedAt: toDate(o.respondedAt),
        outcome: o.outcome,
        declineReason: o.declineReason ?? null,
      });
    }
    for (const a of snap.assignments) {
      await tx.insert(assignments).values({
        id: a.id,
        deliveryId: a.deliveryId,
        driverId: a.driverId,
        partnerId: a.partnerId,
        assignedAt: toDate(a.assignedAt) ?? new Date(),
        releasedAt: toDate(a.releasedAt),
        releaseReason: a.releaseReason ?? null,
        active: a.active,
      });
    }
    for (const att of snap.attempts) {
      await tx.insert(deliveryAttempts).values({
        id: att.id,
        deliveryId: att.deliveryId,
        attemptNumber: att.attemptNumber,
        driverId: att.driverId,
        outcome: att.outcome,
        reasonCode: att.reasonCode,
        notes: att.notes,
        timestamp: toDate(att.timestamp) ?? new Date(),
        evidenceId: att.evidenceId ?? null,
      });
    }
    for (const ev of snap.evidence) {
      await tx.insert(deliveryEvidence).values({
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
      });
    }
    for (const v of snap.verifiers) {
      await tx.insert(handoverVerifiers).values({
        id: v.id,
        deliveryId: v.deliveryId,
        generation: v.generation,
        saltHex: v.saltHex,
        verifierHex: v.verifierHex,
        algorithmLabel: v.algorithmLabel,
        expiresAt: toDate(v.expiresAt) ?? new Date(),
        consumedAt: toDate(v.consumedAt),
        createdAt: toDate(v.createdAt) ?? new Date(),
      });
    }
    for (const t of snap.trackingSamples) {
      await tx.insert(trackingSamples).values({
        id: t.id,
        deliveryId: t.deliveryId,
        driverId: t.driverId,
        locationJson: t.location,
        recordedAt: toDate(t.recordedAt) ?? new Date(),
        source: t.source,
      });
    }
    for (const c of snap.commandInbox) {
      await tx.insert(commandInbox).values({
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
      });
    }
    for (const o of snap.outbox) {
      await tx.insert(outboxEvents).values({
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
      });
    }
    for (const q of snap.quarantine) {
      await tx.insert(quarantinedEvents).values({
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
      });
    }
    for (const a of snap.audit) {
      await tx.insert(auditRecords).values({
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
      });
    }
    for (const r of snap.reconciliationRuns) {
      await tx.insert(reconciliationRuns).values({
        id: r.id,
        ranAt: toDate(r.ranAt) ?? new Date(),
        checkedCommands: r.checkedCommands,
        checkedDeliveries: r.checkedDeliveries,
        checkedOutbox: r.checkedOutbox,
        issuesJson: r.issues,
      });
    }
    for (const f of snap.fakeShippingInbox) {
      await tx.insert(fakeShippingInbox).values({
        dispatchRequestId: f.dispatchRequestId,
        fulfillmentRef: f.fulfillmentRef,
        channelId: f.channelId,
        deliveryId: f.deliveryId,
        lastKnownDriverState: f.lastKnownDriverState,
        receivedEventIds: f.receivedEventIds,
        lastEvent: f.lastEvent ?? null,
        simulatedPlaintextCode: f.simulatedPlaintextCode ?? null,
        simulatedVerifierGeneration: f.simulatedVerifierGeneration,
        note: f.note,
        updatedAt: toDate(f.updatedAt) ?? new Date(),
      });
    }
    for (const [replayKey, recordedAt] of Object.entries(snap.seenSignatures ?? {})) {
      await tx.insert(seenSignatures).values({ replayKey, recordedAt: toDate(recordedAt) ?? new Date() });
    }
    if (snap.settings) {
      await tx
        .insert(platformSettingsTable)
        .values({
          id: 'global',
          version: snap.settings.version,
          settingsJson: snap.settings,
          updatedBy: snap.settings.updatedBy,
          updatedAt: toDate(snap.settings.updatedAt) ?? new Date(),
        })
        .onConflictDoNothing();
    }
    for (const rev of snap.settingsHistory ?? []) {
      await tx.insert(settingsRevisions).values({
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
      });
    }
    for (const b of snap.backupHistory ?? []) {
      await tx.insert(backupRecords).values({
        id: b.id,
        label: b.label,
        operation: b.operation ?? 'EXPORT',
        createdBy: b.createdBy,
        createdAt: toDate(b.createdAt) ?? new Date(),
        sizeBytes: b.sizeBytes,
        checksumSha256: b.checksumSha256,
        recordCountsJson: b.recordCounts,
        note: b.note,
      });
    }

    await tx.insert(auditRecords).values({
      id: auditId,
      actorId: options.actorId ?? 'cli_import_json_to_pg',
      actorRole: 'SYSTEM',
      action: 'JSON_IMPORT_APPLIED',
      targetType: 'INFRA',
      targetId: 'postgres',
      reason: `Explicit transactional import from ${options.sourceLabel}`,
      correlationId: `mig_${crypto.randomBytes(4).toString('hex')}`,
      summary: `Imported ${counts.regions} regions, ${counts.zones} zones, ${counts.partners} partners, ${counts.drivers} drivers, ${counts.users} users, ${counts.deliveries} deliveries into PostgreSQL without overwriting existing rows.`,
      isOverride: false,
      timestamp: new Date(),
    });
  });

  return {
    mode: 'apply',
    source: options.sourceLabel,
    valid: true,
    validationErrors: [],
    duplicateConflicts: [],
    counts,
    applied: true,
    auditId,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const useSeed = args.includes('--seed');
  const fileArg = args.find((a) => a.startsWith('--file='))?.slice('--file='.length);

  if (useSeed && getAppMode() === 'production' && apply) {
    console.error('Refusing to --seed --apply when APP_MODE=production.');
    process.exit(1);
  }

  const sqlEnv = validateRuntimeSqlEnv();
  if (!sqlEnv.valid) {
    console.error(`Missing required SQL env vars: ${sqlEnv.missing.join(', ')}`);
    process.exit(1);
  }

  let rawSnapshot: unknown;
  let sourceLabel: string;

  if (useSeed) {
    rawSnapshot = createSeedDatabase();
    sourceLabel = 'server/store/seed.ts:createSeedDatabase()';
  } else {
    const targetPath = path.resolve(process.cwd(), fileArg ?? '.demo-data/saa9vi-driver-platform-db.json');
    if (!fs.existsSync(targetPath)) {
      console.error(`Source JSON file not found: ${targetPath}`);
      process.exit(1);
    }
    rawSnapshot = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    sourceLabel = targetPath;
  }

  const summary = await runJsonImportToPostgres({ sourceLabel, rawSnapshot, apply });
  console.log(JSON.stringify(summary, null, 2));

  await closePool();
  if (!summary.valid || summary.duplicateConflicts.length > 0) {
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    await closePool();
    process.exit(1);
  });
}
