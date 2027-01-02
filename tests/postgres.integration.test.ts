import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { eq, inArray, sql } from 'drizzle-orm';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { createApiRouter } from '../server/app.ts';
import { CreateDeliveryResponseSchema } from '../shared/schemas.ts';
import {
  checkDatabaseHealth,
  closePool,
  db,
  evaluateMigrationStatusFromFs,
  getPool,
  isPostgresConfigured,
} from '../src/db/index.ts';
import {
  assignments,
  auditRecords,
  authSessions,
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
  platformUsers,
  quarantinedEvents,
  regions,
  seenSignatures,
  trackingSamples,
  workerHeartbeats,
} from '../src/db/schema.ts';
import { hashSessionToken, revokeAllDurableSessionsForUser } from '../src/db/authRepository.ts';
import { withPgTransaction } from '../src/db/pgRepository.ts';
import { claimPendingOutboxEvents, runPgWorkerCycle } from '../src/db/pgWorker.ts';
import {
  computeHandoverVerifierDigest,
  HANDOVER_VERIFIER_ALGORITHM_V1,
} from '../server/modules/handover/verifier.ts';
import { getServiceSigningKeyId, signPayloadHmacSha256 } from '../server/modules/signing/hmac.ts';
import { runJsonImportToPostgres, validateSnapshotForImport } from '../scripts/import-json-to-pg.ts';
import {
  parseExpectedSchemaFromMigrations,
  readMigrationJournal,
  verifySchemaParityForBaseline,
} from '../scripts/migrate.ts';
import { inspectFirebaseConfig } from '../src/lib/firebase-config-check.ts';
import { createSeedDatabase } from '../server/store/seed.ts';

if (process.env.CI === 'true' && !isPostgresConfigured()) {
  throw new Error(
    'CI=true requires PostgreSQL env vars (SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME) so integration tests are never skipped.'
  );
}

const SKIP_PG = !isPostgresConfigured();

describe('Versioned migration journal & Firebase non-secret config checks', () => {
  it('Migration journal contains baseline and tracking index SQL with SHA-256 hashes', () => {
    const entries = readMigrationJournal();
    assert.ok(entries.length >= 3);
    assert.equal(entries[0].tag, '0000_initial_postgres_cutover');
    assert.match(entries[0].hash, /^[0-9a-f]{64}$/);
    assert.equal(entries[1].tag, '0001_tracking_samples_idx');
    assert.match(entries[1].hash, /^[0-9a-f]{64}$/);
    assert.equal(entries[2].tag, '0002_nullable_provider_lane');
    assert.match(entries[2].hash, /^[0-9a-f]{64}$/);

    // Schema parser captures all 24 tables and 8 non-PK indexes from migrations
    const expected = parseExpectedSchemaFromMigrations();
    assert.equal(expected.missingSqlTags.length, 0);
    assert.equal(Object.keys(expected.tables).length, 24);
    assert.equal(expected.indexes.length, 8);
    assert.ok(expected.indexes.some((i) => i.name === 'idx_tracking_delivery_recorded' && i.table === 'tracking_samples'));

    // Fail closed when a referenced migration SQL file is missing
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saa9vi-base-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'meta'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'meta', '_journal.json'),
        JSON.stringify({ entries: [{ idx: 0, version: '7', when: 1, tag: '0000_missing_baseline' }] }),
        'utf8'
      );
      const broken = parseExpectedSchemaFromMigrations(tmpDir);
      assert.deepEqual(broken.missingSqlTags, ['0000_missing_baseline']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Fail-closed migration evaluator rejects missing journal, corrupt journal, missing SQL, and hash drift', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saa9vi-mig-'));
    try {
      // Missing journal -> UNKNOWN
      const missingJournal = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set(),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(missingJournal.migrationStatus, 'UNKNOWN');
      assert.ok(missingJournal.migrationError);

      // Corrupt JSON journal -> UNKNOWN
      fs.mkdirSync(path.join(tmpDir, 'meta'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'meta', '_journal.json'), '{not-json', 'utf8');
      const badJson = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set(),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(badJson.migrationStatus, 'UNKNOWN');

      // Empty entries -> UNKNOWN
      fs.writeFileSync(path.join(tmpDir, 'meta', '_journal.json'), JSON.stringify({ entries: [] }), 'utf8');
      const emptyEntries = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set(),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(emptyEntries.migrationStatus, 'UNKNOWN');

      // Missing SQL file -> DRIFT_DETECTED
      fs.writeFileSync(
        path.join(tmpDir, 'meta', '_journal.json'),
        JSON.stringify({ entries: [{ tag: '0000_missing' }] }),
        'utf8'
      );
      const missingSql = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set(),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(missingSql.migrationStatus, 'DRIFT_DETECTED');
      assert.ok(missingSql.driftedMigrationTags.includes('missing_sql:0000_missing'));

      // Valid SQL file with unknown applied hash -> DRIFT_DETECTED
      const sqlContent = 'SELECT 1;';
      fs.writeFileSync(path.join(tmpDir, '0000_missing.sql'), sqlContent, 'utf8');
      const goodHash = crypto.createHash('sha256').update(sqlContent).digest('hex');
      const drifted = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set([goodHash, 'deadbeef'.repeat(8)]),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(drifted.migrationStatus, 'DRIFT_DETECTED');

      // Missing applied hash -> PENDING_MIGRATIONS
      const pending = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set(),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(pending.migrationStatus, 'PENDING_MIGRATIONS');
      assert.deepEqual(pending.pendingMigrationTags, ['0000_missing']);

      // Exact verified match -> UP_TO_DATE
      const upToDate = await evaluateMigrationStatusFromFs({
        appliedHashes: new Set([goodHash]),
        missingTables: [],
        migrationsDir: tmpDir,
      });
      assert.equal(upToDate.migrationStatus, 'UP_TO_DATE');
      assert.equal(upToDate.pendingMigrationTags.length, 0);
      assert.equal(upToDate.driftedMigrationTags.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Firebase structural check requires explicit Admin SDK projectId without exposing secret values', () => {
    const missingUndefined = inspectFirebaseConfig(undefined);
    assert.equal(missingUndefined.configured, false);
    assert.equal(missingUndefined.hasAdminProjectId, false);
    assert.equal(missingUndefined.clientAdminProjectMatch, false);

    const missingNull = inspectFirebaseConfig(null);
    assert.equal(missingNull.configured, false);
    assert.equal(missingNull.hasAdminProjectId, false);
    assert.equal(missingNull.clientAdminProjectMatch, false);

    const missingBlank = inspectFirebaseConfig('   ');
    assert.equal(missingBlank.configured, false);
    assert.equal(missingBlank.hasAdminProjectId, false);

    const mismatch = inspectFirebaseConfig('other-project');
    assert.equal(mismatch.configured, false);
    assert.equal(mismatch.hasAdminProjectId, true);
    assert.equal(mismatch.clientAdminProjectMatch, false);

    const result = inspectFirebaseConfig('buylits-4d100');
    assert.equal(result.configured, true);
    assert.equal(result.projectId, 'buylits-4d100');
    assert.equal(result.adminProjectId, 'buylits-4d100');
    assert.equal(result.hasAdminProjectId, true);
    assert.equal(result.authDomainMatchesProject, true);
    assert.equal(result.clientAdminProjectMatch, true);
    assert.equal(result.hasOAuthClientId, true);
    assert.equal('apiKey' in (result as unknown as Record<string, unknown>), false);
  });
});

function startTestServer(router: express.Router): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use('/api', router);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

async function jsonReq(baseUrl: string, path: string, options: RequestInit = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, body, headers: res.headers };
}

describe('PostgreSQL Authentication, Persistence, Security & Worker Integration', { skip: SKIP_PG }, () => {
  const P = `pgt_${crypto.randomBytes(3).toString('hex')}`;
  const ids = {
    region: `${P}_reg`,
    zoneA: `${P}_zA`,
    zoneB: `${P}_zB`,
    partnerA: `${P}_pA`,
    partnerB: `${P}_pB`,
    driverA: `${P}_dA`,
    driverB: `${P}_dB`,
    superUser: `${P}_uSuper`,
    zoneAdminA: `${P}_uZoneA`,
    partnerAdminA: `${P}_uPartA`,
    riderA: `${P}_uRiderA`,
    riderB: `${P}_uRiderB`,
    suspendedUser: `${P}_uSusp`,
    unlinkedUser: `${P}_uUnlink`,
    pendingFbEmail: `${P}_pending@example.test`,
    linkedFbUid: `${P}_uid_linked`,
    conflictFbUid: `${P}_uid_conflict`,
    delZoneA: `${P}_delA`,
    delZoneB: `${P}_delB`,
    delRiderB: `${P}_delRB`,
    delRace: `${P}_delRace`,
    offerRaceA: `${P}_offRaceA`,
    offerRaceB: `${P}_offRaceB`,
    verifierRace: `${P}_verRace`,
    outbox1: crypto.randomUUID(),
    outbox2: crypto.randomUUID(),
    outboxStale: crypto.randomUUID(),
    outboxFail: crypto.randomUUID(),
    workerA: `${P}_wkA`,
    workerB: `${P}_wkB`,
  };

  let createdPendingUserId: string | null = null;
  const createdIntegrationDeliveryIds: string[] = [];
  const createdReplayKeys: string[] = [];
  const createdCommandIdempotencyKeys: string[] = [];

  before(async () => {
    const now = new Date();
    const future = new Date(Date.now() + 3600_000);
    await db.insert(regions).values({
      id: ids.region,
      code: `${P}-REG`,
      name: 'PG Test Region',
      active: true,
      updatedAt: now,
    });
    await db.insert(operationalZones).values([
      {
        id: ids.zoneA,
        code: `${P}-ZA`,
        regionId: ids.region,
        name: 'Zone A',
        pincodes: ['560001'],
        enabled: true,
        localDistanceCapKm: '7.00',
        maxDeliveryAttempts: 2,
        maxPinAccuracyM: 100,
        centerLat: 12.97,
        centerLng: 77.6,
        radiusKm: '7.00',
        activeCapacityLimit: 40,
        saa9viDispatchZoneRef: 'REF-A',
        updatedAt: now,
      },
      {
        id: ids.zoneB,
        code: `${P}-ZB`,
        regionId: ids.region,
        name: 'Zone B',
        pincodes: ['560002'],
        enabled: true,
        localDistanceCapKm: '7.00',
        maxDeliveryAttempts: 2,
        maxPinAccuracyM: 100,
        centerLat: 12.98,
        centerLng: 77.62,
        radiusKm: '7.00',
        activeCapacityLimit: 40,
        saa9viDispatchZoneRef: 'REF-B',
        updatedAt: now,
      },
    ]);
    await db.insert(fleetPartners).values([
      {
        id: ids.partnerA,
        code: `${P}-PA`,
        displayName: 'Partner A',
        legalName: 'Partner A Pvt Ltd',
        verificationState: 'APPROVED',
        zoneIds: [ids.zoneA],
        dailyCapacity: 50,
        contactRef: 'ops-a@test',
        complianceRef: 'CMP-A',
        internalNotes: 'SECRET_INTERNAL_OPS_NOTE',
      },
      {
        id: ids.partnerB,
        code: `${P}-PB`,
        displayName: 'Partner B',
        legalName: 'Partner B Pvt Ltd',
        verificationState: 'APPROVED',
        zoneIds: [ids.zoneB],
        dailyCapacity: 50,
        contactRef: 'ops-b@test',
        complianceRef: 'CMP-B',
        internalNotes: 'SECRET_B_NOTE',
      },
    ]);
    await db.insert(drivers).values([
      {
        id: ids.driverA,
        code: `${P}-DA`,
        name: 'Driver A',
        phoneMasked: '••••1111',
        vehicleLabel: 'EV Scooter A',
        partnerId: ids.partnerA,
        zoneIds: [ids.zoneA],
        verificationState: 'APPROVED',
      },
      {
        id: ids.driverB,
        code: `${P}-DB`,
        name: 'Driver B',
        phoneMasked: '••••2222',
        vehicleLabel: 'EV Scooter B',
        partnerId: ids.partnerB,
        zoneIds: [ids.zoneB],
        verificationState: 'APPROVED',
      },
    ]);
    await db.insert(platformUsers).values([
      {
        id: ids.superUser,
        uid: `${P}_uid_super`,
        email: `${P}_super@example.test`,
        name: 'PG Super Admin',
        role: 'SUPER_ADMIN',
        active: true,
        assignedRegionIds: [ids.region],
        assignedZoneIds: [ids.zoneA, ids.zoneB],
        canOverride: true,
      },
      {
        id: ids.zoneAdminA,
        uid: `${P}_uid_zonea`,
        email: `${P}_zonea@example.test`,
        name: 'PG Zone Admin A',
        role: 'ZONE_ADMIN',
        active: true,
        assignedRegionIds: [],
        assignedZoneIds: [ids.zoneA],
        canOverride: false,
      },
      {
        id: ids.partnerAdminA,
        uid: `${P}_uid_parta`,
        email: `${P}_parta@example.test`,
        name: 'PG Partner Admin A',
        role: 'PARTNER_ADMIN',
        active: true,
        assignedRegionIds: [],
        assignedZoneIds: [],
        partnerId: ids.partnerA,
        canOverride: false,
      },
      {
        id: ids.riderA,
        uid: `${P}_uid_ridera`,
        email: `${P}_ridera@example.test`,
        name: 'PG Rider A',
        role: 'RIDER',
        active: true,
        assignedRegionIds: [],
        assignedZoneIds: [],
        driverId: ids.driverA,
        canOverride: false,
      },
      {
        id: ids.riderB,
        uid: `${P}_uid_riderb`,
        email: `${P}_riderb@example.test`,
        name: 'PG Rider B',
        role: 'RIDER',
        active: true,
        assignedRegionIds: [],
        assignedZoneIds: [],
        driverId: ids.driverB,
        canOverride: false,
      },
      {
        id: ids.suspendedUser,
        uid: `${P}_uid_susp`,
        email: `${P}_susp@example.test`,
        name: 'PG Suspended',
        role: 'ZONE_ADMIN',
        active: false,
        assignedRegionIds: [],
        assignedZoneIds: [ids.zoneA],
        canOverride: false,
      },
      {
        id: ids.unlinkedUser,
        uid: null,
        email: `${P}_unlink@example.test`,
        name: 'PG Invited Unlinked',
        role: 'ZONE_ADMIN',
        active: true,
        assignedRegionIds: [],
        assignedZoneIds: [ids.zoneA],
        canOverride: false,
      },
    ]);

    const contact = {
      label: 'Test Contact',
      phone: '+919999990000',
      addressLine: '123 Test St',
      pincode: '560001',
      location: { lat: 12.97, lng: 77.6, accuracyM: 10 },
      coordSource: 'BUYER_PIN' as const,
    };

    await db.insert(deliveries).values([
      {
        id: ids.delZoneA,
        dispatchRequestId: `${P}_dispA`,
        saa9viFulfillmentRef: 'FUL-A',
        channelId: 'ch_test',
        saa9viZoneId: 'sz_a',
        operationalZoneId: ids.zoneA,
        providerLane: 'LOCAL_FLEET_PARTNER',
        state: 'ACCEPTED',
        distanceKm: '3.20',
        pickupJson: contact,
        dropJson: contact,
        acceptanceWindowExpiresAt: future,
        assignedDriverId: ids.driverA,
        assignedPartnerId: ids.partnerA,
      },
      {
        id: ids.delZoneB,
        dispatchRequestId: `${P}_dispB`,
        saa9viFulfillmentRef: 'FUL-B',
        channelId: 'ch_test',
        saa9viZoneId: 'sz_b',
        operationalZoneId: ids.zoneB,
        providerLane: 'LOCAL_FLEET_PARTNER',
        state: 'ACCEPTED',
        distanceKm: '4.10',
        pickupJson: contact,
        dropJson: contact,
        acceptanceWindowExpiresAt: future,
        assignedDriverId: ids.driverB,
        assignedPartnerId: ids.partnerB,
      },
      {
        id: ids.delRiderB,
        dispatchRequestId: `${P}_dispRB`,
        saa9viFulfillmentRef: 'FUL-RB',
        channelId: 'ch_test',
        saa9viZoneId: 'sz_a',
        operationalZoneId: ids.zoneA,
        providerLane: 'LOCAL_FLEET_PARTNER',
        state: 'PICKED_UP',
        distanceKm: '2.50',
        pickupJson: contact,
        dropJson: contact,
        acceptanceWindowExpiresAt: future,
        assignedDriverId: ids.driverB,
        assignedPartnerId: ids.partnerB,
      },
      {
        id: ids.delRace,
        dispatchRequestId: `${P}_dispRace`,
        saa9viFulfillmentRef: 'FUL-RACE',
        channelId: 'ch_test',
        saa9viZoneId: 'sz_a',
        operationalZoneId: ids.zoneA,
        providerLane: 'LOCAL_FLEET_PARTNER',
        state: 'ASSIGNING',
        distanceKm: '2.10',
        pickupJson: contact,
        dropJson: contact,
        acceptanceWindowExpiresAt: future,
        assignedDriverId: null,
        assignedPartnerId: null,
      },
    ]);
    await db.insert(driverOffers).values([
      {
        id: ids.offerRaceA,
        deliveryId: ids.delRace,
        driverId: ids.driverA,
        zoneId: ids.zoneA,
        offeredAt: now,
        expiresAt: future,
        outcome: 'PENDING',
      },
      {
        id: ids.offerRaceB,
        deliveryId: ids.delRace,
        driverId: ids.driverB,
        zoneId: ids.zoneA,
        offeredAt: now,
        expiresAt: future,
        outcome: 'PENDING',
      },
    ]);
  });

  after(async () => {
    const allDeliveryIds = [
      ids.delZoneA,
      ids.delZoneB,
      ids.delRiderB,
      ids.delRace,
      ...createdIntegrationDeliveryIds,
    ];
    try {
      await db.delete(trackingSamples).where(inArray(trackingSamples.deliveryId, allDeliveryIds));
      await db.delete(deliveryAttempts).where(inArray(deliveryAttempts.deliveryId, allDeliveryIds));
      await db.delete(deliveryEvidence).where(inArray(deliveryEvidence.deliveryId, allDeliveryIds));
      await db.delete(handoverVerifiers).where(inArray(handoverVerifiers.deliveryId, allDeliveryIds));
      await db.delete(assignments).where(inArray(assignments.deliveryId, allDeliveryIds));
      await db.delete(driverOffers).where(inArray(driverOffers.deliveryId, allDeliveryIds));
      await db.delete(quarantinedEvents).where(inArray(quarantinedEvents.deliveryId, allDeliveryIds));
      await db.delete(quarantinedEvents).where(inArray(quarantinedEvents.eventId, [ids.outbox1, ids.outbox2, ids.outboxStale, ids.outboxFail]));
      await db.delete(outboxEvents).where(inArray(outboxEvents.deliveryId, allDeliveryIds));
      await db.delete(outboxEvents).where(inArray(outboxEvents.eventId, [ids.outbox1, ids.outbox2, ids.outboxStale, ids.outboxFail]));
      if (createdCommandIdempotencyKeys.length > 0) {
        await db.delete(commandInbox).where(inArray(commandInbox.idempotencyKey, createdCommandIdempotencyKeys));
      }
      await db.delete(commandInbox).where(inArray(commandInbox.deliveryId, allDeliveryIds));
      if (createdReplayKeys.length > 0) {
        await db.delete(seenSignatures).where(inArray(seenSignatures.replayKey, createdReplayKeys));
      }
      await db.delete(auditRecords).where(
        inArray(auditRecords.targetId, [
          ...allDeliveryIds,
          ids.offerRaceA,
          ids.offerRaceB,
          ...createdCommandIdempotencyKeys,
        ])
      );
      await db.delete(workerHeartbeats).where(inArray(workerHeartbeats.workerId, [ids.workerA, ids.workerB]));
      await db.delete(fakeShippingInbox).where(eq(fakeShippingInbox.dispatchRequestId, `${P}_dispA`));
      await db.delete(deliveries).where(inArray(deliveries.id, allDeliveryIds));
      const userIdsToRemove = [
        ids.superUser,
        ids.zoneAdminA,
        ids.partnerAdminA,
        ids.riderA,
        ids.riderB,
        ids.suspendedUser,
        ids.unlinkedUser,
        ...(createdPendingUserId ? [createdPendingUserId] : []),
      ];
      await db.delete(authSessions).where(inArray(authSessions.userId, userIdsToRemove));
      await db.delete(platformUsers).where(inArray(platformUsers.id, userIdsToRemove));
      await db.delete(drivers).where(inArray(drivers.id, [ids.driverA, ids.driverB]));
      await db.delete(fleetPartners).where(inArray(fleetPartners.id, [ids.partnerA, ids.partnerB]));
      await db.delete(operationalZones).where(inArray(operationalZones.id, [ids.zoneA, ids.zoneB]));
      await db.delete(regions).where(eq(regions.id, ids.region));
    } finally {
      await closePool();
    }
  });

  it('Database health reports connected and honest versioned migration status', async () => {
    const health = await checkDatabaseHealth();
    assert.equal(health.configured, true);
    assert.equal(health.connected, true);
    assert.equal(health.requiredTablesPresent, true);
    assert.equal(health.missingTables.length, 0);
    if (process.env.CI === 'true') {
      assert.equal(health.trackerTablePresent, true);
      assert.equal(health.migrationStatus, 'UP_TO_DATE');
      assert.equal(health.pendingMigrationCount, 0);
    } else {
      assert.ok(['UP_TO_DATE', 'UNTRACKED_EXISTING_SCHEMA'].includes(health.migrationStatus));
    }
  });

  it('Firebase Auth enforces token checks, UID linking, pending-approval gate, suspended rejection, and demo lockout', async () => {
    const mockVerifier = async (token: string): Promise<DecodedIdToken> => {
      if (token === 'valid_super') return { uid: `${P}_uid_super`, email: `${P}_super@example.test`, name: 'Super' } as unknown as DecodedIdToken;
      if (token === 'valid_unlink') return { uid: ids.linkedFbUid, email: `${P}_unlink@example.test`, name: 'Invited' } as unknown as DecodedIdToken;
      if (token === 'conflict_uid') return { uid: ids.conflictFbUid, email: `${P}_unlink@example.test`, name: 'Attacker' } as unknown as DecodedIdToken;
      if (token === 'new_pending') return { uid: `${P}_uid_new`, email: ids.pendingFbEmail, name: 'New User' } as unknown as DecodedIdToken;
      if (token === 'suspended_tok') return { uid: `${P}_uid_susp`, email: `${P}_susp@example.test`, name: 'Susp' } as unknown as DecodedIdToken;
      if (token === 'expired_tok') throw Object.assign(new Error('expired'), { code: 'auth/id-token-expired' });
      if (token === 'revoked_tok') throw Object.assign(new Error('revoked'), { code: 'auth/id-token-revoked' });
      throw Object.assign(new Error('invalid'), { code: 'auth/argument-error' });
    };

    const srv = await startTestServer(
      createApiRouter({ mode: 'postgres', allowDemoMode: false, firebaseVerifier: mockVerifier })
    );
    try {
      // Demo endpoints strictly blocked in production mode
      assert.equal((await jsonReq(srv.baseUrl, '/api/auth/demo-users')).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, '/api/auth/demo-signin', { method: 'POST', body: JSON.stringify({ userId: ids.superUser }) })).status, 403);

      // Invalid, expired, revoked ID tokens
      assert.equal((await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer bad' } })).body.error.code, 'INVALID_ID_TOKEN');
      assert.equal((await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer expired_tok' } })).body.error.code, 'TOKEN_EXPIRED');
      assert.equal((await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer revoked_tok' } })).body.error.code, 'TOKEN_REVOKED');

      // Suspended account rejected
      const susp = await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer suspended_tok' } });
      assert.equal(susp.status, 403);
      assert.equal(susp.body.error.code, 'ACCOUNT_SUSPENDED');

      // Brand-new uninvited Google user gets INACTIVE pending-approval record with zero scopes
      const pend = await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer new_pending' } });
      assert.equal(pend.status, 403);
      assert.equal(pend.body.error.code, 'ACCOUNT_PENDING_APPROVAL');
      const [pendRow] = await db.select().from(platformUsers).where(eq(platformUsers.email, ids.pendingFbEmail));
      assert.ok(pendRow);
      createdPendingUserId = pendRow.id;
      assert.equal(pendRow.active, false);
      assert.equal(pendRow.assignedZoneIds.length, 0);
      assert.equal(pendRow.canOverride, false);

      // Safe UID linking on invited unlinked user
      const linked = await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer valid_unlink' } });
      assert.equal(linked.status, 200);
      const [linkedRow] = await db.select().from(platformUsers).where(eq(platformUsers.id, ids.unlinkedUser));
      assert.equal(linkedRow.uid, ids.linkedFbUid);

      // Different UID trying to claim same email is rejected with 409
      const conflict = await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer conflict_uid' } });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, 'ACCOUNT_UID_CONFLICT');
    } finally {
      await srv.close();
    }
  });

  it('Durable PostgreSQL sessions store SHA-256 hash only, share across separate API instances, and enforce revocation', async () => {
    const mockVerifier = async (token: string): Promise<DecodedIdToken> => {
      if (token === 'super_tok') return { uid: `${P}_uid_super`, email: `${P}_super@example.test` } as DecodedIdToken;
      throw new Error('bad');
    };

    // Two completely separate Express router instances (simulating two pods/restarts)
    const srvA = await startTestServer(createApiRouter({ mode: 'postgres', allowDemoMode: false, firebaseVerifier: mockVerifier }));
    const srvB = await startTestServer(createApiRouter({ mode: 'postgres', allowDemoMode: false, firebaseVerifier: mockVerifier }));

    try {
      const signIn = await jsonReq(srvA.baseUrl, '/api/auth/firebase-signin', {
        method: 'POST',
        headers: { Authorization: 'Bearer super_tok' },
      });
      assert.equal(signIn.status, 200);
      const token = String(signIn.body.token);

      // Verify SHA-256 hash is stored, never plaintext token
      const [sesRow] = await db.select().from(authSessions).where(eq(authSessions.tokenHash, hashSessionToken(token)));
      assert.ok(sesRow);
      assert.notEqual(sesRow.tokenHash, token);

      // Instance B accepts the session issued by Instance A via PostgreSQL lookup
      const readyCheck = await jsonReq(srvB.baseUrl, '/api/ready');
      assert.equal(readyCheck.status, 200);
      if (process.env.CI === 'true') {
        assert.equal(readyCheck.body.database.migrationStatus, 'UP_TO_DATE');
      } else {
        assert.ok(['UP_TO_DATE', 'UNTRACKED_EXISTING_SCHEMA'].includes(readyCheck.body.database.migrationStatus));
      }
      assert.equal(readyCheck.body.firebaseConfig.configured, true);
      assert.equal(readyCheck.body.firebaseConfig.clientAdminProjectMatch, true);
      assert.equal('apiKey' in readyCheck.body.firebaseConfig, false);

      const infraFromB = await jsonReq(srvB.baseUrl, '/api/control-centre/infrastructure', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(infraFromB.status, 200);
      assert.equal(infraFromB.body.databaseHealth.connected, true);

      // Revoke via Instance A -> immediately rejected on Instance B
      await jsonReq(srvA.baseUrl, '/api/auth/signout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const afterLogout = await jsonReq(srvB.baseUrl, '/api/control-centre/infrastructure', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(afterLogout.status, 401);

      // Bulk revoke-all-sessions
      const s1 = await jsonReq(srvA.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer super_tok' } });
      const s2 = await jsonReq(srvB.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer super_tok' } });
      const revokedCount = await revokeAllDurableSessionsForUser(ids.superUser, 'TEST_REVOKE_ALL');
      assert.ok(revokedCount >= 2);
      assert.equal((await jsonReq(srvA.baseUrl, '/api/workspace', { headers: { Authorization: `Bearer ${s1.body.token}` } })).status, 401);
      assert.equal((await jsonReq(srvB.baseUrl, '/api/workspace', { headers: { Authorization: `Bearer ${s2.body.token}` } })).status, 401);
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });

  it('PostgreSQL enforces rollback, foreign keys, and unique constraints', async () => {
    // Transaction rollback leaves zero committed changes
    await assert.rejects(
      withPgTransaction((txStore) => {
        txStore.runTransaction((draft) => {
          draft.regions.push({
            id: `${P}_rollback_reg`,
            code: `${P}-RB`,
            name: 'Should Rollback',
            active: true,
          });
        });
        throw new Error('forced rollback');
      }),
      /forced rollback/
    );
    const [rolledBack] = await db.select().from(regions).where(eq(regions.id, `${P}_rollback_reg`));
    assert.equal(rolledBack, undefined);

    // Foreign key violation rejected by PostgreSQL
    await assert.rejects(
      db.insert(operationalZones).values({
        id: `${P}_bad_fk_zone`,
        code: `${P}-BADFK`,
        regionId: 'nonexistent_region_fk',
        name: 'Bad FK',
        pincodes: ['560099'],
        enabled: true,
        localDistanceCapKm: '5.00',
        maxDeliveryAttempts: 2,
        maxPinAccuracyM: 100,
        centerLat: 12.9,
        centerLng: 77.6,
        radiusKm: '5.00',
        activeCapacityLimit: 10,
        saa9viDispatchZoneRef: 'REF-BAD',
      })
    );

    // Unique constraint violation rejected by PostgreSQL
    await assert.rejects(
      db.insert(regions).values({
        id: `${P}_dup_code_reg`,
        code: `${P}-REG`,
        name: 'Duplicate Code',
        active: true,
      })
    );
  });

  it('Enforces cross-zone, cross-partner, rider ownership, and admin RBAC against real PostgreSQL state', async () => {
    const mockVerifier = async (token: string): Promise<DecodedIdToken> => {
      if (token === 'zone_a') return { uid: `${P}_uid_zonea`, email: `${P}_zonea@example.test` } as DecodedIdToken;
      if (token === 'part_a') return { uid: `${P}_uid_parta`, email: `${P}_parta@example.test` } as DecodedIdToken;
      if (token === 'rider_a') return { uid: `${P}_uid_ridera`, email: `${P}_ridera@example.test` } as DecodedIdToken;
      throw new Error('bad');
    };
    const srv = await startTestServer(createApiRouter({ mode: 'postgres', allowDemoMode: false, firebaseVerifier: mockVerifier }));
    try {
      const zTok = (await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer zone_a' } })).body.token;
      const pTok = (await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer part_a' } })).body.token;
      const rTok = (await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer rider_a' } })).body.token;

      // Cross-zone denied
      assert.equal((await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delZoneA}`, { headers: { Authorization: `Bearer ${zTok}` } })).status, 200);
      assert.equal((await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delZoneB}`, { headers: { Authorization: `Bearer ${zTok}` } })).status, 403);

      // Cross-partner denied + internalNotes stripped
      const ownPartner = await jsonReq(srv.baseUrl, `/api/partners/${ids.partnerA}`, { headers: { Authorization: `Bearer ${pTok}` } });
      assert.equal(ownPartner.status, 200);
      assert.equal(ownPartner.body.internalNotes, undefined);
      assert.equal((await jsonReq(srv.baseUrl, `/api/partners/${ids.partnerB}`, { headers: { Authorization: `Bearer ${pTok}` } })).status, 403);

      // Rider cannot act on another rider's delivery
      assert.equal((await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRiderB}/out-for-delivery`, { method: 'POST', headers: { Authorization: `Bearer ${rTok}` } })).status, 403);

      // Non-Super-Admin denied admin endpoints
      assert.equal((await jsonReq(srv.baseUrl, '/api/admin/users', { headers: { Authorization: `Bearer ${zTok}` } })).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, '/api/settings', { headers: { Authorization: `Bearer ${pTok}` } })).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, '/api/control-centre/infrastructure', { headers: { Authorization: `Bearer ${rTok}` } })).status, 403);
    } finally {
      await srv.close();
    }
  });

  it('Worker enforces FIFO per-delivery ordering, SKIP LOCKED claiming, stale-lock recovery, retries, and quarantine', async () => {
    const baseMs = Date.now() - 20_000;
    const t1 = new Date(baseMs);
    const t2 = new Date(baseMs + 1_000);
    const t3 = new Date(baseMs + 2_000);
    const t4 = new Date(baseMs + 3_000);
    const staleLock = new Date(Date.now() - 120_000);
    const mkPickupEnvelope = (eventId: string, ts: Date) => ({
      event: 'DELIVERY_PICKUP_CONFIRMED_V1' as const,
      version: 1 as const,
      eventId,
      timestamp: ts.toISOString(),
      dispatchRequestId: `${P}_dispA`,
      deliveryId: ids.delZoneA,
      channelId: 'ch_test',
      payload: {
        driverId: ids.driverA,
        evidenceId: `ev_pickup_${eventId.slice(0, 8)}`,
      },
    });
    const mkDropoffEnvelope = (eventId: string, ts: Date) => ({
      event: 'DELIVERY_DROPOFF_CONFIRMED_V1' as const,
      version: 1 as const,
      eventId,
      timestamp: ts.toISOString(),
      dispatchRequestId: `${P}_dispA`,
      deliveryId: ids.delZoneA,
      channelId: 'ch_test',
      payload: {
        evidenceType: 'VERIFIED_HANDOVER' as const,
        evidenceId: `ev_dropoff_${eventId.slice(0, 8)}`,
        verifierGeneration: 1,
        proximityOutcome: 'WITHIN_RADIUS' as const,
        distanceFromDropM: 12,
      },
    });

    await db.insert(outboxEvents).values([
      { eventId: ids.outbox1, deliveryId: ids.delZoneA, envelopeJson: mkPickupEnvelope(ids.outbox1, t1), status: 'PENDING', attempts: 0, maxAttempts: 5, nextRetryAt: t1, createdAt: t1 },
      { eventId: ids.outbox2, deliveryId: ids.delZoneA, envelopeJson: mkDropoffEnvelope(ids.outbox2, t2), status: 'PENDING', attempts: 0, maxAttempts: 5, nextRetryAt: t2, createdAt: t2 },
      { eventId: ids.outboxStale, deliveryId: ids.delZoneA, envelopeJson: mkPickupEnvelope(ids.outboxStale, t3), status: 'RETRYING', attempts: 1, maxAttempts: 5, nextRetryAt: t3, createdAt: t3, lockedAt: staleLock, lockedBy: 'crashed_worker' },
      { eventId: ids.outboxFail, deliveryId: ids.delZoneA, envelopeJson: mkPickupEnvelope(ids.outboxFail, t4), status: 'RETRYING', attempts: 4, maxAttempts: 5, nextRetryAt: t4, createdAt: t4 },
    ]);

    // Concurrent claiming by two workers returns disjoint sets AND only the earliest event for delZoneA
    const [claimA, claimB] = await Promise.all([
      claimPendingOutboxEvents(ids.workerA, { batchSize: 2, leaseMs: 60_000 }),
      claimPendingOutboxEvents(ids.workerB, { batchSize: 2, leaseMs: 60_000 }),
    ]);
    const setA = new Set(claimA.map((r) => r.eventId));
    const setB = new Set(claimB.map((r) => r.eventId));
    for (const id of setA) {
      assert.equal(setB.has(id), false, `Event ${id} was claimed by both workers!`);
    }
    const delZoneAClaimed = [...claimA, ...claimB].filter((r) => r.deliveryId === ids.delZoneA);
    assert.equal(delZoneAClaimed.length, 1);
    assert.equal(delZoneAClaimed[0].eventId, ids.outbox1);

    // Release locks and prove head-of-line blocking: transient failure on outbox1 holds back outbox2
    await db
      .update(outboxEvents)
      .set({ lockedAt: null, lockedBy: null })
      .where(inArray(outboxEvents.eventId, [ids.outbox1, ids.outbox2, ids.outboxFail]));

    const blockedCycle = await runPgWorkerCycle(ids.workerA, {
      batchSize: 50,
      simulateFailureEventIds: new Set([ids.outbox1]),
    });
    assert.ok(blockedCycle.outboxRetried >= 1);
    const [afterBlocked1] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outbox1));
    const [afterBlocked2] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outbox2));
    assert.equal(afterBlocked1.status, 'RETRYING');
    assert.equal(afterBlocked2.status, 'PENDING');

    // Make outbox1 due again and drain in FIFO order; stale lock recovers and outboxFail quarantines
    await db
      .update(outboxEvents)
      .set({ nextRetryAt: t1, lockedAt: null, lockedBy: null })
      .where(eq(outboxEvents.eventId, ids.outbox1));
    await db
      .update(outboxEvents)
      .set({ lockedAt: staleLock, lockedBy: 'crashed_worker' })
      .where(eq(outboxEvents.eventId, ids.outboxStale));

    for (let i = 0; i < 4; i++) {
      await runPgWorkerCycle(ids.workerA, {
        batchSize: 50,
        simulateFailureEventIds: new Set([ids.outboxFail]),
      });
    }

    const [row1] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outbox1));
    const [row2] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outbox2));
    const [staleRow] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outboxStale));
    const [failRow] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outboxFail));
    assert.equal(row1.status, 'PUBLISHED');
    assert.equal(row2.status, 'PUBLISHED');
    assert.equal(staleRow.status, 'PUBLISHED');
    assert.equal(failRow.status, 'QUARANTINED');

    const [qRow] = await db.select().from(quarantinedEvents).where(eq(quarantinedEvents.eventId, ids.outboxFail));
    assert.ok(qRow);
    assert.equal(qRow.source, 'OUTBOX_DLQ');

    // Fake Saa9vi inbox must NOT have regressed from DELIVERED back to PICKED_UP after outboxStale published
    const [fakeRow] = await db
      .select()
      .from(fakeShippingInbox)
      .where(eq(fakeShippingInbox.dispatchRequestId, `${P}_dispA`));
    assert.ok(fakeRow);
    assert.equal(fakeRow.lastKnownDriverState, 'DELIVERED');

    const [hb] = await db.select().from(workerHeartbeats).where(eq(workerHeartbeats.workerId, ids.workerA));
    assert.ok(hb);
    assert.ok(hb.lastCycleAt);
  });

  it('JSON import validator rejects broken FKs and detects existing PostgreSQL duplicate conflicts without overwriting', async () => {
    const broken = createSeedDatabase();
    broken.deliveries[0].operationalZoneId = 'does_not_exist';
    assert.equal(validateSnapshotForImport(broken).valid, false);

    // Dry-run against valid seed returns summary with applied=false
    const dryRun = await runJsonImportToPostgres({
      sourceLabel: 'test-seed',
      rawSnapshot: createSeedDatabase(),
      apply: false,
    });
    assert.equal(dryRun.applied, false);
    assert.equal(dryRun.mode, 'dry-run');

    // Attempt importing a snapshot colliding with existing PostgreSQL region ID -> refused cleanly
    const colliding = createSeedDatabase();
    const oldRegionId = colliding.regions[0].id;
    colliding.regions[0].id = ids.region;
    for (const z of colliding.zones) {
      if (z.regionId === oldRegionId) z.regionId = ids.region;
    }
    const collisionRes = await runJsonImportToPostgres({
      sourceLabel: 'test-collision',
      rawSnapshot: colliding,
      apply: true,
    });
    assert.equal(collisionRes.applied, false);
    assert.ok(collisionRes.duplicateConflicts.some((c) => c.includes(ids.region)));
  });

  it('Targeted row-level PostgreSQL hot paths handle concurrent offer race, pickup, tracking, attempt, and handover lockout', async () => {
    const mockVerifier = async (token: string): Promise<DecodedIdToken> => {
      if (token === 'rider_a') return { uid: `${P}_uid_ridera`, email: `${P}_ridera@example.test` } as DecodedIdToken;
      if (token === 'rider_b') return { uid: `${P}_uid_riderb`, email: `${P}_riderb@example.test` } as DecodedIdToken;
      throw new Error('bad');
    };
    const srv = await startTestServer(createApiRouter({ mode: 'postgres', allowDemoMode: false, firebaseVerifier: mockVerifier }));
    try {
      const rATok = (await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer rider_a' } })).body.token;
      const rBTok = (await jsonReq(srv.baseUrl, '/api/auth/firebase-signin', { method: 'POST', headers: { Authorization: 'Bearer rider_b' } })).body.token;

      // 1. Concurrent offer acceptance race -> strictly ONE winner via row-level delivery lock
      const [resA, resB] = await Promise.all([
        jsonReq(srv.baseUrl, `/api/offers/${ids.offerRaceA}/respond`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rATok}` },
          body: JSON.stringify({ decision: 'ACCEPT' }),
        }),
        jsonReq(srv.baseUrl, `/api/offers/${ids.offerRaceB}/respond`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rBTok}` },
          body: JSON.stringify({ decision: 'ACCEPT' }),
        }),
      ]);
      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);

      const winnerToken = resA.status === 200 ? rATok : rBTok;
      const winnerDriverId = resA.status === 200 ? ids.driverA : ids.driverB;
      const loserOfferId = resA.status === 200 ? ids.offerRaceB : ids.offerRaceA;

      const [loserOffer] = await db.select().from(driverOffers).where(eq(driverOffers.id, loserOfferId));
      assert.equal(loserOffer.outcome, 'SUPERSEDED');

      const activeAssignments = await db.select().from(assignments).where(eq(assignments.deliveryId, ids.delRace));
      assert.equal(activeAssignments.length, 1);
      assert.equal(activeAssignments[0].driverId, winnerDriverId);

      // 2. Pickup -> Out for delivery -> Tracking (valid + stale ignored)
      const pickup = await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRace}/pickup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${winnerToken}` },
        body: JSON.stringify({ note: 'Picked up at hub' }),
      });
      assert.equal(pickup.status, 200);
      assert.equal(pickup.body.delivery.state, 'PICKED_UP');

      const ofd = await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRace}/out-for-delivery`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${winnerToken}` },
      });
      assert.equal(ofd.status, 200);
      assert.equal(ofd.body.delivery.state, 'OUT_FOR_DELIVERY');

      const tNew = new Date().toISOString();
      const tOld = new Date(Date.now() - 60_000).toISOString();
      const trk1 = await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRace}/tracking`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${winnerToken}` },
        body: JSON.stringify({ location: { lat: 12.97, lng: 77.6, accuracyM: 12 }, recordedAt: tNew }),
      });
      assert.equal(trk1.status, 200);
      assert.equal(trk1.body.accepted, true);

      const trkStale = await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRace}/tracking`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${winnerToken}` },
        body: JSON.stringify({ location: { lat: 12.97, lng: 77.6, accuracyM: 12 }, recordedAt: tOld }),
      });
      assert.equal(trkStale.status, 200);
      assert.equal(trkStale.body.accepted, false);
      assert.equal(trkStale.body.reason, 'STALE_SAMPLE_IGNORED');

      // 3. Handover verifier check: wrong code persists counter durably, valid code completes delivery
      const saltHex = crypto.randomBytes(16).toString('hex');
      const code = '482913';
      const verifierHex = computeHandoverVerifierDigest({
        code,
        saltHex,
        deliveryId: ids.delRace,
        generation: 1,
        algorithmLabel: HANDOVER_VERIFIER_ALGORITHM_V1,
      });
      await db.insert(handoverVerifiers).values({
        id: ids.verifierRace,
        deliveryId: ids.delRace,
        generation: 1,
        saltHex,
        verifierHex,
        algorithmLabel: HANDOVER_VERIFIER_ALGORITHM_V1,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await db.update(deliveries).set({ currentVerifierGeneration: 1 }).where(eq(deliveries.id, ids.delRace));

      const wrong = await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRace}/verify-handover`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${winnerToken}` },
        body: JSON.stringify({ code: '000000', riderLocation: { lat: 12.97, lng: 77.6, accuracyM: 10 } }),
      });
      assert.equal(wrong.status, 400);
      assert.equal(wrong.body.error.code, 'INVALID_HANDOVER_CODE');
      const [afterWrong] = await db.select().from(deliveries).where(eq(deliveries.id, ids.delRace));
      assert.equal(afterWrong.wrongCodeAttemptCount, 1);

      const okHandover = await jsonReq(srv.baseUrl, `/api/deliveries/${ids.delRace}/verify-handover`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${winnerToken}` },
        body: JSON.stringify({ code, riderLocation: { lat: 12.97, lng: 77.6, accuracyM: 10 } }),
      });
      assert.equal(okHandover.status, 200);
      assert.equal(okHandover.body.delivery.state, 'DELIVERED');

      const [verAfter] = await db.select().from(handoverVerifiers).where(eq(handoverVerifiers.id, ids.verifierRace));
      assert.ok(verAfter.consumedAt);

      const raceOutbox = await db.select().from(outboxEvents).where(eq(outboxEvents.deliveryId, ids.delRace));
      const dropoffEvent = raceOutbox.find((e) => e.envelopeJson.event === 'DELIVERY_DROPOFF_CONFIRMED_V1');
      assert.ok(dropoffEvent);
      assert.equal(JSON.stringify(dropoffEvent.envelopeJson).includes(code), false);
    } finally {
      await srv.close();
    }
  });

  it('Disabled live integration gate rejects valid HMAC-signed requests on all four PostgreSQL integration endpoints without writes', async () => {
    const srv = await startTestServer(createApiRouter({ mode: 'postgres', allowDemoMode: false }));
    const nowTs = Math.floor(Date.now() / 1000);
    const countRows = async () => {
      const [delCnt] = await db.select({ c: sql<number>`count(*)::int` }).from(deliveries);
      const [cmdCnt] = await db.select({ c: sql<number>`count(*)::int` }).from(commandInbox);
      const [outCnt] = await db.select({ c: sql<number>`count(*)::int` }).from(outboxEvents);
      const [audCnt] = await db.select({ c: sql<number>`count(*)::int` }).from(auditRecords);
      const [sigCnt] = await db.select({ c: sql<number>`count(*)::int` }).from(seenSignatures);
      return {
        deliveries: delCnt?.c ?? 0,
        commandInbox: cmdCnt?.c ?? 0,
        outboxEvents: outCnt?.c ?? 0,
        auditRecords: audCnt?.c ?? 0,
        seenSignatures: sigCnt?.c ?? 0,
      };
    };

    try {
      const before = await countRows();
      const keyId = getServiceSigningKeyId();
      const postSigned = (urlPath: string, payload: Record<string, unknown>, offset: number) => {
        const rawBody = JSON.stringify(payload);
        const ts = nowTs + offset;
        return jsonReq(srv.baseUrl, urlPath, {
          method: 'POST',
          headers: {
            'X-Key-Id': keyId,
            'X-Timestamp': String(ts),
            'X-Signature': signPayloadHmacSha256({
              keyId,
              unixTimestamp: ts,
              method: 'POST',
              target: urlPath,
              rawBody,
            }),
          },
          body: rawBody,
        });
      };

      const r1 = await postSigned('/api/integration/v1/deliveries', { dispatchRequestId: `${P}_blocked` }, 0);
      assert.equal(r1.status, 503);
      assert.equal(r1.body.error.code, 'LIVE_INTEGRATION_DISABLED');

      const r2 = await postSigned(
        '/api/integration/v1/deliveries/cancel',
        { dispatchRequestId: `${P}_blocked`, reason: 'Should be blocked' },
        1
      );
      assert.equal(r2.status, 503);
      assert.equal(r2.body.error.code, 'LIVE_INTEGRATION_DISABLED');

      const r3 = await postSigned(
        '/api/integration/v1/handover-verifiers',
        { deliveryId: ids.delZoneA, verifierGeneration: 9 },
        2
      );
      assert.equal(r3.status, 503);
      assert.equal(r3.body.error.code, 'LIVE_INTEGRATION_DISABLED');

      const readTs = nowTs + 3;
      const readPath = `/api/integration/v1/deliveries/${ids.delZoneA}`;
      const r4 = await jsonReq(srv.baseUrl, readPath, {
        method: 'GET',
        headers: {
          'X-Key-Id': keyId,
          'X-Timestamp': String(readTs),
          'X-Signature': signPayloadHmacSha256({
            keyId,
            unixTimestamp: readTs,
            method: 'GET',
            target: readPath,
            rawBody: '',
          }),
        },
      });
      assert.equal(r4.status, 503);
      assert.equal(r4.body.error.code, 'LIVE_INTEGRATION_DISABLED');

      const after = await countRows();
      assert.deepEqual(after, before);
    } finally {
      await srv.close();
    }
  });

  it('Targeted PostgreSQL integration ingress enforces HMAC replay protection, idempotency, verifier generation, cancel, and tracking index', async () => {
    // 0. Verify composite tracking_samples index exists in PostgreSQL
    const idxRes = await db.execute(
      sql`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'tracking_samples' AND indexname = 'idx_tracking_delivery_recorded'`
    );
    assert.equal(idxRes.rows.length, 1);
    assert.match(String(idxRes.rows[0].indexdef), /delivery_id.*recorded_at DESC/i);

    const srv = await startTestServer(
      createApiRouter({
        mode: 'postgres',
        allowDemoMode: false,
        allowIntegrationEndpointsForTests: true,
      })
    );
    let tsCounter = Math.floor(Date.now() / 1000) - 20;
    const nextTs = () => {
      tsCounter += 1;
      return tsCounter;
    };
    const keyId = getServiceSigningKeyId();
    const signedPost = (urlPath: string, payload: Record<string, unknown>, explicitTs?: number, tsHeaderOverride?: string) => {
      const rawBody = JSON.stringify(payload);
      const ts = explicitTs ?? nextTs();
      const sig = signPayloadHmacSha256({
        keyId,
        unixTimestamp: ts,
        method: 'POST',
        target: urlPath,
        rawBody,
      });
      createdReplayKeys.push(`${keyId}:${ts}:${sig.slice(3)}`);
      return jsonReq(srv.baseUrl, urlPath, {
        method: 'POST',
        headers: {
          'X-Key-Id': keyId,
          'X-Timestamp': tsHeaderOverride ?? String(ts),
          'X-Signature': sig,
        },
        body: rawBody,
      });
    };
    const signedGet = (urlPath: string) => {
      const ts = nextTs();
      const sig = signPayloadHmacSha256({
        keyId,
        unixTimestamp: ts,
        method: 'GET',
        target: urlPath,
        rawBody: '',
      });
      createdReplayKeys.push(`${keyId}:${ts}:${sig.slice(3)}`);
      return jsonReq(srv.baseUrl, urlPath, {
        method: 'GET',
        headers: {
          'X-Key-Id': keyId,
          'X-Timestamp': String(ts),
          'X-Signature': sig,
        },
      });
    };

    try {
      const dispatchReqId = `${P}_int_disp_1`;
      const overCapReqId = `${P}_int_disp_far`;
      createdCommandIdempotencyKeys.push(
        dispatchReqId,
        overCapReqId,
        `cancel:${dispatchReqId}`
      );

      const baseCreatePayload = {
        schemaVersion: 1 as const,
        dispatchRequestId: dispatchReqId,
        saa9viFulfillmentRef: `FUL-INT-${P}`,
        channelId: 'ch_test',
        saa9viZoneId: 'sz_a',
        pincode: '560001',
        distanceKm: 3.4,
        pickup: {
          label: 'Pickup Hub',
          phone: '+919999990001',
          addressLine: '1 Hub Road',
          pincode: '560001',
          location: { lat: 12.97, lng: 77.6, accuracyM: 10 },
          coordSource: 'BUYER_PIN' as const,
        },
        drop: {
          label: 'Buyer Home',
          phone: '+919876543210',
          addressLine: '42 Secret Buyer Lane',
          pincode: '560001',
          location: { lat: 12.975, lng: 77.605, accuracyM: 12 },
          coordSource: 'BUYER_PIN' as const,
        },
        acceptanceWindowMinutes: 15,
      };

      // 1. Missing and invalid HMAC signatures -> 401
      const missingSig = await jsonReq(srv.baseUrl, '/api/integration/v1/deliveries', {
        method: 'POST',
        body: JSON.stringify(baseCreatePayload),
      });
      assert.equal(missingSig.status, 401);
      assert.equal(missingSig.body.error.code, 'MISSING_HEADERS');

      const badSig = await jsonReq(srv.baseUrl, '/api/integration/v1/deliveries', {
        method: 'POST',
        headers: {
          'X-Key-Id': keyId,
          'X-Timestamp': String(nextTs()),
          'X-Signature': `v1=${'0'.repeat(64)}`,
        },
        body: JSON.stringify(baseCreatePayload),
      });
      assert.equal(badSig.status, 401);
      assert.equal(badSig.body.error.code, 'INVALID_SIGNATURE');

      // 2. Concurrent exact replay race -> strictly ONE 202 and ONE 401 REPLAY_DETECTED
      const raceTs = nextTs();
      const [c1, c2] = await Promise.all([
        signedPost('/api/integration/v1/deliveries', baseCreatePayload, raceTs),
        signedPost('/api/integration/v1/deliveries', baseCreatePayload, raceTs),
      ]);
      const createStatuses = [c1.status, c2.status].sort((a, b) => a - b);
      assert.deepEqual(createStatuses, [202, 401]);
      const accepted = c1.status === 202 ? c1 : c2;
      const replayed = c1.status === 401 ? c1 : c2;
      assert.equal(replayed.body.error.code, 'REPLAY_DETECTED');
      assert.equal(accepted.body.state, 'QUEUED');
      assert.equal(accepted.body.idempotentReplay, false);
      assert.equal(CreateDeliveryResponseSchema.safeParse(accepted.body).success, true);
      const createdDeliveryId = String(accepted.body.deliveryId);
      createdIntegrationDeliveryIds.push(createdDeliveryId);
      createdCommandIdempotencyKeys.push(`${createdDeliveryId}:gen:1`, `${createdDeliveryId}:gen:2`);

      // 3. Leading-zero timestamp bypass rejected strictly as non-10-digit timestamp
      const leadingZeroReplay = await signedPost(
        '/api/integration/v1/deliveries',
        baseCreatePayload,
        raceTs,
        `0${raceTs}`
      );
      assert.equal(leadingZeroReplay.status, 401);
      assert.equal(leadingZeroReplay.body.error.code, 'INVALID_TIMESTAMP');

      // 4. Fresh valid signature + identical payload -> 200 idempotent replay
      const idemp = await signedPost('/api/integration/v1/deliveries', baseCreatePayload);
      assert.equal(idemp.status, 200);
      assert.equal(idemp.body.idempotentReplay, true);
      assert.equal(idemp.body.deliveryId, createdDeliveryId);
      assert.equal(idemp.body.operationalZoneCode, accepted.body.operationalZoneCode);
      assert.equal(CreateDeliveryResponseSchema.safeParse(idemp.body).success, true);

      // 5. Fresh valid signature + modified payload -> 409 IDEMPOTENCY_CONFLICT + audit
      const conflict = await signedPost('/api/integration/v1/deliveries', {
        ...baseCreatePayload,
        distanceKm: 4.9,
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      const conflictAudits = await db
        .select()
        .from(auditRecords)
        .where(eq(auditRecords.targetId, dispatchReqId));
      assert.ok(conflictAudits.some((a) => a.action === 'IDEMPOTENCY_CONFLICT'));

      // 6. Distance > 7 km -> 422 OUT_OF_RANGE, repeat identical request also returns 422 OUT_OF_RANGE
      const farPayload = { ...baseCreatePayload, dispatchRequestId: overCapReqId, distanceKm: 8.5 };
      const farRes1 = await signedPost('/api/integration/v1/deliveries', farPayload);
      assert.equal(farRes1.status, 422);
      assert.equal(farRes1.body.error.code, 'OUT_OF_RANGE');
      const farRes2 = await signedPost('/api/integration/v1/deliveries', farPayload);
      assert.equal(farRes2.status, 422);
      assert.equal(farRes2.body.error.code, 'OUT_OF_RANGE');

      // 7. Handover verifier gen 1 accepted, exact replay returns 200 idempotentReplay,
      //    mismatched gen 1 returns 409 IDEMPOTENCY_CONFLICT, and strictly lower gen returns 409 STALE_VERIFIER_GENERATION
      await db
        .update(deliveries)
        .set({ wrongCodeAttemptCount: 2 })
        .where(eq(deliveries.id, createdDeliveryId));
      const verifierPayload = {
        schemaVersion: 1 as const,
        deliveryId: createdDeliveryId,
        verifierGeneration: 1,
        saltHex: crypto.randomBytes(16).toString('hex'),
        verifierHex: crypto.randomBytes(32).toString('hex'),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        algorithmLabel: HANDOVER_VERIFIER_ALGORITHM_V1,
      };
      const verOk = await signedPost('/api/integration/v1/handover-verifiers', verifierPayload);
      assert.equal(verOk.status, 200);
      assert.equal(verOk.body.idempotentReplay, false);
      assert.equal(verOk.body.acceptedGeneration, 1);
      assert.equal(verOk.body.wrongCodeAttemptCountPreserved, 2);

      const verReplay = await signedPost('/api/integration/v1/handover-verifiers', verifierPayload);
      assert.equal(verReplay.status, 200);
      assert.equal(verReplay.body.idempotentReplay, true);
      assert.equal(verReplay.body.acceptedGeneration, 1);
      assert.equal(verReplay.body.wrongCodeAttemptCountPreserved, 2);

      const verConflict = await signedPost('/api/integration/v1/handover-verifiers', {
        ...verifierPayload,
        verifierHex: crypto.randomBytes(32).toString('hex'),
      });
      assert.equal(verConflict.status, 409);
      assert.equal(verConflict.body.error.code, 'IDEMPOTENCY_CONFLICT');

      // Advance to gen 2, delete gen-1 inbox record, verify strictly lower gen 1 -> 409 STALE_VERIFIER_GENERATION
      const ver2 = await signedPost('/api/integration/v1/handover-verifiers', {
        ...verifierPayload,
        verifierGeneration: 2,
        saltHex: crypto.randomBytes(16).toString('hex'),
        verifierHex: crypto.randomBytes(32).toString('hex'),
      });
      assert.equal(ver2.status, 200);
      assert.equal(ver2.body.wrongCodeAttemptCountPreserved, 2);
      await db
        .delete(commandInbox)
        .where(eq(commandInbox.idempotencyKey, `${createdDeliveryId}:gen:1`));
      const verStale = await signedPost('/api/integration/v1/handover-verifiers', verifierPayload);
      assert.equal(verStale.status, 409);
      assert.equal(verStale.body.error.code, 'STALE_VERIFIER_GENERATION');

      const [afterStale] = await db
        .select()
        .from(deliveries)
        .where(eq(deliveries.id, createdDeliveryId));
      assert.equal(afterStale.wrongCodeAttemptCount, 2);

      // 8. Signed read excludes buyer PII dump and verifier digest
      const readRes = await signedGet(`/api/integration/v1/deliveries/${createdDeliveryId}`);
      assert.equal(readRes.status, 200);
      assert.equal(readRes.body.deliveryId, createdDeliveryId);
      assert.equal(readRes.body.wrongCodeAttemptCount, 2);
      const readSerialized = JSON.stringify(readRes.body);
      assert.equal(readSerialized.includes('9876543210'), false);
      assert.equal(readSerialized.includes('42 Secret Buyer Lane'), false);
      assert.equal(readSerialized.includes(verifierPayload.verifierHex), false);

      // 9. Cancel QUEUED delivery -> immediate CANCELLED + concurrent identical replay deduped + payload conflict 409
      const cancelPayload = {
        schemaVersion: 1 as const,
        dispatchRequestId: dispatchReqId,
        reason: 'Buyer cancelled before dispatch',
      };
      const [cancelA, cancelB] = await Promise.all([
        signedPost('/api/integration/v1/deliveries/cancel', cancelPayload),
        signedPost('/api/integration/v1/deliveries/cancel', cancelPayload),
      ]);
      assert.equal(cancelA.status, 200);
      assert.equal(cancelB.status, 200);
      assert.equal(cancelA.body.state, 'CANCELLED');
      assert.equal(cancelB.body.state, 'CANCELLED');
      assert.equal(cancelA.body.outcome, 'CANCELLED');
      assert.equal(cancelB.body.outcome, 'CANCELLED');
      assert.deepEqual([cancelA.body.idempotentReplay, cancelB.body.idempotentReplay].sort(), [false, true]);

      const [cancelCmdRow] = await db
        .select()
        .from(commandInbox)
        .where(eq(commandInbox.idempotencyKey, `cancel:${dispatchReqId}`));
      assert.ok(cancelCmdRow);
      assert.equal(cancelCmdRow.attempts, 2);
      const originalCancelHash = cancelCmdRow.requestHashSha256;

      // Mismatched cancel payload with same key -> 409 IDEMPOTENCY_CONFLICT without overwriting requestHashSha256
      const cancelConflict = await signedPost('/api/integration/v1/deliveries/cancel', {
        ...cancelPayload,
        reason: 'Modified cancel reason',
      });
      assert.equal(cancelConflict.status, 409);
      assert.equal(cancelConflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
      const [cancelCmdAfterConflict] = await db
        .select()
        .from(commandInbox)
        .where(eq(commandInbox.idempotencyKey, `cancel:${dispatchReqId}`));
      assert.equal(cancelCmdAfterConflict.requestHashSha256, originalCancelHash);
      const cancelConflictAudits = await db
        .select()
        .from(auditRecords)
        .where(eq(auditRecords.targetId, `cancel:${dispatchReqId}`));
      assert.ok(cancelConflictAudits.some((a) => a.action === 'IDEMPOTENCY_CONFLICT'));

      const cancelOutbox = await db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.deliveryId, createdDeliveryId));
      assert.equal(cancelOutbox.filter((e) => e.envelopeJson.event === 'DELIVERY_CANCELLED_V1').length, 1);

      // 9b. Refused cancel on PICKED_UP delivery emits DELIVERY_CANCEL_REFUSED_V1 strictly once on retry
      const pickupReqId = `${P}_int_disp_pickup`;
      createdCommandIdempotencyKeys.push(pickupReqId, `cancel:${pickupReqId}`);
      const pickupCreated = await signedPost('/api/integration/v1/deliveries', {
        ...baseCreatePayload,
        dispatchRequestId: pickupReqId,
      });
      assert.equal(pickupCreated.status, 202);
      const pickupDeliveryId = String(pickupCreated.body.deliveryId);
      createdIntegrationDeliveryIds.push(pickupDeliveryId);
      await db
        .update(deliveries)
        .set({ state: 'PICKED_UP' })
        .where(eq(deliveries.id, pickupDeliveryId));

      const refusedPayload = {
        schemaVersion: 1 as const,
        dispatchRequestId: pickupReqId,
        reason: 'Late cancel after pickup',
      };
      const ref1 = await signedPost('/api/integration/v1/deliveries/cancel', refusedPayload);
      assert.equal(ref1.status, 200);
      assert.equal(ref1.body.outcome, 'CANCEL_REFUSED');
      assert.equal(ref1.body.idempotentReplay, false);

      const ref2 = await signedPost('/api/integration/v1/deliveries/cancel', refusedPayload);
      assert.equal(ref2.status, 200);
      assert.equal(ref2.body.outcome, 'CANCEL_REFUSED');
      assert.equal(ref2.body.idempotentReplay, true);

      const refConflict = await signedPost('/api/integration/v1/deliveries/cancel', {
        ...refusedPayload,
        reason: 'Different late cancel reason',
      });
      assert.equal(refConflict.status, 409);
      assert.equal(refConflict.body.error.code, 'IDEMPOTENCY_CONFLICT');

      const refusedOutbox = await db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.deliveryId, pickupDeliveryId));
      assert.equal(refusedOutbox.filter((e) => e.envelopeJson.event === 'DELIVERY_CANCEL_REFUSED_V1').length, 1);

      // 10. Scheduled worker replay-signature cleanup deletes expired keys, preserves valid keys,
      //     and isolates cleanup errors without aborting the worker cycle
      const expiredKey = `${P}_expired:${'a'.repeat(64)}`;
      const freshKey = `${P}_fresh:${'b'.repeat(64)}`;
      createdReplayKeys.push(expiredKey, freshKey);
      await db.insert(seenSignatures).values([
        { replayKey: expiredKey, recordedAt: new Date(Date.now() - 10 * 60_000) },
        { replayKey: freshKey, recordedAt: new Date(Date.now() - 10_000) },
      ]);

      const workerSummary = await runPgWorkerCycle(ids.workerA);
      assert.equal(workerSummary.signatureCleanupStatus, 'OK');
      assert.equal(workerSummary.signatureCleanupError, null);
      assert.ok(workerSummary.prunedSignatures >= 1);

      const [expiredAfter] = await db
        .select()
        .from(seenSignatures)
        .where(eq(seenSignatures.replayKey, expiredKey));
      assert.equal(expiredAfter, undefined);

      const [freshAfter] = await db
        .select()
        .from(seenSignatures)
        .where(eq(seenSignatures.replayKey, freshKey));
      assert.ok(freshAfter, 'Valid replay key within skew window must NOT be pruned');

      // Cleanup failure degrades worker status to ATTENTION_REQUIRED without aborting cycle
      const degradedSummary = await runPgWorkerCycle(ids.workerA, {
        pruneSignaturesFn: async () => {
          throw new Error('simulated cleanup timeout');
        },
      });
      assert.equal(degradedSummary.signatureCleanupStatus, 'ERROR');
      assert.equal(degradedSummary.signatureCleanupError, 'simulated cleanup timeout');
      const [hbAfterErr] = await db
        .select()
        .from(workerHeartbeats)
        .where(eq(workerHeartbeats.workerId, ids.workerA));
      assert.equal(hbAfterErr.lastStatus, 'ATTENTION_REQUIRED');
      assert.match(String(hbAfterErr.lastError), /signature_cleanup: simulated cleanup timeout/);

      // 11. Live schema satisfies full baseline parity check (tables, columns, indexes, hashes)
      const parity = await verifySchemaParityForBaseline(getPool());
      assert.equal(parity.ok, true, `Baseline parity failed: ${JSON.stringify(parity)}`);
      assert.equal(parity.missingSqlTags.length, 0);
      assert.equal(parity.driftedTags.length, 0);
      assert.equal(parity.missingTables.length, 0);
      assert.equal(parity.missingColumns.length, 0);
      assert.equal(parity.missingIndexes.length, 0);
    } finally {
      await srv.close();
    }
  });

  it('PR 5: Automated Postgres worker dispatch excludes BUSY/unknown presence, enforces dailyCapacity, reassigns on expiry, and escalates to Ops', async () => {
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const freshIso = nowDate.toISOString();
    const pr5 = {
      partnerHigh: `${P}_pr5_pH`,
      partnerLow: `${P}_pr5_pL`,
      partnerFull: `${P}_pr5_pF`,
      drvHigh: `${P}_pr5_dH`,
      drvLow: `${P}_pr5_dL`,
      drvFull: `${P}_pr5_dF`,
      drvBusy: `${P}_pr5_dB`,
      drvUnknown: `${P}_pr5_dU`,
      delCapUsed: `${P}_pr5_cap`,
      delAuto: `${P}_pr5_auto`,
      workerId: `${P}_pr5_wk`,
    };
    const presenceMap = new Map<string, { driverId: string; availability: 'AVAILABLE' | 'BUSY' | 'OFFLINE'; lastHeartbeatAt: string; location: null; locationUpdatedAt: null; source: 'DEMO_SIMULATOR' }>();
    const presenceStore = {
      get: (id: string) => presenceMap.get(id) ?? null,
    };

    try {
      await db.insert(fleetPartners).values([
        {
          id: pr5.partnerHigh,
          code: `${P}_PH`,
          displayName: 'PR5 High Cap',
          legalName: 'PR5 High Cap Pvt Ltd',
          verificationState: 'APPROVED',
          zoneIds: [ids.zoneA],
          dailyCapacity: 10,
          contactRef: 'ph@example.com',
          complianceRef: 'CMP-PH',
        },
        {
          id: pr5.partnerLow,
          code: `${P}_PL`,
          displayName: 'PR5 Low Cap',
          legalName: 'PR5 Low Cap Pvt Ltd',
          verificationState: 'APPROVED',
          zoneIds: [ids.zoneA],
          dailyCapacity: 1,
          contactRef: 'pl@example.com',
          complianceRef: 'CMP-PL',
        },
        {
          id: pr5.partnerFull,
          code: `${P}_PF`,
          displayName: 'PR5 Full Cap',
          legalName: 'PR5 Full Cap Pvt Ltd',
          verificationState: 'APPROVED',
          zoneIds: [ids.zoneA],
          dailyCapacity: 1,
          contactRef: 'pf@example.com',
          complianceRef: 'CMP-PF',
        },
      ]);

      await db.insert(drivers).values([
        {
          id: pr5.drvHigh,
          code: `${P}_DH`,
          name: 'PR5 High Rider',
          phoneMasked: '+91 •••••• 1111',
          vehicleLabel: 'Scooter',
          partnerId: pr5.partnerHigh,
          zoneIds: [ids.zoneA],
          verificationState: 'APPROVED',
          documentsJson: [],
        },
        {
          id: pr5.drvLow,
          code: `${P}_DL`,
          name: 'PR5 Low Rider',
          phoneMasked: '+91 •••••• 2222',
          vehicleLabel: 'Scooter',
          partnerId: pr5.partnerLow,
          zoneIds: [ids.zoneA],
          verificationState: 'APPROVED',
          documentsJson: [],
        },
        {
          id: pr5.drvFull,
          code: `${P}_DF`,
          name: 'PR5 Full Rider',
          phoneMasked: '+91 •••••• 3333',
          vehicleLabel: 'Scooter',
          partnerId: pr5.partnerFull,
          zoneIds: [ids.zoneA],
          verificationState: 'APPROVED',
          documentsJson: [],
        },
        {
          id: pr5.drvBusy,
          code: `${P}_DB`,
          name: 'PR5 Busy Rider',
          phoneMasked: '+91 •••••• 4444',
          vehicleLabel: 'Scooter',
          partnerId: pr5.partnerHigh,
          zoneIds: [ids.zoneA],
          verificationState: 'APPROVED',
          documentsJson: [],
        },
        {
          id: pr5.drvUnknown,
          code: `${P}_DU`,
          name: 'PR5 Unknown Rider',
          phoneMasked: '+91 •••••• 5555',
          vehicleLabel: 'Scooter',
          partnerId: pr5.partnerHigh,
          zoneIds: [ids.zoneA],
          verificationState: 'APPROVED',
          documentsJson: [],
        },
      ]);

      const baseContact = {
        label: 'Test',
        phone: '+919800001000',
        addressLine: 'MG Road',
        pincode: '560038',
        location: { lat: 12.97, lng: 77.62, accuracyM: 12 },
        coordSource: 'BUYER_PIN' as const,
      };

      // Exhaust pr5.partnerFull daily capacity (1/1)
      await db.insert(deliveries).values([
        {
          id: pr5.delCapUsed,
          dispatchRequestId: `${P}-PR5-CAP:1`,
          saa9viFulfillmentRef: `${P}-PR5-CAP`,
          channelId: 'ch_test',
          saa9viZoneId: `sa9-${ids.zoneA}`,
          operationalZoneId: ids.zoneA,
          providerLane: 'LOCAL_FLEET_PARTNER',
          state: 'DELIVERED',
          distanceKm: '2.50',
          pickupJson: baseContact,
          dropJson: baseContact,
          acceptanceWindowExpiresAt: new Date(nowMs + 20 * 60_000),
          assignedPartnerId: pr5.partnerFull,
          assignedDriverId: pr5.drvFull,
          lifecycleCursor: 5,
          stateHistoryJson: [],
          createdAt: nowDate,
          updatedAt: nowDate,
        },
        {
          id: pr5.delAuto,
          dispatchRequestId: `${P}-PR5-AUTO:1`,
          saa9viFulfillmentRef: `${P}-PR5-AUTO`,
          channelId: 'ch_test',
          saa9viZoneId: `sa9-${ids.zoneA}`,
          operationalZoneId: ids.zoneA,
          providerLane: 'LOCAL_FLEET_PARTNER',
          state: 'QUEUED',
          distanceKm: '3.00',
          pickupJson: baseContact,
          dropJson: baseContact,
          acceptanceWindowExpiresAt: new Date(nowMs + 20 * 60_000),
          lifecycleCursor: 1,
          stateHistoryJson: [],
          createdAt: nowDate,
          updatedAt: nowDate,
        },
      ]);

      const setAvail = (id: string, availability: 'AVAILABLE' | 'BUSY', ts: string) =>
        presenceMap.set(id, {
          driverId: id,
          availability,
          lastHeartbeatAt: ts,
          location: null,
          locationUpdatedAt: null,
          source: 'DEMO_SIMULATOR',
        });

      setAvail(pr5.drvHigh, 'AVAILABLE', freshIso);
      setAvail(pr5.drvLow, 'AVAILABLE', freshIso);
      setAvail(pr5.drvFull, 'AVAILABLE', freshIso);
      setAvail(pr5.drvBusy, 'BUSY', freshIso);
      // drvUnknown intentionally absent

      // Wave 1: auto-dispatch picks drvHigh first (tie-broken deterministically by driver id)
      const w1 = await runPgWorkerCycle(pr5.workerId, {
        autoDispatch: true,
        autoDispatchDeliveryIds: [pr5.delAuto],
        maxOffersPerWave: 1,
        offerTimeoutMs: 60_000,
        presenceStore,
        nowMs,
      });
      assert.equal(w1.offersAutoDispatched, 1);

      let offerRows = await db.select().from(driverOffers).where(eq(driverOffers.deliveryId, pr5.delAuto));
      assert.equal(offerRows.length, 1);
      assert.equal(offerRows[0].driverId, pr5.drvHigh);
      assert.equal(offerRows[0].outcome, 'PENDING');

      // Wave 2: expire offer 1 & reassign to drvLow (BUSY, unknown, and full-capacity drivers stay excluded)
      const t2 = nowMs + 61_000;
      const t2Iso = new Date(t2).toISOString();
      setAvail(pr5.drvHigh, 'AVAILABLE', t2Iso);
      setAvail(pr5.drvLow, 'AVAILABLE', t2Iso);
      setAvail(pr5.drvFull, 'AVAILABLE', t2Iso);
      setAvail(pr5.drvBusy, 'BUSY', t2Iso);

      const w2 = await runPgWorkerCycle(pr5.workerId, {
        autoDispatch: true,
        autoDispatchDeliveryIds: [pr5.delAuto],
        maxOffersPerWave: 1,
        offerTimeoutMs: 60_000,
        presenceStore,
        nowMs: t2,
      });
      assert.equal(w2.offersExpired, 1);
      assert.equal(w2.deliveriesReassigned, 1);

      offerRows = await db.select().from(driverOffers).where(eq(driverOffers.deliveryId, pr5.delAuto));
      assert.equal(offerRows.length, 2);
      assert.equal(offerRows.find((o) => o.driverId === pr5.drvHigh)?.outcome, 'EXPIRED');
      assert.equal(offerRows.find((o) => o.driverId === pr5.drvLow)?.outcome, 'PENDING');

      // Wave 3: expire offer 2 -> no eligible rider remains -> FAILED + ESCALATED_TO_OPS + DELIVERY_FAILED_V1
      const t3 = t2 + 61_000;
      const t3Iso = new Date(t3).toISOString();
      setAvail(pr5.drvHigh, 'AVAILABLE', t3Iso);
      setAvail(pr5.drvLow, 'AVAILABLE', t3Iso);
      setAvail(pr5.drvFull, 'AVAILABLE', t3Iso);
      setAvail(pr5.drvBusy, 'BUSY', t3Iso);

      const w3 = await runPgWorkerCycle(pr5.workerId, {
        autoDispatch: true,
        autoDispatchDeliveryIds: [pr5.delAuto],
        maxOffersPerWave: 1,
        offerTimeoutMs: 60_000,
        presenceStore,
        nowMs: t3,
      });
      assert.equal(w3.deliveriesEscalated, 1);

      const [finalDel] = await db.select().from(deliveries).where(eq(deliveries.id, pr5.delAuto));
      assert.equal(finalDel.state, 'FAILED');
      assert.equal(finalDel.failureReason, 'NO_ELIGIBLE_RIDER');

      const escalations = await db.select().from(auditRecords).where(eq(auditRecords.targetId, pr5.delAuto));
      assert.ok(escalations.some((a) => a.action === 'ESCALATED_TO_OPS'));

      const failedEvents = await db.select().from(outboxEvents).where(eq(outboxEvents.deliveryId, pr5.delAuto));
      assert.ok(failedEvents.some((e) => e.envelopeJson.event === 'DELIVERY_FAILED_V1'));
    } finally {
      await db.delete(driverOffers).where(eq(driverOffers.deliveryId, pr5.delAuto));
      await db.delete(outboxEvents).where(eq(outboxEvents.deliveryId, pr5.delAuto));
      await db.delete(auditRecords).where(eq(auditRecords.targetId, pr5.delAuto));
      await db.delete(deliveries).where(inArray(deliveries.id, [pr5.delAuto, pr5.delCapUsed]));
      await db.delete(drivers).where(inArray(drivers.id, [pr5.drvHigh, pr5.drvLow, pr5.drvFull, pr5.drvBusy, pr5.drvUnknown]));
      await db.delete(fleetPartners).where(inArray(fleetPartners.id, [pr5.partnerHigh, pr5.partnerLow, pr5.partnerFull]));
      await db.delete(workerHeartbeats).where(eq(workerHeartbeats.workerId, pr5.workerId));
    }
  });
});
