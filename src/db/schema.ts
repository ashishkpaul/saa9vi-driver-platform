import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  CanonicalEventEnvelope,
  DeliveryContactRef,
  DeliveryStateHistoryEntry,
  DriverDocument,
  GeoPoint,
  PartnerDocument,
  PlatformSettings,
  ReconciliationIssue,
} from '../../shared/types.ts';

export const regions = pgTable('regions', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  active: boolean('active').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const operationalZones = pgTable('operational_zones', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  regionId: text('region_id')
    .notNull()
    .references(() => regions.id),
  name: text('name').notNull(),
  description: text('description'),
  pincodes: text('pincodes').array().notNull(),
  enabled: boolean('enabled').notNull().default(true),
  localDistanceCapKm: numeric('local_distance_cap_km', { precision: 4, scale: 2 }).notNull(),
  maxDeliveryAttempts: integer('max_delivery_attempts').notNull().default(2),
  maxPinAccuracyM: integer('max_pin_accuracy_m').notNull().default(100),
  centerLat: doublePrecision('center_lat').notNull(),
  centerLng: doublePrecision('center_lng').notNull(),
  radiusKm: numeric('radius_km', { precision: 4, scale: 2 }).notNull().default('7.00'),
  activeCapacityLimit: integer('active_capacity_limit').notNull().default(40),
  workingDays: smallint('working_days').array().notNull().default([1, 2, 3, 4, 5, 6]),
  workingHoursStart: text('working_hours_start').notNull().default('07:00'),
  workingHoursEnd: text('working_hours_end').notNull().default('22:00'),
  blackoutDates: text('blackout_dates').array().notNull().default([]),
  assignedManagerIds: text('assigned_manager_ids').array().notNull().default([]),
  saa9viDispatchZoneRef: text('saa9vi_dispatch_zone_ref').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const fleetPartners = pgTable('fleet_partners', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  displayName: text('display_name').notNull(),
  legalName: text('legal_name').notNull(),
  verificationState: text('verification_state').notNull(),
  zoneIds: text('zone_ids').array().notNull(),
  dailyCapacity: integer('daily_capacity').notNull(),
  contactRef: text('contact_ref').notNull(),
  complianceRef: text('compliance_ref').notNull(),
  applicationNotes: text('application_notes'),
  internalNotes: text('internal_notes'),
  documentsJson: jsonb('documents_json').$type<PartnerDocument[]>().notNull().default([]),
  statusReason: text('status_reason'),
  approvedBy: text('approved_by'),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const drivers = pgTable('drivers', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  phoneMasked: text('phone_masked').notNull(),
  vehicleLabel: text('vehicle_label').notNull(),
  partnerId: text('partner_id').references(() => fleetPartners.id),
  zoneIds: text('zone_ids').array().notNull(),
  verificationState: text('verification_state').notNull(),
  documentsJson: jsonb('documents_json').$type<DriverDocument[]>().notNull().default([]),
  statusReason: text('status_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const platformUsers = pgTable('platform_users', {
  id: text('id').primaryKey(),
  uid: text('uid').unique(), // Linked Firebase Auth UID (null for unlinked seed/demo rows)
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  active: boolean('active').notNull().default(true),
  assignedRegionIds: text('assigned_region_ids').array().notNull().default([]),
  assignedZoneIds: text('assigned_zone_ids').array().notNull().default([]),
  partnerId: text('partner_id').references(() => fleetPartners.id),
  driverId: text('driver_id').references(() => drivers.id),
  canOverride: boolean('can_override').notNull().default(false),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  invitedBy: text('invited_by'),
  statusReason: text('status_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const authSessions = pgTable(
  'auth_sessions',
  {
    sessionId: text('session_id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: text('user_id')
      .notNull()
      .references(() => platformUsers.id, { onDelete: 'cascade' }),
    authProvider: text('auth_provider').notNull().default('FIREBASE'),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
  },
  (table) => [
    index('idx_auth_sessions_user').on(table.userId),
    index('idx_auth_sessions_active').on(table.userId, table.revokedAt, table.expiresAt),
  ]
);

export const deliveries = pgTable(
  'deliveries',
  {
    id: text('id').primaryKey(),
    dispatchRequestId: text('dispatch_request_id').notNull().unique(),
    saa9viFulfillmentRef: text('saa9vi_fulfillment_ref').notNull(),
    channelId: text('channel_id').notNull(),
    saa9viZoneId: text('saa9vi_zone_id').notNull(),
    operationalZoneId: text('operational_zone_id')
      .notNull()
      .references(() => operationalZones.id),
    /** @deprecated Legacy pre-DEC-107 column; nullable via 0002_nullable_provider_lane.sql. */
    providerLane: text('provider_lane'),
    state: text('state').notNull(),
    distanceKm: numeric('distance_km', { precision: 5, scale: 2 }).notNull(),
    pickupJson: jsonb('pickup_json').$type<DeliveryContactRef>().notNull(),
    dropJson: jsonb('drop_json').$type<DeliveryContactRef>().notNull(),
    dropMaskedAt: timestamp('drop_masked_at', { withTimezone: true }),
    dropPurgeScheduledAt: timestamp('drop_purge_scheduled_at', { withTimezone: true }),
    acceptanceWindowExpiresAt: timestamp('acceptance_window_expires_at', { withTimezone: true }).notNull(),
    constraintsNote: text('constraints_note'),
    assignedDriverId: text('assigned_driver_id').references(() => drivers.id),
    assignedPartnerId: text('assigned_partner_id').references(() => fleetPartners.id),
    currentVerifierGeneration: integer('current_verifier_generation').notNull().default(0),
    physicalAttemptCount: integer('physical_attempt_count').notNull().default(0),
    maxDeliveryAttempts: integer('max_delivery_attempts').notNull().default(2),
    wrongCodeAttemptCount: integer('wrong_code_attempt_count').notNull().default(0),
    handoverLockedUntil: timestamp('handover_locked_until', { withTimezone: true }),
    handoverVerifiedAt: timestamp('handover_verified_at', { withTimezone: true }),
    lastProximityOutcome: text('last_proximity_outcome'),
    failureReason: text('failure_reason'),
    cancelReason: text('cancel_reason'),
    returnReason: text('return_reason'),
    overrideApplied: boolean('override_applied').notNull().default(false),
    lifecycleCursor: integer('lifecycle_cursor').notNull().default(1),
    stateHistoryJson: jsonb('state_history_json').$type<DeliveryStateHistoryEntry[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_deliveries_zone_state').on(table.operationalZoneId, table.state)]
);

export const driverOffers = pgTable('driver_offers', {
  id: text('id').primaryKey(),
  deliveryId: text('delivery_id')
    .notNull()
    .references(() => deliveries.id, { onDelete: 'cascade' }),
  driverId: text('driver_id')
    .notNull()
    .references(() => drivers.id),
  zoneId: text('zone_id')
    .notNull()
    .references(() => operationalZones.id),
  offeredAt: timestamp('offered_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
  outcome: text('outcome').notNull(),
  declineReason: text('decline_reason'),
});

export const assignments = pgTable('assignments', {
  id: text('id').primaryKey(),
  deliveryId: text('delivery_id')
    .notNull()
    .references(() => deliveries.id, { onDelete: 'cascade' }),
  driverId: text('driver_id')
    .notNull()
    .references(() => drivers.id),
  partnerId: text('partner_id').references(() => fleetPartners.id),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull(),
  releasedAt: timestamp('released_at', { withTimezone: true }),
  releaseReason: text('release_reason'),
  active: boolean('active').notNull().default(true),
});

export const deliveryAttempts = pgTable('delivery_attempts', {
  id: text('id').primaryKey(),
  deliveryId: text('delivery_id')
    .notNull()
    .references(() => deliveries.id, { onDelete: 'cascade' }),
  attemptNumber: integer('attempt_number').notNull(),
  driverId: text('driver_id')
    .notNull()
    .references(() => drivers.id),
  outcome: text('outcome').notNull(),
  reasonCode: text('reason_code').notNull(),
  notes: text('notes').notNull(),
  timestamp: timestamp('timestamp', { withTimezone: true }).notNull(),
  evidenceId: text('evidence_id'),
});

export const deliveryEvidence = pgTable('delivery_evidence', {
  id: text('id').primaryKey(),
  deliveryId: text('delivery_id')
    .notNull()
    .references(() => deliveries.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  objectKey: text('object_key').notNull(),
  contentHashSha256: text('content_hash_sha256').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  actorId: text('actor_id').notNull(),
  actorRole: text('actor_role').notNull(),
  source: text('source').notNull(),
  notes: text('notes'),
  proximityOutcome: text('proximity_outcome'),
  distanceFromDropM: doublePrecision('distance_from_drop_m'),
  reviewEligible: boolean('review_eligible').notNull().default(true),
  capturedAt: timestamp('captured_at', { withTimezone: true }).notNull(),
  retentionExpiresAt: timestamp('retention_expires_at', { withTimezone: true }).notNull(),
});

export const handoverVerifiers = pgTable(
  'handover_verifiers',
  {
    id: text('id').primaryKey(),
    deliveryId: text('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    generation: integer('generation').notNull(),
    saltHex: text('salt_hex').notNull(),
    verifierHex: text('verifier_hex').notNull(),
    algorithmLabel: text('algorithm_label').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uniq_verifier_delivery_gen').on(table.deliveryId, table.generation)]
);

export const trackingSamples = pgTable(
  'tracking_samples',
  {
    id: text('id').primaryKey(),
    deliveryId: text('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    driverId: text('driver_id')
      .notNull()
      .references(() => drivers.id),
    locationJson: jsonb('location_json').$type<GeoPoint>().notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    source: text('source').notNull(),
  },
  (table) => [index('idx_tracking_delivery_recorded').on(table.deliveryId, table.recordedAt.desc())]
);

export const commandInbox = pgTable(
  'command_inbox',
  {
    commandId: text('command_id').primaryKey(),
    operation: text('operation').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHashSha256: text('request_hash_sha256').notNull(),
    signatureStatus: text('signature_status').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    status: text('status').notNull(),
    deliveryId: text('delivery_id'),
    outcomeCode: text('outcome_code'),
    errorMessage: text('error_message'),
    attempts: integer('attempts').notNull().default(1),
  },
  (table) => [uniqueIndex('uniq_command_op_key').on(table.operation, table.idempotencyKey)]
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    eventId: text('event_id').primaryKey(),
    deliveryId: text('delivery_id')
      .notNull()
      .references(() => deliveries.id, { onDelete: 'cascade' }),
    envelopeJson: jsonb('envelope_json').$type<CanonicalEventEnvelope>().notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    lockedBy: text('locked_by'),
    lastError: text('last_error'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_outbox_pending').on(table.status, table.nextRetryAt, table.lockedAt)]
);

export const quarantinedEvents = pgTable('quarantined_events', {
  id: text('id').primaryKey(),
  eventId: text('event_id').notNull(),
  source: text('source').notNull(),
  deliveryId: text('delivery_id'),
  reason: text('reason').notNull(),
  payloadHashSha256: text('payload_hash_sha256').notNull(),
  signatureResult: text('signature_result').notNull(),
  reviewStatus: text('review_status').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  resolutionNote: text('resolution_note'),
  resolvedBy: text('resolved_by'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});

export const auditRecords = pgTable(
  'audit_records',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id').notNull(),
    actorRole: text('actor_role').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    reason: text('reason').notNull(),
    correlationId: text('correlation_id').notNull(),
    summary: text('summary').notNull(),
    isOverride: boolean('is_override').notNull().default(false),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_audit_target').on(table.targetType, table.targetId)]
);

export const reconciliationRuns = pgTable('reconciliation_runs', {
  id: text('id').primaryKey(),
  ranAt: timestamp('ran_at', { withTimezone: true }).notNull(),
  checkedCommands: integer('checked_commands').notNull(),
  checkedDeliveries: integer('checked_deliveries').notNull(),
  checkedOutbox: integer('checked_outbox').notNull(),
  issuesJson: jsonb('issues_json').$type<ReconciliationIssue[]>().notNull().default([]),
});

export const fakeShippingInbox = pgTable('fake_shipping_inbox', {
  dispatchRequestId: text('dispatch_request_id').primaryKey(),
  fulfillmentRef: text('fulfillment_ref').notNull(),
  channelId: text('channel_id').notNull(),
  deliveryId: text('delivery_id'),
  lastKnownDriverState: text('last_known_driver_state'),
  receivedEventIds: text('received_event_ids').array().notNull().default([]),
  lastEvent: text('last_event'),
  simulatedPlaintextCode: text('simulated_plaintext_code'),
  simulatedVerifierGeneration: integer('simulated_verifier_generation').notNull().default(0),
  note: text('note').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const seenSignatures = pgTable('seen_signatures', {
  replayKey: text('replay_key').primaryKey(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
});

export const platformSettingsTable = pgTable('platform_settings', {
  id: text('id').primaryKey(),
  version: integer('version').notNull(),
  settingsJson: jsonb('settings_json').$type<PlatformSettings>().notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const settingsRevisions = pgTable('settings_revisions', {
  id: text('id').primaryKey(),
  version: integer('version').notNull(),
  section: text('section').notNull(),
  actorId: text('actor_id').notNull(),
  actorRole: text('actor_role').notNull(),
  reason: text('reason').notNull(),
  summary: text('summary').notNull(),
  changedKeys: text('changed_keys').array().notNull().default([]),
  snapshotJson: jsonb('snapshot_json').$type<PlatformSettings>().notNull(),
  timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
});

export const backupRecords = pgTable('backup_records', {
  id: text('id').primaryKey(),
  label: text('label').notNull(),
  operation: text('operation').notNull().default('EXPORT'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  sizeBytes: integer('size_bytes').notNull(),
  checksumSha256: text('checksum_sha256').notNull(),
  recordCountsJson: jsonb('record_counts_json')
    .$type<{
      regions: number;
      zones: number;
      partners: number;
      drivers: number;
      users: number;
      deliveries: number;
      audit: number;
      settingsVersion: number;
    }>()
    .notNull(),
  note: text('note').notNull(),
});

export const workerHeartbeats = pgTable('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }).notNull().defaultNow(),
  lastCycleAt: timestamp('last_cycle_at', { withTimezone: true }),
  lastStatus: text('last_status').notNull().default('HEALTHY'),
  lastSummaryJson: jsonb('last_summary_json').$type<Record<string, unknown>>(),
  lastError: text('last_error'),
});

