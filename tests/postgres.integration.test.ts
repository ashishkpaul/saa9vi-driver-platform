import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { eq, inArray } from 'drizzle-orm';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { createApiRouter } from '../server/app.ts';
import { checkDatabaseHealth, closePool, db, isPostgresConfigured } from '../src/db/index.ts';
import {
  authSessions,
  deliveries,
  drivers,
  fleetPartners,
  operationalZones,
  outboxEvents,
  platformUsers,
  quarantinedEvents,
  regions,
  workerHeartbeats,
} from '../src/db/schema.ts';
import { hashSessionToken, revokeAllDurableSessionsForUser } from '../src/db/authRepository.ts';
import { withPgTransaction } from '../src/db/pgRepository.ts';
import { claimPendingOutboxEvents, runPgWorkerCycle } from '../src/db/pgWorker.ts';
import { runJsonImportToPostgres, validateSnapshotForImport } from '../scripts/import-json-to-pg.ts';
import { readMigrationJournal } from '../scripts/migrate.ts';
import { inspectFirebaseConfig } from '../src/lib/firebase-config-check.ts';
import { createSeedDatabase } from '../server/store/seed.ts';

if (process.env.CI === 'true' && !isPostgresConfigured()) {
  throw new Error(
    'CI=true requires PostgreSQL env vars (SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME) so integration tests are never skipped.'
  );
}

const SKIP_PG = !isPostgresConfigured();

describe('Versioned migration journal & Firebase non-secret config checks', () => {
  it('Migration journal contains baseline SQL with SHA-256 hash', () => {
    const entries = readMigrationJournal();
    assert.ok(entries.length >= 1);
    assert.equal(entries[0].tag, '0000_initial_postgres_cutover');
    assert.match(entries[0].hash, /^[0-9a-f]{64}$/);
  });

  it('Firebase structural check validates project match without exposing secret values', () => {
    const result = inspectFirebaseConfig('buylits-4d100');
    assert.equal(result.configured, true);
    assert.equal(result.projectId, 'buylits-4d100');
    assert.equal(result.authDomainMatchesProject, true);
    assert.equal(result.clientAdminProjectMatch, true);
    assert.equal(result.hasOAuthClientId, true);
    assert.equal('apiKey' in (result as unknown as Record<string, unknown>), false);

    const mismatch = inspectFirebaseConfig('other-project');
    assert.equal(mismatch.configured, false);
    assert.equal(mismatch.clientAdminProjectMatch, false);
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
    suspendedUser: `${P}_uSusp`,
    unlinkedUser: `${P}_uUnlink`,
    pendingFbEmail: `${P}_pending@example.test`,
    linkedFbUid: `${P}_uid_linked`,
    conflictFbUid: `${P}_uid_conflict`,
    delZoneA: `${P}_delA`,
    delZoneB: `${P}_delB`,
    delRiderB: `${P}_delRB`,
    outbox1: `${P}_out1`,
    outbox2: `${P}_out2`,
    outboxStale: `${P}_outStale`,
    outboxFail: `${P}_outFail`,
    workerA: `${P}_wkA`,
    workerB: `${P}_wkB`,
  };

  let createdPendingUserId: string | null = null;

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
      phone: '9999990000',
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
    ]);
  });

  after(async () => {
    try {
      await db.delete(quarantinedEvents).where(inArray(quarantinedEvents.eventId, [ids.outbox1, ids.outbox2, ids.outboxStale, ids.outboxFail]));
      await db.delete(outboxEvents).where(inArray(outboxEvents.eventId, [ids.outbox1, ids.outbox2, ids.outboxStale, ids.outboxFail]));
      await db.delete(workerHeartbeats).where(inArray(workerHeartbeats.workerId, [ids.workerA, ids.workerB]));
      await db.delete(deliveries).where(inArray(deliveries.id, [ids.delZoneA, ids.delZoneB, ids.delRiderB]));
      const userIdsToRemove = [
        ids.superUser,
        ids.zoneAdminA,
        ids.partnerAdminA,
        ids.riderA,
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

  it('Worker safely claims disjoint outbox events via SKIP LOCKED, recovers stale locks, retries, and quarantines', async () => {
    const past = new Date(Date.now() - 10_000);
    const staleLock = new Date(Date.now() - 120_000);
    const mkEnvelope = (eventId: string) => ({
      event: 'DELIVERY_PICKUP_CONFIRMED_V1' as const,
      version: 1 as const,
      eventId,
      timestamp: past.toISOString(),
      dispatchRequestId: `${P}_dispA`,
      deliveryId: ids.delZoneA,
      channelId: 'ch_test',
      payload: {},
    });

    await db.insert(outboxEvents).values([
      { eventId: ids.outbox1, deliveryId: ids.delZoneA, envelopeJson: mkEnvelope(ids.outbox1), status: 'PENDING', attempts: 0, maxAttempts: 5, nextRetryAt: past },
      { eventId: ids.outbox2, deliveryId: ids.delZoneA, envelopeJson: mkEnvelope(ids.outbox2), status: 'PENDING', attempts: 0, maxAttempts: 5, nextRetryAt: past },
      { eventId: ids.outboxStale, deliveryId: ids.delZoneA, envelopeJson: mkEnvelope(ids.outboxStale), status: 'RETRYING', attempts: 1, maxAttempts: 5, nextRetryAt: past, lockedAt: staleLock, lockedBy: 'crashed_worker' },
      { eventId: ids.outboxFail, deliveryId: ids.delZoneA, envelopeJson: mkEnvelope(ids.outboxFail), status: 'RETRYING', attempts: 4, maxAttempts: 5, nextRetryAt: past },
    ]);

    // Concurrent claiming by two workers returns disjoint sets
    const [claimA, claimB] = await Promise.all([
      claimPendingOutboxEvents(ids.workerA, { batchSize: 2, leaseMs: 60_000 }),
      claimPendingOutboxEvents(ids.workerB, { batchSize: 2, leaseMs: 60_000 }),
    ]);
    const setA = new Set(claimA.map((r) => r.eventId));
    const setB = new Set(claimB.map((r) => r.eventId));
    for (const id of setA) {
      assert.equal(setB.has(id), false, `Event ${id} was claimed by both workers!`);
    }

    // Release locks so runPgWorkerCycle tests stale-lock recovery + DLQ quarantine
    await db
      .update(outboxEvents)
      .set({ lockedAt: null, lockedBy: null })
      .where(inArray(outboxEvents.eventId, [ids.outbox1, ids.outbox2, ids.outboxFail]));
    await db
      .update(outboxEvents)
      .set({ lockedAt: staleLock, lockedBy: 'crashed_worker' })
      .where(eq(outboxEvents.eventId, ids.outboxStale));

    const summary = await runPgWorkerCycle(ids.workerA, {
      batchSize: 50,
      simulateFailureEventIds: new Set([ids.outboxFail]),
    });
    assert.ok(summary.outboxClaimed >= 4);
    assert.ok(summary.outboxQuarantined >= 1);

    const [failRow] = await db.select().from(outboxEvents).where(eq(outboxEvents.eventId, ids.outboxFail));
    assert.equal(failRow.status, 'QUARANTINED');
    const [qRow] = await db.select().from(quarantinedEvents).where(eq(quarantinedEvents.eventId, ids.outboxFail));
    assert.ok(qRow);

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
});
