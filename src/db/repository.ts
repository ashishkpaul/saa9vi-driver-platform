import crypto from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from './index.ts';
import {
  assignments,
  auditRecords,
  authSessions,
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
  DemoDatabase,
  PlatformRole,
  PlatformUser,
} from '../../shared/types.ts';
import { createDefaultPlatformSettings, createSeedDatabase } from '../../server/store/seed.ts';

function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Atomic Firebase Auth user sync / link.
 * - If an account already exists with this email, links the Firebase UID while preserving role & scope.
 * - Otherwise inserts a least-privilege ZONE_ADMIN with empty zone scope (no override permissions).
 */
export async function upsertFirebaseUser(
  uid: string,
  email: string,
  displayName?: string
): Promise<PlatformUser> {
  const normalizedEmail = email.trim().toLowerCase();
  try {
    const existingByUid = await db
      .select()
      .from(platformUsers)
      .where(eq(platformUsers.uid, uid))
      .limit(1);

    if (existingByUid[0]) {
      const updated = await db
        .update(platformUsers)
        .set({ lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(platformUsers.id, existingByUid[0].id))
        .returning();
      return rowToPlatformUser(updated[0]);
    }

    const existingByEmail = await db
      .select()
      .from(platformUsers)
      .where(eq(platformUsers.email, normalizedEmail))
      .limit(1);

    if (existingByEmail[0]) {
      const linked = await db
        .update(platformUsers)
        .set({ uid, lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(platformUsers.id, existingByEmail[0].id))
        .returning();
      return rowToPlatformUser(linked[0]);
    }

    const newId = `usr_fb_${crypto.randomBytes(6).toString('hex')}`;
    const inserted = await db
      .insert(platformUsers)
      .values({
        id: newId,
        uid,
        email: normalizedEmail,
        name: (displayName?.trim() || normalizedEmail.split('@')[0] || 'Saa9vi Operator').slice(0, 100),
        role: 'ZONE_ADMIN',
        active: true,
        assignedRegionIds: [],
        assignedZoneIds: [],
        partnerId: null,
        driverId: null,
        canOverride: false,
        lastLoginAt: new Date(),
        invitedBy: 'FIREBASE_AUTH',
        statusReason: 'Authenticated via Google/Firebase; awaiting Super Admin role/zone assignment.',
      })
      .onConflictDoUpdate({
        target: platformUsers.uid,
        set: { lastLoginAt: new Date(), updatedAt: new Date() },
      })
      .returning();

    return rowToPlatformUser(inserted[0]);
  } catch (error) {
    console.error('Database Firebase user upsert failed:', error);
    throw new Error('Unable to synchronize user account. Please try again later.', { cause: error });
  }
}

function rowToPlatformUser(row: typeof platformUsers.$inferSelect): PlatformUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as PlatformRole,
    active: row.active,
    assignedRegionIds: row.assignedRegionIds ?? [],
    assignedZoneIds: row.assignedZoneIds ?? [],
    partnerId: row.partnerId,
    driverId: row.driverId,
    canOverride: row.canOverride,
    lastLoginAt: toIso(row.lastLoginAt),
    invitedBy: row.invitedBy,
    statusReason: row.statusReason ?? undefined,
    updatedAt: row.updatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Durable PostgreSQL auth session management (stores SHA-256 token hash only).
 */
export async function createDurableSession(userId: string, token: string): Promise<{ sessionId: string }> {
  try {
    const sessionId = `ses_${crypto.randomBytes(6).toString('hex')}`;
    await db.insert(authSessions).values({
      sessionId,
      tokenHash: hashSessionToken(token),
      userId,
      issuedAt: new Date(),
      lastSeenAt: new Date(),
    });
    return { sessionId };
  } catch (error) {
    console.error('Database session insert failed:', error);
    throw new Error('Unable to persist session. Please try again later.', { cause: error });
  }
}

export async function revokeDurableSession(token: string): Promise<void> {
  try {
    await db
      .update(authSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(authSessions.tokenHash, hashSessionToken(token)), isNull(authSessions.revokedAt)));
  } catch (error) {
    console.error('Database session revoke failed:', error);
    throw new Error('Unable to revoke session. Please try again later.', { cause: error });
  }
}

export async function revokeAllDurableSessionsForUser(userId: string): Promise<number> {
  try {
    const rows = await db
      .update(authSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)))
      .returning({ sessionId: authSessions.sessionId });
    return rows.length;
  } catch (error) {
    console.error('Database bulk session revoke failed:', error);
    throw new Error('Unable to revoke user sessions. Please try again later.', { cause: error });
  }
}

/**
 * Idempotently seeds Cloud SQL PostgreSQL tables inside one transaction if empty.
 */
export async function seedPostgresIfEmpty(): Promise<{ seeded: boolean }> {
  try {
    const existing = await db.select({ id: regions.id }).from(regions).limit(1);
    if (existing.length > 0) {
      return { seeded: false };
    }
    const seed = createSeedDatabase();
    await persistDatabaseSnapshotToPostgres(seed);
    return { seeded: true };
  } catch (error) {
    console.error('Database seed failed:', error);
    throw new Error('Unable to initialize database seed data. Please try again later.', { cause: error });
  }
}

/**
 * Transactional persistence of full normalized DemoDatabase state into PostgreSQL.
 * Commits inside a single PostgreSQL transaction so API and worker never see partial writes.
 */
export async function persistDatabaseSnapshotToPostgres(snapshot: DemoDatabase): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      for (const r of snapshot.regions) {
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
            set: { code: r.code, name: r.name, description: r.description ?? null, active: r.active, updatedAt: toDate(r.updatedAt) ?? new Date() },
          });
      }

      for (const z of snapshot.zones) {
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
              name: z.name,
              description: z.description ?? null,
              pincodes: z.pincodes,
              enabled: z.enabled,
              localDistanceCapKm: String(z.localDistanceCapKm),
              maxDeliveryAttempts: z.maxDeliveryAttempts,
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

      for (const p of snapshot.partners) {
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
              displayName: p.displayName,
              verificationState: p.verificationState,
              zoneIds: p.zoneIds,
              dailyCapacity: p.dailyCapacity,
              contactRef: p.contactRef,
              complianceRef: p.complianceRef,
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

      for (const d of snapshot.drivers) {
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
              name: d.name,
              partnerId: d.partnerId,
              zoneIds: d.zoneIds,
              verificationState: d.verificationState,
              documentsJson: d.documents ?? [],
              statusReason: d.statusReason ?? null,
              updatedAt: toDate(d.updatedAt) ?? new Date(),
            },
          });
      }

      for (const u of snapshot.users) {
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
              name: u.name,
              role: u.role,
              active: u.active,
              assignedRegionIds: u.assignedRegionIds,
              assignedZoneIds: u.assignedZoneIds,
              partnerId: u.partnerId,
              driverId: u.driverId,
              canOverride: u.canOverride,
              lastLoginAt: toDate(u.lastLoginAt),
              statusReason: u.statusReason ?? null,
              updatedAt: toDate(u.updatedAt) ?? new Date(),
            },
          });
      }

      for (const del of snapshot.deliveries) {
        await tx
          .insert(deliveries)
          .values({
            id: del.id,
            dispatchRequestId: del.dispatchRequestId,
            saa9viFulfillmentRef: del.saa9viFulfillmentRef,
            channelId: del.channelId,
            saa9viZoneId: del.saa9viZoneId,
            operationalZoneId: del.operationalZoneId,
            providerLane: del.providerLane,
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
              dropJson: del.drop,
              dropMaskedAt: toDate(del.dropMaskedAt),
              assignedDriverId: del.assignedDriverId,
              assignedPartnerId: del.assignedPartnerId,
              currentVerifierGeneration: del.currentVerifierGeneration,
              physicalAttemptCount: del.physicalAttemptCount,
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

      for (const o of snapshot.offers) {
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
            set: { respondedAt: toDate(o.respondedAt), outcome: o.outcome, declineReason: o.declineReason ?? null },
          });
      }

      for (const a of snapshot.assignments) {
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
            set: { releasedAt: toDate(a.releasedAt), releaseReason: a.releaseReason ?? null, active: a.active },
          });
      }

      for (const att of snapshot.attempts) {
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

      for (const ev of snapshot.evidence) {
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

      for (const v of snapshot.verifiers) {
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

      for (const t of snapshot.trackingSamples) {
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

      for (const c of snapshot.commandInbox) {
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
              outcomeCode: c.outcomeCode ?? null,
              errorMessage: c.errorMessage ?? null,
              attempts: c.attempts,
            },
          });
      }

      for (const o of snapshot.outbox) {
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

      for (const q of snapshot.quarantine) {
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

      for (const a of snapshot.audit) {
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

      for (const rec of snapshot.reconciliationRuns) {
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

      for (const fsRow of snapshot.fakeShippingInbox) {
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

      for (const [replayKey, recordedAt] of Object.entries(snapshot.seenSignatures ?? {})) {
        await tx
          .insert(seenSignatures)
          .values({ replayKey, recordedAt: toDate(recordedAt) ?? new Date() })
          .onConflictDoNothing();
      }

      const activeSettings = snapshot.settings ?? createDefaultPlatformSettings();
      await tx
        .insert(platformSettingsTable)
        .values({
          id: 'global',
          version: activeSettings.version,
          settingsJson: activeSettings,
          updatedBy: activeSettings.updatedBy,
          updatedAt: toDate(activeSettings.updatedAt) ?? new Date(),
        })
        .onConflictDoUpdate({
          target: platformSettingsTable.id,
          set: {
            version: activeSettings.version,
            settingsJson: activeSettings,
            updatedBy: activeSettings.updatedBy,
            updatedAt: toDate(activeSettings.updatedAt) ?? new Date(),
          },
        });

      for (const rev of snapshot.settingsHistory ?? []) {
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

      for (const bkp of snapshot.backupHistory ?? []) {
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
    });
  } catch (error) {
    console.error('PostgreSQL snapshot persistence transaction failed:', error);
    throw new Error('Database transaction failed. Please try again later.', { cause: error });
  }
}

export async function loadSettingsFromPostgres() {
  try {
    const [current] = await db
      .select()
      .from(platformSettingsTable)
      .where(eq(platformSettingsTable.id, 'global'))
      .limit(1);
    const history = await db
      .select()
      .from(settingsRevisions)
      .orderBy(desc(settingsRevisions.version))
      .limit(100);
    return {
      settings: current?.settingsJson ?? null,
      history,
    };
  } catch (error) {
    console.error('Database settings fetch failed:', error);
    throw new Error('Unable to load platform settings from database.', { cause: error });
  }
}
