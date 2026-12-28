import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { LocalDurableStore } from '../server/store/db.ts';
import {
  assertCanApproveOrSuspendPartner,
  assertCanOverride,
  assertCanViewDelivery,
  assertCanViewZone,
  DomainError,
  toScopedDeliveryDTO,
} from '../server/modules/auth/rbac.ts';
import {
  applyAdminOverrideAction,
  confirmPickupAction,
  dispatchOffersForDelivery,
  executeCancelCommand,
  executeCreateCommand,
  executeSetHandoverVerifierCommand,
  markOutForDeliveryAction,
  recordFailedAttemptAction,
  respondToOffer,
  verifyHandoverAction,
} from '../server/modules/delivery/service.ts';
import { computeDemoVerifierDigest } from '../server/modules/handover/verifier.ts';
import { signPayloadHmacSha256, verifySignedRequest } from '../server/modules/signing/hmac.ts';
import { deliverEventToFakeSaa9viShipping } from '../server/adapters/fakeSaa9viShipping.ts';
import { runWorkerCycle } from '../server/modules/worker/processor.ts';
import {
  buildCommandCentreSummary,
  createOrInviteUser,
  createRegion,
  listUsersWithSessions,
  sanitizePartnerForViewer,
  setUserActiveState,
  updatePartnerInternalNotes,
  updateZoneFullConfig,
  verifyPartnerDocument,
} from '../server/modules/admin/service.ts';
import { issueDemoSession, resolveSessionUser } from '../server/modules/auth/rbac.ts';
import { getInfrastructureStatus } from '../server/infra/status.ts';
import {
  createBackupExport,
  getPlatformSettings,
  getSettingsHistory,
  restoreFromBackupSnapshot,
  rollbackSettingsToVersion,
  updateSettingsSection,
} from '../server/modules/settings/service.ts';
import { canTransition } from '../shared/stateMachine.ts';

function withTempStore(fn: (store: LocalDurableStore) => void) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saa9vi-dp-test-'));
  const filePath = path.join(tmpDir, 'db.json');
  const store = new LocalDurableStore(filePath);
  try {
    fn(store);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('RBAC isolates zones, fleet partners, riders, and override permissions', () => {
  withTempStore((store) => {
    const db = store.read();
    const zoneAdmin = db.users.find((u) => u.id === 'usr_zone_blr')!;
    const partnerAdmin = db.users.find((u) => u.id === 'usr_partner_veloce')!;
    const riderArjun = db.users.find((u) => u.id === 'usr_rider_arjun')!;

    // Zone Admin can view Bengaluru Central, denied Pune West
    assert.doesNotThrow(() => assertCanViewZone(zoneAdmin, 'zone_blr_ctr', db));
    assert.throws(
      () => assertCanViewZone(zoneAdmin, 'zone_pnq_wst', db),
      (err: unknown) => err instanceof DomainError && err.code === 'ZONE_ACCESS_DENIED'
    );

    // Fleet Partner Admin cannot approve own partner
    const ownPartner = db.partners.find((p) => p.id === 'prt_veloce')!;
    assert.throws(
      () => assertCanApproveOrSuspendPartner(partnerAdmin, ownPartner, db),
      (err: unknown) => err instanceof DomainError && err.code === 'PARTNER_APPROVAL_DENIED'
    );

    // Rider cannot view another rider's delivery
    const otherDelivery = db.deliveries.find((d) => d.id === 'del_1004')!;
    assert.throws(
      () => assertCanViewDelivery(riderArjun, otherDelivery, db),
      (err: unknown) => err instanceof DomainError && err.code === 'DELIVERY_ACCESS_DENIED'
    );

    // Non-Super-Admin cannot apply overrides
    assert.throws(
      () => assertCanOverride(zoneAdmin),
      (err: unknown) => err instanceof DomainError && err.code === 'OVERRIDE_PERMISSION_DENIED'
    );

    // Delivered PII is masked for riders
    const delivered = db.deliveries.find((d) => d.id === 'del_1005')!;
    const dto = toScopedDeliveryDTO(delivered, riderArjun, db.verifiers);
    assert.equal(dto.piiMasked, true);
    assert.match(dto.drop.phone, /••••••/);
  });
});

test('Create command enforces idempotency, conflict detection, and 7km/zone defense-in-depth', () => {
  withTempStore((store) => {
    const basePayload = {
      schemaVersion: 1 as const,
      dispatchRequestId: 'FUL-9001:1',
      saa9viFulfillmentRef: 'FUL-9001',
      channelId: 'ch_test',
      saa9viZoneId: 'sa9-dz-blr-central',
      pincode: '560038',
      providerLane: 'LOCAL_HUB' as const,
      distanceKm: 4.2,
      pickup: {
        label: 'Hub',
        phone: '+919800001001',
        addressLine: 'MG Road',
        pincode: '560001',
        location: { lat: 12.975, lng: 77.606, accuracyM: 15 },
        coordSource: 'GEOCODED' as const,
      },
      drop: {
        label: 'Recipient',
        phone: '+919800002002',
        addressLine: 'Indiranagar',
        pincode: '560038',
        location: { lat: 12.972, lng: 77.641, accuracyM: 12 },
        coordSource: 'BUYER_PIN' as const,
      },
      acceptanceWindowMinutes: 15,
    };

    const raw = JSON.stringify(basePayload);
    const first = executeCreateCommand(store, basePayload, 'VALID', raw);
    const replay = executeCreateCommand(store, basePayload, 'VALID', raw);
    assert.equal(first.idempotentReplay, false);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(first.deliveryId, replay.deliveryId);

    // Same idempotency key with different body hash throws 409 conflict
    const modified = { ...basePayload, distanceKm: 5.5 };
    assert.throws(
      () => executeCreateCommand(store, modified, 'VALID', JSON.stringify(modified)),
      (err: unknown) => err instanceof DomainError && err.code === 'IDEMPOTENCY_CONFLICT'
    );

    // > 7 km refused with OUT_OF_RANGE
    const tooFar = { ...basePayload, dispatchRequestId: 'FUL-9002:1', distanceKm: 9.2 };
    assert.throws(
      () => executeCreateCommand(store, tooFar, 'VALID', JSON.stringify(tooFar)),
      (err: unknown) => err instanceof DomainError && err.code === 'OUT_OF_RANGE'
    );

    // Uncovered pincode refused with OUT_OF_RANGE
    const badPin = { ...basePayload, dispatchRequestId: 'FUL-9003:1', pincode: '999999' };
    assert.throws(
      () => executeCreateCommand(store, badPin, 'VALID', JSON.stringify(badPin)),
      (err: unknown) => err instanceof DomainError && err.code === 'OUT_OF_RANGE'
    );
  });
});

test('HMAC-SHA256 signing enforces skew limit and replay rejection', () => {
  const secret = crypto.randomBytes(32).toString('hex');
  const body = JSON.stringify({ hello: 'saa9vi' });
  const nowSec = 1766900000;
  const sig = signPayloadHmacSha256(nowSec, body, secret);
  const seen: Record<string, string> = {};

  const ok = verifySignedRequest({
    timestampHeader: String(nowSec),
    signatureHeader: sig,
    rawBody: body,
    nowMs: nowSec * 1000,
    seenSignatures: seen,
    secret,
  });
  assert.equal(ok.valid, true);
  seen[`${nowSec}:${sig}`] = new Date(nowSec * 1000).toISOString();

  // Replay rejected
  const replay = verifySignedRequest({
    timestampHeader: String(nowSec),
    signatureHeader: sig,
    rawBody: body,
    nowMs: nowSec * 1000,
    seenSignatures: seen,
    secret,
  });
  assert.equal(replay.valid, false);
  assert.equal(replay.reason, 'REPLAY_DETECTED');

  // Skew > 300s rejected
  const stale = verifySignedRequest({
    timestampHeader: String(nowSec),
    signatureHeader: sig,
    rawBody: body,
    nowMs: (nowSec + 305) * 1000,
    seenSignatures: seen,
    secret,
  });
  assert.equal(stale.valid, false);
  assert.equal(stale.reason, 'TIMESTAMP_SKEW_EXCEEDED');

  // Tampered body rejected
  const tampered = verifySignedRequest({
    timestampHeader: String(nowSec + 1),
    signatureHeader: sig,
    rawBody: `${body} `,
    nowMs: (nowSec + 1) * 1000,
    seenSignatures: {},
    secret,
  });
  assert.equal(tampered.valid, false);
  assert.equal(tampered.reason, 'INVALID_SIGNATURE');
});

test('Concurrent offer acceptance allows only one active rider assignment', () => {
  withTempStore((store) => {
    const db = store.read();
    const riderArjun = db.users.find((u) => u.id === 'usr_rider_arjun')!;
    const riderMeera = db.users.find((u) => u.id === 'usr_rider_meera')!;

    // del_1002 has pending offers off_2001 (Arjun) and off_2002 (Meera)
    const first = respondToOffer(store, 'off_2001', 'ACCEPT', riderArjun);
    assert.equal(first.delivery.state, 'ACCEPTED');
    assert.equal(first.delivery.assignedDriverId, 'drv_arjun');

    // Second rider attempt fails because competing offer was superseded
    assert.throws(
      () => respondToOffer(store, 'off_2002', 'ACCEPT', riderMeera),
      (err: unknown) => err instanceof DomainError && (err.code === 'OFFER_NOT_PENDING' || err.code === 'ALREADY_ASSIGNED')
    );

    const updated = store.read().offers.find((o) => o.id === 'off_2002')!;
    assert.equal(updated.outcome, 'SUPERSEDED');
  });
});

test('Handover verifier enforces generation monotonicity, lockout without reset, proximity, and single use', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const riderArjun = db.users.find((u) => u.id === 'usr_rider_arjun')!;

    // Create fresh delivery and assign to Arjun
    const created = executeCreateCommand(
      store,
      {
        schemaVersion: 1,
        dispatchRequestId: 'FUL-9100:1',
        saa9viFulfillmentRef: 'FUL-9100',
        channelId: 'ch_test',
        saa9viZoneId: 'sa9-dz-blr-central',
        pincode: '560038',
        providerLane: 'LOCAL_HUB',
        distanceKm: 3.1,
        pickup: {
          label: 'Hub',
          phone: '+919800001001',
          addressLine: 'MG Road',
          pincode: '560001',
          location: { lat: 12.975, lng: 77.606, accuracyM: 12 },
          coordSource: 'GEOCODED',
        },
        drop: {
          label: 'Buyer',
          phone: '+919800002002',
          addressLine: 'Indiranagar',
          pincode: '560038',
          location: { lat: 12.972, lng: 77.641, accuracyM: 10 },
          coordSource: 'BUYER_PIN',
        },
        acceptanceWindowMinutes: 15,
      },
      'VALID',
      'raw-9100'
    );

    dispatchOffersForDelivery(store, created.deliveryId, superAdmin);
    const offer = store.read().offers.find((o) => o.deliveryId === created.deliveryId && o.driverId === 'drv_arjun')!;
    respondToOffer(store, offer.id, 'ACCEPT', riderArjun);
    confirmPickupAction(store, created.deliveryId, riderArjun);
    markOutForDeliveryAction(store, created.deliveryId, riderArjun);

    // Missing verifier is PENDING and does NOT increment wrong-code counter
    assert.throws(
      () => verifyHandoverAction(store, created.deliveryId, riderArjun, { code: '123456', riderLocation: null }),
      (err: unknown) => err instanceof DomainError && err.code === 'VERIFIER_PENDING'
    );
    assert.equal(store.read().deliveries.find((d) => d.id === created.deliveryId)!.wrongCodeAttemptCount, 0);

    // Set verifier generation 1
    const salt1 = crypto.randomBytes(16).toString('hex');
    const code1 = '654321';
    executeSetHandoverVerifierCommand(
      store,
      {
        schemaVersion: 1,
        deliveryId: created.deliveryId,
        verifierGeneration: 1,
        saltHex: salt1,
        verifierHex: computeDemoVerifierDigest(code1, salt1, created.deliveryId, 1),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        algorithmLabel: 'DEMO_ONLY_PENDING_APPROVED_KDF',
      },
      'VALID',
      'ver-1'
    );

    // Stale generation rejected
    assert.throws(
      () =>
        executeSetHandoverVerifierCommand(
          store,
          {
            schemaVersion: 1,
            deliveryId: created.deliveryId,
            verifierGeneration: 1,
            saltHex: salt1,
            verifierHex: computeDemoVerifierDigest(code1, salt1, created.deliveryId, 1),
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            algorithmLabel: 'DEMO_ONLY_PENDING_APPROVED_KDF',
          },
          'VALID',
          'ver-1-dup'
        ),
      (err: unknown) => err instanceof DomainError && err.code === 'STALE_VERIFIER_GENERATION'
    );

    // Wrong attempts 1..2
    assert.throws(() => verifyHandoverAction(store, created.deliveryId, riderArjun, { code: '000000', riderLocation: null }));
    assert.throws(() => verifyHandoverAction(store, created.deliveryId, riderArjun, { code: '000001', riderLocation: null }));

    // Resending generation 2 MUST NOT reset wrongCodeAttemptCount
    const salt2 = crypto.randomBytes(16).toString('hex');
    const code2 = '112233';
    executeSetHandoverVerifierCommand(
      store,
      {
        schemaVersion: 1,
        deliveryId: created.deliveryId,
        verifierGeneration: 2,
        saltHex: salt2,
        verifierHex: computeDemoVerifierDigest(code2, salt2, created.deliveryId, 2),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        algorithmLabel: 'DEMO_ONLY_PENDING_APPROVED_KDF',
      },
      'VALID',
      'ver-2'
    );
    assert.equal(store.read().deliveries.find((d) => d.id === created.deliveryId)!.wrongCodeAttemptCount, 2);

    // Proximity block on BUYER_PIN > 250m
    assert.throws(
      () =>
        verifyHandoverAction(store, created.deliveryId, riderArjun, {
          code: code2,
          riderLocation: { lat: 12.985, lng: 77.655, accuracyM: 12 },
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'PROXIMITY_BLOCKED'
    );

    // Valid code within 250m completes handover
    const done = verifyHandoverAction(store, created.deliveryId, riderArjun, {
      code: code2,
      riderLocation: { lat: 12.9721, lng: 77.6411, accuracyM: 12 },
    });
    assert.equal(done.delivery.state, 'DELIVERED');

    // Outbound event must NOT contain plaintext code
    const outboxEvent = store.read().outbox.find((o) => o.deliveryId === created.deliveryId && o.envelope.event === 'DELIVERY_DROPOFF_CONFIRMED_V1')!;
    assert.equal(JSON.stringify(outboxEvent.envelope).includes(code2), false);

    // Physical attempt count remains separate from wrong-code counter
    assert.equal(done.delivery.physicalAttemptCount, 0);
    assert.equal(done.delivery.wrongCodeAttemptCount, 2);
  });
});

test('Cancel semantics, physical attempt separation, admin override, event dedupe, and worker cycle', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const riderArjun = db.users.find((u) => u.id === 'usr_rider_arjun')!;

    assert.equal(canTransition('DELIVERED', 'PICKED_UP'), false);

    // Cancel after PICKED_UP/OUT_FOR_DELIVERY is refused
    const refused = executeCancelCommand(
      store,
      { schemaVersion: 1, dispatchRequestId: 'FUL-8421:1', reason: 'Late buyer cancel' },
      'VALID',
      'late-cancel'
    );
    assert.equal(refused.outcome, 'CANCEL_REFUSED');

    // Physical failed attempt increments physicalAttemptCount without changing wrongCodeAttemptCount
    const prevWrong = store.read().deliveries.find((d) => d.id === 'del_1001')!.wrongCodeAttemptCount;
    const failedAtt = recordFailedAttemptAction(store, 'del_1001', riderArjun, {
      reasonCode: 'RECIPIENT_UNAVAILABLE',
      notes: 'Door locked during visit',
    });
    assert.equal(failedAtt.delivery.physicalAttemptCount, 1);
    assert.equal(failedAtt.delivery.wrongCodeAttemptCount, prevWrong);

    // Super Admin override creates ADMIN_OVERRIDE evidence with reviewEligible=false
    const ov = applyAdminOverrideAction(store, 'del_1001', superAdmin, {
      action: 'FORCE_DROPOFF_OVERRIDE',
      reason: 'Recipient verified verbally through ops escalation desk',
    });
    assert.equal(ov.audit.isOverride, true);
    assert.equal(ov.delivery.overrideApplied, true);
    const ovEv = store.read().evidence.find((e) => e.deliveryId === 'del_1001' && e.type === 'ADMIN_OVERRIDE')!;
    assert.equal(ovEv.reviewEligible, false);

    // Worker publishes outbox events and fake adapter deduplicates by eventId
    const workerRes = runWorkerCycle(store);
    assert.ok(workerRes.outboxPublished >= 1);

    const latestDb = store.read();
    const published = latestDb.outbox.find((o) => o.status === 'PUBLISHED')!;
    const dupCheck = deliverEventToFakeSaa9viShipping(latestDb, published.envelope);
    assert.equal(dupCheck.duplicate, true);
  });
});

test('Control Centre denies non-Super-Admin user management, region edits, and revokes sessions on deactivate', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const zoneAdmin = db.users.find((u) => u.id === 'usr_zone_blr')!;
    const partnerAdmin = db.users.find((u) => u.id === 'usr_partner_veloce')!;

    // Zone Admin & Partner Admin cannot list/create users or regions
    assert.throws(
      () => listUsersWithSessions(store, zoneAdmin),
      (err: unknown) => err instanceof DomainError && err.code === 'SUPER_ADMIN_REQUIRED'
    );
    assert.throws(
      () =>
        createRegion(store, partnerAdmin, {
          code: 'IN-DL-DEL',
          name: 'Delhi NCR',
          reason: 'Unauthorized region attempt',
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'SUPER_ADMIN_REQUIRED'
    );

    // Super Admin invites a new user, issues a session, then deactivates -> session immediately revoked
    const invited = createOrInviteUser(store, superAdmin, {
      name: 'Nisha Rao (Test)',
      email: 'nisha.test@saa9vi-ops.example',
      role: 'ZONE_ADMIN',
      assignedRegionIds: [],
      assignedZoneIds: ['zone_blr_est'],
      canOverride: false,
      reason: 'Adding backup Bengaluru East coordinator',
    });
    const session = issueDemoSession(invited);
    assert.ok(resolveSessionUser(session.token, store.read()));

    const deactivated = setUserActiveState(store, invited.id, false, superAdmin, {
      reason: 'Temporary offboarding test check',
    });
    assert.equal(deactivated.user.active, false);
    assert.equal(deactivated.revokedSessions, 1);
    assert.equal(resolveSessionUser(session.token, store.read()), null);
  });
});

test('Fleet Partner Control hides internalNotes from PARTNER_ADMIN and blocks self-verification', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const partnerAdmin = db.users.find((u) => u.id === 'usr_partner_veloce')!;
    const veloce = db.partners.find((p) => p.id === 'prt_veloce')!;

    assert.ok(veloce.internalNotes && veloce.internalNotes.length > 0);
    const sanitized = sanitizePartnerForViewer(veloce, partnerAdmin);
    assert.equal('internalNotes' in sanitized, false);

    const visibleToSuper = sanitizePartnerForViewer(veloce, superAdmin);
    assert.equal(visibleToSuper.internalNotes, veloce.internalNotes);

    assert.throws(
      () =>
        updatePartnerInternalNotes(store, 'prt_veloce', partnerAdmin, {
          internalNotes: 'Attempted overwrite',
          reason: 'Unauthorized edit',
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'INTERNAL_NOTES_DENIED'
    );

    const docId = veloce.documents![0].id;
    assert.throws(
      () =>
        verifyPartnerDocument(store, 'prt_veloce', docId, partnerAdmin, {
          verified: true,
          reason: 'Self verification attempt',
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'PARTNER_DOC_VERIFY_DENIED'
    );
  });
});

test('Zone full config enforces 7 km operational cap and persists schedule/blackout updates', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;

    assert.throws(
      () =>
        updateZoneFullConfig(store, 'zone_blr_ctr', superAdmin, {
          localDistanceCapKm: 12,
          reason: 'Trying to exceed 7 km boundary',
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_ZONE_UPDATE'
    );

    const updated = updateZoneFullConfig(store, 'zone_blr_ctr', superAdmin, {
      workingHoursStart: '06:30',
      workingHoursEnd: '22:30',
      blackoutDates: ['2027-01-26', '2027-08-15'],
      activeCapacityLimit: 55,
      reason: 'Extended weekend festival coverage hours',
    });
    assert.equal(updated.workingHoursStart, '06:30');
    assert.equal(updated.activeCapacityLimit, 55);
    assert.deepEqual(updated.blackoutDates, ['2027-01-26', '2027-08-15']);
  });
});

test('Command Centre summary computes actual store KPIs and infra status reports liveActive false', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const summary = buildCommandCentreSummary(store, superAdmin);

    assert.equal(summary.dataSourceLabel, 'DEMO_DATA');
    assert.equal(summary.kpis.activeOperationalZones, db.zones.filter((z) => z.enabled).length);
    assert.equal(
      summary.kpis.approvedFleetPartners,
      db.partners.filter((p) => p.verificationState === 'APPROVED').length
    );
    assert.equal(summary.kpis.quarantinedEventsOpen, db.quarantine.filter((q) => q.reviewStatus !== 'RESOLVED').length);
    assert.equal(summary.trends.points.length, 7);

    const infra = getInfrastructureStatus();
    assert.equal(infra.environment, 'DEMO_LOCAL_ONLY');
    assert.ok(infra.components.every((c) => c.liveActive === false));
    assert.ok(infra.proposedDependencies.length >= 3);
  });
});

test('Settings Centre enforces Super Admin RBAC, 7km cap, live-integration hard lock, and forward rollback', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const zoneAdmin = db.users.find((u) => u.id === 'usr_zone_blr')!;

    // Non-Super-Admin denied settings access
    assert.throws(
      () => getPlatformSettings(store, zoneAdmin),
      (err: unknown) => err instanceof DomainError && err.code === 'SUPER_ADMIN_REQUIRED'
    );

    const v1 = getPlatformSettings(store, superAdmin);
    assert.equal(v1.version, 1);

    // Reject > 7 km operational distance cap
    assert.throws(
      () =>
        updateSettingsSection(store, 'operationalPolicy', superAdmin, {
          reason: 'Attempting invalid distance cap',
          data: { ...v1.operationalPolicy, maxLocalDistanceKm: 10 },
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_SETTINGS_INPUT'
    );

    // Reject enabling liveSaa9viIntegrationEnabled in Demo Mode
    assert.throws(
      () =>
        updateSettingsSection(store, 'features', superAdmin, {
          reason: 'Attempting to enable live integration prematurely',
          data: { ...v1.features, liveSaa9viIntegrationEnabled: true },
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_SETTINGS_INPUT'
    );

    // Reject idle timeout exceeding session max age
    assert.throws(
      () =>
        updateSettingsSection(store, 'security', superAdmin, {
          reason: 'Invalid idle timeout check',
          data: { ...v1.security, sessionMaxAgeMinutes: 60, sessionIdleTimeoutMinutes: 120 },
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'INVALID_SESSION_TIMEOUT'
    );

    // Valid update increments version to v2 and records revision
    const v2 = updateSettingsSection(store, 'application', superAdmin, {
      reason: 'Update support contact for pilot desk',
      data: { ...v1.application, supportContactRef: 'pilot-ops@saa9vi-ops.example' },
    });
    assert.equal(v2.settings.version, 2);
    assert.equal(v2.revision.changedKeys.includes('application.supportContactRef'), true);

    // Forward rollback to v1 creates v3 while preserving history
    const v3 = rollbackSettingsToVersion(store, superAdmin, {
      targetVersion: 1,
      reason: 'Revert support contact after pilot rehearsal',
    });
    assert.equal(v3.settings.version, 3);
    assert.equal(v3.settings.application.supportContactRef, v1.application.supportContactRef);
    assert.ok(getSettingsHistory(store, superAdmin).length >= 3);
  });
});

test('Session security policy enforces single-session, max age, and idle timeout', () => {
  withTempStore((store) => {
    const db = store.read();
    const zoneAdmin = db.users.find((u) => u.id === 'usr_zone_blr')!;
    const baseMs = Date.now();

    const s1 = issueDemoSession(zoneAdmin, { nowMs: baseMs, allowMultipleSessionsPerUser: false });
    assert.ok(resolveSessionUser(s1.token, db, { nowMs: baseMs + 60_000, sessionMaxAgeMinutes: 60, sessionIdleTimeoutMinutes: 15 }));

    // Issuing s2 with allowMultipleSessionsPerUser=false revokes s1
    const s2 = issueDemoSession(zoneAdmin, { nowMs: baseMs + 60_000, allowMultipleSessionsPerUser: false });
    assert.equal(resolveSessionUser(s1.token, db, { nowMs: baseMs + 61_000 }), null);
    assert.ok(resolveSessionUser(s2.token, db, { nowMs: baseMs + 61_000, sessionMaxAgeMinutes: 60, sessionIdleTimeoutMinutes: 15 }));

    // Idle timeout expires s2 after 16 minutes of inactivity
    assert.equal(
      resolveSessionUser(s2.token, db, {
        nowMs: baseMs + 61_000 + 16 * 60_000,
        sessionMaxAgeMinutes: 60,
        sessionIdleTimeoutMinutes: 15,
      }),
      null
    );

    // Max age expires active session even with frequent activity
    const s3 = issueDemoSession(zoneAdmin, { nowMs: baseMs });
    assert.equal(
      resolveSessionUser(s3.token, db, {
        nowMs: baseMs + 61 * 60_000,
        sessionMaxAgeMinutes: 60,
        sessionIdleTimeoutMinutes: 120,
      }),
      null
    );
  });
});

test('Backup export generates verifiable SHA-256 checksum and restore rejects tampered snapshots', () => {
  withTempStore((store) => {
    const db = store.read();
    const superAdmin = db.users.find((u) => u.id === 'usr_super')!;
    const partnerAdmin = db.users.find((u) => u.id === 'usr_partner_veloce')!;

    assert.throws(
      () => createBackupExport(store, partnerAdmin, { label: 'unauthorized' }),
      (err: unknown) => err instanceof DomainError && err.code === 'SUPER_ADMIN_REQUIRED'
    );

    const exported = createBackupExport(store, superAdmin, {
      label: 'checkpoint-1',
      note: 'Pre-policy update backup',
    });
    assert.match(exported.record.checksumSha256, /^[0-9a-f]{64}$/);
    assert.equal(exported.record.recordCounts.deliveries, db.deliveries.length);

    // Reject tampered checksum
    assert.throws(
      () =>
        restoreFromBackupSnapshot(store, superAdmin, {
          database: exported.database,
          expectedChecksumSha256: '0'.repeat(64),
          reason: 'Should fail checksum verification',
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'BACKUP_CHECKSUM_MISMATCH'
    );

    // Reject snapshot missing active Super Admin
    const noSuperDb = {
      ...exported.database,
      users: exported.database.users.filter((u) => u.role !== 'SUPER_ADMIN'),
    };
    assert.throws(
      () =>
        restoreFromBackupSnapshot(store, superAdmin, {
          database: noSuperDb,
          reason: 'Should reject missing super admin',
        }),
      (err: unknown) => err instanceof DomainError && err.code === 'BACKUP_MISSING_SUPER_ADMIN'
    );

    // Valid restore succeeds and logs audit record
    const restored = restoreFromBackupSnapshot(store, superAdmin, {
      database: exported.database,
      expectedChecksumSha256: exported.record.checksumSha256,
      reason: 'Verified restore from checkpoint-1 snapshot',
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredCounts.deliveries, db.deliveries.length);
  });
});
